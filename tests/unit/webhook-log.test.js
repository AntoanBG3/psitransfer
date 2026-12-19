'use strict';

const { test, after } = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const { EventEmitter } = require('node:events');

const lines = [];
const real = { log: console.log, error: console.error };
console.log = console.error = (...args) => lines.push(args.map(String).join(' '));
after(() => Object.assign(console, real));

async function failingHook(plugin, configKey, event, payload, url) {
  lines.length = 0;
  const bus = new EventEmitter();
  require(`../../plugins/${ plugin }`)(bus, null, { [configKey]: url }, null);
  bus.emit(event, payload);
  for (let i = 0; i < 100 && !lines.length; i++) await new Promise(r => setTimeout(r, 20));
  assert.strictEqual(lines.length, 1);
  return lines[0];
}

test('webhook failures log status, code and duration, nothing of the request', async () => {
  const server = http.createServer((req, res) => {
    req.resume();
    res.writeHead(503, { 'x-echo': 'header-secret', connection: 'close' }).end('body-secret');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${ server.address().port }/hook?token=url-secret`;
  const metadata = { sid: 'a1b2c3d4e5f6', key: 'k', name: 'private.pdf' };
  try {
    const up = await failingHook('file-uploaded-webhook', 'fileUploadedWebhook', 'fileUploaded', { metadata }, url);
    assert.match(up, /^\S+Z error webhook\.failed hook=file_uploaded status=503 cause=ERR_BAD_RESPONSE ms=\d+$/);
    for (const event of ['fileDownloaded', 'archiveDownloaded']) {
      const down = await failingHook('file-downloaded-webhook', 'fileDownloadedWebhook', event, { sid: 'a1b2c3d4e5f6', file: 'private.pdf' }, url);
      assert.match(down, /^\S+Z error webhook\.failed hook=file_downloaded status=503 cause=ERR_BAD_RESPONSE ms=\d+$/);
    }
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
  const refused = await failingHook('file-uploaded-webhook', 'fileUploadedWebhook', 'fileUploaded', { metadata }, url);
  assert.match(refused, /^\S+Z error webhook\.failed hook=file_uploaded cause=ECONNREFUSED .*ms=\d+$/);
});
