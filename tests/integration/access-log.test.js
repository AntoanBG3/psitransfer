'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'psitransfer-access-'));
process.env.PSITRANSFER_UPLOAD_DIR = tmpDir;
process.env.PSITRANSFER_ADMIN_PASS = 'admin-secret';

const { test, after } = require('node:test');
const assert = require('node:assert');
const express = require('express');
const config = require('../../config');
const { accessLog, safeUrl } = require('../../lib/accessLog');
const { ref, addressRef } = require('../../lib/logger');
const app = require('../../lib/endpoints');

after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

const root = { baseUrl: '/', uploadAppPath: '/' };
const nested = { baseUrl: '/share/', uploadAppPath: '/share/upload/' };

// collects what is printed while requests run against a server
async function printed(handler, requests) {
  const server = await new Promise(resolve => { const s = handler.listen(0, '127.0.0.1', () => resolve(s)); });
  const lines = [];
  const write = process.stdout.write;
  // the test runner reports through stdout too, as buffers
  process.stdout.write = function(chunk, ...args) {
    if (typeof chunk !== 'string') return write.call(process.stdout, chunk, ...args);
    lines.push(chunk);
    return true;
  };
  try {
    for (const [url, options] of requests) {
      await (await fetch(`http://127.0.0.1:${ server.address().port }${ url }`, { redirect: 'manual', ...options })).arrayBuffer();
    }
    await new Promise(resolve => setImmediate(resolve));
  } finally {
    process.stdout.write = write;
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
  return lines.join('');
}

test('fixed paths stay readable, without their query', () => {
  for (const p of [
    '/', '/admin', '/admin/data.json', '/config.json', '/lang.json', '/robots.txt', '/invites',
    '/app/upload.js', '/app/~a1b2c3d4e5f6/upload.js', '/assets/x/a-1.css', '/assets/~a1b2c3d4e5f6/98/styles.css',
  ]) {
    assert.strictEqual(safeUrl(p, root), p);
    assert.strictEqual(safeUrl(`${ p }?invite=SECRET`, root), p);
  }
  assert.strictEqual(safeUrl('/share/upload/?invite=SECRET', nested), '/share/upload/');
  assert.strictEqual(safeUrl('/share/admin', nested), '/share/admin');
  assert.strictEqual(safeUrl('/share/app/~a1b2c3d4e5f6/download.js', nested), '/share/app/~a1b2c3d4e5f6/download.js');
});

test('ids and tokens become the refs of the event log', () => {
  const t = `[${ ref('abc123') }]`;
  for (const [url, expected] of [
    ['/abc123', `/${ t }`], ['/abc123.json', `/${ t }`], ['/abc123?x=SECRET', `/${ t }`], ['/%61bc123', `/${ t }`],
    ['/files/abc123++SECRET', `/files/${ t }`], ['/files/abc123++SECRET.zip', `/files/${ t }`],
    ['/admin/abc123/SECRET', `/admin/${ t }/[${ ref('SECRET') }]`],
    ['/delete/abc123/SECRET', `/delete/${ t }/[${ ref('SECRET') }]`],
    ['/invites/SECRET', `/invites/[${ ref('SECRET') }]`],
  ]) assert.strictEqual(safeUrl(url, root), expected);
  assert.strictEqual(safeUrl('/share/abc123', nested), `/share/${ t }`);
  assert.strictEqual(safeUrl('/share/upload/files/abc123++SECRET', nested), `/share/upload/files/${ t }`);
});

test('nothing slips through in unusual spellings', () => {
  for (const url of [
    '/DELETE/abc123/SECRET', '/Files/SECRET', '//delete/abc123/SECRET', '/delete//SECRET', '/delete/abc123/SECRET/', '/app/../SECRET%2e',
    '/%E0%A4%A/SECRET', 'http://host/delete/abc123/SECRET', '/app/x?token=SECRET', '/robots.txt#SECRET', '/app/%53ECRET', '*SECRET',
  ]) {
    const shown = safeUrl(url, root);
    if (url !== '/app/../SECRET%2e') assert.doesNotMatch(shown, /SECRET/i, url);
    assert.doesNotMatch(shown, /abc123|%/, url);
    assert.doesNotMatch(safeUrl(url, nested), /SECRET|abc123/i, url);
  }
});

test('the server writes no link, token or referrer path', async () => {
  const out = await printed(app, [
    ['/abc123'], ['/abc123.json'], ['/files/abc123++SECRET'], ['/delete/abc123/SECRET'], ['/?invite=SECRET'],
    ['/invites/SECRET', { method: 'DELETE' }], ['/files/SECRET.txt', { method: 'PUT', body: 'x' }], ['/config.json'],
  ]);
  assert.match(out, new RegExp(`GET /config\\.json 200 [\\d.]+ ${ addressRef('127.0.0.1') }\n`));
  assert.match(out, new RegExp(`GET /\\[${ ref('abc123') }\\] 404 `));
  assert.strictEqual(out.split('\n').filter(l => /(GET|PUT|DELETE) \//.test(l)).length, 8);
  assert.doesNotMatch(out, /abc123|SECRET|127\.0\.0\.1/);
});

test('health checks are left out unless they fail', async () => {
  assert.strictEqual(await printed(app, [['/robots.txt'], ['/robots.txt?x=1'], ['/robots.txt', { method: 'HEAD' }]]), '');
  const broken = express().use(accessLog(config), (req, res) => res.status(503).end());
  assert.match(await printed(broken, [['/robots.txt']]), /GET \/robots\.txt 503 /);
  const below = express().use(accessLog({ ...config, baseUrl: '/share/', uploadAppPath: '/share/' }), (req, res) => res.end());
  assert.strictEqual((await printed(below, [['/share/robots.txt'], ['/robots.txt']])).split('\n').length - 1, 1);
});

test('predefined formats are covered too', async () => {
  for (const format of ['combined', 'tiny', 'dev', ':method :url :referrer']) {
    const handler = express().use(accessLog({ ...config, accessLog: format }), (req, res) => res.end());
    const out = await printed(handler, [['/delete/abc123/SECRET', { headers: { referer: 'https://host.example/abc123?SECRET' } }]]);
    assert.match(out, /GET \/delete\/\[/, format);
    assert.doesNotMatch(out, /abc123|SECRET|127\.0\.0\.1/, format);
  }
});
