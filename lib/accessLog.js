'use strict';
// wizard: the URLs in the access log. A link to a transfer works like a key and the links to
// delete one or to use an invite have a token, so only the fixed parts of a path are written.
// Everything else becomes its ref, the same short hash that the event log has (logger.js), and
// so does the visitor's address.
const morgan = require('morgan');
const { ref, addressRef } = require('./logger');

// Paths that can't have an id or token. What is not listed is always replaced.
const FIXED = new Set(['', 'admin', 'admin/data.json', 'config.json', 'favicon.ico', 'files', 'invites', 'lang.json', 'robots.txt']);
const STATIC_RE = /^(?:app|assets)\/(?:~[\w-]+\/)?[\w./-]+$/;
const ROUTES = new Set(['admin', 'delete', 'files', 'invites']);

function decode(text) {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

// <sid>, <sid>.json, or the names of files and archives: <sid>++<key>
const hide = segment => `[${ ref(decode(segment).split('++')[0].replace(/\.json$/, '')) }]`;

function safeUrl(url, { baseUrl, uploadAppPath }) {
  const pathname = String(url).split(/[?#]/)[0];
  for (const prefix of [uploadAppPath, baseUrl]) {
    if (pathname === prefix) return pathname;
    if (!prefix || !pathname.startsWith(prefix)) continue;
    const rest = pathname.slice(prefix.length);
    if (FIXED.has(rest) || STATIC_RE.test(rest)) return pathname;
    const segments = rest.split('/');
    const known = segments.length > 1 && ROUTES.has(segments[0]) ? 1 : 0;
    return prefix + segments.map((segment, i) => i < known || !segment ? segment : hide(segment)).join('/');
  }
  return hide(pathname);
}

// The container's health check and monitors ask for robots.txt all day. Only a failure is news.
const isRoutine = (req, res, { baseUrl }) =>
  res.statusCode < 400 && String(req.originalUrl || req.url).split(/[?#]/)[0] === `${ baseUrl }robots.txt`;

/** Express middleware that writes the access log. */
function accessLog(config) {
  // own names instead of morgan.token(), which would change them for everyone
  const tokens = Object.assign(Object.create(morgan), {
    url: req => safeUrl(req.originalUrl || req.url, config),
    referrer: req => {
      const from = req.headers.referer || req.headers.referrer;
      return URL.canParse(from) ? new URL(from).origin : undefined;
    },
    'remote-addr': req => addressRef(morgan['remote-addr'](req)),
  });
  const format = config.accessLog;
  const line = typeof morgan[format] === 'function' ? morgan[format] : morgan.compile(morgan[format] || format);
  return morgan((_, req, res) => line(tokens, req, res), { skip: (req, res) => isRoutine(req, res, config) });
}

module.exports = { accessLog, safeUrl };
