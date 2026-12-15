// Dynamic table limits for real-money (USDC) tables, recalculated every round from the two house wallets.
//
//   bankroll   = bankroll wallet USDC + player-funds wallet USDC - what players are owed (balances,
//                free-bet money, payouts not sent yet)
//   effective  = bankroll + inflowBoostHours x recent hourly creator-fee income (optional)
//   max bet    = effective x maxBetPct, kept between floorUsd and ceilingUsd
//   round cap  = effective x exposurePct: everything staked in one round (seats, doubles, splits,
//                Bet Behind) must fit under it, new bets that would go over are refused
//
// Settings live in the database and are edited on the admin page. All amounts are USDC base units ($1 = 1e6).
import { riskOfRuin, RISK_DEFAULTS } from '../public/risk.js';

export const BANKROLL_DEFAULTS = {
  maxBetPct: 2.5,
  floorUsd: 0.5, // the smallest chip
  ceilingUsd: 100,
  exposurePct: 10,
  inflowBoostHours: 0,
  ...RISK_DEFAULTS, // assumptions for the risk estimate shown on the admin page
};

export class Bankroll {
  constructor({ db, config, payments, now = () => Date.now() }) {
    this.db = db;
    this.cfg = config;
    this.payments = payments;
    this.now = now;
    this.houseBalance = null; // bankroll wallet USDC, refreshed in the background
    this.fundsBalance = null; // player-funds wallet USDC
    this.lastError = null;
  }

  settings() {
    const raw = this.db.prepare("SELECT v FROM kv WHERE k = 'bankroll'").get()?.v;
    return { ...BANKROLL_DEFAULTS, ...(raw ? JSON.parse(raw) : {}) };
  }

  saveSettings(patch) {
    const s = this.settings();
    for (const k of Object.keys(BANKROLL_DEFAULTS)) {
      if (!(k in patch)) continue;
      const v = Number(patch[k]);
      if (!Number.isFinite(v) || v < 0) throw new Error(`Bad value for ${k}.`);
      s[k] = v;
    }
    if (s.maxBetPct > 50 || s.exposurePct > 100) throw new Error('Percentages are too high.');
    if (s.ceilingUsd && s.ceilingUsd < s.floorUsd) throw new Error('The ceiling must be above the floor.');
    this.db.prepare("INSERT INTO kv (k, v) VALUES ('bankroll', ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v").run(JSON.stringify(s));
    return this.status();
  }

  async refresh() {
    try {
      this.houseBalance = await this.payments.usdcBalance(this.payments.house.publicKey);
      this.fundsBalance = this.payments.split ? await this.payments.usdcBalance(this.payments.funds.publicKey) : null;
      this.lastError = null;
    } catch (e) {
      this.lastError = e.message;
    }
  }

  owed() {
    return this.payments.owed();
  }

  /** Creator fees swapped to USDC in the bankroll wallet over the last 24 h, per hour. */
  inflowPerHour() {
    const s = this.db.prepare("SELECT COALESCE(SUM(usdc), 0) s FROM conversions WHERE wallet = 'bankroll' AND status = 'done' AND created_at >= ?").get(this.now() - 86_400_000).s;
    return Math.floor(s / 24);
  }

  /** Limits for the next round, in USDC base units. Null until the first balance read. */
  limits() {
    if (this.houseBalance === null) return null;
    const s = this.settings();
    const usd = (x) => Math.round(x * 1e6);
    // Two wallets: the bankroll wallet, plus whatever the player-funds wallet holds above what players are
    // owed (house winnings not yet settled; negative if the house lost since the last settlement).
    const total = this.houseBalance + (this.payments.split ? this.fundsBalance ?? 0 : 0);
    const bankroll = total - this.owed();
    const effective = Math.max(0, bankroll + Math.round(s.inflowBoostHours * this.inflowPerHour()));
    let max = Math.max(usd(s.floorUsd), Math.floor((effective * s.maxBetPct) / 100));
    if (s.ceilingUsd > 0) max = Math.min(max, usd(s.ceilingUsd));
    max = Math.floor(max / 1e5) * 1e5 || 1e5; // whole 10 cents
    const min = Math.min(usd(this.cfg.minBet), max);
    return { min, max, exposureCap: Math.floor((effective * s.exposurePct) / 100), bankroll, effective };
  }

  status() {
    const s = this.settings();
    const l = this.limits();
    const inflow = this.inflowPerHour();
    return {
      settings: s,
      houseBalance: this.houseBalance,
      fundsBalance: this.fundsBalance ?? null,
      split: this.payments.split,
      owed: this.owed(),
      inflowPerHour: inflow,
      limits: l,
      error: this.lastError,
      risk: riskOfRuin({ ...s, inflowPerHourPct: l && l.effective > 0 ? (inflow / l.effective) * 100 : 0 }),
    };
  }
}
