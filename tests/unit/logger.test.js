'use strict';

const { test, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createHash } = require('node:crypto');
const logger = require('../../lib/logger');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'psi-logger-'));
after(() => fs.rmSync(dir, { recursive: true, force: true }));

function capture(t) {
  const lines = [];
  t.mock.method(console, 'log', line => lines.push(line));
  return lines;
}

test('a line has time, level, event and fields', () => {
  const line = logger.format('info', 'upload.started', { via: 'tus', bytes: 12, gone: undefined, none: null }, new Date(0));
  assert.strictEqual(line, '1970-01-01T00:00:00.000Z info upload.started via=tus bytes=12');
});

test('line breaks, control characters and quotes in a value cannot forge or split a line', () => {
  const nasty = '1.2.3.4\r\n2026-01-01T00:00:00.000Z info auth.ok ip=1\u2028\u2029\u0085\u001b[2K\0\u202e" x=y';
  const line = logger.format('warn', 'auth.failed', { ip: nasty, scope: 'admin' });
  assert.match(line, /^[\x20-\x7e]+$/);
  // one quoted value that reads back as it was sent
  const [, quoted] = line.match(/ ip=("(?:[^"\\]|\\.)*") scope=admin$/);
  assert.strictEqual(JSON.parse(quoted), nasty);
  // a value that looks like another field is quoted too
  assert.match(logger.format('info', 'e', { a: 'b c=d' }), / a="b c=d"$/);
  assert.ok(logger.format('info', 'e', { a: 'x'.repeat(5000) }).length < 300);
});

test('a ref is short, stable, not a plain hash, and kept across restarts', () => {
  const sid = 'a1b2c3d4e5f6';
  logger.loadKey(dir);
  const ref = logger.ref(sid);
  assert.match(ref, /^[0-9a-f]{10}$/);
  assert.strictEqual(logger.ref(sid), ref);
  for (const algorithm of ['md5', 'sha1', 'sha256']) {
    assert.ok(!createHash(algorithm).update(sid).digest('hex').includes(ref));
  }
  assert.strictEqual(fs.statSync(path.join(dir, logger.KEY_FILE)).mode & 0o777, 0o600);

  const file = require.resolve('../../lib/logger');
  const cached = require.cache[file];
  delete require.cache[file];
  try {
    const restarted = require(file);
    assert.notStrictEqual(restarted.ref(sid), ref);
    restarted.loadKey(dir);
    assert.strictEqual(restarted.ref(sid), ref);
  } finally {
    require.cache[file] = cached;
  }
});

test('a data folder that cannot hold the key is no reason to fail', (t) => {
  const lines = capture(t);
  const file = path.join(dir, 'a-file');
  fs.writeFileSync(file, '');
  logger.loadKey(file);
  assert.match(lines[0], / warn log\.key_not_kept cause=E[A-Z]+/);
});

test('errors are logged by code and place, never by message', async () => {
  const err = await fs.promises.readFile(path.join(dir, 'secretsid', 'key.json')).catch(e => e);
  const fields = logger.errorFields(err);
  assert.strictEqual(fields.cause, 'ENOENT');
  assert.strictEqual(fields.syscall, 'open');
  assert.ok(!JSON.stringify(fields).includes('secretsid'));

  let parseError;
  try { JSON.parse('{"password":"hunter2"'); } catch (e) { parseError = e; }
  assert.strictEqual(logger.errorFields(parseError).cause, 'SyntaxError');

  const Store = require('../../lib/store');
  let own;
  try { new Store(dir).getFilename('..'); } catch (e) { own = e; }
  assert.match(logger.errorFields(own).at, /^lib\/store\.js:\d+$/);
  assert.deepStrictEqual(logger.errorFields({ code: 'A\nB', name: 'x y' }), { cause: 'unknown' });
  assert.deepStrictEqual(logger.errorFields(null), { cause: 'unknown' });
});

test('repeated lines are written once and summed up', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const lines = capture(t);
  for (let i = 0; i < 500; i++) logger.limited('a', 'warn', 'auth.failed', { req: `r${ i }`, ip: '1.1.1.1' });
  logger.limited('b', 'warn', 'auth.failed', { ip: '2.2.2.2' });
  assert.strictEqual(lines.length, 2);
  t.mock.timers.tick(60 * 1000);
  assert.strictEqual(lines.length, 3);
  assert.match(lines[2], / warn auth\.failed ip=1\.1\.1\.1 repeated=499$/);
  // the next minute starts anew
  logger.limited('a', 'warn', 'auth.failed', { ip: '1.1.1.1' });
  assert.strictEqual(lines.length, 4);
  logger.endLimitWindow();
});

test('a scan from many addresses is capped as well', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const lines = capture(t);
  for (let i = 0; i < 5000; i++) logger.limited(`ip${ i }`, 'warn', 'auth.failed', { ip: `ip${ i }` });
  assert.strictEqual(lines.length, logger.LIMIT_MAX_LINES);
  t.mock.timers.tick(60 * 1000);
  assert.strictEqual(lines.length, logger.LIMIT_MAX_LINES + 1);
  assert.match(lines.at(-1), new RegExp(` log\\.suppressed lines=${ 5000 - logger.LIMIT_MAX_LINES }$`));
});
