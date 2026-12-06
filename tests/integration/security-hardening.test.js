'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const http = require('node:http');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'psitransfer-hardening-'));
process.env.PSITRANSFER_UPLOAD_DIR = tmpDir;

const { test, before, after } = require('node:test');
const assert = require('node:assert');

const config = require('../../config');
const tusMeta = require('../../lib/tusboy/tus-metadata');
const { parseHeaders } = require('../../lib/tusboy/tus-header-parser');
const tusErrors = require('../../lib/tusboy/errors');
const { hashPassword, verifyPassword, PasswordBusyError } = require('../../lib/passwordHash');
const Store = require('../../lib/store');
const DB = require('../../lib/db');
const app = require('../../lib/endpoints');

const TUS = { 'Tus-Resumable': '1.0.0' };
let server;
let port;

function request(method, pathname, headers = {}, body = null) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { hostname: '127.0.0.1', port, method, path: pathname, headers, agent: false },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('error', reject);
        res.on('close', () => {
          if (!res.complete) reject(new Error(`Response closed before end (status ${ res.statusCode })`));
        });
        res.on('end', () => resolve({
          status: res.statusCode,
          headers: res.headers,
          body: Buffer.concat(chunks),
        }));
      }
    );
    req.on('error', reject);
    if (body != null) req.write(body);
    req.end();
  });
}

async function uploadFile(sid, name, content, extraMeta = {}) {
  const meta = { name, sid, retention: '3600', ...extraMeta };
  const created = await request('POST', '/files/', {
    ...TUS,
    'Upload-Length': String(content.length),
    'Upload-Metadata': tusMeta.encode(meta),
  });
  assert.strictEqual(created.status, 201, `POST /files/ failed: ${ created.status } ${ created.body.toString() }`);
  const patched = await request('PATCH', created.headers.location, {
    ...TUS,
    'Upload-Offset': '0',
    'Content-Type': 'application/offset+octet-stream',
    'Content-Length': String(content.length),
  }, content);
  assert.strictEqual(patched.status, 204);
  return created.headers.location;
}

before(async () => {
  server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = server.address().port;
});

