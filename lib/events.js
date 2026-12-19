'use strict';
// wizard: what the server writes to the log (logger.js) and counts per day (totals.js).
// The routes, the store and the db report here, so ids are turned into refs in one place.
const eventBus = require('./eventBus');
const logger = require('./logger');
const { Totals } = require('./totals');
const { onWake } = require('./wakeStorage');
const storeErrors = require('./tusboy/store/errors');
const { ref, addressRef, errorFields } = logger;

// counts nothing until init(), so using the store alone never writes a totals file
let totals = new Totals('.', { enabled: false });

function init({ uploadDir, dailyTotals, dailyTotalsDays }) {
  logger.loadKey(uploadDir);
  if (!dailyTotals) return;
  totals = new Totals(uploadDir, {
    keepDays: dailyTotalsDays,
    onError: e => logger.limited('write', 'error', 'totals.write_failed', errorFields(e)),
  });
  // right away in case the process is killed before its connections are closed, and at the end
  eventBus.on('shutdown', () => totals.flushSync());
  process.on('exit', () => totals.flushSync());
}

// the write that starts the disk, done or failed
onWake(err => err ? storageError('wake', err) : totals.diskAwake());

// --- sign-ins -----------------------------------------------------------------------------

/** scope: upload, admin, download, delete or link_name */
function authFailed(req, scope, reason) {
  totals.add('failedSignIns');
  const ip = addressRef(req.ip);
  logger.limited(`${ scope }|${ reason }|${ ip }`, 'warn', 'auth.failed', { req: req.id, scope, reason, ip });
}

function rateLimited(req, scope, reason = 'too_many_failures') {
  totals.add('rateLimits');
  const ip = addressRef(req.ip);
  logger.limited(`${ scope }|${ reason }|${ ip }`, 'warn', 'auth.rate_limited', { req: req.id, scope, reason, ip });
}

// --- errors -------------------------------------------------------------------------------

// Disk errors already reported, as the store passes them on to the routes
const reported = new WeakSet();
// The same file failing over and over (the cleanup retries every minute) counts once an hour
const REPEAT_MS = 3600 * 1000;
const REPEAT_MAX = 1000;
const lastSeen = new Map();

function isRepeat(what, now = Date.now()) {
  if (lastSeen.get(what) > now - REPEAT_MS) return true;
  if (lastSeen.size >= REPEAT_MAX) lastSeen.clear();
  lastSeen.set(what, now);
  return false;
}

const fileFields = fid => {
  const [sid, key] = String(fid).split('++');
  return { transfer: ref(sid), file: key && ref(key) };
};

/** Logs and counts errors of the file system, ignores all others. */
function storageError(op, err, fid) {
  if (!err || typeof err !== 'object' || reported.has(err)) return;
  if (!/^E[A-Z0-9]+$/.test(err.code) || !err.syscall) return;
  reported.add(err);
  if (fid && isRepeat(`${ op }|${ err.code }|${ fid }`)) return;
  totals.add('storageErrors', 1, err.code);
  logger.limited(`${ op }|${ err.code }`, 'error', 'storage.error', {
    op, ...errorFields(err), ...(fid && fileFields(fid)),
  });
}

// Errors that ended a transfer and have their line already when they reach the error handler
const transferErrors = new WeakSet();

function markTransferError(err) {
  if (err && typeof err === 'object') transferErrors.add(err);
}

/** A request answered with an error the server is to blame for. */
function requestFailed(req, err, op) {
  storageError(op || 'request', err);
  if (err && transferErrors.has(err)) return;
  logger.error('request.failed', {
    req: req.id, method: req.method, route: req.route && req.route.path, op, ...errorFields(err),
  });
}

/** The same without a request at hand. */
function failed(op, err, fid) {
  storageError(op, err, fid);
  if (fid && isRepeat(`failed|${ op }|${ fid }`)) return;
  logger.error(`${ op }_failed`, { ...(fid && fileFields(fid)), ...errorFields(err) });
}

// --- uploads ------------------------------------------------------------------------------

const metaFields = meta => ({ transfer: ref(meta.sid), file: ref(meta.key) });

function uploadStarted(req, via, meta, bytes) {
  logger.info('upload.started', { req: req.id, via, ...metaFields(meta), bytes });
}

function uploadCompleted(req, via, meta, bytes) {
  totals.add('uploads');
  totals.add('uploadBytes', bytes);
  logger.info('upload.completed', { req: req.id, via, ...metaFields(meta), bytes, ms: Date.now() - meta.createdAt });
}

