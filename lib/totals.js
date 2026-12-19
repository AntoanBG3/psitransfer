'use strict';
// wizard: anonymous totals per UTC day in one small file in the upload directory.
//
// Only counts are kept: no ids, names, addresses or tokens. Like .invites.json and .wake the
// file lies beside the bucket folders. The db only reads folders, and a download needs both
// <name> and <name>.json, so it is never listed, served or cleaned up as a transfer.
//
// Counts are collected in memory and added to the file in batches. The disk sleeps when idle
// (see wakeStorage.js), so a batch is written when the disk is in use anyway: shortly after a
// transfer, after a wake-up, or on shutdown. Failed sign-ins alone wait for one of those, for
// a day at most. What is still in memory is lost when the process is killed.
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const { randomUUID } = require('node:crypto');

const FILE = '.daily-totals.json';
const FLUSH_DELAY = 10 * 1000;
const MAX_HOLD = 24 * 3600 * 1000;
const DEFAULT_KEEP_DAYS = 400;

const COUNTERS = [
  'uploads', 'uploadBytes', 'downloads', 'downloadBytes', 'aborted', 'failed',
  'failedSignIns', 'rateLimits', 'deletions', 'expiries',
];
// counted without the disk being involved
const NO_DISK = new Set(['failedSignIns', 'rateLimits', 'storageErrors']);
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const CODE_RE = /^E[A-Z0-9_]{1,30}$/;

const utcDay = time => new Date(time).toISOString().slice(0, 10);
const isCount = n => Number.isSafeInteger(n) && n > 0;

function addTo(days, day, name, n, code) {
  const entry = days[day] || (days[day] = {});
  if (name === 'storageErrors') {
    const codes = entry.storageErrors || (entry.storageErrors = {});
    codes[code] = (codes[code] || 0) + n;
  } else {
    entry[name] = (entry[name] || 0) + n;
  }
}

/** Add the counts of `from` to `days`, skipping anything that is not one. */
function merge(days, from) {
  for (const [day, entry] of Object.entries(from || {})) {
    if (!DAY_RE.test(day) || !entry || typeof entry !== 'object') continue;
    for (const name of COUNTERS) {
      if (isCount(entry[name])) addTo(days, day, name, entry[name]);
    }
    for (const [code, n] of Object.entries(entry.storageErrors || {})) {
      if (CODE_RE.test(code) && isCount(n)) addTo(days, day, 'storageErrors', n, code);
    }
  }
  return days;
}

const parse = raw => merge({}, JSON.parse(raw).days);

class Totals {
  constructor(dir, { enabled = true, keepDays = DEFAULT_KEEP_DAYS, onError = () => {} } = {}) {
    this.file = path.join(path.resolve(dir), FILE);
    this.enabled = enabled;
    this.keepDays = Number.isInteger(keepDays) && keepDays > 0 ? keepDays : DEFAULT_KEEP_DAYS;
    this.onError = onError;
    this.pending = {};
    // the batch an unfinished flush() is writing
    this.writing = null;
    this.queue = Promise.resolve();
    this.timer = null;
    this.due = 0;
  }

  add(name, n = 1, code) {
    if (!this.enabled || !isCount(n)) return;
    addTo(this.pending, utcDay(Date.now()), name, n, code);
    this._flushWithin(NO_DISK.has(name) ? MAX_HOLD : FLUSH_DELAY);
  }

  /** The disk is spinning: write what has been waiting for that. */
  diskAwake() {
    if (Object.keys(this.pending).length) this.flush();
  }

  _flushWithin(ms) {
    const due = Date.now() + ms;
    if (this.timer && this.due <= due) return;
    clearTimeout(this.timer);
    this.due = due;
    this.timer = setTimeout(() => this.flush(), ms).unref();
  }

  /** The file's new content, with the days beyond the limit dropped. */
  _content(raw, batch) {
    const days = merge(raw === null ? {} : parse(raw), batch);
    const oldest = utcDay(Date.now() - (this.keepDays - 1) * 24 * 3600 * 1000);
    const kept = Object.keys(days).filter(day => day >= oldest).sort().map(day => [day, days[day]]);
    return JSON.stringify({ version: 1, days: Object.fromEntries(kept) }, null, 2);
  }

  /** Never rejects: what could not be written is kept for the next time. */
  flush() {
    this.queue = this.queue.then(() => this._flush()).catch(e => this.onError(e));
    return this.queue;
  }

