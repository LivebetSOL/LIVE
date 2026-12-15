// Players: who may bet, holder tiers and perks, profiles and stats.
//
// Betting needs a token holder. Two ways in:
//   1. Phantom sign-in: the signed-in wallet is checked for the token.
//   2. Username + password account: the wallet their first deposit came from is checked. That deposit is
//      made through the site, signed in Phantom and tagged with a code only this account was given, so
//      it proves the wallet is theirs. Nobody can type in a wallet address. On a play-money table there
//      are no deposits, so accounts there need a wallet sign-in to pass the token check.
// Guests can watch and chat only.
import { sanitizeName } from './auth.js';
import { tokenBalance as defaultTokenBalance, tokenSupply as defaultTokenSupply } from './solana.js';

export const AVATARS = ['🂡', '🃏', '♠️', '♥️', '♦️', '♣️', '🎲', '🔥', '💎', '🚀', '🐺', '🦊', '🐸', '👑', '🌙', '⚡'];

export class Players {
  constructor({ db, ledger, config, real, tokenBalance = defaultTokenBalance, tokenSupply = defaultTokenSupply }) {
    this.db = db;
    this.ledger = ledger;
    this.cfg = config;
    this.real = real;
    this.tokenBalance = tokenBalance;
    this.tokenSupply = tokenSupply;
    this.cache = new Map(); // userId -> { at, info }
  }

  get(id) {
    return this.db.prepare('SELECT * FROM users WHERE id = ?').get(id) || null;
  }

  kind(u) {
    return u.wallet ? 'wallet' : u.username ? 'account' : 'guest';
  }

  /** The wallet whose token balance counts for this player, or null. */
  holderWallet(u) {
    if (u.wallet) return u.wallet;
    if (u.funding_wallet && u.funding_verified) return u.funding_wallet;
    return null;
  }

  /** Wallet that withdrawals go to: the sign-in wallet, or an account's proven deposit wallet. */
  payoutWallet(u) {
    return u.wallet || (u.funding_verified ? u.funding_wallet : null);
  }

  /** Holding rules: minimum % of supply to play, and tiers by % of supply. Saved from /admin. */
  rules() {
    const raw = this.db.prepare("SELECT v FROM kv WHERE k = 'holding'").get()?.v;
    const saved = raw ? JSON.parse(raw) : {};
    return { minPct: saved.minPct ?? this.cfg.minHoldPct, vipPct: saved.vipPct ?? this.cfg.vipMinPct, tiers: saved.tiers ?? this.cfg.holderTiers };
  }

  saveRules(b) {
    const cur = this.rules();
    const out = { ...cur };
    if (b.minPct !== undefined) {
      const v = Number(b.minPct);
      if (!(v >= 0 && v <= 100)) throw new Error('Minimum hold must be between 0 and 100%.');
      out.minPct = v;
    }
    if (b.vipPct !== undefined) {
      const v = Number(b.vipPct);
      if (!(v > 0 && v <= 100)) throw new Error('The VIP seat threshold must be between 0 and 100% of supply.');
      out.vipPct = v;
    }
    if (b.tiers !== undefined) {
      if (!Array.isArray(b.tiers) || !b.tiers.length || b.tiers.length > 6) throw new Error('Give 1 to 6 tiers.');
      out.tiers = b.tiers.map((t) => {
        const name = String(t.name || '').replace(/[^\p{L}\p{N} ]/gu, '').trim().slice(0, 14);
        const pct = Number(t.pct);
        const cashbackPct = Number(t.cashbackPct || 0);
        if (!name) throw new Error('Every tier needs a name.');
        if (!(pct >= 0 && pct <= 100)) throw new Error(`${name}: % of supply must be 0 to 100.`);
        if (!(cashbackPct >= 0 && cashbackPct <= 50)) throw new Error(`${name}: cashback must be 0 to 50%.`);
        return { name, pct, cashbackPct };
      }).sort((a, b) => a.pct - b.pct);
      if (new Set(out.tiers.map((t) => t.name)).size !== out.tiers.length) throw new Error('Tier names must be different.');
    }
    this.db.prepare("INSERT INTO kv (k, v) VALUES ('holding', ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v").run(JSON.stringify(out));
    this.cache.clear();
    return out;
  }

