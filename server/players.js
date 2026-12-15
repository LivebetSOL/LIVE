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

  tierFor(amount) {
    let tier = null;
    for (const t of this.cfg.holderTiers) if (amount >= t.min) tier = t;
    return tier;
  }

  tierRank(name) {
    return this.cfg.holderTiers.findIndex((t) => t.name === name);
  }

  /** { wallet, amount, tier, ok, reason }. Cached for a minute per player. */
  async holder(u, { fresh = false } = {}) {
    const hit = this.cache.get(u.id);
    if (!fresh && hit && Date.now() - hit.at < 60_000 && hit.wallet === this.holderWallet(u)) return hit.info;
    const info = await this._holder(u);
    this.cache.set(u.id, { at: Date.now(), wallet: this.holderWallet(u), info });
    return info;
  }

  async _holder(u) {
    if (this.kind(u) === 'guest') return { ok: false, amount: 0, tier: null, wallet: null, reason: 'Guests can watch and chat. Sign in or create an account to play.' };
    const wallet = this.holderWallet(u);
    if (!this.cfg.tokenMint) return { ok: !this.cfg.gateEnabled, amount: null, tier: null, wallet, reason: this.cfg.gateEnabled ? 'The token is not set up yet.' : null };
    if (!wallet) {
      const reason = this.real
        ? 'Deposit from the wallet that holds the token to unlock betting.'
        : 'This free-chip table checks the token through a wallet sign-in. Connect Phantom to play.';
      return { ok: !this.cfg.gateEnabled, amount: 0, tier: null, wallet: null, reason: this.cfg.gateEnabled ? reason : null };
    }
    try {
      const amount = await this.tokenBalance(wallet);
      const tier = this.tierFor(amount);
      const supply = await this.tokenSupply().catch(() => null);
      const share = supply ? (amount / supply) * 100 : null; // % of total supply
      const ok = !this.cfg.gateEnabled || amount >= this.cfg.minTokenBalance;
      return { ok, amount, share, tier: tier?.name || null, wallet, reason: ok ? null : `You need at least ${this.cfg.minTokenBalance.toLocaleString()} tokens to play (that wallet holds ${amount.toLocaleString()}).` };
    } catch {
      return { ok: false, amount: null, tier: null, wallet, reason: 'Could not check your token balance. Try again shortly.' };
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
    const tier = this.cfg.holderTiers.find((t) => t.name === tierName);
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
    const vip = this.cfg.vipSeats.length ? this.cfg.vipMinTier : null;
    return this.cfg.holderTiers.map((t) => ({
      name: t.name,
      min: t.min,
      cashbackPct: t.cashbackPct,
      vipSeat: !!vip && this.tierRank(t.name) >= this.tierRank(vip),
    }));
  }

  canUseVipSeat(tierName) {
    if (!this.cfg.vipSeats.length) return true;
    const need = this.tierRank(this.cfg.vipMinTier);
    return need === -1 || (tierName != null && this.tierRank(tierName) >= need);
  }
}
