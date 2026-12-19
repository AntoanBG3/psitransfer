// wizard: the routes this fork adds to upstream psitransfer. endpoints.js registers each group at the place it
// used to stand, because Express matches routes in the order they were added (a GET /:sid comes after these).
const fs = require('fs');
const { randomBytes, randomUUID } = require('node:crypto');
const { Transform } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const config = require('../config');
const eventBus = require('./eventBus');
const events = require('./events');
const utils = require('./utils');
const { hashPassword, verifyPassword, safeEqualUtf8, PasswordBusyError } = require('./passwordHash');

// A PUT body larger than the bucket's remaining allowance fails the upload stream.
class PutLimitError extends Error {
  constructor() {
    super('Upload size limit exceeded');
    this.code = 'E_UPLOAD_LIMIT';
  }
}

class PutByteLimit extends Transform {
  constructor(maxBytes) {
    super();
    this.bytes = 0;
    this.maxBytes = maxBytes;
  }

  _transform(chunk, encoding, cb) {
    this.bytes += chunk.length;
    if (this.maxBytes !== null && this.bytes > this.maxBytes) {
      return cb(new PutLimitError());
    }
    this.push(chunk);
    cb();
  }
}

// Upload invites (admin), and the uploader's own delete link.
function registerInviteAndDeleteRoutes(app, ctx) {
  const {
    db, store, invites, pugVars, errorPage, deletePage, requireAdminAuth,
    withSidLock, isAuthRateLimited, recordAuthFailure, sendRateLimited, sha256Hex,
  } = ctx;

  // Upload invite links management
  app.get(`${ config.baseUrl }invites`, (req, res, next) => {
    const auth = requireAdminAuth(req, res, { allowUploadPassFallback: true });
    if (auth === null) return next();
    if (!auth) return;
    const list = invites.list().map(inv => ({
      ...inv,
      url: `${ config.uploadAppPath }?invite=${ inv.token }`,
    }));
    res.json(list);
  });

  app.post(`${ config.baseUrl }invites`, async (req, res, next) => {
    const auth = requireAdminAuth(req, res, { allowUploadPassFallback: true });
    if (auth === null) return next();
    if (!auth) return;
    try {
      const body = req.body && typeof req.body === 'object' ? req.body : {};
      if (body.retention && !Object.prototype.hasOwnProperty.call(config.retentions, body.retention)) {
        return res.status(400).json({ message: 'Invalid retention value.' });
      }
      const entry = await invites.create(body);
      res.status(201).json({
        ...entry,
        url: `${ config.uploadAppPath }?invite=${ entry.token }`,
      });
    } catch (e) {
      events.requestFailed(req, e, 'create_invite');
      res.status(500).json({ message: 'Failed to create invite.' });
    }
  });

  app.delete(`${ config.baseUrl }invites/:token`, async (req, res, next) => {
    const auth = requireAdminAuth(req, res, { allowUploadPassFallback: true });
    if (auth === null) return next();
    if (!auth) return;
    try {
      const removed = await invites.revoke(req.params.token);
      if (!removed) return res.status(404).end();
      res.status(204).end();
    } catch (e) {
      events.requestFailed(req, e, 'revoke_invite');
      res.status(500).end();
    }
  });

  // Uploader self-delete endpoints (never delete on GET so link-preview bots cannot destroy buckets)
  function verifyBucketDeleteToken(sid, token) {
    if (!utils.isSafeBucketFid(sid) || typeof token !== 'string' || !token) return null;
    const bucket = db.get(sid);
    if (!bucket || !bucket.length) return null;
    const storedHash = bucket.find(f => f.metadata && f.metadata.deleteTokenHash)?.metadata.deleteTokenHash;
    if (!storedHash) return false;
    return safeEqualUtf8(sha256Hex(token), storedHash);
  }

  app.get(`${ config.baseUrl }delete/:sid/:token`, (req, res) => {
    const { sid, token } = req.params;
    if (isAuthRateLimited(req, 'delete')) return sendRateLimited(res);
    const verified = verifyBucketDeleteToken(sid, token);
    if (verified !== true) {
      if (verified === false) recordAuthFailure(req, 'delete', 'wrong_delete_token');
      return res.status(404).send(errorPage({
        ...pugVars,
        error: 'Download bucket not found.',
        lang: req.translations,
        uploadAppPath: config.uploadAppPath || config.baseUrl,
      }));
    }
    const bucket = db.get(sid);
    const actionUrl = `${ config.baseUrl }delete/${ encodeURIComponent(sid) }/${ encodeURIComponent(token) }`;
    const fileNames = bucket.map(f => f.metadata.name || f.key);
    res.set('Cache-Control', 'private, max-age=0, no-cache, no-store, must-revalidate');
    res.set('Content-Security-Policy', "default-src 'none'; style-src 'self'; font-src 'self'; img-src 'self' data:; script-src 'self'; form-action 'self'");
    res.status(200).type('html').send(deletePage({
      ...pugVars,
      deleted: false,
      sid,
      fileNames,
      actionUrl,
      uploadAppPath: config.uploadAppPath || config.baseUrl,
    }));
  });

  async function handleSelfDelete(req, res) {
    const { sid, token } = req.params;
    if (isAuthRateLimited(req, 'delete')) return sendRateLimited(res);
    const verified = verifyBucketDeleteToken(sid, token);
    if (verified !== true) {
      if (verified === false) recordAuthFailure(req, 'delete', 'wrong_delete_token');
      if (req.method === 'DELETE' || req.accepts(['html', 'json']) === 'json') {
        return res.status(404).json({ message: 'Not found' });
      }
      return res.status(404).send(errorPage({
        ...pugVars,
        error: 'Download bucket not found.',
        lang: req.translations,
        uploadAppPath: config.uploadAppPath || config.baseUrl,
      }));
    }
    try {
      const removed = await withSidLock(sid, () => db.removeBucket(sid));
      if (removed) events.deleted(req, 'uploader', sid, removed);
    } catch (e) {
      events.requestFailed(req, e, 'self_delete');
      return res.status(500).end();
    }
    if (req.method === 'DELETE' || req.accepts(['html', 'json']) === 'json') {
      return res.status(200).json({ deleted: true, sid });
    }
    res.set('Content-Security-Policy', "default-src 'none'; style-src 'self'; font-src 'self'; img-src 'self' data:; script-src 'self'");
    return res.status(200).type('html').send(deletePage({
      ...pugVars,
      deleted: true,
      sid,
      fileNames: [],
      actionUrl: '',
      uploadAppPath: config.uploadAppPath || config.baseUrl,
    }));
  }

  app.post(`${ config.baseUrl }delete/:sid/:token`, handleSelfDelete);
  app.delete(`${ config.baseUrl }delete/:sid/:token`, handleSelfDelete);
}