  tiers() {
    return this.rules().tiers;
  }

  tierFor(share) {
    let tier = null;
    for (const t of this.tiers()) if (share >= t.pct) tier = t;
    return tier;
  }

  tierRank(name) {
    return this.tiers().findIndex((t) => t.name === name);
  }

  /** { wallet, amount, tier, ok, reason }. Cached for a minute per player. */
  async holder(u, { fresh = false, maxAgeMs = 60_000 } = {}) {
    const hit = this.cache.get(u.id);
    if (!fresh && hit && Date.now() - hit.at < maxAgeMs && hit.wallet === this.holderWallet(u)) return hit.info;
    const info = await this._holder(u, fresh ? 0 : maxAgeMs);
    this.cache.set(u.id, { at: Date.now(), wallet: this.holderWallet(u), info });
    return info;
  }

  async _holder(u, maxAgeMs = 60_000) {
    if (this.kind(u) === 'guest') return { ok: false, amount: 0, tier: null, wallet: null, reason: 'Guests can watch and chat. Sign in or create an account to play.' };
    const wallet = this.holderWallet(u);
    if (!this.cfg.tokenMint) return { ok: !this.cfg.gateEnabled, amount: null, tier: null, wallet, reason: this.cfg.gateEnabled ? 'The token is not set up yet.' : null };
    if (!wallet) {
      const reason = this.real
        ? 'Make your first deposit from the wallet that holds the token to unlock holder perks.'
        : 'This play-money table checks the token through a wallet sign-in. Connect Phantom for holder perks.';
      return { ok: !this.cfg.gateEnabled, amount: 0, tier: null, wallet: null, reason: this.cfg.gateEnabled ? reason : null };
    }
    try {
      const amount = await this.tokenBalance(wallet, undefined, maxAgeMs);
      const supply = await this.tokenSupply();
      if (!supply) throw new Error('no supply');
      const share = (amount / supply) * 100; // % of total supply
      const tier = this.tierFor(share);
      const { minPct } = this.rules();
      const ok = !this.cfg.gateEnabled || share >= minPct;
      return { ok, amount, share, tier: tier?.name || null, wallet, reason: ok ? null : `Holder perks need at least ${minPct}% of the token supply (that wallet holds ${pctText(share)}).` };
    } catch {
      return { ok: false, amount: null, share: null, tier: null, wallet, reason: 'Could not check your token balance. Try again shortly.' };
    }
  }

  /** Called by payments when a deposit from an account's wallet is credited. */
  verifyFunding(userId) {
    this.db.prepare('UPDATE users SET funding_verified = 1 WHERE id = ?').run(userId);
    this.cache.delete(userId);
  }

  setProfile(u, { name, avatar } = {}) {
    if (this.kind(u) === 'guest') throw new Error('Guests have no profile. Create an account to keep one.');
    if (name !== undefined) {
      const clean = sanitizeName(name);
      if (clean.length < 2) throw new Error('Name needs at least 2 characters.');
      this.db.prepare('UPDATE users SET name = ? WHERE id = ?').run(clean, u.id);
    }
    if (avatar !== undefined) {
      if (!AVATARS.includes(avatar)) throw new Error('Pick one of the avatars.');
      this.db.prepare('UPDATE users SET avatar = ? WHERE id = ?').run(avatar, u.id);
    }
    return this.get(u.id);
  }

