'use strict';
// wizard: one line per event on stdout: time, level, event name, then key=value fields.
//
// Every value is either a plain word or a quoted JSON string with everything outside
// printable ASCII escaped, so nothing a client sends can end the line or start a fake one.
// Transfer ids work like keys and link names can be guessed, so lines carry ref(id): a short
// HMAC. A plain hash would not do, the 48 bits of a random id are searched within hours.
const { AsyncLocalStorage } = require('node:async_hooks');
const { createHmac, randomBytes } = require('node:crypto');
const fs = require('fs');
const path = require('path');

const KEY_FILE = '.log-key';
const ROOT = path.join(__dirname, '..') + path.sep;
const MAX_VALUE = 200;
const BARE_RE = /^[A-Za-z0-9_.:/+-]+$/;
const isCode = value => typeof value === 'string' && /^[A-Za-z0-9_]{1,64}$/.test(value);

const LIMIT_WINDOW_MS = 60 * 1000;
const LIMIT_MAX_LINES = 60;

const context = new AsyncLocalStorage();
let key = randomBytes(32);

/** Keep the key of ref() in the data folder, so a transfer has the same ref after a restart. */
function loadKey(dir) {
  const file = path.join(dir, KEY_FILE);
  try {
    fs.mkdirSync(dir, { recursive: true });
    if (fs.existsSync(file)) {
      const stored = Buffer.from(fs.readFileSync(file, 'utf8').trim(), 'hex');
      if (stored.length === 32) {
        key = stored;
        return;
      }
    }
    fs.writeFileSync(file, key.toString('hex'), { mode: 0o600 });
  } catch (e) {
    log('warn', 'log.key_not_kept', errorFields(e));
  }
}

function ref(id) {
  return createHmac('sha256', key).update(String(id)).digest('hex').slice(0, 10);
}

/** The same for a visitor's address: requests of one visitor can be told apart, but not who it is. */
const addressRef = ip => ip ? ref(ip) : 'unknown';

function formatValue(value) {
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  const text = String(value).slice(0, MAX_VALUE);
  if (BARE_RE.test(text)) return text;
  return JSON.stringify(text)
    .replace(/[\u007f-\uffff]/g, c => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'));
}

function format(level, event, fields = {}, now = new Date()) {
  const all = { ...context.getStore(), ...fields };
  const parts = [now.toISOString(), level, event];
  for (const [name, value] of Object.entries(all)) {
    if (value === undefined || value === null) continue;
    parts.push(`${ name }=${ formatValue(value) }`);
  }
  return parts.join(' ');
}

function log(level, event, fields) {
  console.log(format(level, event, fields));
}

/**
 * What is safe to log of an error. Never its message: the one of a disk error has the path
 * with the transfer id, the one of a JSON error quotes the file, others quote the request.
 */
function errorFields(err) {
  const e = err || {};
  const fields = { cause: [e.code, e.name].find(isCode) || 'unknown' };
  if (isCode(e.syscall)) fields.syscall = e.syscall;
  // the first line of our own code in the stack, searched behind the message
  const stack = typeof e.stack === 'string' ? e.stack : '';
  const message = String(e.message || '');
  const start = stack.indexOf(message);
  const own = start === -1 ? null : stack.slice(start + message.length).split('\n')
    .find(line => line.includes(ROOT) && !line.includes('node_modules'));
  if (own) {
    const at = own.slice(own.indexOf(ROOT) + ROOT.length).match(/^([\w./-]+:\d+)/);
    if (at) fields.at = at[1];
  }
  return fields;
}

// Lines a scanner can cause at will: the first of a kind is written, the rest of the minute
// is counted and summed up in one line, and at most LIMIT_MAX_LINES kinds are told apart.
const limitedKinds = new Map();
let limitedRest = 0;
let limitTimer = null;

function endLimitWindow() {
  clearTimeout(limitTimer);
  limitTimer = null;
  for (const { level, event, fields, repeated } of limitedKinds.values()) {
    if (repeated) log(level, event, { ...fields, repeated });
  }
  if (limitedRest) log('warn', 'log.suppressed', { lines: limitedRest });
  limitedKinds.clear();
  limitedRest = 0;
}

function limited(kind, level, event, fields) {
  if (!limitTimer) limitTimer = setTimeout(() => context.exit(endLimitWindow), LIMIT_WINDOW_MS).unref();
  const id = `${ event }|${ kind }`;
  const seen = limitedKinds.get(id);
  if (seen) {
    seen.repeated += 1;
  } else if (limitedKinds.size >= LIMIT_MAX_LINES) {
    limitedRest += 1;
  } else {
    const { req, ...rest } = fields || {};
    limitedKinds.set(id, { level, event, fields: rest, repeated: 0 });
    log(level, event, fields);
  }
}

/** Express middleware: a short id per request, on req.id and on the lines logged for it. */
function requestId(req, res, next) {
  req.id = randomBytes(4).toString('hex');
  req.startedAt = Date.now();
  context.run({ req: req.id }, next);
}

module.exports = {
  info: (event, fields) => log('info', event, fields),
  warn: (event, fields) => log('warn', event, fields),
  error: (event, fields) => log('error', event, fields),
  limited, endLimitWindow, format, errorFields, loadKey, ref, addressRef, requestId,
  KEY_FILE, LIMIT_MAX_LINES,
};
