'use strict';

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const { randomBytes, randomUUID } = require('node:crypto');
const events = require('./events');

const INVITES_FILE = '.invites.json';
const DEFAULT_TTL_SECONDS = 24 * 3600;
const MAX_TTL_SECONDS = 30 * 24 * 3600;

class Invites {
  constructor(uploadDir) {
    this.uploadDir = path.resolve(uploadDir);
    this.filePath = path.join(this.uploadDir, INVITES_FILE);
    this.invites = Object.create(null);
    this._load();
  }

  _load() {
    try {
      if (!fs.existsSync(this.filePath)) return;
      const raw = JSON.parse(fs.readFileSync(this.filePath, 'utf8'));
      if (raw && typeof raw === 'object') {
        for (const [token, entry] of Object.entries(raw)) {
          if (token && entry && typeof entry === 'object') {
            this.invites[token] = entry;
          }
        }
      }
      this.prune();
    } catch (e) {
      events.failed('invites.load', e);
    }
  }

  async _save() {
    await fsp.mkdir(this.uploadDir, { recursive: true });
    const tmp = `${ this.filePath }.${ randomUUID() }.tmp`;
    try {
      await fsp.writeFile(tmp, JSON.stringify(this.invites, null, 2));
      await fsp.rename(tmp, this.filePath);
    } catch (e) {
      await fsp.unlink(tmp).catch(() => {});
      events.failed('invites.save', e);
      throw e;
    }
  }

  prune(now = Date.now()) {
    let changed = false;
    for (const token of Object.keys(this.invites)) {
      const inv = this.invites[token];
      if (!inv || inv.expiresAt <= now || inv.uses >= inv.maxUses) {
        if (inv && inv.expiresAt <= now) events.invite('expired', token, { uses: inv.uses });
        delete this.invites[token];
        changed = true;
      }
    }
    return changed;
  }

  async create(opts = {}) {
    this.prune();
    const token = randomBytes(24).toString('base64url');
    const now = Date.now();
    const rawTtl = Number(opts.expiresIn);
    const ttlSeconds = Number.isFinite(rawTtl) && rawTtl > 0
      ? Math.min(rawTtl, MAX_TTL_SECONDS)
      : DEFAULT_TTL_SECONDS;
    const rawMaxUses = Number(opts.maxUses);
    const maxUses = Number.isInteger(rawMaxUses) && rawMaxUses >= 1 && rawMaxUses <= 100
      ? rawMaxUses
      : 1;
    const maxFileSize = Number.isFinite(Number(opts.maxFileSize)) && Number(opts.maxFileSize) > 0
      ? Math.floor(Number(opts.maxFileSize))
      : null;
    const maxBucketSize = Number.isFinite(Number(opts.maxBucketSize)) && Number(opts.maxBucketSize) > 0
      ? Math.floor(Number(opts.maxBucketSize))
      : null;
    const retention = typeof opts.retention === 'string' && opts.retention.length > 0
      ? opts.retention
      : null;
    const label = typeof opts.label === 'string'
      ? opts.label.trim().slice(0, 120)
      : '';

    const entry = {
      token,
      createdAt: now,
      expiresAt: now + ttlSeconds * 1000,
      maxUses,
      uses: 0,
      activeSids: [],
      maxFileSize,
      maxBucketSize,
      retention,
      label,
    };

    this.invites[token] = entry;
    await this._save();
    events.invite('created', token, { max_uses: maxUses, ttl: Math.round(ttlSeconds) });
    return { ...entry };
  }

  get(token) {
    if (typeof token !== 'string' || !token) return null;
    this.prune();
    return this.invites[token] || null;
  }

  list() {
    if (this.prune()) {
      this._save().catch(() => {});
    }
    return Object.values(this.invites).map(inv => ({ ...inv }));
  }

  /**
   * Checks whether the invite authorizes uploading into `sid`.
   * Single-use invites bind to one active bucket sid so multi-file uploads succeed
   * and are consumed once the bucket is locked (or PUT completes).
   */
  canUseForSid(token, sid) {
    const inv = this.get(token);
    if (!inv) return null;
    if (inv.activeSids && inv.activeSids.includes(sid)) return inv;
    const remaining = inv.maxUses - inv.uses - (inv.activeSids ? inv.activeSids.length : 0);
    if (remaining <= 0) return null;
    if (!inv.activeSids) inv.activeSids = [];
    inv.activeSids.push(sid);
    events.invite('reserved', token, { sid });
    this._save().catch(() => {});
    return inv;
  }

  async consume(token, sid) {
    const inv = this.get(token);
    if (!inv) return false;
    if (inv.activeSids && sid) {
      const idx = inv.activeSids.indexOf(sid);
      if (idx !== -1) inv.activeSids.splice(idx, 1);
    }
    inv.uses += 1;
    events.invite('used', token, { sid, uses: inv.uses, max_uses: inv.maxUses });
    if (inv.uses >= inv.maxUses) {
      delete this.invites[token];
    }
    await this._save();
    return true;
  }

  releaseSid(token, sid) {
    const inv = this.get(token);
    if (!inv || !inv.activeSids || !sid) return;
    const idx = inv.activeSids.indexOf(sid);
    if (idx !== -1) {
      inv.activeSids.splice(idx, 1);
      events.invite('released', token, { sid });
      this._save().catch(() => {});
    }
  }

  async revoke(token) {
    if (typeof token !== 'string' || !this.invites[token]) return false;
    delete this.invites[token];
    events.invite('revoked', token);
    await this._save();
    return true;
  }
}

module.exports = Invites;
module.exports.INVITES_FILE = INVITES_FILE;
