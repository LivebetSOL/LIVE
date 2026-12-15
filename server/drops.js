// Holder perk: free-bet drops. Every so often one seated token holder gets free-bet money.
// Free-bet money can only be bet, never withdrawn. When a free bet wins, only the winnings are paid
// (in the real currency); the free stake is not. A push returns it to the free-bet balance.
// Settings live in the database and are edited on the admin page.
import { bonusOf, toMinor } from './currencies.js';

export const DROP_DEFAULTS = {
  enabled: true,
  amountUsd: 5, // per drop (on a play-money table: chips)
  everyMinutes: 30, // average time between drops; the exact moment is random
  dailyBudgetUsd: 50, // most that can be dropped in any 24 hours
  minTier: '', // lowest holder tier that can win a drop ('' = any holder)
};

export class Drops {
  constructor({ db, ledger, config, table, players, priceUsd = () => null, onDrop = () => {}, random = Math.random, now = () => Date.now() }) {
    Object.assign(this, { db, ledger, cfg: config, table, players, priceUsd, onDrop, random, now });
    this.bonus = bonusOf(config.currency);
    this.nextAt = 0;
  }

  settings() {
    const raw = this.db.prepare("SELECT v FROM kv WHERE k = 'drops'").get()?.v;
    return { ...DROP_DEFAULTS, ...(raw ? JSON.parse(raw) : {}) };
  }

  saveSettings(b) {
    const cur = this.settings();
    const out = { ...cur };
    if (b.enabled !== undefined) out.enabled = !!b.enabled;
    for (const k of ['amountUsd', 'everyMinutes', 'dailyBudgetUsd']) {
      if (b[k] === undefined) continue;
      const v = Number(b[k]);
      if (!(v >= 0) || v > 1e6) throw new Error(`Bad value for ${k}.`);
      out[k] = v;
    }
    if (out.everyMinutes < 1) throw new Error('Drops can be at most once a minute.');
    if (b.minTier !== undefined) {
      if (b.minTier && !this.players.tiers().some((t) => t.name === b.minTier)) throw new Error('No such tier.');
      out.minTier = b.minTier || '';
    }
    this.db.prepare("INSERT INTO kv (k, v) VALUES ('drops', ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v").run(JSON.stringify(out));
    this.nextAt = 0;
    return this.status();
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

  /** Called every few seconds. Drops when the random timer is up. */
  tick() {
    const s = this.settings();
    if (!s.enabled || !(s.amountUsd > 0)) return null;
    const t = this.now();
    if (!this.nextAt) this.nextAt = t + this._gap(s);
    if (t < this.nextAt) return null;
    this.nextAt = t + this._gap(s);
    return this.dropNow();
  }

  _gap(s) {
    return Math.round(s.everyMinutes * 60_000 * (0.5 + this.random())); // 50% to 150% of the average
  }

  /** Give one drop to a random eligible seated holder. Returns what happened. */
  dropNow() {
    const s = this.settings();
    const amount = this.amountMinor(s.amountUsd);
    if (!amount) return { skipped: 'no price' };
    const budget = this.amountMinor(s.dailyBudgetUsd);
    if (budget !== null && this.droppedSince(this.now() - 86_400_000) + amount > budget) return { skipped: 'daily budget used' };
    const pool = this.eligible();
    if (!pool.length) return { skipped: 'no eligible players' };
    const seat = pool[Math.floor(this.random() * pool.length)];
    this.ledger.credit(seat.userId, this.bonus, amount, 'drop');
    const drop = { userId: seat.userId, name: seat.name, amount };
    this.onDrop(drop);
    return drop;
  }

  status() {
    const s = this.settings();
    return {
      settings: s,
      tiers: this.players.tiers().map((t) => t.name),
      currency: this.cfg.currency,
      droppedToday: this.droppedSince(this.now() - 86_400_000),
      budgetMinor: this.amountMinor(s.dailyBudgetUsd),
      outstanding: this.outstanding(),
      eligibleNow: this.eligible().map((x) => x.name),
      nextAt: this.nextAt || null,
      recent: this.recent(),
    };
  }
}