after(async () => {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('tusboy preconditionError and header parser handle invalid inputs safely', () => {
  const err = tusErrors.preconditionError('Missing header');
  assert.strictEqual(err.status, 412);
  assert.strictEqual(err.message, 'Missing header');

  const parsed = parseHeaders({
    'upload-length': 'NaN',
    'upload-offset': '-5',
    'upload-defer-length': '2',
    'tus-resumable': '1.0.0',
  });
  assert.strictEqual('uploadLength' in parsed, false);
  assert.strictEqual('uploadOffset' in parsed, false);
  assert.strictEqual('uploadDeferLength' in parsed, false);
  assert.strictEqual(parsed.tusResumable, '1.0.0');

  const decoded = tusMeta.decode('__proto__ YQ==,constructor Yg==,prototype Yw==,name Zm9v');
  assert.strictEqual(Object.getPrototypeOf(decoded), null);
  assert.strictEqual(decoded.name, 'foo');
  assert.strictEqual(decoded.constructor, undefined);
  assert.strictEqual(decoded.prototype, undefined);
});

test('invalid Upload-Length cannot bypass maxBucketSize or poison bucket accounting', async (t) => {
  const prevBucket = config.maxBucketSize;
  const prevFile = config.maxFileSize;
  config.maxBucketSize = 100;
  config.maxFileSize = 100;
  t.after(() => {
    config.maxBucketSize = prevBucket;
    config.maxFileSize = prevFile;
  });

  const sid = 'aa1100000001';
  for (const badLen of ['NaN', '-10', '1.5', 'abc', '99999999999999999999999']) {
    const res = await request('POST', '/files/', {
      ...TUS,
      'Upload-Length': badLen,
      'Upload-Metadata': tusMeta.encode({ name: 'a.txt', sid, retention: '3600' }),
    });
    assert.strictEqual(res.status, 400, `Upload-Length=${ badLen } should be 400`);
  }

  // No phantom entry was recorded
  assert.strictEqual((await request('GET', `/${ sid }.json`)).status, 404);

  // maxBucketSize is still enforced accurately
  await uploadFile(sid, 'first.txt', Buffer.alloc(60, 0x41));
  const overLimit = await request('POST', '/files/', {
    ...TUS,
    'Upload-Length': '50',
    'Upload-Metadata': tusMeta.encode({ name: 'second.txt', sid, retention: '3600' }),
  });
  assert.strictEqual(overLimit.status, 413);
});

test('missing Tus-Resumable, Upload-Defer-Length, and POST /files/:extra fail cleanly without phantom DB entries', async () => {
  const sid1 = 'aa1100000002';
  const noTus = await request('POST', '/files/', {
    'Upload-Length': '5',
    'Upload-Metadata': tusMeta.encode({ name: 'a.txt', sid: sid1, retention: '3600' }),
  });
  assert.strictEqual(noTus.status, 412);
  assert.strictEqual((await request('GET', `/${ sid1 }.json`)).status, 404);

  const sid2 = 'aa1100000003';
  const deferred = await request('POST', '/files/', {
    ...TUS,
    'Upload-Length': '5',
    'Upload-Defer-Length': '1',
    'Upload-Metadata': tusMeta.encode({ name: 'a.txt', sid: sid2, retention: '3600' }),
  });
  assert.strictEqual(deferred.status, 412);
  assert.strictEqual((await request('GET', `/${ sid2 }.json`)).status, 404);

  const sid3 = 'aa1100000004';
  const badPath = await request('POST', '/files/unexpected', {
    ...TUS,
    'Upload-Length': '5',
    'Upload-Metadata': tusMeta.encode({ name: 'a.txt', sid: sid3, retention: '3600' }),
  });
  assert.strictEqual(badPath.status, 404);
  assert.strictEqual((await request('GET', `/${ sid3 }.json`)).status, 404);
});

test('Object.prototype property names return 404 instead of 500', async () => {
  for (const p of ['/constructor', '/toString', '/valueOf', '/__proto__', '/constructor.json', '/toString.json', '/files/constructor++00000000000000000000000000000000.zip']) {
    const res = await request('GET', p);
    assert.strictEqual(res.status, 404, `GET ${ p } should be 404, got ${ res.status }`);
  }
});

test('Tus HEAD strips password hash and survives locked/downloaded metadata types', async () => {
  const sid = 'aa1100000005';
  const loc = await uploadFile(sid, 'secret.txt', Buffer.from('hello'), { password: 'top-secret-password' });

  // Lock the bucket (sets boolean buckedLocked: true)
  const locked = await request('PATCH', `/files/${ sid }?lock=yes`);
  assert.strictEqual(locked.status, 204);

  // Download the file once (sets numeric lastDownload: Date.now())
  const dl = await request('GET', loc);
  assert.strictEqual(dl.status, 200);
  await new Promise(r => setTimeout(r, 30));

  // Tus HEAD must return 200 and never expose password, buckedLocked, or lastDownload
  const head = await request('HEAD', loc, TUS);
  assert.strictEqual(head.status, 200);
  const meta = tusMeta.decode(head.headers['upload-metadata'] || '');
  assert.strictEqual(meta.name, 'secret.txt');
  assert.strictEqual(meta.password, undefined);
  assert.strictEqual(meta.buckedLocked, undefined);
  assert.strictEqual(meta.lastDownload, undefined);
  assert.doesNotMatch(head.headers['upload-metadata'] || '', /argon2/i);
});

test('GET /:sid.json strips password hashes, handles query strings, and ignores query-spoofed .json', async () => {
  const sid = 'aa1100000006';
  await uploadFile(sid, 'doc.txt', Buffer.from('content'), { password: 'mypassword' });

  const jsonRes = await request('GET', `/${ sid }.json?v=1`, { 'x-download-pass': 'mypassword' });
  assert.strictEqual(jsonRes.status, 200);
  const raw = jsonRes.body.toString('utf8');
  assert.doesNotMatch(raw, /\$argon2/);
  const data = JSON.parse(raw);
  assert.strictEqual(data.items[0].metadata._password, true);
  assert.strictEqual(data.items[0].metadata.password, undefined);

  // Query parameter ending in .json must still render the HTML page, not JSON
  const htmlRes = await request('GET', `/${ sid }?probe=.json`);
  assert.strictEqual(htmlRes.status, 200);
  assert.match(htmlRes.headers['content-type'] || '', /text\/html/i);
});

test('Upload-Metadata cannot inject internal server fields like buckedLocked', async () => {
  const sid = 'aa1100000007';
  await uploadFile(sid, 'one.txt', Buffer.from('1'), { buckedLocked: 'true' });
  // Bucket must NOT be locked by client-supplied metadata
  await uploadFile(sid, 'two.txt', Buffer.from('2'));
  const list = JSON.parse((await request('GET', `/${ sid }.json`)).body.toString('utf8'));
  assert.strictEqual(list.items.length, 2);
  assert.strictEqual(list.items[0].metadata.buckedLocked, undefined);
});

test('X-HTTP-Method-Override: PATCH is enforced by /files middleware and creates no phantom entries', async () => {
  const sid = 'aa1100000008';
  const payload = Buffer.from('override-body');
  const created = await request('POST', '/files/', {
    ...TUS,
    'Upload-Length': String(payload.length),
    'Upload-Metadata': tusMeta.encode({ name: 'ov.txt', sid, retention: '3600' }),
  });
  assert.strictEqual(created.status, 201);

  // Send PATCH tunneled over POST with X-HTTP-Method-Override
  const patched = await request('POST', created.headers.location, {
    ...TUS,
    'X-HTTP-Method-Override': 'PATCH',
    'Upload-Offset': '0',
    'Content-Type': 'application/offset+octet-stream',
    'Content-Length': String(payload.length),
  }, payload);
  assert.strictEqual(patched.status, 204);

  // Tunnel bucket lock via X-HTTP-Method-Override
  const locked = await request('POST', `/files/${ sid }?lock=yes`, {
    'X-HTTP-Method-Override': 'PATCH',
  });
  assert.strictEqual(locked.status, 204);

  // Tunneled PATCH against locked bucket must be rejected
  const blocked = await request('POST', created.headers.location, {
    ...TUS,
    'X-HTTP-Method-Override': 'PATCH',
    'Upload-Offset': String(payload.length),
    'Content-Type': 'application/offset+octet-stream',
    'Content-Length': '0',
  }, Buffer.alloc(0));
  assert.strictEqual(blocked.status, 400);
});

test('archive downloads set Content-Type properly and survive missing backing files without crashing', async () => {
  const sid = 'aa1100000009';
  await uploadFile(sid, 'a.txt', Buffer.from('alpha'));
  await uploadFile(sid, 'b.txt', Buffer.from('beta'));

  const list = JSON.parse((await request('GET', `/${ sid }.json`)).body.toString('utf8'));
  const zipRes = await request('GET', `/files/${ sid }++${ list.archiveToken }.zip`);
  assert.strictEqual(zipRes.status, 200);
  assert.strictEqual(zipRes.headers['content-type'], 'application/zip');
  assert.strictEqual(zipRes.headers['contenttype'], undefined);

  const tarRes = await request('GET', `/files/${ sid }++${ list.archiveToken }.tar.gz`);
  assert.strictEqual(tarRes.status, 200);
  assert.strictEqual(tarRes.headers['content-type'], 'application/x-gtar');
  assert.strictEqual(tarRes.headers['contenttype'], undefined);

  // Remove the backing file from disk for a one-time bucket and verify clean failure
  const missingSid = 'aa110000000a';
  const loc = await uploadFile(missingSid, 'gone.txt', Buffer.from('ephemeral'), { retention: 'one-time' });
  const key = loc.split('++')[1];
  const listMissing = JSON.parse((await request('GET', `/${ missingSid }.json`)).body.toString('utf8'));
  fs.unlinkSync(path.join(tmpDir, missingSid, key));

  const badZip = await request('GET', `/files/${ missingSid }++${ listMissing.archiveToken }.zip`);
  assert.strictEqual(badZip.status, 500);
  const badTar = await request('GET', `/files/${ missingSid }++${ listMissing.archiveToken }.tar.gz`);
  assert.strictEqual(badTar.status, 500);

  // Server is still alive and responsive after failed archives
  assert.strictEqual((await request('GET', '/lang.json')).status, 200);
});

test('link names config and lang are rejected as reserved routes', async () => {
  for (const reserved of ['config', 'lang']) {
    const res = await request('POST', '/files/', {
      ...TUS,
      'Upload-Length': '4',
      'Upload-Metadata': tusMeta.encode({ name: 'a.txt', sid: reserved, retention: '3600', password: 'secret' }),
    });
    assert.strictEqual(res.status, 400, `reserved link name ${ reserved } must be rejected`);
  }
});

test('concurrent uploads to a fresh link name with different passwords do not brick the bucket', async () => {
  const sid = 'racesafe';
  const [r1, r2] = await Promise.all([
    request('POST', '/files/', {
      ...TUS,
      'Upload-Length': '3',
      'Upload-Metadata': tusMeta.encode({ name: 'a.txt', sid, retention: '3600', password: 'pass-one' }),
    }),
    request('POST', '/files/', {
      ...TUS,
      'Upload-Length': '3',
      'Upload-Metadata': tusMeta.encode({ name: 'b.txt', sid, retention: '3600', password: 'pass-two' }),
    }),
  ]);

  const statuses = [r1.status, r2.status].sort();
  assert.deepStrictEqual(statuses, [201, 400]);

  const winnerPass = r1.status === 201 ? 'pass-one' : 'pass-two';
  const unlock = await request('GET', `/${ sid }.json`, { 'x-download-pass': winnerPass });
  assert.strictEqual(unlock.status, 200);
  assert.strictEqual(JSON.parse(unlock.body.toString('utf8')).items.length, 1);
});

test('DB updateLastDownload and updateMetadata tolerate missing buckets', async () => {
  const unitDir = fs.mkdtempSync(path.join(os.tmpdir(), 'psitransfer-db-unit-'));
  try {
    const db = new DB(unitDir, new Store(unitDir));
    db.init();
    await db.updateLastDownload('nonexistent', 'key');
    await db.updateMetadata('nonexistent', 'key', { buckedLocked: true });
    assert.strictEqual(db.get('constructor'), undefined);
    assert.strictEqual(db.isLocked('constructor'), false);
  } finally {
    fs.rmSync(unitDir, { recursive: true, force: true });
  }
});

test('Argon2id concurrency cap rejects excess parallel password checks with PasswordBusyError', async () => {
  const hash = await hashPassword('busy-secret');
  const results = await Promise.allSettled(
    Array.from({ length: 28 }, () => verifyPassword(hash, 'wrong-guess'))
  );
  const busy = results.filter(
    r => r.status === 'rejected' && (r.reason instanceof PasswordBusyError || r.reason?.code === 'E_PASSWORD_BUSY')
  );
  const completed = results.filter(r => r.status === 'fulfilled');
  assert.ok(completed.length >= 20, `expected at least 20 completed checks, got ${ completed.length }`);
  assert.ok(busy.length >= 1, `expected excess parallel checks to fail fast with PasswordBusyError, got ${ busy.length }`);
});

// Keep rate-limit tests last in this file because they intentionally exhaust per-IP failure budgets.
test('failed password guesses are rate limited with 429 on upload, admin, and download endpoints', async (t) => {
  const prevUpload = config.uploadPass;
  const prevAdmin = config.adminPass;
  config.uploadPass = 'real-upload-pass';
  config.adminPass = 'real-admin-pass';
  t.after(() => {
    config.uploadPass = prevUpload;
    config.adminPass = prevAdmin;
  });

  // Upload endpoint: missing password stays 401 and does not consume failure budget
  for (let i = 0; i < 12; i++) {
    assert.strictEqual((await request('GET', '/config.json')).status, 401);
  }
  const uploadFails = await Promise.all(
    Array.from({ length: 10 }, () => request('GET', '/config.json', { 'x-passwd': 'wrong' }))
  );
  assert.ok(uploadFails.every(r => r.status === 403));
  const uploadBlocked = await request('GET', '/config.json', { 'x-passwd': 'wrong' });
  assert.strictEqual(uploadBlocked.status, 429);
  assert.ok(Number(uploadBlocked.headers['retry-after']) > 0);

  // Admin endpoint
  const adminFails = await Promise.all(
    Array.from({ length: 10 }, () => request('GET', '/admin/data.json', { 'x-passwd': 'wrong' }))
  );
  assert.ok(adminFails.every(r => r.status === 403));
  const adminBlocked = await request('GET', '/admin/data.json', { 'x-passwd': 'wrong' });
  assert.strictEqual(adminBlocked.status, 429);

  // Download endpoint (create bucket with valid upload password temporarily cleared)
  config.uploadPass = false;
  const sid = 'aa110000000b';
  await uploadFile(sid, 'rl.txt', Buffer.from('secret'), { password: 'real-dl-password' });
  const dlFails = await Promise.all(
    Array.from({ length: 10 }, () => request('GET', `/${ sid }.json`, { 'x-download-pass': 'wrong' }))
  );
  assert.ok(dlFails.every(r => r.status === 401));
  const dlBlocked = await request('GET', `/${ sid }.json`, { 'x-download-pass': 'wrong' });
  assert.strictEqual(dlBlocked.status, 429);
});
