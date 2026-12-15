// Player protection and compliance hooks for real-money play.
// Everything here is switched by config: geo-blocking and KYC are off by default and are only hooks;
// player-set limits, cool-off and self-exclusion work out of the box.
import { CURRENCIES } from './currencies.js';

const DAY = 86_400_000;
const WINDOWS = { day: DAY, week: 7 * DAY, month: 30 * DAY };
const GAME_REASONS = ['bet', 'bet-cancel', 'behind', 'behind-cancel', 'double', 'split', 'payout', 'void-refund'];
const LIMIT_KEYS = ['deposit_day', 'deposit_week', 'deposit_month', 'loss_day', 'loss_week', 'loss_month'];

export class Compliance {
  constructor({ db, config, currency = 'USDC', now = () => Date.now() }) {
    this.db = db;
    this.cfg = config;
    this.currency = currency;
    this.now = now;
  }

  audit(userId, kind, detail) {
    this.db.prepare('INSERT INTO audit (user_id, kind, detail, created_at) VALUES (?, ?, ?, ?)').run(userId, kind, detail ? JSON.stringify(detail) : null, this.now());
  }

  // ---------- geo (hook, off by default) ----------
  /** Country code from the proxy in front of the app (Cloudflare sends CF-IPCountry). */
  countryFrom(headers = {}) {
    return String(headers['cf-ipcountry'] || headers['x-country'] || '').toUpperCase() || null;
  }

  geoCheck(country) {
    if (!this.cfg.geoBlockEnabled) return;
    if (country && this.cfg.blockedCountries.includes(country)) throw new Error('Real-money play is not available in your region.');
  }

  // ---------- KYC (hook, off by default) ----------
  /** Plug a provider in here later (it would set player_limits.kyc_level from a webhook). */
  kycCheck(userId) {
    if (!this.cfg.kycEnabled) return;
    if (this.row(userId).kyc_level < 1) throw new Error('Please verify your account before playing for real money.');
  }

  // ---------- limits ----------
  row(userId) {
    let r = this.db.prepare('SELECT * FROM player_limits WHERE user_id = ?').get(userId);
    if (!r) {
      this.db.prepare('INSERT INTO player_limits (user_id) VALUES (?)').run(userId);
      r = this.db.prepare('SELECT * FROM player_limits WHERE user_id = ?').get(userId);
    }
    // Raised limits take effect only after the delay.
    if (r.pending && this.now() - r.pending_at >= this.cfg.limitIncreaseDelayHours * 3_600_000) {
      const p = JSON.parse(r.pending);
      const sets = Object.keys(p).map((k) => `${k} = ?`).join(', ');
      this.db.prepare(`UPDATE player_limits SET ${sets}, pending = NULL, pending_at = NULL WHERE user_id = ?`).run(...Object.values(p), userId);
      this.audit(userId, 'limits-raised', p);
      return this.row(userId);
    }
    return r;
  }

  limits(userId) {
    const r = this.row(userId);
    const out = { excludedUntil: r.excluded_until, ageConfirmed: !!r.age_confirmed_at, pending: r.pending ? JSON.parse(r.pending) : null };
    out.pendingFrom = r.pending ? r.pending_at + this.cfg.limitIncreaseDelayHours * 3_600_000 : null;
    for (const k of LIMIT_KEYS) out[k] = r[k];
    out.usage = {};
    for (const w of Object.keys(WINDOWS)) out.usage[w] = { deposited: this.deposited(userId, WINDOWS[w]), lost: this.lost(userId, WINDOWS[w]) };
    return out;
  }

