'use strict';

const { test, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawnSync } = require('node:child_process');
const { Totals, report, FILE, FLUSH_DELAY, MAX_HOLD } = require('../../lib/totals');
const Store = require('../../lib/store');
const DB = require('../../lib/db');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'psi-totals-'));
after(() => fs.rmSync(root, { recursive: true, force: true }));
let n = 0;
const newDir = () => {
  const dir = path.join(root, String(n++));
  fs.mkdirSync(dir);
  return dir;
};
const read = dir => JSON.parse(fs.readFileSync(path.join(dir, FILE), 'utf8')).days;
const today = () => new Date().toISOString().slice(0, 10);
const DAY = 24 * 3600 * 1000;

test('counts survive a restart and are added up', async () => {
  const dir = newDir();
  const first = new Totals(dir);
  first.add('uploads');
  first.add('uploadBytes', 1000);
  first.add('storageErrors', 1, 'ENOSPC');
  await first.flush();
  const second = new Totals(dir);
  second.add('uploads');
  second.add('uploadBytes', 500);
  second.add('storageErrors', 2, 'ENOSPC');
  second.flushSync();
  assert.deepStrictEqual(read(dir), { [today()]: { uploads: 2, uploadBytes: 1500, storageErrors: { ENOSPC: 3 } } });
  assert.deepStrictEqual(fs.readdirSync(dir), [FILE], 'no temp files are left');
});

test('parallel counting and writing loses and doubles nothing', async () => {
  const dir = newDir();
  const totals = new Totals(dir);
  const flushes = [];
  for (let i = 0; i < 200; i++) {
    totals.add('downloads');
    flushes.push(totals.flush());
    if (i % 10 === 0) await new Promise(setImmediate);
  }
  // the process ends while a batch is being written
  totals.add('downloads');
  flushes.push(totals.flush());
  await new Promise(setImmediate);
  totals.add('downloads');
  totals.flushSync();
  assert.strictEqual(read(dir)[today()].downloads, 202);
  await Promise.all(flushes);
  assert.strictEqual(read(dir)[today()].downloads, 202);
  assert.deepStrictEqual(fs.readdirSync(dir), [FILE]);
});

test('a reader never sees a partly written file', async () => {
  const dir = newDir();
  const totals = new Totals(dir);
  let writing = true;
  const reader = (async () => {
    while (writing) {
      if (fs.existsSync(path.join(dir, FILE))) read(dir);
      await new Promise(setImmediate);
    }
  })();
  for (let i = 0; i < 50; i++) {
    totals.add('uploads');
    await totals.flush();
  }
  writing = false;
  await reader;
  assert.strictEqual(read(dir)[today()].uploads, 50);
});

test('a failed write throws nowhere and is made up for later', async (t) => {
  const dir = newDir();
  const errors = [];
  const totals = new Totals(dir, { onError: e => errors.push(e.code) });
  const full = () => Object.assign(new Error('disk full'), { code: 'ENOSPC', syscall: 'open' });
  const open = t.mock.method(fs.promises, 'open', async () => { throw full(); });
  const openSync = t.mock.method(fs, 'openSync', () => { throw full(); });
  totals.add('uploads');
  await totals.flush();
  totals.flushSync();
  assert.deepStrictEqual(errors, ['ENOSPC', 'ENOSPC']);
  assert.deepStrictEqual(fs.readdirSync(dir), []);
  open.mock.restore();
  openSync.mock.restore();
  totals.add('uploads');
  await totals.flush();
  assert.strictEqual(read(dir)[today()].uploads, 2);
});

test('a damaged file is set aside and counting goes on', async () => {
  const dir = newDir();
  fs.writeFileSync(path.join(dir, FILE), '{"version":1,"da');
  const errors = [];
  const totals = new Totals(dir, { onError: e => errors.push(e.name) });
  totals.add('uploads');
  await totals.flush();
  assert.deepStrictEqual(errors, ['SyntaxError']);
  assert.strictEqual(read(dir)[today()].uploads, 1);
  assert.strictEqual(fs.readFileSync(path.join(dir, `${ FILE }.damaged`), 'utf8'), '{"version":1,"da');
});

test('days beyond the limit are dropped, the rest is kept', async () => {
  const dir = newDir();
  const day = ago => new Date(Date.now() - ago * DAY).toISOString().slice(0, 10);
  fs.writeFileSync(path.join(dir, FILE), JSON.stringify({
    version: 1,
    days: { [day(3)]: { uploads: 3 }, [day(2)]: { uploads: 2 }, [day(1)]: { uploads: 1, unknown: 7, failed: -1 }, bad: { uploads: 9 } },
  }));
  const totals = new Totals(dir, { keepDays: 3 });
  totals.add('uploads', 5);
  await totals.flush();
  assert.deepStrictEqual(read(dir), { [day(2)]: { uploads: 2 }, [day(1)]: { uploads: 1 }, [day(0)]: { uploads: 5 } });
  assert.strictEqual(new Totals(dir, { keepDays: NaN }).keepDays, 400);
});

