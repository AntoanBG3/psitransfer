'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const http = require('node:http');
const { Readable } = require('node:stream');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'psitransfer-events-'));
process.env.PSITRANSFER_UPLOAD_DIR = tmpDir;
process.env.PSITRANSFER_ADMIN_PASS = 'admin-secret';
process.env.PSITRANSFER_UPLOAD_PASS = 'upload-secret';
process.env.PSITRANSFER_ACCESS_LOG = 'false';
process.env.PSITRANSFER_TRUST_PROXY = 'true';

// everything the server prints, also what does not go through the logger
const lines = [];
const real = { log: console.log, error: console.error };
console.log = console.error = (...args) => lines.push(args.map(a => a instanceof Error ? a.stack : String(a)).join(' '));

const { test, before, beforeEach, after } = require('node:test');
const assert = require('node:assert');

const tusMeta = require('../../lib/tusboy/tus-metadata');
const app = require('../../lib/endpoints');
const config = require('../../config');
const eventBus = require('../../lib/eventBus');
const logger = require('../../lib/logger');
const { FILE } = require('../../lib/totals');

const TUS = { 'Tus-Resumable': '1.0.0' };
const ADMIN = { 'x-passwd': 'admin-secret' };
const UPLOAD = { 'x-passwd': 'upload-secret' };

let server;
let port;
let lastIp = 0;
const newIp = () => `10.0.${ lastIp >> 8 }.${ lastIp++ & 255 }`;

function request(method, pathname, headers = {}, body = null) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: '127.0.0.1', port, method, path: pathname, agent: false,
      headers: { 'x-forwarded-for': newIp(), ...headers },
    }, (res) => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
      res.on('error', reject);
    });
    req.on('error', reject);
    if (body != null) req.write(body);
    req.end();
  });
}

// resolves with the first line of an event, as an object of its fields
async function logged(event, where = () => true) {
  for (let i = 0; i < 200; i++) {
    const hit = lines.map(parse).find(l => l && l.event === event && where(l));
    if (hit) return hit;
    await new Promise(r => setTimeout(r, 20));
  }
  assert.fail(`no ${ event } in:\n${ lines.join('\n') }`);
}

function parse(line) {
  const [, level, event, rest] = line.match(/^\d{4}-\d\d-\d\dT\S+Z (info|warn|error) (\S+)(.*)$/) || [];
  if (!event) return null;
  const fields = { level, event };
  for (const [, name, value] of rest.matchAll(/ (\w+)=("(?:[^"\\]|\\.)*"|\S+)/g)) {
    fields[name] = value.startsWith('"') ? JSON.parse(value) : value;
  }
  return fields;
}

function totals() {
  // the counts of the running process are written on shutdown
  eventBus.emit('shutdown');
  const file = path.join(tmpDir, FILE);
  const days = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')).days : {};
  const sum = { storageErrors: {} };
  for (const { storageErrors = {}, ...counts } of Object.values(days)) {
    for (const [k, v] of Object.entries(counts)) sum[k] = (sum[k] || 0) + v;
    for (const [k, v] of Object.entries(storageErrors)) sum.storageErrors[k] = (sum.storageErrors[k] || 0) + v;
  }
  return new Proxy(sum, { get: (o, k) => k in o ? o[k] : 0 });
}

const create = (sid, length, meta = {}, headers = {}) => request('POST', '/files/', {
  ...TUS, ...UPLOAD, ...headers,
  'Upload-Length': String(length),
  'Upload-Metadata': tusMeta.encode({ name: 'private-name.txt', sid, retention: '3600', ...meta }),
});
const patchHeaders = offset => ({
  ...TUS, ...UPLOAD, 'Upload-Offset': String(offset), 'Content-Type': 'application/offset+octet-stream',
});
async function upload(sid, content, meta) {
  const created = await create(sid, content.length, meta);
  assert.strictEqual(created.status, 201);
  const fid = decodeURIComponent(created.headers.location.split('/').pop());
  assert.strictEqual((await request('PATCH', `/files/${ fid }`, patchHeaders(0), content)).status, 204);
  return { fid, key: fid.split('++')[1], deleteToken: created.headers['x-delete-token'] };
}
const diskError = (code, syscall, file) => Object.assign(
  new Error(`${ code }: failed, ${ syscall } '${ file }'`), { code, syscall, path: file });