  /** Set limits (minor units of the table currency, null = no limit). Lower limits apply now; higher or removed ones after the delay. */
  setLimits(userId, wanted) {
    const r = this.row(userId);
    const now = {};
    const later = r.pending ? JSON.parse(r.pending) : {};
    for (const k of LIMIT_KEYS) {
      if (!(k in wanted)) continue;
      const v = wanted[k] === null || wanted[k] === '' ? null : Number(wanted[k]);
      if (v !== null && (!Number.isSafeInteger(v) || v < 0)) throw new Error('Bad limit.');
      const cur = r[k];
      const tighter = v !== null && (cur === null || v <= cur);
      if (tighter) {
        now[k] = v;
        delete later[k];
      } else if (v !== cur) later[k] = v;
    }
    if (Object.keys(now).length) {
      const sets = Object.keys(now).map((k) => `${k} = ?`).join(', ');
      this.db.prepare(`UPDATE player_limits SET ${sets} WHERE user_id = ?`).run(...Object.values(now), userId);
    }
    const hasLater = Object.keys(later).length > 0;
    this.db.prepare('UPDATE player_limits SET pending = ?, pending_at = ? WHERE user_id = ?').run(hasLater ? JSON.stringify(later) : null, hasLater ? this.now() : null, userId);
    this.audit(userId, 'limits-set', { now, later });
    return this.limits(userId);
  }

  /** Cool-off (hours) or self-exclusion (days). Cannot be shortened. */
  exclude(userId, ms) {
    if (!(ms >= 3_600_000)) throw new Error('Pick a period.');
    const until = Math.max(this.row(userId).excluded_until, this.now() + ms);
    this.db.prepare('UPDATE player_limits SET excluded_until = ? WHERE user_id = ?').run(until, userId);
    this.audit(userId, 'excluded', { until });
    return until;
  }

  confirmAge(userId) {
    this.row(userId);
    this.db.prepare('UPDATE player_limits SET age_confirmed_at = ? WHERE user_id = ?').run(this.now(), userId);
    this.audit(userId, 'age-confirmed', { minAge: this.cfg.minAge });
  }

  // ---------- usage ----------
  _sum(userId, since, reasons) {
    const q = `SELECT COALESCE(SUM(l.delta), 0) s FROM ledger l JOIN accounts a ON a.id = l.account_id
               WHERE a.user_id = ? AND a.currency = ? AND l.created_at >= ? AND l.reason IN (${reasons.map(() => '?').join(',')})`;
    return this.db.prepare(q).get(userId, this.currency, since, ...reasons).s;
  }

  deposited(userId, windowMs) {
    return this._sum(userId, this.now() - windowMs, ['deposit']);
  }

  /** Net game loss in the window (stakes on the table count as lost until settled). */
  lost(userId, windowMs) {
    return Math.max(0, -this._sum(userId, this.now() - windowMs, GAME_REASONS));
  }

  // ---------- checks ----------
  /** May this player play or deposit real money at all right now? */
  canPlay(userId, country) {
    const r = this.row(userId);
    if (r.excluded_until > this.now()) throw new Error(`Your break is active until ${new Date(r.excluded_until).toUTCString()}.`);
    if (!r.age_confirmed_at) throw new Error(`Confirm you are ${this.cfg.minAge} or older first.`);
    this.geoCheck(country);
    this.kycCheck(userId);
  }

  /** Called before any extra stake is taken (bet, double, split). */
  checkStake(userId, extra, country) {
    this.canPlay(userId, country);
    const r = this.row(userId);
    for (const w of Object.keys(WINDOWS)) {
      const lim = r['loss_' + w];
      if (lim !== null && lim !== undefined && this.lost(userId, WINDOWS[w]) + extra > lim) throw new Error(`That would go over your ${w === 'day' ? 'daily' : w + 'ly'} loss limit.`);
    }
  }

  checkDeposit(userId, amount, country) {
    this.canPlay(userId, country);
    const r = this.row(userId);
    for (const w of Object.keys(WINDOWS)) {
      const lim = r['deposit_' + w];
      if (lim !== null && lim !== undefined && this.deposited(userId, WINDOWS[w]) + amount > lim) throw new Error(`That would go over your ${w === 'day' ? 'daily' : w + 'ly'} deposit limit.`);
    }
    const site = Math.round(this.cfg.maxDepositPerDay * 10 ** (CURRENCIES[this.currency]?.decimals ?? 6));
    if (site > 0 && this.deposited(userId, DAY) + amount > site) throw new Error('That is over the daily deposit cap.');
  }
}
