// Holder perk: free-bet drops. Every so often one seated token holder gets free-bet money.
// Free-bet money can only be bet, never withdrawn. When a free bet wins, only the winnings are paid
// (in the real currency); the free stake is not. A push returns it to the free-bet balance.
// Settings live in the database and are edited on the admin page.
import { bonusOf, toMinor } from './currencies.js';

// How much and how often. Solana moves fast, so everything runs on a short rolling window
// (windowMinutes, default 60) instead of a day:
//   window budget = feePct % of the creator fees received in the last window (+ fixedUsd per window)
//                   optional cap: bankrollCapPct % of the bankroll per window (0 = off)
//   carry-over    = budget not dropped stays available for one more window, then it lapses.
//                   available now = budget earned in the last two windows - drops in the last two windows
//   typical drop  = available / dropsPerWindow, kept between the smallest size and the 4th-biggest. So more
//                   income first means bigger drops; once they reach that size, more income means more drops.
//   each drop     = one of the fixed sizes ($0.50, $1, $2, $5, $10, $25): usually one near the typical
//                   size (smaller ones a bit more often), and with bigChancePct a "big drop" from the sizes
//                   well above it. Never more than what's available.
//   spacing       = what's available is spread over the next window, counting only time while the table
//                   is "open" (at least minHolders holders seated). A quiet table builds no drop time.
// Example: $25 of fees in the last hour x 20% = $5 -> 3 drops of mostly $1-$2, one every ~20 minutes.
// A $200 fee hour -> $40 -> $5 drops every ~8 minutes, now and then a $10 or $25 big drop.
export const DROP_DEFAULTS = {
  enabled: true,
  windowMinutes: 60, // the rolling window: fees in the last window pay for drops in the next one
  feePct: 20, // % of the window's creator-fee income that goes to drops
  fixedUsd: 0, // extra budget per window (play-money tables, which have no fee income, use 5)
  bankrollCapPct: 0, // optional: at most this % of the bankroll per window (0 = no cap)
  dropsPerWindow: 3, // aim for about this many drops per window; sizes scale with the budget
  sizesUsd: [0.5, 1, 2, 5, 10, 25], // the drop sizes there are
  bigChancePct: 5, // chance that a drop is a big one
  minHolders: 2, // drops only while at least this many holders are seated
  minTier: '', // lowest holder tier that can win a drop ('' = any holder)
};
const NUM_KEYS = ['windowMinutes', 'feePct', 'fixedUsd', 'bankrollCapPct', 'dropsPerWindow', 'bigChancePct', 'minHolders'];

export class Drops {
  /**
   * feeIncome(since): creator-fee income received since that time (ms), in minor units of the table currency.
   * bankroll: () => current bankroll in minor units, or null.
   */
  constructor({ db, ledger, config, table, players, feeIncome = () => 0, bankroll = () => null, priceUsd = () => null, onDrop = () => {}, random = Math.random, now = () => Date.now() }) {
    Object.assign(this, { db, ledger, cfg: config, table, players, feeIncome, bankroll, priceUsd, onDrop, random, now });
    this.bonus = bonusOf(config.currency);
    this.openMs = 0; // table-open time since the last drop
    this.gapFactor = null; // the next gap is the average gap times this (0.5 to 1.5)
    this.lastTick = null;
  }

  settings() {
    const raw = this.db.prepare("SELECT v FROM kv WHERE k = 'drops'").get()?.v;
    const defaults = { ...DROP_DEFAULTS, fixedUsd: this.cfg.currency === 'PLAY' ? 5 : 0 };
    const saved = raw ? JSON.parse(raw) : {};
    const out = { ...defaults };
    for (const k of Object.keys(DROP_DEFAULTS)) if (k in saved) out[k] = saved[k]; // older saved keys are ignored
    return out;
  }

  saveSettings(b) {
    const out = { ...this.settings() };
    if (b.enabled !== undefined) out.enabled = !!b.enabled;
    for (const k of NUM_KEYS) {
      if (b[k] === undefined) continue;
      const v = Number(b[k]);
      if (!(v >= 0) || v > 1e6) throw new Error(`Bad value for ${k}.`);
      out[k] = v;
    }
    if (out.feePct > 100 || out.bankrollCapPct > 100 || out.bigChancePct > 100) throw new Error('Percentages go up to 100.');
    if (b.sizesUsd !== undefined) {
      const sizes = (Array.isArray(b.sizesUsd) ? b.sizesUsd : String(b.sizesUsd).split(',')).map(Number).filter((x) => x > 0).sort((x, y) => x - y);
      if (!sizes.length || sizes.some((x) => !(x >= 0.5) || Math.round(x * 100) !== x * 100)) throw new Error('Drop sizes: dollar amounts from 0.50 up, separated by commas.');
      out.sizesUsd = [...new Set(sizes)];
    }
    if (!(out.windowMinutes >= 5 && out.windowMinutes <= 1440)) throw new Error('The budget window must be 5 to 1440 minutes.');
    if (!(out.dropsPerWindow >= 1)) throw new Error('Aim for at least one drop per window.');
    out.minHolders = Math.max(1, Math.round(out.minHolders));
    if (b.minTier !== undefined) {
      if (b.minTier && !this.players.tiers().some((t) => t.name === b.minTier)) throw new Error('No such tier.');
      out.minTier = b.minTier || '';
    }
    this.db.prepare("INSERT INTO kv (k, v) VALUES ('drops', ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v").run(JSON.stringify(out));
    this.gapFactor = null;
    return this.status();
  }

