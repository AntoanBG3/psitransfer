const pug = require('pug');
const express = require('express');
const morgan = require('morgan');
const compression = require('compression');
const path = require('path');
const fs = require("fs");
const assert = require('assert');
const { createHash, randomUUID } = require('node:crypto');
const methodOverride = require('method-override');
const tar = require('tar-stream');
const config = require('../config');
const eventBus = require('./eventBus');
const tusboy = require('./tusboy');
const Store = require('./store');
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
const Db = require('./db');
const { createGzip } = require("zlib");
const httpErrors = require("http-errors");
const db = new Db(config.uploadDir, store);
db.init();
const app = express();

app.disable('x-powered-by');
app.use(compression());
app.use(express.json());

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
  if (config.uploadPass) {
    preload.uploadPassRequired = true;
  } else {
    preload.config = getFrontendConfig();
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

function getFrontendConfig() {
  const frontendConfig = {
    retentions: config.retentions,
    defaultRetention: config.defaultRetention,
    mailTemplate: config.mailTemplate,
    requireBucketPassword: config.requireBucketPassword,
    maxFileSize: config.maxFileSize,
    maxBucketSize: config.maxBucketSize,
    disableQrCode: config.disableQrCode,
  };

  eventBus.emit('getFrontendConfig', frontendConfig);

  return frontendConfig;
}

// Config
app.get(`${ config.baseUrl }config.json`, (req, res) => {
  // Upload password protection
  if (config.uploadPass) {
    const bfTimeout = 200;
    // nothing guessed yet, so no brute-force delay: the page asks for the password sooner
    if (!req.get('x-passwd')) return res.status(401).send('Unauthorized');
    if (isAuthRateLimited(req, 'upload')) return sendRateLimited(res);
    if (!safeEqualUtf8(req.get('x-passwd'), config.uploadPass)) {
      recordAuthFailure(req, 'upload');
      setTimeout(() => res.status(403).send('Forbidden'), bfTimeout);
      return;
    }
  }

  // wizard: someone is about to upload, start the disk (see wakeStorage.js)
  wakeStorage(config.uploadDir);
  res.json(getFrontendConfig());
});

app.get(`${ config.baseUrl }admin`, (req, res, next) => {
  if (!config.adminPass) return next();
  res.send(adminPage({ ...pugVars, lang: req.translations }));
});

app.get(`${ config.baseUrl }admin/data.json`, (req, res, next) => {
  if (!config.adminPass) return next();

  const bfTimeout = 500;
  // nothing guessed yet, so no brute-force delay
  if (!req.get('x-passwd')) return res.status(401).send('Unauthorized');
  if (isAuthRateLimited(req, 'admin')) return sendRateLimited(res);
  if (!safeEqualUtf8(req.get('x-passwd'), config.adminPass)) {
    recordAuthFailure(req, 'admin');
    setTimeout(() => res.status(403).send('Forbidden'), bfTimeout);
    return;
  }

  let result = JSON.parse(JSON.stringify(db.db));
  Object.values(result).forEach(bucket => {
    bucket.forEach(file => {
      if (file.metadata.password) {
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


// wizard: what <sid>.json answers, also inlined into the download page of open buckets
function bucketList(sid) {
  const items = db.get(sid).map(item => {
    const metadata = { ...item.metadata };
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


// Upload file
app.use(`${ config.uploadAppPath }files`,
  // Resolve method override before security checks so this middleware and tusboy see the same method
  methodOverride('X-HTTP-Method-Override'),
  async function(req, res, next) {
    // Upload password protection
    if (config.uploadPass) {
      const bfTimeout = 500;
      if (!req.get('x-passwd')) {
        setTimeout(() => res.status(401).send('Unauthorized'), bfTimeout);
        return;
      }
      if (isAuthRateLimited(req, 'upload')) return sendRateLimited(res);
      if (!safeEqualUtf8(req.get('x-passwd'), config.uploadPass)) {
        recordAuthFailure(req, 'upload');
        setTimeout(() => res.status(403).send('Forbidden'), bfTimeout);
        return;
      }
    }

    if (req.method === 'GET') return res.status(405).end();

    const fid = decodedUploadPathSegment(req);
    if (fid === null) {
      return res.status(400).end('Invalid path encoding');
    }

    // Lock bucket by PATCH /files/:sid?lock=yes
    if (fid && !fid.includes('++') && req.method === 'PATCH' && req.query.lock) {
      if (!utils.isSafeBucketFid(fid)) {
        return res.status(400).end('Invalid bucket id');
      }
      await withSidLock(fid, () => db.lock(fid));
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

        const result = await withSidLock(meta.sid, async () => {
          // Restrict creating new files for locked buckets
          if (db.isLocked(meta.sid)) {
            return { status: 400, text: 'Bucket locked' };
          }

          const [existing] = (db.get(meta.sid) || []).filter(item => item.metadata.password);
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

          // limit file and bucket size (serialized per sid)
          if (config.maxFileSize && config.maxFileSize < parsedUploadLength) {
            return { status: 413, json: { message: `File exceeds maximum upload size ${ config.maxFileSize }.` } };
          }
          if (config.maxBucketSize && db.bucketSize(meta.sid) + parsedUploadLength > config.maxBucketSize) {
            return { status: 413, json: { message: `Bucket exceeds maximum upload size ${ config.maxBucketSize }.` } };
          }

          // store changed metadata for tusboy
          req.headers['upload-metadata'] = tusMeta.encode(meta);
          // for tusboy getKey()
          req.FID = meta.sid + '++' + meta.key;

          db.add(meta.sid, meta.key, {
            isPartial: true,
            metadata: meta
          });

          // Roll back phantom DB entry if tusboy rejects or fails to persist the upload
          res.once('finish', () => {
            if (res.statusCode !== 201) {
              db.remove(meta.sid, meta.key).catch(err => console.error(err));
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