  async _flush() {
    clearTimeout(this.timer);
    this.timer = null;
    if (!Object.keys(this.pending).length) return;
    const batch = this.writing = this.pending;
    this.pending = {};
    const tmp = `${ this.file }.${ randomUUID() }.tmp`;
    try {
      const raw = await fsp.readFile(this.file, 'utf8').catch(ifMissing);
      const handle = await fsp.open(tmp, 'w');
      try {
        await handle.writeFile(this._contentOrRestart(raw, batch));
        await handle.sync();
      } finally {
        await handle.close();
      }
      // flushSync() has taken the batch over
      if (this.writing !== batch) return await fsp.unlink(tmp).catch(() => {});
      // sync, so flushSync() can tell whether the batch has been written
      fs.renameSync(tmp, this.file);
      this.writing = null;
    } catch (e) {
      if (this.writing === batch) {
        this.writing = null;
        merge(this.pending, batch);
        this._flushWithin(MAX_HOLD);
      }
      await fsp.unlink(tmp).catch(() => {});
      throw e;
    }
  }

  /** For the end of the process, where nothing asynchronous finishes any more. */
  flushSync() {
    const batch = merge(merge({}, this.writing), this.pending);
    if (!Object.keys(batch).length) return;
    this.writing = null;
    this.pending = {};
    const tmp = `${ this.file }.${ randomUUID() }.tmp`;
    try {
      let raw = null;
      try { raw = fs.readFileSync(this.file, 'utf8'); } catch (e) { ifMissing(e); }
      const fd = fs.openSync(tmp, 'w');
      try {
        fs.writeFileSync(fd, this._contentOrRestart(raw, batch));
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      fs.renameSync(tmp, this.file);
    } catch (e) {
      merge(this.pending, batch);
      try { fs.unlinkSync(tmp); } catch {}
      this.onError(e);
    }
  }

  /** A damaged file is set aside instead of stopping the counting for good. */
  _contentOrRestart(raw, batch) {
    try {
      return this._content(raw, batch);
    } catch (e) {
      fs.renameSync(this.file, `${ this.file }.damaged`);
      this.onError(e);
      return this._content(null, batch);
    }
  }
}

function ifMissing(e) {
  if (e.code !== 'ENOENT') throw e;
  return null;
}

function formatBytes(n) {
  const units = ['B', 'kB', 'MB', 'GB', 'TB'];
  let i = 0;
  while (n >= 1000 && i < units.length - 1) { n /= 1000; i++; }
  return `${ i ? n.toFixed(1) : n } ${ units[i] }`;
}

const COLUMNS = [
  ['day', (e, day) => day],
  ['uploads', e => e.uploads],
  ['uploaded', e => formatBytes(e.uploadBytes || 0)],
  ['downloads', e => e.downloads],
  ['downloaded', e => formatBytes(e.downloadBytes || 0)],
  ['aborted', e => e.aborted],
  ['failed', e => e.failed],
  ['bad sign-ins', e => e.failedSignIns],
  ['rate limited', e => e.rateLimits],
  ['deleted', e => e.deletions],
  ['expired', e => e.expiries],
  ['storage errors', e => Object.entries(e.storageErrors || {}).map(([c, n]) => `${ c }:${ n }`).join(' ')],
];

/** `node cli.js totals [days] [--json]`: only reads the file. Returns the text to print. */
function report(dir, args = [], now = Date.now()) {
  const json = args.includes('--json');
  const [count = '7', ...rest] = args.filter(a => a !== '--json');
  if (!/^[1-9]\d{0,4}$/.test(count) || rest.length) {
    throw new Error('Usage: node cli.js totals [days] [--json]');
  }
  let raw = null;
  try { raw = fs.readFileSync(path.join(path.resolve(dir), FILE), 'utf8'); } catch (e) { ifMissing(e); }
  const stored = raw === null ? {} : parse(raw);
  const days = [];
  for (let i = +count - 1; i >= 0; i--) days.push(utcDay(now - i * 24 * 3600 * 1000));
  if (json) {
    return JSON.stringify(Object.fromEntries(days.map(day => [day, stored[day] || {}])), null, 2);
  }
  if (raw === null) return 'No daily totals have been written yet.';

  const sum = {};
  days.forEach(day => merge(sum, { '0000-00-00': stored[day] }));
  const rows = [
    COLUMNS.map(([title]) => title),
    ...days.map(day => COLUMNS.map(([, cell]) => String(cell(stored[day] || {}, day) || 0))),
    COLUMNS.map(([, cell]) => String(cell(sum['0000-00-00'] || {}, 'total') || 0)),
  ];
  const widths = COLUMNS.map((_, i) => Math.max(...rows.map(row => row[i].length)));
  return rows.map(row => row
    .map((cell, i) => i && i < row.length - 1 ? cell.padStart(widths[i]) : cell.padEnd(widths[i]))
    .join('  ').trimEnd()).join('\n');
}

module.exports = { Totals, report, FILE, FLUSH_DELAY, MAX_HOLD, DEFAULT_KEEP_DAYS };