  _windowMs(s = this.settings()) {
    return s.windowMinutes * 60_000;
  }

  /** Budget earned by fees since `since`, covering `windows` windows of the fixed amount and cap. */
  _earned(s, since, windows) {
    let b = Math.floor((this.feeIncome(since) * s.feePct) / 100) + windows * (this.amountMinor(s.fixedUsd) || 0);
    const br = this.bankroll();
    if (s.bankrollCapPct > 0 && br !== null) b = Math.min(b, windows * Math.max(0, Math.floor((br * s.bankrollCapPct) / 100)));
    return b;
  }

  /** This window's budget (minor units): a share of the last window's fee income, plus any fixed amount. */
  budget(s = this.settings()) {
    return this._earned(s, this.now() - this._windowMs(s), 1);
  }

  /** What can be dropped right now: the budget of the last two windows (one window of carry-over), minus what was dropped in them. */
  available(s = this.settings()) {
    const since = this.now() - 2 * this._windowMs(s);
    return Math.max(0, this._earned(s, since, 2) - this.droppedSince(since));
  }

  /** Typical drop size in dollars for what's available. */
  typicalUsd(s = this.settings()) {
    const z = s.sizesUsd;
    const usd = this.available(s) / this._unit();
    return Math.min(Math.max(usd / s.dropsPerWindow, z[0]), z[Math.max(0, z.length - 3)]);
  }

  /** Average open time between drops (ms), or null when nothing available pays for a drop. */
  averageGap(s = this.settings()) {
    const count = this.available(s) / this._unit() / this.typicalUsd(s);
    if (!(count >= 1)) return null;
    return this._windowMs(s) / count;
  }

  /** A random drop size in dollars, from the fixed sizes: mostly near the typical size, now and then a big one. */
  pickUsd(s = this.settings(), leftUsd = Infinity) {
    const typ = this.typicalUsd(s);
    const sizes = s.sizesUsd.filter((x) => x <= leftUsd + 1e-9);
    if (!sizes.length) return 0;
    const bigOnes = sizes.filter((x) => x >= typ * 2);
    const normal = sizes.filter((x) => x < typ * 2);
    const big = bigOnes.length && (!normal.length || this.random() * 100 < s.bigChancePct);
    const pool = big ? bigOnes : normal;
    // near the typical size, leaning small; among big ones, smaller is likelier
    const w = pool.map((x) => (big ? 1 / x : 1 / (1 + 2 * Math.abs(Math.log(x / typ))) * (x <= typ ? 1.3 : 1)));
    let r = this.random() * w.reduce((a, x) => a + x, 0);
    for (const [i, x] of pool.entries()) if ((r -= w[i]) <= 0) return x;
    return pool[pool.length - 1];
  }

  _unit() {
    return 10 ** (this.cfg.currency === 'PLAY' ? 2 : 6);
  }

  /** Drop size in minor units of the table currency, or null if there is no price. */
  amountMinor(usd) {
    if (['PLAY', 'USDC'].includes(this.cfg.currency)) return toMinor(this.cfg.currency, usd); // dollar currencies
    const p = this.priceUsd();
    if (!p) return null;
    return toMinor(this.cfg.currency, usd / p);
  }

  droppedSince(t) {
    return this.db
      .prepare("SELECT COALESCE(SUM(l.delta), 0) s FROM ledger l JOIN accounts a ON a.id = l.account_id WHERE a.currency = ? AND l.reason = 'drop' AND l.created_at >= ?")
      .get(this.bonus, t).s;
  }

  recent(limit = 20) {
    return this.db
      .prepare("SELECT l.delta amount, l.created_at at, u.id userId, u.name FROM ledger l JOIN accounts a ON a.id = l.account_id JOIN users u ON u.id = a.user_id WHERE a.currency = ? AND l.reason = 'drop' ORDER BY l.id DESC LIMIT ?")
      .all(this.bonus, limit);
  }

  outstanding() {
    return this.db.prepare('SELECT COALESCE(SUM(balance), 0) s FROM accounts WHERE currency = ?').get(this.bonus).s;
  }