before(async () => {
  server = http.createServer(app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  port = server.address().port;
});

after(async () => {
  Object.assign(console, real);
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

beforeEach(() => {
  logger.endLimitWindow();
  lines.length = 0;
});

test('failed sign-ins are logged with scope, reason and the hash of the address, and counted', async () => {
  const before = totals();
  const { deleteToken } = await upload('aa0000000001', Buffer.from('x'), { password: 'bucket-secret' });
  await upload('mylink', Buffer.from('x'), { password: 'bucket-secret' });
  const guess = 'wrong-guess';
  const attempts = [
    ['admin', 'wrong_password', 403, ip => request('GET', '/admin/data.json', { 'x-passwd': guess, ...ip })],
    ['upload', 'wrong_password', 403, ip => request('GET', '/config.json', { 'x-passwd': guess, ...ip })],
    ['upload', 'invalid_invite', 403, ip => request('PUT', '/a.txt', { 'x-invite-token': guess, ...ip }, 'x')],
    ['upload', 'invalid_invite', 200, ip => request('GET', `/?invite=${ guess }`, ip)],
    ['download', 'wrong_password', 401, ip => request('GET', '/aa0000000001.json', { 'x-download-pass': guess, ...ip })],
    ['link_name', 'wrong_password', 400, ip => create('mylink', 1, { password: guess }, ip)],
    ['link_name', 'wrong_password', 400, ip => request('PUT', '/b.txt', { ...UPLOAD, 'x-sid': 'mylink', 'x-retention': '3600', 'x-bucket-password': guess, ...ip }, 'x')],
    ['delete', 'wrong_delete_token', 404, ip => request('DELETE', `/delete/aa0000000001/${ guess }`, ip)],
  ];
  for (const [scope, reason, status, send] of attempts) {
    const ip = newIp();
    assert.strictEqual((await send({ 'x-forwarded-for': ip })).status, status, `${ scope } ${ reason }`);
    const line = await logged('auth.failed', l => l.ip === logger.addressRef(ip));
    assert.ok(!lines.join('\n').includes(ip), ip);
    assert.deepStrictEqual([line.level, line.scope, line.reason], ['warn', scope, reason]);
    assert.match(line.req, /^[0-9a-f]{8}$/);
  }
  // a page view without any password is no attempt
  await request('GET', '/config.json');
  await request('GET', '/aa0000000001.json');
  assert.strictEqual(totals().failedSignIns - before.failedSignIns, attempts.length);
  for (const secret of [guess, 'bucket-secret', 'admin-secret', 'upload-secret', deleteToken, 'mylink', 'aa0000000001']) {
    assert.ok(!lines.join('\n').includes(secret), secret);
  }
});

test('a scanner is rate limited without flooding the log, and fully counted', async () => {
  const before = totals();
  const ip = { 'x-forwarded-for': newIp() };
  const tries = await Promise.all(Array.from({ length: 10 }, () => request('GET', '/admin/data.json', { 'x-passwd': 'nope', ...ip })));
  assert.ok(tries.every(r => r.status === 403));
  for (let i = 0; i < 30; i++) {
    assert.strictEqual((await request('GET', '/admin/data.json', { 'x-passwd': 'nope', ...ip })).status, 429);
  }
  assert.strictEqual(lines.length, 2, lines.join('\n'));
  assert.strictEqual(parse(lines[0]).event, 'auth.failed');
  const limited = parse(lines[1]);
  assert.deepStrictEqual([limited.event, limited.scope, limited.ip], ['auth.rate_limited', 'admin', logger.addressRef(ip['x-forwarded-for'])]);
  logger.endLimitWindow();
  assert.strictEqual(parse(lines[2]).repeated, '9');
  assert.strictEqual(parse(lines[3]).repeated, '29');
  const now = totals();
  assert.strictEqual(now.failedSignIns - before.failedSignIns, 10);
  assert.strictEqual(now.rateLimits - before.rateLimits, 30);
});

test('client input cannot forge a log line', async () => {
  const fake = '2026-01-01T00:00:00.000Z info transfer.deleted by=forged';
  // a JSON error quotes the body, which Express used to print
  const bad = await request('POST', '/invites', { ...ADMIN, 'content-type': 'application/json' }, `\n${ fake }`);
  assert.strictEqual(bad.status, 400);
  // the text of a failed check quotes the retention, which used to be printed
  const retention = await create('aa0000000002', 1, { retention: `x\n${ fake }` });
  assert.strictEqual(retention.status, 400);
  await request('PUT', `/${ encodeURIComponent(`a\n${ fake }`) }`, UPLOAD, 'x');
  await request('GET', `/files/${ encodeURIComponent(`a\n${ fake }`) }`);
  await request('GET', '/admin/data.json', { 'x-passwd': 'nope', 'x-forwarded-for': `1.1.1.1" scope=forged ${ fake }` });
  const line = await logged('auth.failed');
  assert.strictEqual(line.scope, 'admin');
  assert.strictEqual(line.ip, logger.addressRef(`1.1.1.1" scope=forged ${ fake }`));
  const raw = lines.join('\n').split('\n');
  assert.ok(!raw.some(l => l.startsWith('2026-01-01')), raw.join('\n'));
  assert.ok(!raw.some(l => (parse(l) || {}).by === 'forged'));
});

test('a tus upload is logged from start to completion with bytes and duration', async () => {
  const before = totals();
  const { fid } = await upload('aa0000000003', Buffer.alloc(5000, 'a'));
  const refs = { transfer: logger.ref('aa0000000003'), file: logger.ref(fid.split('++')[1]) };
  const started = await logged('upload.started');
  const completed = await logged('upload.completed');
  for (const line of [started, completed]) {
    assert.deepStrictEqual([line.via, line.transfer, line.file, line.bytes], ['tus', refs.transfer, refs.file, '5000']);
  }
  assert.match(completed.ms, /^\d+$/);
  assert.notStrictEqual(started.req, completed.req);

  assert.strictEqual((await create('aa0000000004', 0)).status, 201);
  await logged('upload.completed', l => l.bytes === '0');
  const now = totals();
  assert.strictEqual(now.uploads - before.uploads, 2);
  assert.strictEqual(now.uploadBytes - before.uploadBytes, 5000);
});

function abortUpload(method, pathname, headers, sent) {
  return new Promise((resolve) => {
    const req = http.request({ hostname: '127.0.0.1', port, method, path: pathname, headers, agent: false });
    req.on('error', () => resolve());
    req.on('close', resolve);
    req.write(sent);
    setTimeout(() => req.destroy(), 200);
  });
}

test('aborted uploads are logged with what arrived, by both routes', async () => {
  const before = totals();
  const created = await create('aa0000000005', 1000);
  const fid = decodeURIComponent(created.headers.location.split('/').pop());
  await abortUpload('PATCH', `/files/${ fid }`, { ...patchHeaders(0), 'Content-Length': '1000' }, Buffer.alloc(300));
  const tus = await logged('upload.aborted');
  assert.deepStrictEqual([tus.via, tus.transfer, tus.bytes], ['tus', logger.ref('aa0000000005'), '300']);
  assert.ok(+tus.ms >= 100 && +tus.ms < 10000, tus.ms);
  // it can be resumed and then counts as an upload too
  assert.strictEqual((await request('PATCH', `/files/${ fid }`, patchHeaders(300), Buffer.alloc(700))).status, 204);
  assert.strictEqual((await logged('upload.completed')).bytes, '1000');

  await abortUpload('PUT', '/private-name.bin', { ...UPLOAD, 'x-sid': 'aa0000000006', 'Content-Length': '1000' }, Buffer.alloc(400));
  const put = await logged('upload.aborted', l => l.via === 'put');
  assert.deepStrictEqual([put.transfer, put.bytes], [logger.ref('aa0000000006'), '400']);
  const now = totals();
  assert.strictEqual(now.aborted - before.aborted, 2);
  assert.strictEqual(now.uploads - before.uploads, 1);
  assert.strictEqual(now.failed - before.failed, 0);
});

test('a PUT upload is logged when it starts, completes or is too large', async (t) => {
  const before = totals();
  const ok = await request('PUT', '/private-name.txt', { ...UPLOAD, 'x-sid': 'aa0000000007', 'content-length': '5' }, 'hello');
  assert.strictEqual(ok.status, 201);
  assert.strictEqual((await logged('upload.started')).bytes, '5');
  const done = await logged('upload.completed');
  assert.deepStrictEqual([done.via, done.transfer, done.bytes], ['put', logger.ref('aa0000000007'), '5']);
  assert.match(done.ms, /^\d+$/);

  config.maxFileSize = 10;
  t.after(() => { config.maxFileSize = null; });
  const big = await request('PUT', '/private-name.txt', { ...UPLOAD, 'transfer-encoding': 'chunked' }, Buffer.alloc(50));
  assert.strictEqual(big.status, 413);
  assert.strictEqual((await logged('upload.failed')).reason, 'too_large');
  const now = totals();
  assert.deepStrictEqual([now.uploads - before.uploads, now.failed - before.failed], [1, 1]);
});

test('uploads that hit a disk error are logged with the cause, and counted by code', async (t) => {
  const before = totals();
  const created = await create('aa0000000008', 10);
  const fid = decodeURIComponent(created.headers.location.split('/').pop());
  const { Writable } = require('node:stream');
  const full = t.mock.method(fs, 'createWriteStream', file => new Writable({
    write: (chunk, enc, cb) => cb(diskError('ENOSPC', 'write', file)),
  }));
  assert.strictEqual((await request('PATCH', `/files/${ fid }`, patchHeaders(0), Buffer.alloc(10))).status, 500);
  const tus = await logged('upload.failed', l => l.via === 'tus');
  assert.deepStrictEqual([tus.level, tus.cause, tus.transfer], ['error', 'ENOSPC', logger.ref('aa0000000008')]);
  assert.strictEqual((await logged('storage.error')).cause, 'ENOSPC');
  assert.strictEqual((await request('PUT', '/private-name.txt', { ...UPLOAD, 'x-sid': 'aa0000000009' }, 'data')).status, 500);
  assert.strictEqual((await logged('upload.failed', l => l.via === 'put')).cause, 'ENOSPC');
  full.mock.restore();

  const mkdir = t.mock.method(fs.promises, 'mkdir', async dir => { throw diskError('EROFS', 'mkdir', dir); });
  assert.strictEqual((await create('aa000000000a', 10)).status, 500);
  assert.strictEqual((await logged('upload.failed', l => l.transfer === logger.ref('aa000000000a'))).reason, 'status_500');
  mkdir.mock.restore();
  const now = totals();
  assert.strictEqual(now.failed - before.failed, 3);
  assert.strictEqual(now.storageErrors.ENOSPC, 2);
  assert.strictEqual(now.storageErrors.EROFS, 1);
  for (const secret of ['aa0000000008', 'aa0000000009', 'aa000000000a', fid.split('++')[1], 'private-name', tmpDir]) {
    assert.ok(!lines.join('\n').includes(secret), `${ secret } in\n${ lines.join('\n') }`);
  }
});

test('single and archive downloads are logged with bytes and duration', async () => {
  const before = totals();
  const { fid } = await upload('aa000000000b', Buffer.alloc(3000, 'a'));
  const single = await request('GET', `/files/${ fid }`);
  assert.strictEqual(single.body.length, 3000);
  const line = await logged('download.completed');
  assert.deepStrictEqual([line.transfer, line.file, line.bytes], [logger.ref('aa000000000b'), logger.ref(fid.split('++')[1]), '3000']);
  assert.match(line.ms, /^\d+$/);

  let bytes = 3000;
  const { archiveToken } = JSON.parse((await request('GET', '/aa000000000b.json')).body);
  for (const format of ['zip', 'tar.gz']) {
    const res = await request('GET', `/files/aa000000000b++${ archiveToken }.${ format }`);
    assert.strictEqual(res.status, 200);
    const archive = await logged('download.completed', l => l.archive === format);
    assert.deepStrictEqual([archive.transfer, archive.files, archive.bytes], [logger.ref('aa000000000b'), '1', String(res.body.length)]);
    bytes += res.body.length;
  }
  const part = await request('GET', `/files/${ fid }`, { Range: 'bytes=0-99' });
  assert.strictEqual(part.status, 206);
  assert.strictEqual((await logged('download.completed', l => l.partial)).bytes, '100');

  // none of these transfers the file
  const count = lines.length;
  assert.strictEqual((await request('HEAD', `/files/${ fid }`)).status, 200);
  assert.strictEqual((await request('GET', `/files/${ fid }`, { 'If-None-Match': single.headers.etag })).status, 304);
  const range = await request('GET', `/files/${ fid }`, { Range: 'bytes=9999-' });
  assert.strictEqual(range.status, 416);
  assert.strictEqual(range.headers['content-range'], 'bytes */3000');
  assert.ok(!lines.slice(count).some(l => l.includes('download.')));
  const now = totals();
  assert.strictEqual(now.downloads - before.downloads, 4);
  assert.strictEqual(now.downloadBytes - before.downloadBytes, bytes + 100);
});

test('aborted downloads are logged, single and archive', async () => {
  const before = totals();
  const size = 32 * 1024 * 1024;
  const { fid } = await upload('aa000000000c', Buffer.alloc(size, 'a'), { name: 'private-name.mp4' });
  const { archiveToken } = JSON.parse((await request('GET', '/aa000000000c.json')).body);
  for (const [url, archive] of [[`/files/${ fid }`], [`/files/aa000000000c++${ archiveToken }.zip`, 'zip'], [`/files/aa000000000c++${ archiveToken }.tar.gz`, 'tar.gz']]) {
    await new Promise((resolve, reject) => {
      const req = http.get({ hostname: '127.0.0.1', port, path: url, agent: false }, (res) => {
        res.on('error', () => {});
        res.once('data', () => { req.destroy(); resolve(); });
      });
      req.on('error', reject);
    });
    const line = await logged('download.aborted', l => l.archive === archive);
    assert.strictEqual(line.transfer, logger.ref('aa000000000c'));
    assert.ok(+line.bytes > 0 && +line.bytes < size, line.bytes);
  }
  await new Promise(r => setTimeout(r, 100));
  assert.ok(!lines.some(l => l.includes('download.failed') || l.includes('download.completed')), lines.join('\n'));
  const now = totals();
  assert.deepStrictEqual([now.aborted - before.aborted, now.downloads - before.downloads], [3, 0]);
});

test('missing files stay 404, server faults are 500 without details and logged', async (t) => {
  const before = totals();
  const { fid, key } = await upload('aa000000000d', Buffer.from('content'));
  const missing = [
    '/files/aa00000000ff++00000000-0000-4000-8000-000000000001',
    '/files/nothing',
    `/files/${ 'x'.repeat(300) }`,
    '/files/%2e%2e%2f%2e%2e%2fetc',
    '/files/a%00b',
    `/files/${ FILE }`,
    '/files/.daily-totals',
    `/files/${ logger.KEY_FILE }`,
    '/files/.invites',
  ];
  lines.length = 0;
  for (const url of missing) {
    const res = await request('GET', url);
    assert.strictEqual(res.status, 404, url);
    assert.ok(!/ENAMETOOLONG|jail|\/psitransfer-events/.test(res.body), url);
  }
  assert.deepStrictEqual(lines, []);

  const fault = async (label) => {
    const res = await request('GET', `/files/${ fid }`);
    assert.strictEqual(res.status, 500, label);
    assert.match(res.body.toString(), /Internal server error/);
    assert.match(res.headers['content-type'], /text\/html/);
    for (const detail of [tmpDir, key, 'EACCES', 'EIO', 'JSON']) assert.ok(!res.body.includes(detail), `${ label }: ${ detail }`);
  };
  const readFile = fs.promises.readFile;
  const denied = t.mock.method(fs.promises, 'readFile', async (file, ...args) => {
    if (String(file).includes(key)) throw diskError('EACCES', 'open', file);
    return readFile(file, ...args);
  });
  await fault('metadata not readable');
  denied.mock.restore();
  const line = await logged('download.failed');
  assert.deepStrictEqual([line.level, line.cause, line.transfer], ['error', 'EACCES', logger.ref('aa000000000d')]);
  assert.strictEqual((await logged('storage.error')).op, 'info');

  const createReadStream = fs.createReadStream;
  const broken = t.mock.method(fs, 'createReadStream', (file, ...args) => {
    if (!String(file).includes(key)) return createReadStream(file, ...args);
    return new Readable({ read() { this.destroy(diskError('EIO', 'read', file)); } });
  });
  await fault('file not readable');
  await logged('download.failed', l => l.cause === 'EIO');
  broken.mock.restore();

  const json = path.join(tmpDir, 'aa000000000d', `${ key }.json`);
  const good = fs.readFileSync(json);
  fs.writeFileSync(json, '{"name":"private-name');
  await fault('damaged metadata');
  await logged('download.failed', l => l.cause === 'SyntaxError');
  fs.writeFileSync(json, good);
  assert.strictEqual((await request('GET', `/files/${ fid }`)).status, 200);

  fs.unlinkSync(path.join(tmpDir, 'aa000000000d', key));
  assert.strictEqual((await request('GET', `/files/${ fid }`)).status, 404);
  const { archiveToken } = JSON.parse((await request('GET', '/aa000000000d.json')).body);
  assert.strictEqual((await request('GET', `/files/aa000000000d++${ archiveToken }.zip`)).status, 500);
  assert.strictEqual((await logged('download.failed', l => l.archive === 'zip')).cause, 'ENOENT');
  assert.strictEqual(totals().failed - before.failed, 4);
  for (const secret of ['aa000000000d', key, 'private-name', tmpDir]) assert.ok(!lines.join('\n').includes(secret), secret);
});

test('a read error in the middle of a download ends the response and is logged as failed', async (t) => {
  const { fid, key } = await upload('aa000000000e', Buffer.alloc(200000, 'a'));
  const createReadStream = fs.createReadStream;
  t.mock.method(fs, 'createReadStream', (file, ...args) => {
    if (!String(file).includes(key)) return createReadStream(file, ...args);
    let sent = false;
    return new Readable({
      read() {
        if (sent) return setTimeout(() => this.destroy(diskError('EIO', 'read', file)), 50);
        sent = true;
        this.push(Buffer.alloc(1000, 'a'));
      },
    });
  });
  await assert.rejects(request('GET', `/files/${ fid }`));
  const line = await logged('download.failed');
  assert.deepStrictEqual([line.cause, line.bytes], ['EIO', '1000']);
  assert.ok(!lines.some(l => l.includes('download.aborted')));
});

test('deletions by uploader and admin are logged and counted per file', async (t) => {
  const before = totals();
  const own = await upload('aa000000000f', Buffer.from('1'));
  await upload('aa000000000f', Buffer.from('2'));
  assert.strictEqual((await request('DELETE', `/delete/aa000000000f/${ own.deleteToken }`)).status, 200);
  const byUploader = await logged('transfer.deleted', l => l.by === 'uploader');
  assert.deepStrictEqual([byUploader.transfer, byUploader.files], [logger.ref('aa000000000f'), '2']);

  const one = await upload('aa0000000010', Buffer.from('1'));
  await upload('aa0000000010', Buffer.from('2'));
  assert.strictEqual((await request('DELETE', `/admin/aa0000000010/${ one.key }`, ADMIN)).status, 204);
  await logged('transfer.deleted', l => l.by === 'admin' && l.files === '1');

  const unlink = t.mock.method(fs.promises, 'unlink', async file => { throw diskError('EACCES', 'unlink', file); });
  lines.length = 0;
  assert.strictEqual((await request('DELETE', '/admin/aa0000000010', ADMIN)).status, 500);
  unlink.mock.restore();
  const failed = await logged('request.failed');
  assert.deepStrictEqual([failed.op, failed.cause, failed.route], ['admin_delete', 'EACCES', '/admin/:sid']);
  assert.ok(!lines.some(l => l.includes('transfer.deleted')));
  assert.strictEqual((await request('DELETE', '/admin/aa0000000010', ADMIN)).status, 204);
  assert.strictEqual(totals().deletions - before.deletions, 4);
  assert.ok(!lines.join('\n').includes(own.deleteToken));
});

test('an invite used for an upload is logged with a ref', async () => {
  const created = JSON.parse((await request('POST', '/invites', { ...ADMIN, 'content-type': 'application/json' }, '{}')).body);
  const put = await request('PUT', '/private-name.txt', { 'x-invite-token': created.token, 'x-sid': 'aa0000000011' }, 'x');
  assert.strictEqual(put.status, 201);
  const used = await logged('invite.used');
  assert.deepStrictEqual([used.invite, used.transfer], [logger.ref(created.token), logger.ref('aa0000000011')]);
  // every line of a request carries its id
  const started = await logged('upload.started');
  assert.strictEqual(used.req, started.req);
  assert.ok(!lines.join('\n').includes(created.token));
});

test('the totals file holds counts only and is not listed, served or deletable', async () => {
  await upload('aa0000000012', Buffer.from('x'));
  totals();
  const raw = fs.readFileSync(path.join(tmpDir, FILE), 'utf8');
  assert.ok(Object.keys(JSON.parse(raw).days).every(day => /^\d{4}-\d\d-\d\d$/.test(day)));
  assert.match(raw.replace(/\d{4}-\d\d-\d\d/g, 'day'), /^[\s{}":,A-Za-z0-9-]*$/);
  for (const secret of ['aa00000000', 'private-name', '10.0.', 'secret']) assert.ok(!raw.includes(secret), secret);
  const { body } = await request('GET', '/admin/data.json', ADMIN);
  assert.ok(!body.includes('daily-totals') && !body.includes('log-key'));
  for (const name of [FILE, '.daily-totals', logger.KEY_FILE]) {
    assert.strictEqual((await request('GET', `/${ name }`)).status, 404);
    assert.strictEqual((await request('HEAD', `/files/${ name }`, { ...TUS, ...UPLOAD })).status, 404);
    assert.strictEqual((await request('DELETE', `/admin/${ name }`, ADMIN)).status, 404);
    assert.notStrictEqual((await request('PUT', '/a.txt', { ...UPLOAD, 'x-sid': name, 'x-bucket-password': 'x' }, 'x')).status, 201);
  }
  assert.strictEqual(fs.readFileSync(path.join(tmpDir, FILE), 'utf8'), raw);
});
