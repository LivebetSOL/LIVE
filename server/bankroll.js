// Dynamic table limits for SOL tables, recalculated every round from the house wallet.
//
//   bankroll   = house wallet balance - what players are owed (balances, free-bet money, pending payouts) - reserve
//   effective  = bankroll + inflowBoostHours x recent hourly creator-fee income (optional)
//   max bet    = effective x maxBetPct, kept between floorUsd and ceilingUsd
//   round cap  = effective x exposurePct: everything staked in one round (seats, doubles, splits,
//                Bet Behind) must fit under it, new bets that would go over are refused
//
// Settings live in the database and are edited on the admin page.
import { LAMPORTS_PER_SOL } from './solanaTx.js';
import { riskOfRuin, RISK_DEFAULTS } from '../public/risk.js';

export const BANKROLL_DEFAULTS = {
  maxBetPct: 2.5,
  floorUsd: 0.1,
  ceilingUsd: 100,
  exposurePct: 10,
  inflowBoostHours: 0,
  solUsdFallback: 150, // used when the price feed is unreachable
  ...RISK_DEFAULTS, // assumptions for the risk estimate shown on the admin page
};

const PRICE_URL = 'https://api.coingecko.com/api/v3/simple/price?ids=solana&vs_currencies=usd';

export class Bankroll {
  constructor({ db, config, payments, fetchPrice, now = () => Date.now() }) {
    this.db = db;
    this.cfg = config;
    this.payments = payments;
    this.now = now;
    this.fetchPrice = fetchPrice || (async () => (await (await fetch(PRICE_URL)).json()).solana.usd);
    this.houseBalance = null; // lamports, refreshed in the background
    this.price = null; // USD per SOL
    this.priceAt = 0;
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
      const { value } = await this.payments.rpc('getBalance', [this.payments.house.publicKey, { commitment: 'confirmed' }]);
      this.houseBalance = value;
      this.fundsBalance = this.payments.split ? (await this.payments.rpc('getBalance', [this.payments.funds.publicKey, { commitment: 'confirmed' }])).value : null;
      this.lastError = null;
    } catch (e) {
      this.lastError = e.message;
    }
    if (this.now() - this.priceAt > 10 * 60_000) {
      try {
        const p = Number(await this.fetchPrice());
        if (p > 0) this.price = p;
      } catch {}
      this.priceAt = this.now();
    }
  }

  solUsd() {
    return this.price || this.settings().solUsdFallback;
  }

  owed() {
    const balances = this.db.prepare("SELECT COALESCE(SUM(balance), 0) s FROM accounts WHERE currency IN ('SOL', 'SOL_BONUS')").get().s; // free-bet money counts too
    const payouts = this.db.prepare("SELECT COALESCE(SUM(lamports), 0) s FROM withdrawals WHERE status IN ('review', 'queued', 'sent')").get().s;
    return balances + payouts;
  }

  /** Confirmed creator-fee sweeps over the last 24 h, per hour (lamports). */
  inflowPerHour() {
    const s = this.db.prepare("SELECT COALESCE(SUM(lamports), 0) s FROM sweeps WHERE status = 'confirmed' AND created_at >= ?").get(this.now() - 86_400_000).s;
    return Math.floor(s / 24);
  }

  /** Limits for the next round, in lamports. Null until the first balance read. */
  limits() {
    if (this.houseBalance === null) return null;
    const s = this.settings();
    const usd = (x) => Math.round((x / this.solUsd()) * LAMPORTS_PER_SOL);
    // Two wallets: the bankroll wallet, plus whatever the player-funds wallet holds above what players are
    // owed (house winnings not yet settled; negative if the house lost since the last settlement).
    const total = this.houseBalance + (this.payments.split ? this.fundsBalance ?? 0 : 0);
    const reserves = (this.payments.split ? 2 : 1) * Math.round(this.cfg.houseReserve * LAMPORTS_PER_SOL);
    const bankroll = total - this.owed() - reserves;
    const effective = Math.max(0, bankroll + Math.round(s.inflowBoostHours * this.inflowPerHour()));
    let max = Math.max(usd(s.floorUsd), Math.floor((effective * s.maxBetPct) / 100));
    if (s.ceilingUsd > 0) max = Math.min(max, usd(s.ceilingUsd));
    max = Math.floor(max / 1e6) * 1e6 || 1e6; // whole 0.001 SOL
    const min = Math.min(Math.round(this.cfg.minBet * LAMPORTS_PER_SOL), max);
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
      solUsd: this.solUsd(),
      priceLive: !!this.price,
      limits: l,
      error: this.lastError,
      risk: riskOfRuin({ ...s, inflowPerHourPct: l && l.effective > 0 ? (inflow / l.effective) * 100 : 0 }),
    };
  }
}