  // ---------- stats ----------
  /** One player's round: hands [{bet, payout, result}] in minor units. Returns the cashback paid. */
  recordRound(userId, currency, hands, roundId, tierName) {
    if (!hands.length) return 0;
    const staked = hands.reduce((a, h) => a + h.bet, 0);
    const paid = hands.reduce((a, h) => a + h.payout, 0);
    const count = (r) => hands.filter((h) => h.result === r).length;
    const wins = count('win') + count('blackjack');
    this.db
      .prepare(
        `INSERT INTO player_stats (user_id, currency, rounds, hands, wins, losses, pushes, blackjacks, wagered, returned, biggest_win, last_played)
         VALUES (?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(user_id, currency) DO UPDATE SET rounds = rounds + 1, hands = hands + excluded.hands, wins = wins + excluded.wins,
           losses = losses + excluded.losses, pushes = pushes + excluded.pushes, blackjacks = blackjacks + excluded.blackjacks,
           wagered = wagered + excluded.wagered, returned = returned + excluded.returned,
           biggest_win = MAX(biggest_win, excluded.biggest_win), last_played = excluded.last_played`
      )
      .run(userId, currency, hands.length, wins, count('lose') + count('bust'), count('push'), count('blackjack'), staked, paid, Math.max(0, paid - staked), Date.now());
    // Holder perk: cashback on a losing round, if the tier has one.
    const tier = this.tiers().find((t) => t.name === tierName);
    const loss = staked - paid;
    if (!tier?.cashbackPct || loss <= 0) return 0;
    const back = Math.floor((loss * tier.cashbackPct) / 100);
    if (back <= 0) return 0;
    this.ledger.credit(userId, currency, back, 'cashback', roundId);
    this.db.prepare('UPDATE player_stats SET cashback = cashback + ? WHERE user_id = ? AND currency = ?').run(back, userId, currency);
    return back;
  }

  stats(userId, currency) {
    return (
      this.db.prepare('SELECT * FROM player_stats WHERE user_id = ? AND currency = ?').get(userId, currency) || {
        rounds: 0, hands: 0, wins: 0, losses: 0, pushes: 0, blackjacks: 0, wagered: 0, returned: 0, biggest_win: 0, cashback: 0, last_played: null,
      }
    );
  }

  /** Public profile. `own` adds the private parts (results, wallets). */
  async profile(id, currency, { own = false } = {}) {
    const u = this.get(id);
    if (!u) throw new Error('No such player.');
    const kind = this.kind(u);
    const h = kind === 'guest' ? { tier: null, amount: null } : await this.holder(u);
    const st = this.stats(id, currency);
    const out = {
      id: u.id,
      name: u.name,
      avatar: u.avatar || null,
      kind,
      joined: u.created_at,
      tier: h.tier,
      share: h.share ?? null,
      stats: {
        rounds: st.rounds, hands: st.hands, wins: st.wins, losses: st.losses, pushes: st.pushes, blackjacks: st.blackjacks,
        winRate: st.hands ? Math.round((st.wins / st.hands) * 100) : 0,
        biggestWin: st.biggest_win, lastPlayed: st.last_played,
      },
    };
    if (own) {
      out.username = u.username || null;
      out.wallet = u.wallet || null;
      out.fundingWallet = u.funding_wallet || null;
      out.fundingVerified = !!u.funding_verified;
      out.holder = { ok: h.ok, amount: h.amount, tier: h.tier, reason: h.reason || null };
      out.stats.wagered = st.wagered;
      out.stats.net = st.returned - st.wagered + st.cashback;
      out.stats.cashback = st.cashback;
    }
    return out;
  }

  perks() {
    const { vipPct } = this.rules();
    return this.tiers().map((t) => ({
      name: t.name,
      pct: t.pct,
      cashbackPct: t.cashbackPct,
      vipSeat: this.cfg.vipSeats.length > 0 && t.pct >= vipPct,
    }));
  }

  /** VIP: holds at least vipPct % of supply. A VIP can claim the VIP seat and can't be bumped from it. */
  isVip(h) {
    return !!(this.cfg.vipSeats.length && h?.ok && h.share != null && h.share >= this.rules().vipPct);
  }
}

const pctText = (x) => (x < 0.001 ? '<0.001%' : +x.toFixed(3) + '%');