// Admin removal of a bucket or of one file in it.
function registerAdminDeleteRoutes(app, ctx) {
  const { db, requireAdminAuth, withSidLock } = ctx;

  app.delete(`${ config.baseUrl }admin/:sid`, async (req, res, next) => {
    const auth = requireAdminAuth(req, res);
    if (auth === null) return next();
    if (!auth) return;

    const { sid } = req.params;
    if (!utils.isSafeBucketFid(sid)) return res.status(400).end('Invalid bucket id');
    try {
      const removed = await withSidLock(sid, () => db.removeBucket(sid));
      if (!removed) return res.status(404).end();
      events.deleted(req, 'admin', sid, removed);
      res.status(204).end();
    } catch (e) {
      events.requestFailed(req, e, 'admin_delete');
      res.status(500).end();
    }
  });

  app.delete(`${ config.baseUrl }admin/:sid/:key`, async (req, res, next) => {
    const auth = requireAdminAuth(req, res);
    if (auth === null) return next();
    if (!auth) return;

    const { sid, key } = req.params;
    if (!utils.isSafeTusUploadId(`${ sid }++${ key }`)) return res.status(400).end('Invalid upload id');
    try {
      const removed = await withSidLock(sid, async () => {
        const bucket = db.get(sid);
        if (!bucket || !bucket.some(item => item.key === key)) return false;
        await db.remove(sid, key);
        return true;
      });
      if (!removed) return res.status(404).end();
      events.deleted(req, 'admin', sid, 1);
      res.status(204).end();
    } catch (e) {
      events.requestFailed(req, e, 'admin_delete');
      res.status(500).end();
    }
  });
}

