// Holder perk: free-bet drops. Every so often one seated token holder gets free-bet money.
// Free-bet money can only be bet, never withdrawn. When a free bet wins, only the winnings are paid
// (in the real currency); the free stake is not. A push returns it to the free-bet balance.
// Settings live in the database and are edited on the admin page.
import { bonusOf, toMinor } from './currencies.js';

// How much and how often (paid for by creator-fee income, so drops can't run the bankroll dry):
//   daily budget  = feePct % of the creator fees earned in the last 24 hours (+ fixedDailyUsd, default 0)
//                   optional cap: bankrollCapPct % of the bankroll per day (0 = off)
//   typical drop  = budget / dropsPerDay, kept between the smallest size and the 4th-biggest. So more
//                   income first means bigger drops; once they reach that size, more income means more drops.
//   each drop     = one of the fixed sizes ($0.50, $1, $2, $5, $10, $25): usually one near the typical
//                   size (smaller ones a bit more often), and with bigChancePct a "big drop" from the sizes
//                   well above it. Never more than what's left of today's budget.
//   spacing       = openHoursPerDay spread over the drops the budget pays for, counted only while the
//                   table is "open" (at least minHolders holders seated). A quiet table builds no drop time.
// Example: $500 fees/day x 20% = $100. 20 drops a day -> mostly $2-$5, the odd $10 or $25 big drop;
// over 8 open hours that's one every ~24 minutes. At $50 fees/day: $10 -> 20 drops of mostly 50 cents-$1.
export const DROP_DEFAULTS = {
  enabled: true,
  feePct: 20, // % of the last 24 h of creator-fee income that goes to drops
  fixedDailyUsd: 0, // extra daily budget on top (play-money tables, which have no fee income, use 50)
  bankrollCapPct: 0, // optional: at most this % of the bankroll per day (0 = no cap)
  dropsPerDay: 20, // aim for about this many drops a day; sizes scale with the budget
  sizesUsd: [0.5, 1, 2, 5, 10, 25], // the drop sizes there are
  bigChancePct: 5, // chance that a drop is a big one
  openHoursPerDay: 8, // how many hours a day the table is usually busy; drops are spread over them
  minHolders: 2, // drops only while at least this many holders are seated
  minTier: '', // lowest holder tier that can win a drop ('' = any holder)
};
const NUM_KEYS = ['feePct', 'fixedDailyUsd', 'bankrollCapPct', 'dropsPerDay', 'bigChancePct', 'openHoursPerDay', 'minHolders'];

export class Drops {
  /**
   * feeIncome24h: () => creator-fee income of the last 24 h, in minor units of the table currency.
   * bankroll: () => current bankroll in minor units, or null.
   */
  constructor({ db, ledger, config, table, players, feeIncome24h = () => 0, bankroll = () => null, priceUsd = () => null, onDrop = () => {}, random = Math.random, now = () => Date.now() }) {
    Object.assign(this, { db, ledger, cfg: config, table, players, feeIncome24h, bankroll, priceUsd, onDrop, random, now });
    this.bonus = bonusOf(config.currency);
    this.openMs = 0; // table-open time since the last drop
    this.gapMs = null; // open time until the next drop (randomised around the average)
    this.lastTick = null;
  }

  settings() {
    const raw = this.db.prepare("SELECT v FROM kv WHERE k = 'drops'").get()?.v;
    const defaults = { ...DROP_DEFAULTS, fixedDailyUsd: this.cfg.currency === 'PLAY' ? 50 : 0 };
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
    if (!(out.dropsPerDay >= 1)) throw new Error('Aim for at least one drop a day.');
    if (!(out.openHoursPerDay > 0 && out.openHoursPerDay <= 24)) throw new Error('Open hours per day must be between 1 and 24.');
    out.minHolders = Math.max(1, Math.round(out.minHolders));
    if (b.minTier !== undefined) {
      if (b.minTier && !this.players.tiers().some((t) => t.name === b.minTier)) throw new Error('No such tier.');
      out.minTier = b.minTier || '';
    }
    this.db.prepare("INSERT INTO kv (k, v) VALUES ('drops', ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v").run(JSON.stringify(out));
    this.gapMs = null;
    return this.status();
  }

  /** Today's budget (minor units): a share of fee income, plus any fixed amount, under the optional bankroll cap. */
  budget(s = this.settings()) {
    let b = Math.floor((this.feeIncome24h() * s.feePct) / 100) + (this.amountMinor(s.fixedDailyUsd) || 0);
    const br = this.bankroll();
    if (s.bankrollCapPct > 0 && br !== null) b = Math.min(b, Math.max(0, Math.floor((br * s.bankrollCapPct) / 100)));
    return b;
  }

  /** Typical drop size in dollars for today's budget. */
  typicalUsd(s = this.settings()) {
    const z = s.sizesUsd;
    const budgetUsd = this.budget(s) / this._unit();
    return Math.min(Math.max(budgetUsd / s.dropsPerDay, z[0]), z[Math.max(0, z.length - 3)]);
  }

  /** Average open time between drops (ms), or null when the budget can't pay for one. */
  averageGap(s = this.settings()) {
    const perDay = this.budget(s) / this._unit() / this.typicalUsd(s);
    if (!(perDay >= 1)) return null;
    return (s.openHoursPerDay * 3_600_000) / perDay;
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
    if (this.gapMs === null) this.gapMs = Math.round(avg * (0.5 + this.random())); // 50% to 150% of the average
    if (!this.isOpen(s)) return null; // quiet table: the clock stops
    this.openMs += dt;
    if (this.openMs < this.gapMs) return null;
    const r = this.dropNow();
    if (!r.skipped) {
      this.openMs = 0;
      this.gapMs = null;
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
    const left = this.budget(s) - this.droppedSince(this.now() - 86_400_000);
    const usd = this.pickUsd(s, left / this._unit());
    if (!usd) return { skipped: 'daily budget used' };
    const amount = this.amountMinor(usd);
    if (!amount) return { skipped: 'no price' };
    const pool = this.eligible();
    if (!pool.length) return { skipped: 'no eligible players' };
    const seat = pool[Math.floor(this.random() * pool.length)];
    this.ledger.credit(seat.userId, this.bonus, amount, 'drop');
    const drop = { userId: seat.userId, name: seat.name, amount, big: usd >= this.typicalUsd(s) * 3 };
    this.onDrop(drop);
    return drop;
  }

  status() {
    const s = this.settings();
    const budget = this.budget(s);
    const dropped = this.droppedSince(this.now() - 86_400_000);
    const avg = this.averageGap(s);
    const open = this.isOpen(s);
    return {
      settings: s,
      tiers: this.players.tiers().map((t) => t.name),
      currency: this.cfg.currency,
      feeIncome24h: this.feeIncome24h(),
      budgetMinor: budget,
      droppedToday: dropped,
      budgetLeft: Math.max(0, budget - dropped),
      averageMinutes: avg ? Math.round(avg / 60_000) : null,
      typicalUsd: avg ? +this.typicalUsd(s).toFixed(2) : null,
      dropsPerDay: avg ? Math.floor(budget / this._unit() / this.typicalUsd(s)) : 0,
      open,
      // estimate, if the table stays open from now on
      nextAt: s.enabled && avg && open ? this.now() + Math.max(0, (this.gapMs ?? avg) - this.openMs) : null,
      outstanding: this.outstanding(),
      eligibleNow: this.eligible().map((x) => x.name),
      seats: this.table.seats.map((x, i) => x && !x.leaving && { seat: i, name: x.name, tier: x.tier || null }).filter(Boolean),
      recent: this.recent(),
    };
  }
}
