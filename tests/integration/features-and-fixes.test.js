'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const http = require('node:http');
const { execFileSync } = require('node:child_process');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'psitransfer-features-'));
process.env.PSITRANSFER_UPLOAD_DIR = tmpDir;
process.env.PSITRANSFER_ADMIN_PASS = 'test-admin-secret';
process.env.PSITRANSFER_UPLOAD_PASS = 'test-upload-secret';
process.env.PSITRANSFER_MAX_FILE_SIZE = String(64 * 1024);
process.env.PSITRANSFER_MAX_BUCKET_SIZE = String(128 * 1024);

const { test, before, after } = require('node:test');
const assert = require('node:assert');

const tusMeta = require('../../lib/tusboy/tus-metadata');
const app = require('../../lib/endpoints');

const TUS = { 'Tus-Resumable': '1.0.0' };
const ADMIN_AUTH = { 'x-passwd': 'test-admin-secret' };
const UPLOAD_AUTH = { 'x-passwd': 'test-upload-secret' };

let server;
let port;

function request(method, pathname, headers = {}, body = null) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { hostname: '127.0.0.1', port, method, path: pathname, headers, agent: false },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) });
        });
      }
    );
    req.on('error', reject);
    if (body != null) req.write(body);
    req.end();
  });
}

async function tusUpload(sid, name, content, extra = {}) {
  const authHeader = extra.authHeader || UPLOAD_AUTH;
  const meta = {
    name,
    sid,
    retention: extra.retention || '3600',
    type: extra.type || 'text/plain',
  };
  if (extra.password) meta.password = extra.password;

  const created = await request('POST', '/files/', {
    ...TUS,
    ...authHeader,
    'Upload-Length': String(content.length),
    'Upload-Metadata': tusMeta.encode(meta),
  });
  if (created.status !== 201) return { created };

  const fid = decodeURIComponent(created.headers.location.split('/').pop());
  const patched = await request('PATCH', `/files/${ encodeURIComponent(fid) }`, {
    ...TUS,
    ...authHeader,
    'Upload-Offset': '0',
    'Content-Type': 'application/offset+octet-stream',
  }, content);
  assert.strictEqual(patched.status, 204);

  if (extra.lock !== false) {
    const locked = await request('PATCH', `/files/${ sid }?lock=yes`, authHeader);
    assert.strictEqual(locked.status, 204);
  }

  return {
    created,
    fid,
    key: fid.split('++')[1],
    deleteToken: created.headers['x-delete-token'],
  };
}

const tick = () => new Promise(resolve => setTimeout(resolve, 80));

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

test('PUT upload API supports curl -T style uploads, JSON bodies, and enforces size limits', async () => {
  // Missing auth rejected
  const unauth = await request('PUT', '/hello.txt', {}, Buffer.from('nope'));
  assert.strictEqual(unauth.status, 401);

  // Plain text response (default curl -T UX)
  const payload = Buffer.from('hello from curl -T');
  const putRes = await request('PUT', '/hello.txt', {
    ...UPLOAD_AUTH,
    'Content-Length': String(payload.length),
    'Content-Type': 'text/plain',
  }, payload);
  assert.strictEqual(putRes.status, 201);
  const sid = putRes.headers['x-sid'];
  assert.ok(sid);
  assert.ok(putRes.headers['x-delete-token']);
  assert.ok(putRes.headers['x-delete-url'].includes(`/delete/${ sid }/`));
  assert.ok(putRes.body.toString('utf8').trim().endsWith(`/${ sid }`));

  // Verify uploaded file can be downloaded
  const metaRes = await request('GET', `/${ sid }.json`);
  assert.strictEqual(metaRes.status, 200);
  const meta = JSON.parse(metaRes.body.toString('utf8'));
  assert.strictEqual(meta.items.length, 1);
  assert.strictEqual(meta.items[0].metadata.name, 'hello.txt');
  assert.strictEqual(meta.items[0].metadata.deleteTokenHash, undefined);

  const dl = await request('GET', meta.items[0].url);
  assert.strictEqual(dl.status, 200);
  assert.ok(dl.body.equals(payload));

  // Uploading a JSON file with Content-Type: application/json works (not eaten by express.json)
  const jsonPayload = Buffer.from(JSON.stringify({ a: 1, b: [2, 3] }));
  const jsonPut = await request('PUT', '/files/data.json', {
    ...UPLOAD_AUTH,
    'Content-Type': 'application/json',
    'Accept': 'application/json',
  }, jsonPayload);
  assert.strictEqual(jsonPut.status, 201);
  const info = JSON.parse(jsonPut.body.toString('utf8'));
  assert.strictEqual(info.name, 'data.json');
  assert.strictEqual(info.size, jsonPayload.length);
  const dlJson = await request('GET', `/files/${ info.sid }++${ info.key }`);
  assert.strictEqual(dlJson.status, 200);
  assert.ok(dlJson.body.equals(jsonPayload));

  // Oversized PUT rejected with 413 (both with Content-Length and chunked)
  const huge = Buffer.alloc(70 * 1024, 'x');
  const tooBigCL = await request('PUT', '/huge.bin', {
    ...UPLOAD_AUTH,
    'Content-Length': String(huge.length),
  }, huge);
  assert.strictEqual(tooBigCL.status, 413);

  const tooBigChunked = await request('PUT', '/huge-chunked.bin', {
    ...UPLOAD_AUTH,
    'Transfer-Encoding': 'chunked',
  }, huge);
  assert.strictEqual(tooBigChunked.status, 413);
});

