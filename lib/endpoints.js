const pug = require('pug');
const express = require('express');
const morgan = require('morgan');
const compression = require('compression');
const path = require('path');
const fs = require("fs");
const assert = require('assert');
const { createHash, randomBytes, randomUUID } = require('node:crypto');
const { Transform } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const methodOverride = require('method-override');
const tar = require('tar-stream');
const config = require('../config');
const eventBus = require('./eventBus');
const tusboy = require('./tusboy');
const Store = require('./store');
const Invites = require('./invites');
const tusMeta = require('./tusboy/tus-metadata');
const utils = require('./utils');
const debug = require('debug')('psitransfer:main');
const { hashPassword, verifyPassword, safeEqualUtf8, PasswordBusyError } = require('./passwordHash');
const assetVersion = require('./assetVersion');
const { looksCompressed, mostlyCompressed } = require('./compressible');
const { wakeStorage } = require('./wakeStorage');

function toAsciiFallbackFilename(name, fallback = 'file') {
  const safe = utils.toSafeBasename(name, fallback);
  const normalized = safe.normalize('NFKD').replace(/[\u0300-\u036f]/g, '');
  const ascii = normalized.replace(/[^\x20-\x7E]+/g, '').trim();
  const cleaned = ascii.replace(/["\\]/g, '_');
  if (cleaned) return cleaned;
  const fallbackSafe = utils.toSafeBasename(fallback, 'file');
  return fallbackSafe.replace(/[^\x20-\x7E]+/g, '').trim() || 'file';
}

function contentDispositionUtf8Filename(name, fallback = 'file') {
  const safe = utils.toSafeBasename(name, fallback);
  const asciiFallback = toAsciiFallbackFilename(safe, fallback);
  const encoded = encodeURIComponent(safe)
    .replace(/['()]/g, c => `%${ c.charCodeAt(0).toString(16).toUpperCase() }`)
    .replace(/\*/g, '%2A');
  return `attachment; filename="${ asciiFallback }"; filename*=UTF-8''${ encoded }`;
}

function md5Hex(input) {
  return createHash('md5').update(input).digest('hex');
}

function sha256Hex(input) {
  return createHash('sha256').update(input).digest('hex');
}

/** Decoded path segment under the /files mount (must match req.params used by tusboy). */
function decodedUploadPathSegment(req) {
  const raw = req.path.startsWith('/') ? req.path.slice(1) : req.path;
  try {
    return decodeURIComponent(raw);
  } catch {
    return null;
  }
}

// wizard: versioned asset URLs, see lib/assetVersion.js
const assetV = assetVersion.hashDirs([
  path.join(__dirname, '../public/app'),
  path.join(__dirname, '../public/assets'),
]);

// read and compression chunk size for zip and tar.gz downloads
const ARCHIVE_CHUNK = 1 << 20;

// Allowed user-supplied Tus Upload-Metadata keys (blocks injecting buckedLocked, lastDownload, etc.)
const ALLOWED_UPLOAD_META_KEYS = ['name', 'sid', 'retention', 'password', 'comment', 'type'];
const NON_NEG_INT_RE = /^(0|[1-9][0-9]*)$/;
const SAFE_IMAGE_MIME_TYPES = new Set([
  'image/svg+xml',
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
  'image/avif',
  'image/bmp',
  'image/x-icon',
]);

function minPositive(a, b) {
  const vals = [a, b].map(Number).filter(v => Number.isFinite(v) && v > 0);
  return vals.length ? Math.min(...vals) : null;
}

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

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

// Per-IP failed-password rate limiter (counts failed guesses only, never missing-password prompts)
const AUTH_RL_WINDOW_MS = 60 * 1000;
const AUTH_RL_MAX_FAILURES = 10;
const authFailures = new Map();
setInterval(() => {
  const now = Date.now();
  for (const [k, v] of authFailures) {
    if (v.resetAt <= now) authFailures.delete(k);
  }
}, AUTH_RL_WINDOW_MS).unref();

function authRateKey(req, scope) {
  return `${ scope }:${ req.ip || 'unknown' }`;
}

function isAuthRateLimited(req, scope) {
  const key = authRateKey(req, scope);
  const entry = authFailures.get(key);
  if (!entry) return false;
  if (entry.resetAt <= Date.now()) {
    authFailures.delete(key);
    return false;
  }
  return entry.count >= AUTH_RL_MAX_FAILURES;
}

function recordAuthFailure(req, scope) {
  const key = authRateKey(req, scope);
  const now = Date.now();
  const entry = authFailures.get(key);
  if (!entry || entry.resetAt <= now) {
    authFailures.set(key, { count: 1, resetAt: now + AUTH_RL_WINDOW_MS });
  } else {
    entry.count += 1;
  }
}

function sendRateLimited(res) {
  res.set('Retry-After', String(Math.ceil(AUTH_RL_WINDOW_MS / 1000)));
  return res.status(429).send('Too Many Requests');
}

// Per-bucket async serialization queue to prevent concurrent POST/lock TOCTOU races
const sidLocks = new Map();
async function withSidLock(sid, fn) {
  const prev = sidLocks.get(sid) || Promise.resolve();
  let release;
  const current = new Promise(resolve => { release = resolve; });
  const tail = prev.then(() => current, () => current);
  sidLocks.set(sid, tail);
  await prev.catch(() => {});
  try {
    return await fn();
  } finally {
    release();
    if (sidLocks.get(sid) === tail) sidLocks.delete(sid);
  }
}

const pugVars = {
  baseUrl: config.baseUrl,
  appUrl: `app/~${ assetV }`,
  assetsUrl: `assets/~${ assetV }`,
};

// wizard: the pages carry the JSON their app would fetch first (PSITRANSFER_PRELOAD), so the
// first render needs no further round trip. Escaped for use inside a <script> element.
function inlineJson(data) {
  return JSON.stringify(data)
    .replace(/</g, '\\u003c')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

// wizard: the same assets the page links, as a Link header. Cloudflare turns it into a
// 103 Early Hints response (when enabled for the zone), so the browser fetches them while
// the page itself is still on its way through the tunnel.
function preloadLinks(entry) {
  const assets = `${ config.baseUrl }${ pugVars.assetsUrl }`;
  const scripts = `${ config.baseUrl }${ pugVars.appUrl }`;
  return [
    `<${ assets }/98/98.css>; rel=preload; as=style`,
    `<${ assets }/styles.css>; rel=preload; as=style`,
    `<${ assets }/98/ms_sans_serif.woff2>; rel=preload; as=font; type="font/woff2"; crossorigin`,
    `<${ assets }/98/ms_sans_serif_bold.woff2>; rel=preload; as=font; type="font/woff2"; crossorigin`,
    `<${ assets }/wizard.js>; rel=preload; as=script`,
    `<${ scripts }/common.js>; rel=preload; as=script`,
    `<${ scripts }/${ entry }.js>; rel=preload; as=script`,
  ].join(', ');
}

const errorPage = pug.compileFile(path.join(__dirname, '../public/pug/error.pug'), { pretty: true });
const adminPage = pug.compileFile(path.join(__dirname, '../public/pug/admin.pug'), { pretty: true });
const uploadPage = pug.compileFile(path.join(__dirname, '../public/pug/upload.pug'), { pretty: true });
const downloadPage = pug.compileFile(path.join(__dirname, '../public/pug/download.pug'), { pretty: true });

const store = new Store(config.uploadDir);
const invites = new Invites(config.uploadDir);
const Db = require('./db');
const { createGzip } = require("zlib");
const httpErrors = require("http-errors");
const db = new Db(config.uploadDir, store);
db.init();
const app = express();

app.disable('x-powered-by');
app.use(compression());
const jsonBodyParser = express.json();
app.use((req, res, next) => {
  // Never consume raw binary/JSON request bodies on direct PUT file uploads
  if (req.method === 'PUT') return next();
  return jsonBodyParser(req, res, next);
});

if (config.accessLog) {
  app.use(morgan(config.accessLog));
}

if (config.trustProxy) {
  app.set('trust proxy', config.trustProxy);
}

if (config.forceHttps) {
  if (!config.trustProxy) app.enable('trust proxy');
  app.use(function(req, res, next) {
    if (req.secure) return next();
    const safeUrl = '/' + req.url.replace(/^\/+/, '');
    if (config.forceHttps === true || config.forceHttps === 'true') {
      const host = (req.headers.host || '').replace(/[\r\n\s/\\@]+/g, '');
      if (!host) return res.status(400).end('Invalid Host header');
      return res.redirect('https://' + host + safeUrl);
    }
    res.redirect(String(config.forceHttps).replace(/\/+$/, '') + safeUrl);
  });
}

// Static files
// wizard: versioned URLs, answered from memory with bodies compressed once at startup
const staticReady = ['app', 'assets'].map(mount => {
  const dir = path.join(__dirname, '../public', mount);
  const inMemory = assetVersion.inMemory(dir);
  app.use(config.baseUrl + mount, assetVersion.versioned(assetV), inMemory, express.static(dir, { setHeaders: assetVersion.setCacheHeaders }));
  return inMemory.ready;
});
// resolves when the compressed bodies are ready (for tests)
app.staticReady = Promise.all(staticReady);

// Resolve language
app.use((req, res, next) => {
  const lang = req.acceptsLanguages(...Object.keys(config.languages)) || config.defaultLanguage;
  req.translations = config.languages[lang];
  next();
});

// robots.txt
app.get(`${ config.baseUrl }robots.txt`, (req, res) => {
  res.sendFile(path.join(__dirname, '../public/robots.txt'));
});

// Init plugins
config.plugins.forEach(pluginName => {
  require('../plugins/' + pluginName)(eventBus, app, config, db);
});

// Upload App
app.get(config.uploadAppPath, (req, res) => {
  // wizard: the page carries the translations and either the config or, when uploads need
  // a password, just that fact (the config stays behind the password)
  eventBus.emit('getLang', req.translations);
  const preload = { lang: req.translations };
  const queryInvite = typeof req.query.invite === 'string' && req.query.invite
    ? invites.get(req.query.invite)
    : null;
  if (config.uploadPass && !queryInvite) {
    preload.uploadPassRequired = true;
  } else {
    preload.config = getFrontendConfig(queryInvite);
    if (queryInvite) {
      preload.inviteValid = true;
      res.set('Cache-Control', 'private, max-age=0, no-cache, no-store, must-revalidate');
    }
    wakeStorage(config.uploadDir);
  }

  res.set('Link', preloadLinks('upload'));
  res.send(uploadPage({
    ...pugVars,
    baseUrl: config.baseUrl,
    uploadAppPath: config.uploadAppPath,
    lang: req.translations,
    preload: inlineJson(preload),
  }));
});

// Return translations
app.get(`${ config.baseUrl }lang.json`, (req, res) => {
  eventBus.emit('getLang', req.translations);
  res.json(req.translations);
});

function getFrontendConfig(invite = null) {
  let retentions = config.retentions;
  let defaultRetention = config.defaultRetention;
  if (invite && invite.retention && Object.prototype.hasOwnProperty.call(config.retentions, invite.retention)) {
    retentions = { [invite.retention]: config.retentions[invite.retention] };
    defaultRetention = invite.retention;
  }

  const frontendConfig = {
    retentions,
    defaultRetention,
    mailTemplate: config.mailTemplate,
    requireBucketPassword: config.requireBucketPassword,
    maxFileSize: minPositive(config.maxFileSize, invite && invite.maxFileSize),
    maxBucketSize: minPositive(config.maxBucketSize, invite && invite.maxBucketSize),
    disableQrCode: config.disableQrCode,
  };

  eventBus.emit('getFrontendConfig', frontendConfig);

  return frontendConfig;
}

function requireAdminAuth(req, res, { allowUploadPassFallback = false } = {}) {
  const expected = config.adminPass || (allowUploadPassFallback ? config.uploadPass : false);
  if (!expected) return null;

  const bfTimeout = 500;
  // nothing guessed yet, so no brute-force delay
  if (!req.get('x-passwd')) {
    res.status(401).send('Unauthorized');
    return false;
  }
  if (isAuthRateLimited(req, 'admin')) {
    sendRateLimited(res);
    return false;
  }
  if (!safeEqualUtf8(req.get('x-passwd'), expected)) {
    recordAuthFailure(req, 'admin');
    setTimeout(() => res.status(403).send('Forbidden'), bfTimeout);
    return false;
  }
  return true;
}

function resolveUploadAuth(req, res, { bfTimeout = 500, missingTimeout = bfTimeout, sid = null, allowQueryInvite = false } = {}) {
  const passwd = req.get('x-passwd');
  const rawInvite = req.get('x-invite-token')
    || (allowQueryInvite && typeof req.query.invite === 'string' ? req.query.invite : '');

  if (config.uploadPass && passwd) {
    if (isAuthRateLimited(req, 'upload')) {
      sendRateLimited(res);
      return { ok: false };
    }
    if (!safeEqualUtf8(passwd, config.uploadPass)) {
      recordAuthFailure(req, 'upload');
      setTimeout(() => res.status(403).send('Forbidden'), bfTimeout);
      return { ok: false };
    }
    return { ok: true, invite: null, inviteToken: null };
  }

  if (rawInvite) {
    if (isAuthRateLimited(req, 'upload')) {
      sendRateLimited(res);
      return { ok: false };
    }
    const invite = sid ? invites.canUseForSid(rawInvite, sid) : invites.get(rawInvite);
    if (!invite) {
      recordAuthFailure(req, 'upload');
      setTimeout(() => res.status(403).send('Forbidden'), bfTimeout);
      return { ok: false };
    }
    return { ok: true, invite, inviteToken: rawInvite };
  }

  if (config.uploadPass) {
    if (missingTimeout > 0) {
      setTimeout(() => res.status(401).send('Unauthorized'), missingTimeout);
    } else {
      res.status(401).send('Unauthorized');
    }
    return { ok: false };
  }

  return { ok: true, invite: null, inviteToken: null };
}

// Config
app.get(`${ config.baseUrl }config.json`, (req, res) => {
  const auth = resolveUploadAuth(req, res, { bfTimeout: 200, missingTimeout: 0, allowQueryInvite: true });
  if (!auth.ok) return;

  if (auth.invite) {
    res.set('Cache-Control', 'private, max-age=0, no-cache, no-store, must-revalidate');
  }
  // wizard: someone is about to upload, start the disk (see wakeStorage.js)
  wakeStorage(config.uploadDir);
  res.json(getFrontendConfig(auth.invite));
});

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
    console.error(e);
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
    console.error(e);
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
    if (verified === false) recordAuthFailure(req, 'delete');
    return res.status(404).send(errorPage({
      ...pugVars,
      error: 'Download bucket not found.',
      lang: req.translations,
      uploadAppPath: config.uploadAppPath || config.baseUrl,
    }));
  }
  const bucket = db.get(sid);
  const actionUrl = `${ config.baseUrl }delete/${ encodeURIComponent(sid) }/${ encodeURIComponent(token) }`;
  const fileNames = bucket.map(f => `<li>${ escapeHtml(f.metadata.name || f.key) }</li>`).join('');
  res.set('Cache-Control', 'private, max-age=0, no-cache, no-store, must-revalidate');
  res.set('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'");
  res.status(200).type('html').send(
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="robots" content="noindex,nofollow"><title>Delete upload</title>` +
    `<style>body{font-family:sans-serif;max-width:520px;margin:48px auto;padding:0 16px}button{background:#c9302c;color:#fff;border:0;padding:10px 18px;font-size:15px;cursor:pointer;border-radius:3px}</style>` +
    `</head><body><h2>Delete upload ${ escapeHtml(sid) }?</h2><ul>${ fileNames }</ul>` +
    `<form method="POST" action="${ actionUrl }"><button type="submit">Delete permanently</button></form></body></html>`
  );
});

async function handleSelfDelete(req, res) {
  const { sid, token } = req.params;
  if (isAuthRateLimited(req, 'delete')) return sendRateLimited(res);
  const verified = verifyBucketDeleteToken(sid, token);
  if (verified !== true) {
    if (verified === false) recordAuthFailure(req, 'delete');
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
    await withSidLock(sid, () => db.removeBucket(sid));
  } catch (e) {
    console.error(e);
    return res.status(500).end();
  }
  if (req.method === 'DELETE' || req.accepts(['html', 'json']) === 'json') {
    return res.status(200).json({ deleted: true, sid });
  }
  res.set('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'");
  return res.status(200).type('html').send(
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Deleted</title>` +
    `<style>body{font-family:sans-serif;max-width:520px;margin:48px auto;padding:0 16px}</style></head>` +
    `<body><h2>Upload deleted</h2><p>Bucket ${ escapeHtml(sid) } has been permanently removed.</p>` +
    `<p><a href="${ escapeHtml(config.uploadAppPath) }">New upload</a></p></body></html>`
  );
}

app.post(`${ config.baseUrl }delete/:sid/:token`, handleSelfDelete);
app.delete(`${ config.baseUrl }delete/:sid/:token`, handleSelfDelete);

app.get(`${ config.baseUrl }admin`, (req, res, next) => {
  if (!config.adminPass) return next();
  res.send(adminPage({ ...pugVars, lang: req.translations }));
});

app.get(`${ config.baseUrl }admin/data.json`, (req, res, next) => {
  const auth = requireAdminAuth(req, res);
  if (auth === null) return next();
  if (!auth) return;

  let result = JSON.parse(JSON.stringify(db.db));
  Object.values(result).forEach(bucket => {
    bucket.forEach(file => {
      if (file.metadata) delete file.metadata.deleteTokenHash;
      if (file.metadata && file.metadata.password) {
        file.metadata._password = true;
        delete file.metadata.password;
        delete file.metadata.key;
        delete file.key;
        delete file.url;
      }
    });
  });

  res.json(result);
});

app.delete(`${ config.baseUrl }admin/:sid`, async (req, res, next) => {
  const auth = requireAdminAuth(req, res);
  if (auth === null) return next();
  if (!auth) return;

  const { sid } = req.params;
  if (!utils.isSafeBucketFid(sid)) return res.status(400).end('Invalid bucket id');
  try {
    const removed = await withSidLock(sid, () => db.removeBucket(sid));
    if (!removed) return res.status(404).end();
    res.status(204).end();
  } catch (e) {
    console.error(e);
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
    res.status(204).end();
  } catch (e) {
    console.error(e);
    res.status(500).end();
  }
});


// wizard: what <sid>.json answers, also inlined into the download page of open buckets
function bucketList(sid) {
  const items = db.get(sid).map(item => {
    const metadata = { ...item.metadata };
    delete metadata.deleteTokenHash;
    if (metadata.password) {
      metadata._password = true;
      delete metadata.password;
    }
    return {
      ...item,
      metadata,
      url: `${ config.baseUrl }files/${ sid }++${ item.key }`
    };
  });
  const keyList = items.map(item => item.key).join();
  return {
    items,
    archiveToken: sha256Hex(keyList).slice(0, 32),
    config: {
      maxPreviewSize: config.maxPreviewSize
    }
  };
}

// List files / Download App
app.get(`${ config.baseUrl }:sid`, async (req, res, next) => {
  if (req.path.endsWith('.json')) {
    const sid = req.params.sid.substr(0, req.params.sid.length - 5);
    const bucket = db.get(sid);
    if (!bucket) return res.status(404).end();

    // Passwords outside ASCII can't travel in a plain header, so the download page sends
    // those base64-encoded (UTF-8) in x-download-pass-b64. Stored passwords are unchanged.
    const downloadPasswordB64 = req.get('x-download-pass-b64');
    const downloadPassword = downloadPasswordB64
      ? Buffer.from(downloadPasswordB64, 'base64').toString('utf8')
      : req.get('x-download-pass');
    const items = bucket.slice();

    res.header('Cache-control', 'private, max-age=0, no-cache, no-store, must-revalidate');

    // Currently, every item in a bucket must have the same password
    const needsPassword = items.some(item => item.metadata.password);
    if (needsPassword) {
      if (!downloadPassword) return res.status(401).send('Unauthorized');
      if (isAuthRateLimited(req, 'download')) return sendRateLimited(res);
      const verifiedHashes = new Set();
      try {
        for (const item of items) {
          const storedHash = item.metadata.password;
          if (!storedHash || verifiedHashes.has(storedHash)) continue;
          if (!await verifyPassword(storedHash, downloadPassword)) {
            recordAuthFailure(req, 'download');
            setTimeout(() => res.status(401).send('Unauthorized'), 500);
            return;
          }
          verifiedHashes.add(storedHash);
        }
      } catch (e) {
        if (e instanceof PasswordBusyError || e.code === 'E_PASSWORD_BUSY') {
          res.set('Retry-After', '5');
          return res.status(429).send('Too Many Requests');
        }
        console.error(e);
        setTimeout(() => res.status(401).send('Unauthorized'), 500);
        return;
      }
    }

    if (!db.get(sid)) return res.status(404).end();
    res.json(bucketList(sid));
  } else {
    const bucket = db.get(req.params.sid);
    if (!bucket) {
      // wizard: a link name as it was heard or typed (capitals, hyphens, spaces) leads to
      // its bucket
      const canonical = utils.canonicalSid(req.params.sid);
      if (canonical !== req.params.sid && db.get(canonical)) {
        return res.redirect(config.baseUrl + canonical);
      }
      return next();
    }
    // wizard: the page carries the translations and the file list, or for a protected
    // bucket the fact that it needs a password; like <sid>.json it must not be stored
    // and a download is likely to follow, so the disk is started (see wakeStorage.js)
    wakeStorage(config.uploadDir);
    eventBus.emit('getLang', req.translations);
    const preload = { lang: req.translations };
    if (bucket.some(item => item.metadata.password)) preload.needsPassword = true;
    else preload.bucket = bucketList(req.params.sid);

    res.set('Link', preloadLinks('download'));
    res.set('Cache-Control', 'private, max-age=0, no-cache, no-store, must-revalidate');
    res.send(downloadPage({
      ...pugVars,
      sid: req.params.sid,
      lang: req.translations,
      preload: inlineJson(preload),
    }));
  }
});


// Download files
app.get(`${ config.baseUrl }files/:fid`, async (req, res, next) => {
  // let tusboy handle HEAD requests with Tus Header
  if (req.method === 'HEAD' && req.get('Tus-Resumable')) return next();

  // Disable HTTP transport compression for file downloads.
  // Archives already handle their own compression (zip/gzip), and for single
  // files this preserves Content-Length and Range request support needed for
  // resumable downloads of large files.
  res.set('Cache-Control', 'no-transform');

  const sid = req.params.fid.split('++')[0];

  // Download all files
  if (req.params.fid.match(/^[a-z0-9+]+\.(tar\.gz|zip)$/)) {
    const format = req.params.fid.endsWith('.zip') ? 'zip' : 'tar.gz';
    const bucket = db.get(sid);

    if (!bucket) return res.status(404).send(errorPage({
        ...pugVars,
        error: 'Download bucket not found.',
        lang: req.translations,
        uploadAppPath: config.uploadAppPath || config.baseUrl,
      }));

    const keyList = bucket.map(f => f.key).join();
    const legacyMd5 = md5Hex(keyList);
    const newSha256 = sha256Hex(keyList).slice(0, 32);
    const expectedLegacy = `${ sid }++${ legacyMd5 }.${ format }`;
    const expectedNew = `${ sid }++${ newSha256 }.${ format }`;

    if (req.params.fid !== expectedLegacy && req.params.fid !== expectedNew) {
      res.status(404).send(errorPage({
        ...pugVars,
        error: 'Invalid link',
        uploadAppPath: config.uploadAppPath || config.baseUrl,
        lang: req.translations,
      }));
      return;
    }
    debug(`Download Bucket ${ sid }`);

    const isHead = req.method === 'HEAD';
    const files = bucket.slice();

    // atomically claim all one-time files; HEAD neither claims nor consumes
    const claimed = [];
    const release = () => claimed.splice(0).forEach(info => db.release(sid, info.key));
    for (const info of files.filter(info => info.metadata.retention === 'one-time')) {
      if (isHead ? db.isClaimed(sid, info.key) : !db.claim(sid, info.key)) {
        release();
        return res.status(404).send(errorPage({
          ...pugVars,
          error: 'File not found',
          lang: req.translations,
          uploadAppPath: config.uploadAppPath || config.baseUrl,
        }));
      }
      if (!isHead) claimed.push(info);
    }

    let fileSizes;
    try {
      fileSizes = await Promise.all(files.map(async info => {
        const st = await fs.promises.stat(store.getFilename(info.metadata.sid + '++' + info.key));
        return st.size;
      }));
    } catch (err) {
      console.error(err);
      release();
      return res.status(500).end();
    }

    const filename = `${ sid }.${ format }`;
    res.header('Content-Disposition', `attachment; filename="${ filename }"`);
    let archiveFailed = false;

    // release the claims on aborted downloads
    res.on('close', () => {
      if (!res.writableFinished) release();
    });

    // remove one-time files after download
    res.on('finish', async () => {
      if (isHead || archiveFailed || res.statusCode !== 200) return release();
      let removeFailed = false;
      try {
        await Promise.all(files.map(info => info.metadata.retention === 'one-time'
          ? db.remove(info.metadata.sid, info.metadata.key)
          : db.updateLastDownload(info.metadata.sid, info.metadata.key)
        ));

        eventBus.emit('archiveDownloaded', {
          sid,
          file: filename,
          metadata: files[0].metadata,
          bucket: files,
          url: req.protocol + '://' + req.get('host') + req.originalUrl,
        });
      }
      catch (e) {
        console.error(e);
        removeFailed = true;
      }
      // keep the claims if removal failed to prevent further downloads
      if (!removeFailed) release();
    });

    if (format === 'zip') {
      res.header('Content-Type', 'application/zip');
      const { ZipArchive } = await import('archiver');
      const archive = new ZipArchive();
      let aborted = false;
      let activeStream = null;
      let abortActive = null;

      archive.on('error', function(err) {
        console.error(err);
        if (abortActive) abortActive(err);
      });
      res.on('close', () => {
        if (res.writableFinished) return;
        aborted = true;
        if (activeStream) activeStream.destroy();
        try { archive.abort(); } catch {}
        if (abortActive) abortActive(new Error('Client disconnected'));
      });
      archive.pipe(res);

      const usedNames = new Map();
      const uniqueName = (rawName, fallback) => {
        const base = utils.toSafeBasename(rawName, fallback);
        const prev = usedNames.get(base) || 0;
        usedNames.set(base, prev + 1);
        if (prev === 0) return base;
        const ext = path.extname(base);
        const stem = ext ? base.slice(0, -ext.length) : base;
        return `${ stem } (${ prev + 1 })${ ext }`;
      };

      try {
        for (const info of files) {
          if (aborted) break;
          const file = store.getFilename(info.metadata.sid + '++' + info.key);
          const name = uniqueName(info.metadata.name, info.key);
          // wizard: deflating already-compressed data capped zip downloads at ~11MB/s on wizard
          // and saves nothing, so photos, videos and archives are stored as-is; so is any
          // large file whose bytes do not compress, whatever it is called
          const stored = utils.isCompressedName(name) || await looksCompressed(file, +info.size);
          if (aborted) break;
          await new Promise((resolve, reject) => {
            const stream = fs.createReadStream(file, { highWaterMark: ARCHIVE_CHUNK });
            activeStream = stream;
            abortActive = reject;
            stream.on('error', reject);
            stream.on('end', resolve);
            archive.append(stream, { name, store: stored });
          });
          activeStream = null;
          abortActive = null;
        }
        if (!aborted) await archive.finalize();
      } catch (err) {
        archiveFailed = true;
        activeStream = null;
        abortActive = null;
        release();
        if (!aborted) {
          console.error(err);
          archive.unpipe(res);
          try { archive.abort(); } catch {}
          if (!res.headersSent) res.status(500).end();
          else res.destroy();
        }
      }
    } else {
      res.header('Content-Type', 'application/x-gtar');
      const pack = tar.pack();
      let aborted = false;
      let activeStream = null;
      let gzip = null;
      let abortActive = null;

      pack.on('error', err => {
        console.error(err);
        if (abortActive) abortActive(err);
      });
      res.on('close', () => {
        if (res.writableFinished) return;
        aborted = true;
        if (activeStream) activeStream.destroy();
        pack.destroy();
        if (gzip) gzip.destroy();
        if (abortActive) abortActive(new Error('Client disconnected'));
      });

      try {
        // wizard: gzip cannot skip single entries, so a bucket that is mostly photos, videos or
        // archives is packed uncompressed (level 0, still a valid .tar.gz): deflating them
        // caps the download at ~10MB/s on wizard and saves nothing. 1MB chunks instead of
        // 16KB ones double streaming zlib's throughput.
        // Files are judged by extension first and the largest unknown ones by their bytes.
        const packed = await mostlyCompressed(files.map(f => ({
          name: f.metadata.name,
          file: store.getFilename(f.metadata.sid + '++' + f.key),
          size: +f.size || 0,
        })));
        if (aborted) return;
        // The rest is compressed at level 4: zlib on wizard packs text 4% larger than at the
        // default 6 and runs 1.65 times as fast (76 against 45MB/s), which is the quicker
        // download on any link above ~10MB/s and within 4% of level 6 below.
        const level = packed ? 0 : 4;
        gzip = createGzip({ level, chunkSize: ARCHIVE_CHUNK });
        gzip.on('error', err => {
          console.error(err);
          if (abortActive) abortActive(err);
        });
        pack.pipe(gzip).pipe(res);

        const usedNames = new Map();
        const uniqueName = (rawName, fallback) => {
          const base = utils.toSafeBasename(rawName, fallback);
          const prev = usedNames.get(base) || 0;
          usedNames.set(base, prev + 1);
          if (prev === 0) return base;
          const ext = path.extname(base);
          const stem = ext ? base.slice(0, -ext.length) : base;
          return `${ stem } (${ prev + 1 })${ ext }`;
        };

        for (let idx = 0; idx < files.length; idx++) {
          if (aborted) break;
          const info = files[idx];
          const filePath = store.getFilename(info.metadata.sid + '++' + info.key);
          const size = fileSizes[idx];
          if (aborted) break;
          await new Promise((resolve, reject) => {
            const readStream = fs.createReadStream(filePath, { highWaterMark: ARCHIVE_CHUNK });
            activeStream = readStream;
            abortActive = reject;
            const entry = pack.entry({ name: uniqueName(info.metadata.name, info.key), size });
            readStream.on('error', reject);
            entry.on('error', reject);
            entry.on('finish', resolve);
            readStream.pipe(entry);
          });
          activeStream = null;
          abortActive = null;
        }
        if (!aborted) pack.finalize();
      } catch (err) {
        archiveFailed = true;
        activeStream = null;
        abortActive = null;
        release();
        if (!aborted) {
          console.error(err);
          if (gzip) gzip.unpipe(res);
          pack.destroy();
          if (gzip) gzip.destroy();
          if (!res.headersSent) res.status(500).end();
          else res.destroy();
        }
      }
    }

    return;
  }

  // Download single file
  debug(`Download ${ req.params.fid }`);
  try {
    if (req.params.fid.includes('++') && !utils.isSafeTusUploadId(req.params.fid)) {
      return res.status(404).send(errorPage({
        ...pugVars,
        error: 'Invalid link',
        lang: req.translations,
        uploadAppPath: config.uploadAppPath || config.baseUrl,
      }));
    }
    const info = await store.info(req.params.fid); // throws on 404
    const contentDisposition = contentDispositionUtf8Filename(utils.toSafeBasename(info.metadata.name, info.key), info.key);
    const isHead = req.method === 'HEAD';
    const oneTime = info.metadata.retention === 'one-time';

    // atomically claim one-time files; HEAD neither claims nor consumes
    let claimed = false;
    if (oneTime) {
      claimed = !isHead && db.claim(info.metadata.sid, info.metadata.key);
      if (isHead ? db.isClaimed(info.metadata.sid, info.metadata.key) : !claimed) {
        return res.status(404).send(errorPage({
          ...pugVars,
          error: 'File not found',
          lang: req.translations,
          uploadAppPath: config.uploadAppPath || config.baseUrl,
        }));
      }
    }
    const release = () => {
      if (!claimed) return;
      claimed = false;
      db.release(info.metadata.sid, info.metadata.key);
    };

    res.set('Content-Disposition', contentDisposition);
    res.set('X-Content-Type-Options', 'nosniff');
    const rawMime = typeof info.metadata.type === 'string'
      ? info.metadata.type.split(';')[0].trim().toLowerCase()
      : '';
    if (SAFE_IMAGE_MIME_TYPES.has(rawMime)) {
      res.type(rawMime);
      res.set('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; sandbox");
    }
    res.sendFile(store.getFilename(req.params.fid), err => {
      if (!err) return;
      release();
      if (!res.headersSent) next(err);
    });

    // release the claim on aborted downloads
    res.on('close', () => {
      if (!res.writableFinished) release();
    });

    // remove one-time files after download
    res.on('finish', async () => {
      if (isHead || ![200, 206].includes(res.statusCode)) return release();
      let removeFailed = false;
      try {
        if (oneTime) {
          await db.remove(info.metadata.sid, info.metadata.key);
        } else {
          await db.updateLastDownload(info.metadata.sid, info.metadata.key);
        }

        eventBus.emit('fileDownloaded', {
          sid,
          file: info.metadata.name,
          metadata: info.metadata,
          url: req.protocol + '://' + req.get('host') + req.originalUrl,
        });
      }
      catch (e) {
        console.error(e);
        removeFailed = oneTime;
      }
      // keep the claim if removal failed to prevent further downloads
      if (!removeFailed) release();
    });
  }
  catch (e) {
    res.status(404).send(errorPage({
      ...pugVars,
      error: e.message,
      lang: req.translations,
      uploadAppPath: config.uploadAppPath || config.baseUrl,
    }));
  }
});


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
        return { status: 403, text: 'Forbidden' };
      }

      const existingItems = db.get(sid) || [];
      const [existingPwd] = existingItems.filter(item => item.metadata.password);
      let hashedPassword;
      if (!utils.isRandomSid(sid)) {
        if (existingPwd) {
          if (isAuthRateLimited(req, 'download')) return { rateLimited: true };
          if (!await verifyPassword(existingPwd.metadata.password, rawBucketPassword)) {
            recordAuthFailure(req, 'download');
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
      res.set('Retry-After', '5');
      return res.status(429).send('Too Many Requests');
    }
    console.error(e);
    return res.status(500).end();
  }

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
    await db.remove(sid, key).catch(err => console.error(err));
    if (auth.inviteToken && !db.get(sid)) {
      invites.releaseSid(auth.inviteToken, sid);
    }
    if (e instanceof PutLimitError || e.code === 'E_UPLOAD_LIMIT') {
      if (!res.headersSent) {
        return res.status(413).json({ message: 'Upload exceeds maximum allowed size.' });
      }
    }
    if (!aborted) console.error(e);
    if (!res.headersSent) return res.status(aborted ? 499 : 500).end();
    return res.end();
  }
}

app.put(`${ config.uploadAppPath }files/:filename`, handleDirectPutUpload);
app.put(`${ config.uploadAppPath }:filename`, handleDirectPutUpload);

// Upload file
app.use(`${ config.uploadAppPath }files`,
  // Resolve method override before security checks so this middleware and tusboy see the same method
  methodOverride('X-HTTP-Method-Override'),
  async function(req, res, next) {
    const fid = decodedUploadPathSegment(req);
    if (fid === null) {
      return res.status(400).end('Invalid path encoding');
    }

    const pathSid = fid ? (fid.includes('++') ? fid.split('++')[0] : fid) : null;
    const auth = resolveUploadAuth(req, res, { bfTimeout: 500, sid: req.method === 'POST' ? null : pathSid });
    if (!auth.ok) return;

    if (req.method === 'GET') return res.status(405).end();

    // Lock bucket by PATCH /files/:sid?lock=yes
    if (fid && !fid.includes('++') && req.method === 'PATCH' && req.query.lock) {
      if (!utils.isSafeBucketFid(fid)) {
        return res.status(400).end('Invalid bucket id');
      }
      await withSidLock(fid, () => db.lock(fid));
      if (auth.inviteToken) {
        await invites.consume(auth.inviteToken, fid);
      }
      return res.status(204).end('Bucket locked');
    }

    if (['POST', 'PATCH'].includes(req.method)) {
      if (fid && !fid.includes('++') && !utils.isSafeBucketFid(fid)) {
        return res.status(400).end('Invalid bucket id');
      }
      if (fid && !fid.includes('++') && db.isLocked(fid)) {
        return res.status(400).end('Bucket locked');
      }
      if (fid) {
        if (fid.includes('++') && !utils.isSafeTusUploadId(fid)) {
          return res.status(400).end('Invalid upload id');
        }
        if (fid.includes('++') && db.isLocked(fid.split('++')[0])) {
          return res.status(400).end('Bucket locked');
        }
        try {
          const info = await store.info(fid);
          if (!info.isPartial) {
            return res.status(400).end('Upload already completed');
          }
        } catch (e) {
          if (!(e instanceof httpErrors.NotFound)) {
            console.error(e);
            return next(e);
          }
        }
      }
    }

    if (req.method === 'POST') {
      // Tus upload creation only targets /files/ (never /files/:anything)
      if (req.path !== '/' && req.path !== '') {
        return res.status(404).end('Not found');
      }
      if (!req.get('Tus-Resumable')) {
        res.set('Tus-Version', '1.0.0');
        return res.status(412).end('Tus-Resumable header missing');
      }
      if (req.get('Upload-Defer-Length')) {
        return res.status(412).end('Store does not support creation-defer-length extension');
      }

      // validate meta-data and allowlist client-supplied keys
      // !! tusMeta.encode supports only strings !!
      const rawMeta = tusMeta.decode(req.get('Upload-Metadata'));
      const meta = {};
      for (const k of ALLOWED_UPLOAD_META_KEYS) {
        if (rawMeta[k] !== undefined) meta[k] = rawMeta[k];
      }

      try {
        assert(meta.name, 'tus meta prop missing: name');
        assert(meta.sid, 'tus meta prop missing: sid');
        if (!utils.isSafeBasename(meta.sid)) {
          return res.status(400).end('Invalid bucket id');
        }
        assert(meta.retention, 'tus meta prop missing: retention');
        assert(Object.keys(config.retentions).indexOf(meta.retention) >= 0,
          `invalid tus meta prop retention. Value ${ meta.retention } not in [${ Object.keys(config.retentions).join(',') }]`);
        if (auth.invite && auth.invite.retention && meta.retention !== auth.invite.retention) {
          return res.status(400).json({ message: 'Retention does not match invite.' });
        }

        // Prevent ZipSlip/tar path traversal by requiring a safe basename at upload time.
        // Policy (flat archive): no directories, no absolute paths, no traversal, no control chars.
        if (!utils.isSafeBasename(meta.name)) {
          return res.status(400).end('Invalid file name');
        }

        const uploadLength = req.get('Upload-Length');
        assert(uploadLength, 'missing Upload-Length header');
        if (!NON_NEG_INT_RE.test(uploadLength) || !Number.isSafeInteger(Number(uploadLength))) {
          return res.status(400).end('Invalid Upload-Length header');
        }
        const parsedUploadLength = Number(uploadLength);

        // wizard: a bucket id other than the random one is a link name. It can be guessed,
        // so the files need a password and are kept for a day at most, and a name in use is
        // only joined with its password (the files of one upload session arrive as separate
        // requests).
        if (!utils.isRandomSid(meta.sid)) {
          if (!utils.isValidLinkName(meta.sid)) {
            return res.status(400).json({ message: 'Invalid link name.' });
          }
          if (typeof meta.password !== 'string' || !meta.password.length) {
            return res.status(400).json({ message: 'A link name needs a password.' });
          }
          if (!utils.isLinkNameRetention(meta.retention)) {
            return res.status(400).json({ message: 'A link name is kept for one day at most.' });
          }
        }

        const effectiveMaxFileSize = minPositive(config.maxFileSize, auth.invite && auth.invite.maxFileSize);
        const effectiveMaxBucketSize = minPositive(config.maxBucketSize, auth.invite && auth.invite.maxBucketSize);

        const result = await withSidLock(meta.sid, async () => {
          // Restrict creating new files for locked buckets
          if (db.isLocked(meta.sid)) {
            return { status: 400, text: 'Bucket locked' };
          }

          // limit file and bucket size (serialized per sid) before binding single-use invite
          if (effectiveMaxFileSize && effectiveMaxFileSize < parsedUploadLength) {
            return { status: 413, json: { message: `File exceeds maximum upload size ${ effectiveMaxFileSize }.` } };
          }
          if (effectiveMaxBucketSize && db.bucketSize(meta.sid) + parsedUploadLength > effectiveMaxBucketSize) {
            return { status: 413, json: { message: `Bucket exceeds maximum upload size ${ effectiveMaxBucketSize }.` } };
          }

          // Bind single/multi-use invite token to this bucket sid
          if (auth.inviteToken && !invites.canUseForSid(auth.inviteToken, meta.sid)) {
            return { status: 403, text: 'Forbidden' };
          }

          const existingItems = db.get(meta.sid) || [];
          const [existing] = existingItems.filter(item => item.metadata.password);
          if (!utils.isRandomSid(meta.sid)) {
            if (existing) {
              if (isAuthRateLimited(req, 'download')) {
                return { rateLimited: true };
              }
              if (!await verifyPassword(existing.metadata.password, meta.password)) {
                recordAuthFailure(req, 'download');
                return { status: 400, delay: 500, json: { message: 'Link name already in use.' } };
              }
              meta.password = existing.metadata.password;
            } else {
              meta.password = await hashPassword(meta.password);
            }
          } else if (typeof meta.password === 'string' && meta.password.length > 0) {
            // Reuse verified hash when password matches so multi-file buckets unlock in one Argon2id check
            if (existing && await verifyPassword(existing.metadata.password, meta.password)) {
              meta.password = existing.metadata.password;
            } else {
              meta.password = await hashPassword(meta.password);
            }
          } else {
            delete meta.password;
          }

          meta.uploadLength = uploadLength;
          meta.key = randomUUID();
          meta.createdAt = Date.now().toString();

          // Self-delete token for bucket creator (reused across files in the same bucket)
          let createdDeleteToken = null;
          let deleteTokenHash = existingItems.find(item => item.metadata && item.metadata.deleteTokenHash)?.metadata.deleteTokenHash;
          if (!deleteTokenHash && existingItems.length === 0) {
            createdDeleteToken = randomBytes(24).toString('base64url');
            deleteTokenHash = sha256Hex(createdDeleteToken);
          }
          if (deleteTokenHash) meta.deleteTokenHash = deleteTokenHash;

          // store changed metadata for tusboy
          req.headers['upload-metadata'] = tusMeta.encode(meta);
          // for tusboy getKey()
          req.FID = meta.sid + '++' + meta.key;

          if (createdDeleteToken) {
            res.set('X-Delete-Token', createdDeleteToken);
          }

          db.add(meta.sid, meta.key, {
            isPartial: true,
            metadata: meta
          });

          // Roll back phantom DB entry if tusboy rejects or fails to persist the upload
          res.once('finish', () => {
            if (res.statusCode !== 201) {
              db.remove(meta.sid, meta.key).then(() => {
                if (auth.inviteToken && !db.get(meta.sid)) {
                  invites.releaseSid(auth.inviteToken, meta.sid);
                }
              }).catch(err => console.error(err));
            }
          });

          return { ok: true };
        });

        if (result.rateLimited) return sendRateLimited(res);
        if (!result.ok) {
          const respond = () => result.json
            ? res.status(result.status).json(result.json)
            : res.status(result.status).end(result.text);
          if (result.delay) {
            setTimeout(respond, result.delay);
            return;
          }
          return respond();
        }
      }
      catch (e) {
        if (e instanceof PasswordBusyError || e.code === 'E_PASSWORD_BUSY') {
          res.set('Retry-After', '5');
          return res.status(429).send('Too Many Requests');
        }
        console.error(e);
        return res.status(400).end(e.message);
      }
    }

    next();
  },

  // let tusboy handle the upload
  tusboy(store, {
    getKey: req => req.FID,
    maxUploadLength: config.maxFileSize || Infinity,
    afterComplete: (req, upload, fid) => {
      db.add(upload.metadata.sid, upload.metadata.key, upload);
      debug(`Completed upload ${ fid }, size=${ upload.size } name=${ upload.metadata.name }`);
      eventBus.emit('fileUploaded', upload);
    },
  })
);

app.use((req, res, next) => {
  if (req.url === config.baseUrl) {
    return res.redirect(config.uploadAppPath);
  }

  res.status(404).send(errorPage({
    ...pugVars,
    error: 'Download bucket not found.',
    uploadAppPath: config.uploadAppPath || config.baseUrl,
    lang: req.translations
  }));
});

module.exports = app;