// Single-request uploads with HTTP PUT (curl -T).
function registerPutUpload(app, ctx) {
  const {
    db, store, invites, resolveUploadAuth, withSidLock, isAuthRateLimited, recordAuthFailure, sendRateLimited,
    sha256Hex, minPositive, NON_NEG_INT_RE,
  } = ctx;

  // Direct HTTP PUT upload API (e.g. `curl -T file.txt https://host/file.txt` or `/files/file.txt`)
  async function handleDirectPutUpload(req, res) {
    const filename = req.params.filename;
    if (!utils.isSafeBasename(filename)) {
      return res.status(400).end('Invalid file name');
    }

    const rawSid = req.get('x-sid');
    const sid = rawSid ? String(rawSid) : randomBytes(6).toString('hex');
    if (!utils.isSafeBasename(sid)) {
      return res.status(400).end('Invalid bucket id');
    }

    const auth = resolveUploadAuth(req, res, { bfTimeout: 500, sid: null, allowQueryInvite: true });
    if (!auth.ok) return;

    const retention = req.get('x-retention')
      || (auth.invite && auth.invite.retention)
      || String(config.defaultRetention);
    if (!Object.prototype.hasOwnProperty.call(config.retentions, retention)) {
      return res.status(400).json({ message: `Invalid retention value ${ retention }.` });
    }
    if (auth.invite && auth.invite.retention && retention !== auth.invite.retention) {
      return res.status(400).json({ message: 'Retention does not match invite.' });
    }

    const rawBucketPassword = req.get('x-bucket-password') || req.get('x-download-pass') || '';
    if (config.requireBucketPassword && !rawBucketPassword) {
      return res.status(400).json({ message: 'A bucket password is required.' });
    }
    if (!utils.isRandomSid(sid)) {
      if (!utils.isValidLinkName(sid)) {
        return res.status(400).json({ message: 'Invalid link name.' });
      }
      if (!rawBucketPassword) {
        return res.status(400).json({ message: 'A link name needs a password.' });
      }
      if (!utils.isLinkNameRetention(retention)) {
        return res.status(400).json({ message: 'A link name is kept for one day at most.' });
      }
    }

    const effectiveMaxFileSize = minPositive(config.maxFileSize, auth.invite && auth.invite.maxFileSize);
    const effectiveMaxBucketSize = minPositive(config.maxBucketSize, auth.invite && auth.invite.maxBucketSize);

    const rawContentLength = req.get('content-length');
    let declaredLength = null;
    if (rawContentLength !== undefined) {
      if (!NON_NEG_INT_RE.test(rawContentLength) || !Number.isSafeInteger(Number(rawContentLength))) {
        return res.status(400).end('Invalid Content-Length header');
      }
      declaredLength = Number(rawContentLength);
      if (effectiveMaxFileSize && declaredLength > effectiveMaxFileSize) {
        return res.status(413).json({ message: `File exceeds maximum upload size ${ effectiveMaxFileSize }.` });
      }
    }

    const key = randomUUID();
    const fid = `${ sid }++${ key }`;
    let createdDeleteToken = null;
    let meta;
    let streamMaxBytes = effectiveMaxFileSize;

    try {
      const prep = await withSidLock(sid, async () => {
        if (db.isLocked(sid)) {
          return { status: 400, text: 'Bucket locked' };
        }

        const currentBucketSize = db.bucketSize(sid);
        if (effectiveMaxBucketSize !== null) {
          if (declaredLength !== null && currentBucketSize + declaredLength > effectiveMaxBucketSize) {
            return { status: 413, json: { message: `Bucket exceeds maximum upload size ${ effectiveMaxBucketSize }.` } };
          }
          const remainingBucket = Math.max(0, effectiveMaxBucketSize - currentBucketSize);
          streamMaxBytes = minPositive(streamMaxBytes, remainingBucket);
          if (remainingBucket === 0 && (declaredLength === null || declaredLength > 0)) {
            return { status: 413, json: { message: `Bucket exceeds maximum upload size ${ effectiveMaxBucketSize }.` } };
          }
        }

        if (auth.inviteToken && !invites.canUseForSid(auth.inviteToken, sid)) {
          events.authFailed(req, 'upload', 'invite_used_up');
          return { status: 403, text: 'Forbidden' };
        }

        const existingItems = db.get(sid) || [];
        const [existingPwd] = existingItems.filter(item => item.metadata.password);
        let hashedPassword;
        if (!utils.isRandomSid(sid)) {
          if (existingPwd) {
            if (isAuthRateLimited(req, 'download', 'link_name')) return { rateLimited: true };
            if (!await verifyPassword(existingPwd.metadata.password, rawBucketPassword)) {
              recordAuthFailure(req, 'download', 'wrong_password', 'link_name');
              return { status: 400, delay: 500, json: { message: 'Link name already in use.' } };
            }
            hashedPassword = existingPwd.metadata.password;
          } else {
            hashedPassword = await hashPassword(rawBucketPassword);
          }
        } else if (rawBucketPassword.length > 0) {
          if (existingPwd && await verifyPassword(existingPwd.metadata.password, rawBucketPassword)) {
            hashedPassword = existingPwd.metadata.password;
          } else {
            hashedPassword = await hashPassword(rawBucketPassword);
          }
        }

        let deleteTokenHash = existingItems.find(item => item.metadata && item.metadata.deleteTokenHash)?.metadata.deleteTokenHash;
        if (!deleteTokenHash && existingItems.length === 0) {
          createdDeleteToken = randomBytes(24).toString('base64url');
          deleteTokenHash = sha256Hex(createdDeleteToken);
        }

        meta = {
          name: filename,
          sid,
          retention,
          key,
          createdAt: Date.now().toString(),
          uploadLength: String(declaredLength !== null ? declaredLength : 0),
          comment: req.get('x-comment') ? String(req.get('x-comment')).slice(0, 1000) : '',
          type: req.get('content-type') ? String(req.get('content-type')).split(';')[0].trim() : 'application/octet-stream',
        };
        if (hashedPassword) meta.password = hashedPassword;
        if (deleteTokenHash) meta.deleteTokenHash = deleteTokenHash;

        await store.create(fid, {
          uploadLength: declaredLength !== null ? declaredLength : 0,
          metadata: meta,
        });
        db.add(sid, key, { isPartial: true, metadata: meta });
        return { ok: true };
      });

      if (prep.rateLimited) return sendRateLimited(res);
      if (!prep.ok) {
        const respond = () => prep.json
          ? res.status(prep.status).json(prep.json)
          : res.status(prep.status).end(prep.text);
        if (prep.delay) {
          setTimeout(respond, prep.delay);
          return;
        }
        return respond();
      }
    } catch (e) {
      if (e instanceof PasswordBusyError || e.code === 'E_PASSWORD_BUSY') {
        events.rateLimited(req, 'link_name', 'password_check_busy');
        res.set('Retry-After', '5');
        return res.status(429).send('Too Many Requests');
      }
      events.uploadFailed(req, 'put', events.fileFields(fid), { err: e });
      return res.status(500).end();
    }

    const started = Date.now();
    events.uploadStarted(req, 'put', meta, declaredLength);
    let aborted = false;
    const limiter = new PutByteLimit(streamMaxBytes);
    const ws = fs.createWriteStream(store.getFilename(fid));
    const onClose = () => {
      if (!req.readableEnded) {
        aborted = true;
        limiter.destroy(new Error('Request aborted'));
      }
    };
    req.on('close', onClose);
    req.pipe(limiter);

    try {
      await pipeline(limiter, ws);
      req.off('close', onClose);
      if (aborted) throw new Error('Request aborted');

      const writtenBytes = limiter.bytes;
      meta.uploadLength = String(writtenBytes);
      const finalized = {
        size: writtenBytes,
        offset: writtenBytes,
        uploadLength: writtenBytes,
        metadata: meta,
      };
      await store.update(fid, finalized);
      db.add(sid, key, finalized);
      eventBus.emit('fileUploaded', finalized);

      const lockHeader = (req.get('x-lock') || '').toLowerCase();
      const shouldLock = lockHeader !== 'false' && lockHeader !== 'no' && lockHeader !== '0';
      if (shouldLock) {
        await withSidLock(sid, () => db.lock(sid));
        if (auth.inviteToken) {
          await invites.consume(auth.inviteToken, sid);
        }
      }

      events.uploadCompleted(req, 'put', meta, writtenBytes);

      const host = req.get('host');
      const origin = host ? `${ req.protocol }://${ host }` : '';
      const shareUrl = `${ origin }${ config.baseUrl }${ sid }`;
      const fileUrl = `${ origin }${ config.baseUrl }files/${ sid }++${ key }`;
      const deleteUrl = createdDeleteToken
        ? `${ origin }${ config.baseUrl }delete/${ sid }/${ createdDeleteToken }`
        : null;

      res.set('X-Sid', sid);
      if (createdDeleteToken) {
        res.set('X-Delete-Token', createdDeleteToken);
        res.set('X-Delete-Url', deleteUrl);
      }

      if (req.get('accept') && req.get('accept').includes('application/json')) {
        return res.status(201).json({
          sid,
          key,
          name: filename,
          size: writtenBytes,
          url: shareUrl,
          fileUrl,
          deleteUrl,
          deleteToken: createdDeleteToken,
        });
      }
      return res.status(201).type('text/plain').send(`${ shareUrl }\n`);
    } catch (e) {
      req.off('close', onClose);
      const tooLarge = e instanceof PutLimitError || e.code === 'E_UPLOAD_LIMIT';
      const ms = Date.now() - started;
      if (aborted) events.uploadAborted(req, 'put', events.fileFields(fid), limiter.bytes, ms);
      else events.uploadFailed(req, 'put', events.fileFields(fid), { bytes: limiter.bytes, ms, ...(tooLarge ? { reason: 'too_large' } : { err: e }) });
      await db.remove(sid, key).catch(err => events.failed('upload.cleanup', err, fid));
      if (auth.inviteToken && !db.get(sid)) {
        invites.releaseSid(auth.inviteToken, sid);
      }
      if (tooLarge) {
        if (!res.headersSent) {
          return res.status(413).json({ message: 'Upload exceeds maximum allowed size.' });
        }
      }
      if (!res.headersSent) return res.status(aborted ? 499 : 500).end();
      return res.end();
    }
  }

  app.put(`${ config.uploadAppPath }files/:filename`, handleDirectPutUpload);
  app.put(`${ config.uploadAppPath }:filename`, handleDirectPutUpload);
}

module.exports = { registerInviteAndDeleteRoutes, registerAdminDeleteRoutes, registerPutUpload };