  /** Seated players who hold the token, at or above the minimum tier. */
  eligible() {
    const s = this.settings();
    const need = s.minTier ? this.players.tierRank(s.minTier) : -1;
    const out = [];
    for (const seat of this.table.seats) {
      if (!seat || seat.leaving) continue;
      const h = this.players.cache.get(seat.userId)?.info;
      if (!h?.ok) continue;
      if (need >= 0 && !(this.players.tierRank(h.tier) >= need)) continue;
      out.push(seat);
    }
    return out;
  }

  /** True while enough holders are seated for drops to run. */
  isOpen(s = this.settings()) {
    return this.eligible().length >= s.minHolders;
  }

  /** Called every few seconds. Counts open time and drops when the (randomised) gap is used up. */
  tick() {
    const s = this.settings();
    const t = this.now();
    const dt = this.lastTick === null ? 0 : Math.min(t - this.lastTick, 60_000);
    this.lastTick = t;
    if (!s.enabled) return null;
    const avg = this.averageGap(s);
    if (!avg) return null;
    if (this.gapFactor === null) this.gapFactor = 0.5 + this.random(); // 50% to 150% of the average
    if (!this.isOpen(s)) return null; // quiet table: the clock stops
    this.openMs += dt;
    if (this.openMs < avg * this.gapFactor) return null; // the average follows the budget as fees come in
    const r = this.dropNow();
    if (!r.skipped) {
      this.openMs = 0;
      this.gapFactor = null;
    }
    return r;
  }

  /** Admin: give a drop of a chosen size to whoever sits in a chosen seat (any seated player). */
  dropManual(seatIdx, usd) {
    const seat = this.table.seats[Number(seatIdx)];
    if (!seat || seat.leaving) throw new Error('Nobody is sitting in that seat.');
    const v = Number(usd);
    if (!(v >= 0.5) || v > 1000) throw new Error('Pick an amount from $0.50 to $1,000.');
    const amount = this.amountMinor(v);
    this.ledger.credit(seat.userId, this.bonus, amount, 'drop');
    const drop = { userId: seat.userId, name: seat.name, amount, big: v >= 10, manual: true };
    this.onDrop(drop);
    return drop;
  }

  /** Give one drop of a random size to a random eligible seated holder. Returns what happened. */
  dropNow() {
    const s = this.settings();
    const usd = this.pickUsd(s, this.available(s) / this._unit());
    if (!usd) return { skipped: 'budget used' };
    const amount = this.amountMinor(usd);
    if (!amount) return { skipped: 'no price' };
    const pool = this.eligible();
    if (!pool.length) return { skipped: 'no eligible players' };
    // a VIP sitting in the VIP seat has double odds
    const vipSeats = this.cfg.vipSeats || [];
    const w = pool.map((x) => (x.vip && vipSeats.includes(this.table.seats.indexOf(x)) ? 2 : 1));
    let r = this.random() * w.reduce((a, x) => a + x, 0);
    let seat = pool[pool.length - 1];
    for (const [i, x] of pool.entries()) if ((r -= w[i]) < 0) { seat = x; break; }
    this.ledger.credit(seat.userId, this.bonus, amount, 'drop');
    const drop = { userId: seat.userId, name: seat.name, amount, big: usd >= this.typicalUsd(s) * 3 };
    this.onDrop(drop);
    return drop;
  }

  status() {
    const s = this.settings();
    const budget = this.budget(s);
    const w = this._windowMs(s);
    const avg = this.averageGap(s);
    const available = this.available(s);
    const open = this.isOpen(s);
    return {
      settings: s,
      tiers: this.players.tiers().map((t) => t.name),
      currency: this.cfg.currency,
      windowMinutes: s.windowMinutes,
      feeIncome: this.feeIncome(this.now() - w), // fees in the last window
      budgetMinor: budget, // this window's share
      available, // incl. what's carried over from the window before
      droppedWindow: this.droppedSince(this.now() - w),
      dropped24h: this.droppedSince(this.now() - 86_400_000),
      averageMinutes: avg ? Math.max(1, Math.round(avg / 60_000)) : null,
      typicalUsd: avg ? +this.typicalUsd(s).toFixed(2) : null,
      dropsPerWindow: avg ? Math.floor(w / avg) : 0,
      open,
      // estimate, if the table stays open from now on
      nextAt: s.enabled && avg && open ? this.now() + Math.max(0, avg * (this.gapFactor ?? 1) - this.openMs) : null,
      outstanding: this.outstanding(),
      eligibleNow: this.eligible().map((x) => x.name),
      seats: this.table.seats.map((x, i) => x && !x.leaving && { seat: i, name: x.name, tier: x.tier || null }).filter(Boolean),
      recent: this.recent(),
    };
  }
}
