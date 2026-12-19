'use strict';

const { test, beforeEach, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Writable, Readable } = require('node:stream');

const logger = require('../../lib/logger');
const Store = require('../../lib/store');
const DB = require('../../lib/db');
const Invites = require('../../lib/invites');
const { wakeStorage, MIN_INTERVAL } = require('../../lib/wakeStorage');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'psi-storage-log-'));
const lines = [];
const realLog = console.log;
console.log = line => lines.push(String(line));
after(() => {
  console.log = realLog;
  fs.rmSync(dir, { recursive: true, force: true });
});
beforeEach(() => {
  logger.endLimitWindow();
  lines.length = 0;
});

const KEY = '00000000-0000-4000-8000-00000000000a';
let wakeClock = Date.now();
const diskError = (code, syscall = 'open') => Object.assign(
  new Error(`${ code }: something, ${ syscall } '/data/somesid/${ KEY }'`), { code, syscall });
const errorLines = event => lines.filter(l => l.includes(` error ${ event } `));
const noIds = (...ids) => {
  for (const id of ids) assert.ok(!lines.join('\n').includes(id), `${ id } is not logged`);
};

test('the store logs disk errors with a ref and passes them on', async (t) => {
  const store = new Store(dir);
  for (const code of ['EROFS', 'EACCES', 'ENOSPC']) {
    const m = t.mock.method(fs.promises, 'writeFile', async () => { throw diskError(code); });
    const sid = `sid${ code.toLowerCase() }`;
    await assert.rejects(store.create(`${ sid }++${ KEY }`), { code });
    m.mock.restore();
    const [line] = errorLines('storage.error').slice(-1);
    assert.match(line, new RegExp(`op=create cause=${ code } syscall=open .*transfer=${ logger.ref(sid) } file=${ logger.ref(KEY) }$`));
    noIds(sid, KEY);
  }
  assert.strictEqual(errorLines('storage.error').length, 3);
});

test('a disk that fills up during an upload is logged', async (t) => {
  const store = new Store(dir);
  const fid = `fullsid++${ KEY }`;
  await store.create(fid, { uploadLength: 4, metadata: {} });
  t.mock.method(fs, 'createWriteStream', () => new Writable({ write: (c, e, cb) => cb(diskError('ENOSPC', 'write')) }));
  await assert.rejects(store.append(fid, Readable.from([Buffer.from('data')]), 0), { code: 'ENOSPC' });
  assert.match(errorLines('storage.error')[0], /op=append cause=ENOSPC syscall=write/);
});

test('missing files and impossible ids are no disk errors', async () => {
  const store = new Store(dir);
  fs.writeFileSync(path.join(dir, '.wake'), '');
  for (const fid of [`none++${ KEY }`, 'x'.repeat(300), `.wake++${ KEY }`]) {
    await assert.rejects(store.info(fid), { status: 404 });
  }
  assert.deepStrictEqual(lines, []);
});

test('a failing wake-up write is logged, a working one tells the listeners', async (t) => {
  const { onWake } = require('../../lib/wakeStorage');
  const next = () => new Promise(resolve => onWake(resolve));
  const wake = where => {
    wakeClock += 2 * MIN_INTERVAL;
    const woken = next();
    wakeStorage(where, wakeClock);
    return woken;
  };
  assert.strictEqual(await wake(dir), null);
  assert.deepStrictEqual(lines, []);
  assert.strictEqual((await wake(path.join(dir, 'nope'))).code, 'ENOENT');
  assert.match(errorLines('storage.error')[0], /op=wake cause=ENOENT syscall=open/);
  logger.endLimitWindow();
  t.mock.method(fs, 'fsync', (fd, cb) => cb(diskError('EROFS', 'fsync')));
  await wake(dir);
  assert.match(errorLines('storage.error')[1], /op=wake cause=EROFS syscall=fsync/);
});