test('counts belong to the UTC day they happened on', async (t) => {
  const dir = newDir();
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.parse('2026-03-01T23:59:59Z') });
  const totals = new Totals(dir);
  totals.add('uploads');
  t.mock.timers.setTime(Date.parse('2026-03-02T00:00:01Z'));
  totals.add('uploads');
  totals.flushSync();
  assert.deepStrictEqual(read(dir), { '2026-03-01': { uploads: 1 }, '2026-03-02': { uploads: 1 } });
});

test('transfers are written in one batch, failed sign-ins wait for the disk to run', (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  const totals = new Totals(newDir());
  const flush = t.mock.method(totals, 'flush', () => {
    clearTimeout(totals.timer);
    totals.timer = null;
    totals.pending = {};
  });
  for (let i = 0; i < 100; i++) totals.add('uploads');
  t.mock.timers.tick(FLUSH_DELAY);
  assert.strictEqual(flush.mock.callCount(), 1);

  totals.add('failedSignIns');
  totals.add('rateLimits');
  t.mock.timers.tick(MAX_HOLD - 1000);
  assert.strictEqual(flush.mock.callCount(), 1, 'the disk is left asleep');
  totals.diskAwake();
  assert.strictEqual(flush.mock.callCount(), 2);
  totals.diskAwake();
  assert.strictEqual(flush.mock.callCount(), 2, 'nothing to write');

  totals.add('failedSignIns');
  t.mock.timers.tick(MAX_HOLD);
  assert.strictEqual(flush.mock.callCount(), 3, 'a day at most');
  totals.add('failedSignIns');
  totals.add('downloads');
  t.mock.timers.tick(FLUSH_DELAY);
  assert.strictEqual(flush.mock.callCount(), 4, 'they go along with a transfer');
});

test('switched off, nothing is counted or written', async () => {
  const dir = newDir();
  const totals = new Totals(dir, { enabled: false });
  totals.add('uploads');
  totals.diskAwake();
  await totals.flush();
  totals.flushSync();
  assert.strictEqual(totals.timer, null);
  assert.deepStrictEqual(fs.readdirSync(dir), []);
});

test('the db neither lists nor expires the file, and the store does not serve it', async () => {
  const dir = newDir();
  const totals = new Totals(dir);
  totals.add('uploads');
  await totals.flush();
  const store = new Store(dir);
  const db = new DB(dir, store);
  db.init();
  await new Promise(r => setTimeout(r, 50));
  assert.deepStrictEqual({ ...db.db }, {});
  for (const fid of [FILE, '.daily-totals', `${ FILE }++00000000-0000-4000-8000-000000000001`]) {
    await assert.rejects(store.info(fid), { status: 404 });
  }
});

test('cli.js totals prints the last days without starting the server', () => {
  const dir = newDir();
  const env = { ...process.env, PSITRANSFER_UPLOAD_DIR: dir };
  const cli = path.join(__dirname, '../../cli.js');
  const run = (...args) => execFileSync(process.execPath, [cli, 'totals', ...args], { env, encoding: 'utf8' });
  assert.match(run(), /No daily totals/);
  assert.deepStrictEqual(fs.readdirSync(dir), [], 'the command only reads');

  const totals = new Totals(dir);
  totals.add('uploads', 3);
  totals.add('uploadBytes', 2500000);
  totals.add('storageErrors', 4, 'ENOSPC');
  totals.flushSync();
  const lines = run('2').trimEnd().split('\n');
  assert.strictEqual(lines.length, 4, 'title, two days, total');
  assert.match(lines[2], new RegExp(`^${ today() } +3 +2\\.5 MB +0 .*ENOSPC:4$`));
  assert.match(lines[3], /^total +3 +2\.5 MB/);
  assert.deepStrictEqual(Object.values(JSON.parse(run('2', '--json')))[1], { uploads: 3, uploadBytes: 2500000, storageErrors: { ENOSPC: 4 } });

  const bad = spawnSync(process.execPath, [cli, 'totals', 'many'], { env, encoding: 'utf8' });
  assert.strictEqual(bad.status, 1);
  assert.match(bad.stderr, /Usage/);
  assert.throws(() => report(dir, ['0']), /Usage/);
});