/** The client went away. A tus upload can still be resumed and completed later. */
function uploadAborted(req, via, fields, bytes, ms) {
  totals.add('aborted');
  logger.warn('upload.aborted', { req: req.id, via, ...fields, bytes, ms });
}

function uploadFailed(req, via, fields, { err, reason, bytes, ms }) {
  storageError('upload', err);
  markTransferError(err);
  totals.add('failed');
  logger.error('upload.failed', { req: req.id, via, ...fields, reason, ...(err && errorFields(err)), bytes, ms });
}

/** An error while a tus chunk was written. */
function tusChunkFailed(req, fid, err) {
  const fields = fileFields(fid);
  const bytes = err.received;
  const ms = Date.now() - req.startedAt;
  if (err instanceof storeErrors.RequestAborted) return uploadAborted(req, 'tus', fields, bytes, ms);
  if (err instanceof storeErrors.UploadLengthExceeded) {
    return uploadFailed(req, 'tus', fields, { reason: 'too_large', bytes, ms });
  }
  // the client asks for the right offset and goes on, nothing is lost
  if (err instanceof storeErrors.OffsetMismatch || err instanceof storeErrors.UploadLocked) {
    const reason = err instanceof storeErrors.UploadLocked ? 'upload_busy' : 'wrong_offset';
    return logger.info('upload.chunk_refused', { req: req.id, via: 'tus', ...fields, reason });
  }
  // an upload that does not exist
  if (err.status === 404 && bytes === undefined) return;
  uploadFailed(req, 'tus', fields, { err, bytes, ms });
}

// --- downloads ----------------------------------------------------------------------------

/**
 * Follows a download until its response is done or the client is gone. HEAD requests and
 * answers without content (304, 416) are no downloads.
 */
function trackDownload(req, res, fields) {
  const started = Date.now();
  let bytes = 0;
  let ended = req.method === 'HEAD';

  if (!ended) {
    for (const method of ['write', 'end']) {
      const send = res[method];
      res[method] = function(chunk, ...args) {
        if (typeof chunk === 'string' || chunk instanceof Uint8Array) bytes += Buffer.byteLength(chunk);
        return send.call(this, chunk, ...args);
      };
    }
  }

  const end = (level, outcome, counter, extra) => {
    if (ended) return;
    ended = true;
    totals.add(counter);
    logger[level](`download.${ outcome }`, { req: req.id, ...fields, ...extra, bytes, ms: Date.now() - started });
  };

  res.on('finish', () => {
    if (![200, 206].includes(res.statusCode)) return;
    if (!ended) totals.add('downloadBytes', bytes);
    end('info', 'completed', 'downloads', res.statusCode === 206 ? { partial: true } : {});
  });
  res.on('close', () => {
    if (!res.writableFinished) end('warn', 'aborted', 'aborted');
  });

  return {
    fail(err) {
      if (req.method === 'HEAD') return requestFailed(req, err);
      if (!ended) storageError('download', err);
      markTransferError(err);
      end('error', 'failed', 'failed', errorFields(err));
    },
  };
}

// --- deletions and invites ----------------------------------------------------------------

/** by: uploader or admin */
function deleted(req, by, sid, files) {
  totals.add('deletions', files);
  logger.info('transfer.deleted', { req: req.id, by, transfer: ref(sid), files });
}

function expired(fid, partial) {
  totals.add('expiries');
  logger.info('transfer.expired', { ...fileFields(fid), partial: partial || undefined });
}

/** what: created, reserved, used, released, expired or revoked */
function invite(what, token, fields = {}) {
  const { sid, ...rest } = fields;
  logger.info(`invite.${ what }`, { invite: ref(token), transfer: sid && ref(sid), ...rest });
}

// --- webhooks -----------------------------------------------------------------------------

/** Without the URL, which may hold a token, and the Axios error, which has it and the headers. */
function webhookFailed(hook, err, started) {
  logger.error('webhook.failed', {
    hook, status: err && err.response && err.response.status, ...errorFields(err), ms: Date.now() - started,
  });
}

module.exports = {
  init, authFailed, rateLimited, storageError, requestFailed, failed, uploadStarted, uploadCompleted,
  uploadAborted, uploadFailed, tusChunkFailed, metaFields, fileFields, trackDownload, deleted, expired, invite, webhookFailed,
};