test('expired files are logged, failed cleanups once and not every minute', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const store = new Store(dir);
  const db = new DB(fs.mkdtempSync(path.join(dir, 'gc-')), store);
  db.init();
  const old = { createdAt: '1000', retention: '60' };
  db.add('expiredsid', KEY, { metadata: { ...old, sid: 'expiredsid', key: KEY } });
  t.mock.timers.tick(60 * 1000);
  await new Promise(r => setTimeout(r, 50));
  assert.strictEqual(db.get('expiredsid'), undefined);
  assert.ok(lines.some(l => l.includes(` info transfer.expired transfer=${ logger.ref('expiredsid') } file=`)));

  const unlink = t.mock.method(fs.promises, 'unlink', async () => { throw diskError('EROFS', 'unlink'); });
  db.add('stucksid', KEY, { isPartial: true, metadata: { ...old, sid: 'stucksid', key: KEY } });
  for (let i = 0; i < 3; i++) {
    t.mock.timers.tick(60 * 1000);
    await new Promise(r => setTimeout(r, 20));
  }
  assert.strictEqual(unlink.mock.callCount(), 3);
  assert.strictEqual(errorLines('storage.error').length, 1);
  assert.strictEqual(errorLines('transfer.expiry_failed').length, 1);
  assert.match(errorLines('transfer.expiry_failed')[0], /cause=EROFS/);
  unlink.mock.restore();
  t.mock.timers.tick(60 * 1000);
  await new Promise(r => setTimeout(r, 50));
  assert.ok(lines.some(l => l.includes(`transfer.expired transfer=${ logger.ref('stucksid') }`) && l.endsWith('partial=true')));
  noIds('expiredsid', 'stucksid', KEY);
});

test('an unreadable upload folder is logged before the start fails', (t) => {
  t.mock.method(fs, 'readdirSync', () => { throw diskError('EACCES', 'scandir'); });
  assert.throws(() => new DB(dir, new Store(dir)).init(), /db initialization failed/);
  assert.match(errorLines('storage.error')[0], /op=load cause=EACCES syscall=scandir/);
});

test('the life of an invite is logged without its token', async (t) => {
  const inviteDir = fs.mkdtempSync(path.join(dir, 'invites-'));
  const invites = new Invites(inviteDir);
  const { token } = await invites.create({ maxUses: 2, label: 'secret label' });
  invites.canUseForSid(token, 'bucketone');
  invites.releaseSid(token, 'bucketone');
  invites.releaseSid(token, 'bucketone');
  invites.canUseForSid(token, 'buckettwo');
  await invites.consume(token, 'buckettwo');
  await invites.revoke(token);
  const short = await invites.create({ expiresIn: 1 });
  invites.prune(Date.now() + 2000);
  assert.strictEqual(invites.get(short.token), null);

  const invite = `invite=${ logger.ref(token) }`;
  assert.deepStrictEqual(lines.map(l => l.slice(l.indexOf('info '))), [
    `info invite.created ${ invite } max_uses=2 ttl=86400`,
    `info invite.reserved ${ invite } transfer=${ logger.ref('bucketone') }`,
    `info invite.released ${ invite } transfer=${ logger.ref('bucketone') }`,
    `info invite.reserved ${ invite } transfer=${ logger.ref('buckettwo') }`,
    `info invite.used ${ invite } transfer=${ logger.ref('buckettwo') } uses=1 max_uses=2`,
    `info invite.revoked ${ invite }`,
    `info invite.created invite=${ logger.ref(short.token) } max_uses=1 ttl=1`,
    `info invite.expired invite=${ logger.ref(short.token) } uses=0`,
  ]);
  noIds(token, short.token, 'bucketone', 'secret label');
});

test('invites that cannot be saved or read are logged without their content', async (t) => {
  const inviteDir = fs.mkdtempSync(path.join(dir, 'invites-'));
  const invites = new Invites(inviteDir);
  t.mock.method(fs.promises, 'writeFile', async () => { throw diskError('ENOSPC', 'write'); });
  await assert.rejects(invites.create({}), { code: 'ENOSPC' });
  assert.ok(!lines.some(l => l.includes('invite.created')));
  assert.match(errorLines('storage.error')[0], /op=invites\.save cause=ENOSPC/);
  assert.match(errorLines('invites.save_failed')[0], /cause=ENOSPC/);

  fs.writeFileSync(path.join(inviteDir, '.invites.json'), 'sometoken');
  new Invites(inviteDir);
  assert.match(errorLines('invites.load_failed')[0], /cause=SyntaxError/);
  noIds('sometoken');
});
