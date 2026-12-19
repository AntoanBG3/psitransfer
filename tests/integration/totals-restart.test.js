'use strict';

const { test, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('node:net');
const { spawn, execFileSync } = require('node:child_process');
const { FILE } = require('../../lib/totals');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'psitransfer-restart-'));
const cli = path.join(__dirname, '../../cli.js');
const children = new Set();
after(() => {
  for (const child of children) child.kill('SIGKILL');
  fs.rmSync(root, { recursive: true, force: true });
});

const freePort = () => new Promise((resolve, reject) => {
  const server = net.createServer().on('error', reject).listen(0, '127.0.0.1', () => {
    const { port } = server.address();
    server.close(() => resolve(port));
  });
});

async function start(dir, extra = {}) {
  const port = await freePort();
  const child = spawn(process.execPath, [cli], {
    env: {
      ...process.env, NODE_ENV: 'production', PSITRANSFER_UPLOAD_DIR: dir, PSITRANSFER_PORT: String(port),
      PSITRANSFER_IFACE: '127.0.0.1', PSITRANSFER_SSL_PORT: 'false', PSITRANSFER_ACCESS_LOG: 'false', ...extra,
    },
  });
  children.add(child);
  let output = '';
  const exited = new Promise(resolve => child.on('exit', resolve));
  await new Promise((resolve, reject) => {
    for (const stream of [child.stdout, child.stderr]) {
      stream.on('data', (data) => {
        output += data;
        if (output.includes('listening on')) resolve();
      });
    }
    exited.then(code => reject(new Error(`exit ${ code }: ${ output }`)));
  });
  return {
    put: (sid, body) => fetch(`http://127.0.0.1:${ port }/a.txt`, { method: 'PUT', headers: { 'x-sid': sid, connection: 'close' }, body }),
    get: url => fetch(`http://127.0.0.1:${ port }${ url }`, { headers: { connection: 'close' } }),
    async stop() {
      child.kill('SIGTERM');
      assert.strictEqual(await exited, 0, output);
      children.delete(child);
      return output;
    },
  };
}

test('totals and refs survive a restart of the server', async () => {
  const dir = path.join(root, 'on');
  const refs = [];
  for (const body of ['first', 'second!']) {
    const server = await start(dir);
    // the stored buckets are read while the server already listens
    for (let i = 0; body !== 'first' && i < 200 && (await server.get('/bb0000000001.json')).status !== 200; i++) {
      await new Promise(r => setTimeout(r, 50));
    }
    assert.strictEqual((await server.put('bb0000000001', body)).status, body === 'first' ? 201 : 400, 'a PUT locks the bucket');
    assert.strictEqual((await server.put(body === 'first' ? 'bb0000000002' : 'bb0000000003', body)).status, 201);
    const bucket = await (await server.get('/bb0000000001.json')).json();
    await (await server.get(bucket.items[0].url)).arrayBuffer();
    const output = await server.stop();
    refs.push(output.match(/download\.completed .*transfer=(\w+)/)[1]);
    assert.ok(!output.includes('bb0000000001'), output);
  }
  assert.strictEqual(refs[0], refs[1]);
  const printed = execFileSync(process.execPath, [cli, 'totals', '2', '--json'], {
    env: { ...process.env, PSITRANSFER_UPLOAD_DIR: dir }, encoding: 'utf8',
  });
  const sum = {};
  for (const day of Object.values(JSON.parse(printed))) {
    for (const [name, n] of Object.entries(day)) sum[name] = (sum[name] || 0) + n;
  }
  assert.deepStrictEqual(sum, { uploads: 3, uploadBytes: 17, downloads: 2, downloadBytes: 10 });
});

test('PSITRANSFER_DAILY_TOTALS=false keeps no totals, the server works as before', async () => {
  const dir = path.join(root, 'off');
  const server = await start(dir, { PSITRANSFER_DAILY_TOTALS: 'false' });
  assert.strictEqual((await server.put('bb0000000004', 'x')).status, 201);
  assert.match(await server.stop(), / upload\.completed /);
  assert.ok(!fs.readdirSync(dir).some(name => name.startsWith(FILE)));
});
