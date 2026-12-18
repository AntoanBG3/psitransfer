'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const http = require('node:http');

const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'psitransfer-dotdir-'));
const uploadDir = path.join(tmpBase, '.hidden', 'uploads');
fs.mkdirSync(uploadDir, { recursive: true });
process.env.PSITRANSFER_UPLOAD_DIR = uploadDir;

const { test, before, after } = require('node:test');
const assert = require('node:assert');

const tusMeta = require('../../lib/tusboy/tus-metadata');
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

before(async () => {
  server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = server.address().port;
});

after(async () => {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  await new Promise((resolve) => setTimeout(resolve, 50));
  fs.rmSync(tmpBase, { recursive: true, force: true });
});

test('serves robots.txt and uploaded files when checkout or uploadDir is inside a dot-prefixed directory', async () => {
  const robots = await request('GET', '/robots.txt');
  assert.strictEqual(robots.status, 200);
  assert.match(robots.body.toString(), /User-agent:/i);

  const content = Buffer.from('hello from dotdir');
  const created = await request('POST', '/files/', {
    ...TUS,
    'Upload-Length': String(content.length),
    'Upload-Metadata': tusMeta.encode({ name: 'hello.txt', sid: 'd07d12000001', retention: '3600' }),
  });
  assert.strictEqual(created.status, 201);

  const fid = decodeURIComponent(created.headers.location.split('/').pop());
  const patched = await request('PATCH', `/files/${ encodeURIComponent(fid) }`, {
    ...TUS,
    'Upload-Offset': '0',
    'Content-Type': 'application/offset+octet-stream',
  }, content);
  assert.strictEqual(patched.status, 204);

  const downloaded = await request('GET', `/files/${ fid }`);
  assert.strictEqual(downloaded.status, 200);
  assert.ok(downloaded.body.equals(content));
});