test('uploader self-delete never deletes on GET and deletes on POST/DELETE', async () => {
  const sid = 'de1e7e000001';
  const up = await tusUpload(sid, 'secret.txt', Buffer.from('delete me'));
  assert.ok(up.deleteToken);

  // HEAD must not leak deleteTokenHash
  const head = await request('HEAD', `/files/${ encodeURIComponent(up.fid) }`, { ...TUS, ...UPLOAD_AUTH });
  assert.strictEqual(head.status, 200);
  assert.ok(!(head.headers['upload-metadata'] || '').includes('deleteTokenHash'));

  // Wrong token returns 404
  const badGet = await request('GET', `/delete/${ sid }/wrong-token`);
  assert.strictEqual(badGet.status, 404);

  // GET returns confirmation page and does NOT delete
  const confirmGet = await request('GET', `/delete/${ sid }/${ up.deleteToken }`);
  assert.strictEqual(confirmGet.status, 200);
  assert.ok(confirmGet.body.toString('utf8').includes('form method="POST"'));
  assert.strictEqual((await request('GET', `/${ sid }.json`)).status, 200);

  // DELETE permanently removes bucket
  const delRes = await request('DELETE', `/delete/${ sid }/${ up.deleteToken }`);
  assert.strictEqual(delRes.status, 200);
  assert.strictEqual((await request('GET', `/${ sid }.json`)).status, 404);

  // Also test POST form deletion
  const sid2 = 'de1e7e000002';
  const up2 = await tusUpload(sid2, 'post-del.txt', Buffer.from('via post'));
  const postDel = await request('POST', `/delete/${ sid2 }/${ up2.deleteToken }`);
  assert.strictEqual(postDel.status, 200);
  assert.strictEqual((await request('GET', `/${ sid2 }.json`)).status, 404);
});

test('admin API tracks downloadCount and supports deleting files and buckets', async () => {
  const sid = 'ad0000000001';
  const f1 = await tusUpload(sid, 'one.txt', Buffer.from('file one'), { lock: false });
  const f2 = await tusUpload(sid, 'two.txt', Buffer.from('file two'), { lock: true });

  // Download file 1 twice
  assert.strictEqual((await request('GET', `/files/${ f1.fid }`)).status, 200);
  await tick();
  assert.strictEqual((await request('GET', `/files/${ f1.fid }`)).status, 200);
  await tick();

  // Check admin data.json reports downloadCount === 2 and strips deleteTokenHash
  const adminData = await request('GET', '/admin/data.json', ADMIN_AUTH);
  assert.strictEqual(adminData.status, 200);
  const dbJson = JSON.parse(adminData.body.toString('utf8'));
  const entry1 = dbJson[sid].find(f => f.key === f1.key);
  assert.strictEqual(entry1.metadata.downloadCount, 2);
  assert.strictEqual(entry1.metadata.deleteTokenHash, undefined);

  // Unauthenticated admin delete rejected
  assert.strictEqual((await request('DELETE', `/admin/${ sid }/${ f1.key }`)).status, 401);

  // Delete single file
  assert.strictEqual((await request('DELETE', `/admin/${ sid }/${ f1.key }`, ADMIN_AUTH)).status, 204);
  const afterSingle = JSON.parse((await request('GET', `/${ sid }.json`)).body.toString('utf8'));
  assert.strictEqual(afterSingle.items.length, 1);
  assert.strictEqual(afterSingle.items[0].key, f2.key);

  // Delete entire bucket
  assert.strictEqual((await request('DELETE', `/admin/${ sid }`, ADMIN_AUTH)).status, 204);
  assert.strictEqual((await request('GET', `/${ sid }.json`)).status, 404);
});

test('single-use upload invites grant scoped upload access and expire after use', async () => {
  // Unauthenticated invite creation rejected
  assert.strictEqual((await request('POST', '/invites', { 'Content-Type': 'application/json' }, JSON.stringify({}))).status, 401);

  // Create 1-use invite limited to 1024 bytes and retention 3600
  const createRes = await request('POST', '/invites', {
    ...ADMIN_AUTH,
    'Content-Type': 'application/json',
  }, JSON.stringify({
    label: 'client-drop',
    maxUses: 1,
    maxFileSize: 1024,
    retention: '3600',
  }));
  assert.strictEqual(createRes.status, 201);
  const invite = JSON.parse(createRes.body.toString('utf8'));
  assert.ok(invite.token);
  assert.ok(invite.url.includes(`?invite=${ invite.token }`));

  // Config endpoint accepts x-invite-token without uploadPass and applies invite limits
  const cfgRes = await request('GET', '/config.json', { 'x-invite-token': invite.token });
  assert.strictEqual(cfgRes.status, 200);
  const cfg = JSON.parse(cfgRes.body.toString('utf8'));
  assert.strictEqual(cfg.maxFileSize, 1024);
  assert.deepStrictEqual(Object.keys(cfg.retentions), ['3600']);

  // Upload page preloads config for valid ?invite=
  const pageRes = await request('GET', `/?invite=${ invite.token }`);
  assert.strictEqual(pageRes.status, 200);
  assert.ok(pageRes.body.toString('utf8').includes('"inviteValid":true'));

  // Invite enforces its stricter maxFileSize
  const tooBig = await tusUpload('1a717e000001', 'big.bin', Buffer.alloc(2048, 'z'), {
    authHeader: { 'x-invite-token': invite.token },
    retention: '3600',
  });
  assert.strictEqual(tooBig.created.status, 413);

  // Multi-file upload into one bucket works under 1-use invite, then consumes on lock
  const ok1 = await tusUpload('1a717e000002', 'a.txt', Buffer.from('aaa'), {
    authHeader: { 'x-invite-token': invite.token },
    retention: '3600',
    lock: false,
  });
  assert.strictEqual(ok1.created.status, 201);
  const ok2 = await tusUpload('1a717e000002', 'b.txt', Buffer.from('bbb'), {
    authHeader: { 'x-invite-token': invite.token },
    retention: '3600',
    lock: true,
  });
  assert.strictEqual(ok2.created.status, 201);

  // Second upload with consumed 1-use invite is rejected
  const reused = await tusUpload('1a717e000003', 'c.txt', Buffer.from('ccc'), {
    authHeader: { 'x-invite-token': invite.token },
    retention: '3600',
  });
  assert.strictEqual(reused.created.status, 403);

  // Invite revocation works
  const inv2 = JSON.parse((await request('POST', '/invites', {
    ...ADMIN_AUTH,
    'Content-Type': 'application/json',
  }, JSON.stringify({ maxUses: 2 }))).body.toString('utf8'));
  assert.strictEqual((await request('DELETE', `/invites/${ inv2.token }`, ADMIN_AUTH)).status, 204);
  assert.strictEqual((await request('GET', '/config.json', { 'x-invite-token': inv2.token })).status, 403);
});

test('SVG downloads send safe image/svg+xml Content-Type with sandboxed CSP while HTML stays octet-stream', async () => {
  const sid = '5a9000000001';
  const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><circle r="10"/></svg>');
  const svgUp = await tusUpload(sid, 'icon.svg', svg, { type: 'image/svg+xml', lock: false });
  const htmlUp = await tusUpload(sid, 'page.html', Buffer.from('<script>alert(1)</script>'), { type: 'text/html', lock: true });

  const svgRes = await request('GET', `/files/${ svgUp.fid }`);
  assert.strictEqual(svgRes.status, 200);
  assert.ok(svgRes.headers['content-type'].startsWith('image/svg+xml'));
  assert.strictEqual(svgRes.headers['x-content-type-options'], 'nosniff');
  assert.ok(svgRes.headers['content-security-policy'].includes('sandbox'));
  assert.ok(svgRes.headers['content-disposition'].startsWith('attachment;'));

  const htmlRes = await request('GET', `/files/${ htmlUp.fid }`);
  assert.strictEqual(htmlRes.status, 200);
  assert.ok(!htmlRes.headers['content-type'].includes('text/html'));
  assert.strictEqual(htmlRes.headers['x-content-type-options'], 'nosniff');
  await tick();
});

test('config.js does not double-prepend baseUrl onto uploadAppPath', () => {
  const configPath = path.resolve(__dirname, '../../config.js');
  const runCase = (env) => JSON.parse(execFileSync(
    process.execPath,
    ['-e', `const c = require(${ JSON.stringify(configPath) }); console.log(JSON.stringify({ baseUrl: c.baseUrl, uploadAppPath: c.uploadAppPath }));`],
    { env: { ...process.env, ...env } }
  ).toString('utf8'));

  assert.deepStrictEqual(
    runCase({ PSITRANSFER_BASE_URL: '/psi', PSITRANSFER_UPLOAD_APP_PATH: '/psi' }),
    { baseUrl: '/psi/', uploadAppPath: '/psi/' }
  );
  assert.deepStrictEqual(
    runCase({ PSITRANSFER_BASE_URL: '/psi/', PSITRANSFER_UPLOAD_APP_PATH: '/psi/up/' }),
    { baseUrl: '/psi/', uploadAppPath: '/psi/up/' }
  );
  assert.deepStrictEqual(
    runCase({ PSITRANSFER_BASE_URL: '/psi', PSITRANSFER_UPLOAD_APP_PATH: '/upload' }),
    { baseUrl: '/psi/', uploadAppPath: '/psi/upload/' }
  );
  assert.deepStrictEqual(
    runCase({ PSITRANSFER_BASE_URL: '/psi', PSITRANSFER_UPLOAD_APP_PATH: '/' }),
    { baseUrl: '/psi/', uploadAppPath: '/psi/' }
  );
});
