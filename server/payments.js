// Real-money cashier. Balances are dollars (USDC). Players deposit SOL or USDC.
//
// Deposits: every player has a personal deposit address (its key is derived from the bankroll key and the
// player id), so whatever lands there is theirs, from any wallet, sent with Phantom or by hand.
//   USDC: credited 1:1, then moved to the player-funds wallet (that wallet pays the network fee).
//   SOL:  moved to the player-funds wallet, swapped to USDC (Jupiter), and the USDC received is credited.
// The first wallet that pays into an account (username accounts) becomes its holder wallet for good:
// the token is checked there and withdrawals go there. Later deposits may come from any wallet.
//
// Withdrawals: debited from the balance at request time and paid in USDC, or in SOL (swapped from USDC
// first), only to the player's own wallet. Small ones go out automatically; larger ones wait for admin
// approval. A payout whose transaction expired is retried or refunded only after its blockhash expired,
// so it can never be sent twice.
//
// Two wallets: the bankroll wallet (house money, creator fees) and the player-funds wallet (what players
// are owed). The house result is settled between them in USDC every few minutes.
import crypto from 'node:crypto';
import bs58 from 'bs58';
import {
  compileMessage, signCompiled, systemTransferIx, memoIx, tokenTransferIx, createAtaIdempotentIx, ata,
  keypairFromSecret, keypairFromSeed, LAMPORTS_PER_SOL,
} from './solanaTx.js';
import { Swapper, SwapUnknown, SOL_MINT } from './swap.js';
import { InsufficientFunds } from './ledger.js';
import { isWallet } from './auth.js';

const FEE_LAMPORTS = 10_000; // one transaction, with room for a priority fee
const SWEEP_FEE = 5_000; // one signature
const MIN_SOL_DEPOSIT = 2_000_000; // 0.002 SOL; smaller transfers are dust (fees would eat them)
const DAY = 86_400_000;
const USDC_DECIMALS = 6;

export function makeRpc(url) {
  let id = 0;
  return async function rpc(method, params = []) {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }),
    });
    if (!res.ok) throw new Error(`RPC HTTP ${res.status}`);
    const j = await res.json();
    if (j.error) throw new Error(j.error.message || 'RPC error');
    return j.result;
  };
}

const usdc = (dollars) => Math.round(Number(dollars) * 10 ** USDC_DECIMALS);
const dollars = (minor) => +(minor / 10 ** USDC_DECIMALS).toFixed(2);
const toLamports = (sol) => Math.round(Number(sol) * LAMPORTS_PER_SOL);
const b64 = (bytes) => Buffer.from(bytes).toString('base64');

export class Payments {
  constructor({ db, ledger, compliance, config, rpc, swapper, onBalance = () => {}, onDeposit = () => {}, now = () => Date.now() }) {
    this.db = db;
    this.ledger = ledger;
    this.compliance = compliance;
    this.cfg = config;
    this.currency = 'USDC';
    this.rpc = rpc || makeRpc(config.paymentsRpcUrl);
    this.swapper = swapper || new Swapper({ config });
    this.mint = config.usdcMint;
    this.onBalance = onBalance; // (userId) => push the new balance to the player
    this.onDeposit = onDeposit; // (userId, info) => tell the player about a deposit (e.g. "swapping")
    this.now = now;
    this.house = keypairFromSecret(config.houseSecretKey); // bankroll wallet
    this.funds = keypairFromSecret(config.playerFundsSecretKey) || this.house; // player-funds wallet
    this.split = !!this.house && this.funds.publicKey !== this.house.publicKey;
    this.lastSettleAt = 0;
    if (config.solanaNetwork === 'mainnet-beta' && !config.allowMainnet) {
      throw new Error('SOLANA_NETWORK=mainnet-beta needs ALLOW_MAINNET=true as well.');
    }
    if (config.solanaNetwork === 'mainnet-beta' && this.swapper.mode !== 'jupiter') {
      throw new Error('On mainnet SOL deposits must really be swapped: leave SWAP_MODE empty or set it to jupiter.');
    }
    this._lock = Promise.resolve();
    this.ignoreSources = new Set(); // wallets whose transfers are never deposits (the house wallets, the creator wallet)
    if (this.house) this.ignoreSources.add(this.house.publicKey).add(this.funds.publicKey);
  }

  get enabled() {
    return !!this.house;
  }

  info() {
    return {
      network: this.cfg.solanaNetwork, currency: 'USDC', usdcMint: this.mint, swapMode: this.swapper.mode,
      house: this.funds?.publicKey || null, bankrollWallet: this.house?.publicKey || null, split: this.split,
      minDeposit: this.cfg.minDeposit, minWithdraw: this.cfg.minWithdraw, withdrawAutoMax: this.cfg.withdrawAutoMax, withdrawDailyMax: this.cfg.withdrawDailyMax,
    };
  }

  _need(user) {
    if (!this.house) throw new Error('Payments are not set up on this server (HOUSE_SECRET_KEY).');
    if (!user?.wallet && !user?.username) throw new Error('Sign in first.');
  }

  async _blockhash() {
    return (await this.rpc('getLatestBlockhash', [{ commitment: 'finalized' }])).value;
  }

  async _send(tx) {
    return this.rpc('sendTransaction', [b64(tx), { encoding: 'base64', preflightCommitment: 'confirmed' }]);
  }

  /** USDC base units held by a wallet (0 if it has no USDC account yet). */
  async usdcBalance(owner) {
    try {
      const r = await this.rpc('getTokenAccountBalance', [ata(owner, this.mint), { commitment: 'confirmed' }]);
      return Number(r.value.amount);
    } catch (e) {
      if (/could not find account|Invalid param/i.test(e.message)) return 0;
      throw e;
    }
  }

  async solBalance(owner) {
    return (await this.rpc('getBalance', [owner, { commitment: 'confirmed' }])).value;
  }

  // ---------- deposits ----------
  /** Unsigned transfer for Phantom to sign and send: SOL or USDC from the player's wallet to their deposit address. */
  async prepareDeposit(user, amount, country, from, asset = 'SOL') {
    this._need(user);
    if (!isWallet(from)) throw new Error('Open your wallet in Phantom first.');
    const to = this.depositAddress(user).address;
    let value;
    let ixs;
    if (asset === 'USDC') {
      value = usdc(amount);
      if (!(value >= usdc(this.cfg.minDeposit))) throw new Error(`Minimum deposit is $${this.cfg.minDeposit}.`);
      ixs = [
        createAtaIdempotentIx({ payer: from, owner: to, mint: this.mint }),
        tokenTransferIx({ source: ata(from, this.mint), mint: this.mint, destination: ata(to, this.mint), owner: from, amount: value, decimals: USDC_DECIMALS }),
      ];
    } else {
      const lamports = toLamports(amount);
      value = await this.swapper.usdcForLamports(lamports);
      if (!(lamports > 0) || value < usdc(this.cfg.minDeposit)) throw new Error(`Minimum deposit is $${this.cfg.minDeposit} worth of SOL.`);
      ixs = [systemTransferIx(from, to, lamports)];
    }
    this.compliance.checkDeposit(user.id, value, country);
    const bh = await this._blockhash();
    const { message } = compileMessage({ payer: from, instructions: ixs, blockhash: bh.blockhash });
    const unsigned = Uint8Array.from([1, ...new Uint8Array(64), ...message]);
    return { transaction: bs58.encode(unsigned), asset, address: to, network: this.cfg.solanaNetwork, approxUsd: dollars(value) };
  }

  _depositKey(userId) {
    const seed = crypto.createHmac('sha256', Buffer.from(this.house.secretKey)).update('deposit-address:' + userId).digest();
    return keypairFromSeed(seed);
  }

  /** The player's own deposit address (SOL, and USDC to its token account). Watching starts (again) for 24 hours. */
  depositAddress(user) {
    this._need(user);
    const address = this._depositKey(user.id).publicKey;
    this.db.prepare('UPDATE users SET deposit_address = ?, deposit_watch_until = ? WHERE id = ?').run(address, this.now() + DAY, user.id);
    return { address, usdcAccount: ata(address, this.mint), linkedWallet: user.wallet || (user.funding_verified ? user.funding_wallet : null) };
  }

  /** Pick up deposits to the addresses players are watching, move them to the player-funds wallet, swap SOL. */
  scanDepositAddresses() {
    return this._exclusive(async () => {
      if (!this.house) return 0;
      const rows = this.db.prepare('SELECT id, deposit_address FROM users WHERE deposit_address IS NOT NULL AND deposit_watch_until > ?').all(this.now());
      let n = 0;
      for (const u of rows) {
        for (const addr of [u.deposit_address, ata(u.deposit_address, this.mint)]) n += await this._scanAddress(addr);
        try {
          await this._sweepUsdc(u.id, u.deposit_address);
          await this._sweepSol(u.id, u.deposit_address);
        } catch (e) {
          console.warn('deposit sweep:', e.message);
        }
      }
      await this._swapDeposits();
      return n;
    });
  }

  async _scanAddress(addr) {
    const key = 'dcur:' + addr;
    const cursor = this.db.prepare('SELECT v FROM kv WHERE k = ?').get(key)?.v;
    const opts = { limit: 50, commitment: this.cfg.depositCommitment };
    if (cursor) opts.until = cursor;
    const sigs = await this.rpc('getSignaturesForAddress', [addr, opts]);
    let n = 0;
    for (const s of [...sigs].reverse()) {
      if (!s.err) {
        const r = await this._processSignature(s.signature);
        if (r.status === 'pending') break;
        n += r.found || 0;
      }
      this.db.prepare('INSERT INTO kv (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v').run(key, s.signature);
    }
    return n;
  }

  /** Move a deposit address's USDC to the player-funds wallet. The funds wallet pays the fee. */
  async _sweepUsdc(userId, address) {
    const amount = await this.usdcBalance(address);
    if (!(amount > 0)) return null;
    const kp = this._depositKey(userId);
    if (kp.publicKey !== address) return null;
    const bh = await this._blockhash();
    const c = compileMessage({
      payer: this.funds.publicKey, blockhash: bh.blockhash,
      instructions: [
        createAtaIdempotentIx({ payer: this.funds.publicKey, owner: this.funds.publicKey, mint: this.mint }),
        tokenTransferIx({ source: ata(address, this.mint), mint: this.mint, destination: ata(this.funds.publicKey, this.mint), owner: address, amount, decimals: USDC_DECIMALS }),
      ],
    });
    await this._send(signCompiled(c, [this.funds, kp]).tx);
    return amount;
  }

  /** Move a deposit address's SOL to the player-funds wallet (the address pays the fee). */
  async _sweepSol(userId, address) {
    this.sweptAt ??= new Map();
    if (this.now() - (this.sweptAt.get(address) || 0) < 60_000) return null; // wait for the last sweep to land
    const bal = await this.solBalance(address);
    if (!(bal > SWEEP_FEE)) return null;
    const kp = this._depositKey(userId);
    if (kp.publicKey !== address) return null;
    const bh = await this._blockhash();
    const c = compileMessage({ payer: address, blockhash: bh.blockhash, instructions: [systemTransferIx(address, this.funds.publicKey, bal - SWEEP_FEE)] });
    this.sweptAt.set(address, this.now());
    await this._send(signCompiled(c, [kp]).tx);
    return bal - SWEEP_FEE;
  }

  /** Swap SOL deposits waiting in the player-funds wallet to USDC and credit what came out. */
  async _swapDeposits() {
    const waiting = this.db.prepare("SELECT * FROM deposits WHERE status = 'swapping' ORDER BY id").all();
    if (!waiting.length) return;
    let sol = this.swapper.mode === 'jupiter' ? await this.solBalance(this.funds.publicKey) : Infinity;
    const keep = toLamports(this.cfg.houseReserve);
    for (const d of waiting) {
      const amount = d.amount_in - SWEEP_FEE; // the sweep's fee came out of the deposit
      if (sol - amount < keep) break; // the sweep has not landed yet
      let r;
      try {
        r = await this.swapper.swap({ keypair: this.funds, inputMint: SOL_MINT, outputMint: this.mint, amount });
      } catch (e) {
        if (e instanceof SwapUnknown) {
          this.db.prepare("UPDATE deposits SET status = 'swap-check', note = ? WHERE id = ?").run(e.message.slice(0, 200), d.id);
          this.compliance.audit(d.user_id, 'deposit-swap-unclear', { id: d.id, error: e.message });
        } else {
          this.db.prepare('UPDATE deposits SET note = ? WHERE id = ?').run(e.message.slice(0, 200), d.id); // retried next scan
        }
        continue;
      }
      sol -= amount;
      this._creditDeposit(d, r.outAmount, r.signature);
    }
  }

  _creditDeposit(d, amount, swapSignature = null) {
    this.db.prepare("UPDATE deposits SET status = 'credited', credited = ?, swap_signature = ?, note = NULL WHERE id = ?").run(amount, swapSignature, d.id);
    this.ledger.credit(d.user_id, this.currency, amount, 'deposit');
    this.compliance.audit(d.user_id, 'deposit', { id: d.id, asset: d.asset, amountIn: d.amount_in, credited: amount, swap: swapSignature });
    this.onBalance(d.user_id);
    this.onDeposit(d.user_id, { status: 'credited', asset: d.asset, credited: amount });
  }

  /** Admin: settle a deposit whose swap result was unclear, after checking the chain. */
  resolveDeposit(id, usd) {
    const d = this.db.prepare("SELECT * FROM deposits WHERE id = ? AND status = 'swap-check'").get(id);
    if (!d) throw new Error('Not waiting for a check.');
    if (usd === null || usd === undefined || usd === '') {
      this.db.prepare("UPDATE deposits SET status = 'swapping', note = 'retry after check' WHERE id = ?").run(id);
      return { retry: true };
    }
    this._creditDeposit(d, usdc(usd), null);
    return { credited: usdc(usd) };
  }

  /** The browser reports the signature after Phantom sent it. Waits up to ~60 s for it to settle. */
  async confirmDeposit(user, signature) {
    this._need(user);
    if (!isSignature(signature)) throw new Error('Bad transaction signature.');
    for (let i = 0; i < 30; i++) {
      const r = await this._processSignature(signature);
      if (r.status !== 'pending') {
        if (r.userId && r.userId !== user.id) throw new Error('That transfer went to another player.');
        if (r.status === 'swapping') await this._exclusive(() => this._swapAfterSweep(user.id));
        const row = this.db.prepare('SELECT status, credited FROM deposits WHERE signature = ? ORDER BY id DESC').get(signature);
        return { status: row?.status || r.status, credited: row?.credited ?? null, asset: r.asset };
      }
      await sleep(2000);
    }
    return { status: 'pending' };
  }

  async _swapAfterSweep(userId) {
    const u = this.db.prepare('SELECT deposit_address FROM users WHERE id = ?').get(userId);
    if (!u?.deposit_address) return;
    try {
      await this._sweepSol(userId, u.deposit_address);
    } catch (e) {
      console.warn('deposit sweep:', e.message);
    }
    await this._swapDeposits();
  }

  /** Verify one transaction and record what it paid into deposit addresses. Idempotent per signature. */
  async _processSignature(signature) {
    const seen = this.db.prepare('SELECT * FROM deposits WHERE signature = ?').all(signature);
    if (seen.length) return { status: seen[0].status, userId: seen[0].user_id, asset: seen[0].asset, seen: true, found: 0 };
    const tx = await this.rpc('getTransaction', [signature, { encoding: 'jsonParsed', commitment: this.cfg.depositCommitment, maxSupportedTransactionVersion: 0 }]);
    if (!tx) return { status: 'pending' };
    if (tx.meta?.err) return { status: 'failed', found: 0 };
    const ownerOf = (addr) => this.db.prepare('SELECT * FROM users WHERE deposit_address = ?').get(addr);
    const found = [];

    // SOL: system transfers into a deposit address (not from the house wallets: those are payouts, not deposits).
    const ixs = [...(tx.transaction?.message?.instructions || []), ...(tx.meta?.innerInstructions || []).flatMap((x) => x.instructions)];
    const transfers = ixs.filter((ix) => ix.program === 'system' && ix.parsed?.type === 'transfer').map((ix) => ix.parsed.info);
    const solIn = transfers.find((t) => !this.ignoreSources.has(t.source) && !ownerOf(t.source) && ownerOf(t.destination));
    if (solIn) {
      const lamports = transfers.filter((t) => t.destination === solIn.destination && t.source === solIn.source).reduce((a, t) => a + Number(t.lamports), 0);
      found.push({ asset: 'SOL', user: ownerOf(solIn.destination), wallet: solIn.source, amount: lamports });
    }

    // USDC: token balance changes of accounts owned by a deposit address.
    const pre = tx.meta?.preTokenBalances || [];
    const post = tx.meta?.postTokenBalances || [];
    const amt = (list, i) => Number(list.find((b) => b.accountIndex === i)?.uiTokenAmount?.amount || 0);
    const changes = [...new Set([...pre, ...post].filter((b) => b.mint === this.mint).map((b) => b.accountIndex))].map((i) => {
      const b = post.find((x) => x.accountIndex === i) || pre.find((x) => x.accountIndex === i);
      return { owner: b.owner, delta: amt(post, i) - amt(pre, i) };
    });
    const usdcIn = changes.find((c) => c.delta > 0 && ownerOf(c.owner));
    const sender = changes.find((c) => c.delta < 0);
    if (usdcIn && sender && !this.ignoreSources.has(sender.owner) && !ownerOf(sender.owner)) {
      found.push({ asset: 'USDC', user: ownerOf(usdcIn.owner), wallet: sender.owner, amount: usdcIn.delta });
    }
    if (!found.length) return { status: 'ignored', found: 0 }; // e.g. a sweep or a payout

    let first = null;
    for (const f of found) {
      const status = f.asset === 'USDC' ? 'credited' : f.amount < MIN_SOL_DEPOSIT ? 'dust' : 'swapping';
      let id;
      try {
        id = Number(this.db.prepare('INSERT INTO deposits (signature, asset, user_id, wallet, amount_in, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
          .run(signature, f.asset, f.user.id, f.wallet, f.amount, f.asset === 'USDC' ? 'new' : status, this.now()).lastInsertRowid);
      } catch (e) {
        if (/UNIQUE/.test(e.message)) continue;
        throw e;
      }
      this._maybeLink(f.user, f.wallet, signature);
      const d = this.db.prepare('SELECT * FROM deposits WHERE id = ?').get(id);
      if (f.asset === 'USDC') this._creditDeposit(d, f.amount);
      else if (status === 'swapping') this.onDeposit(f.user.id, { status: 'swapping', asset: 'SOL', lamports: f.amount });
      first ??= { status: f.asset === 'USDC' ? 'credited' : status, userId: f.user.id, asset: f.asset };
    }
    return { ...(first || { status: 'ignored' }), found: found.length };
  }

  /** An account's first deposit links the wallet it came from (unless another player has it). */
  _maybeLink(user, wallet, signature) {
    const fresh = this.db.prepare('SELECT * FROM users WHERE id = ?').get(user.id);
    if (fresh.wallet || fresh.funding_wallet) return; // already linked: deposits from other wallets are simply credited
    if (this.db.prepare('SELECT 1 FROM users WHERE wallet = ? OR funding_wallet = ?').get(wallet, wallet)) return;
    this.db.prepare('UPDATE users SET funding_wallet = ?, funding_verified = 1 WHERE id = ?').run(wallet, user.id);
    this.compliance.audit(user.id, 'deposit-wallet-linked', { wallet, signature });
    this.onFundingVerified?.(user.id);
  }

  // ---------- withdrawals ----------
  requestWithdrawal(user, amount, asset = 'USDC') {
    this._need(user);
    if (!['USDC', 'SOL'].includes(asset)) throw new Error('Withdraw as USDC or SOL.');
    const to = user.wallet || (user.funding_verified ? user.funding_wallet : null);
    if (!to) throw new Error('Withdrawals go to the wallet you deposited from. Make a deposit first.');
    const value = usdc(amount);
    if (!(value >= usdc(this.cfg.minWithdraw))) throw new Error(`Minimum withdrawal is $${this.cfg.minWithdraw}.`);
    const cap = usdc(this.cfg.withdrawDailyMax);
    if (cap > 0) {
      const used = this.db.prepare("SELECT COALESCE(SUM(amount), 0) s FROM withdrawals WHERE user_id = ? AND created_at >= ? AND status NOT IN ('rejected', 'failed')").get(user.id, this.now() - DAY).s;
      if (used + value > cap) throw new Error(`Daily withdrawal limit is $${this.cfg.withdrawDailyMax}.`);
    }
    try {
      this.ledger.debit(user.id, this.currency, value, 'withdraw');
    } catch (e) {
      if (e instanceof InsufficientFunds) throw new Error('Not enough balance.');
      throw e;
    }
    const status = value > usdc(this.cfg.withdrawAutoMax) ? 'review' : 'queued';
    const t = this.now();
    const r = this.db.prepare('INSERT INTO withdrawals (user_id, wallet, asset, amount, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)').run(user.id, to, asset, value, status, t, t);
    this.compliance.audit(user.id, 'withdraw-request', { id: Number(r.lastInsertRowid), amount: value, asset, status });
    this.onBalance(user.id);
    if (status === 'queued') this.processWithdrawals().catch((e) => console.warn('withdrawals', e.message));
    return { id: Number(r.lastInsertRowid), status, amount: value, asset };
  }

  _set(id, fields) {
    const keys = Object.keys(fields);
    this.db.prepare(`UPDATE withdrawals SET ${keys.map((k) => k + ' = ?').join(', ')}, updated_at = ? WHERE id = ?`).run(...Object.values(fields), this.now(), id);
  }

  _refund(w, why) {
    this._set(w.id, { status: 'failed', note: why });
    this.ledger.credit(w.user_id, this.currency, w.amount, 'withdraw-refund');
    this.compliance.audit(w.user_id, 'withdraw-refund', { id: w.id, why });
    this.onBalance(w.user_id);
  }

  /** A payout that did not land. USDC is refunded; SOL already swapped is sent again (the swap is done). */
  _retryOrRefund(w, why) {
    if (w.asset === 'SOL' && w.lamports) this._set(w.id, { status: 'queued', signature: null, note: why + ', sending again' });
    else this._refund(w, why);
  }

  approve(id) {
    const w = this.db.prepare('SELECT * FROM withdrawals WHERE id = ?').get(id);
    if (!w || w.status !== 'review') throw new Error('Not waiting for review.');
    this._set(id, { status: 'queued' });
    this.compliance.audit(w.user_id, 'withdraw-approved', { id });
    this.processWithdrawals().catch((e) => console.warn('withdrawals', e.message));
  }

  reject(id, note = '') {
    const w = this.db.prepare('SELECT * FROM withdrawals WHERE id = ?').get(id);
    if (!w || w.status !== 'review') throw new Error('Not waiting for review.');
    this._set(id, { status: 'rejected', note: String(note).slice(0, 200) });
    this.ledger.credit(w.user_id, this.currency, w.amount, 'withdraw-refund');
    this.compliance.audit(w.user_id, 'withdraw-rejected', { id, note });
    this.onBalance(w.user_id);
  }

  /** Send queued payouts and settle sent ones. One run at a time. */
  processWithdrawals() {
    return this._exclusive(async () => {
      if (!this.house) return;
      // 1. settle payouts already sent
      const sent = this.db.prepare("SELECT * FROM withdrawals WHERE status = 'sent'").all();
      if (sent.length) {
        const { value } = await this.rpc('getSignatureStatuses', [sent.map((w) => w.signature), { searchTransactionHistory: true }]);
        let height = null;
        for (const [i, w] of sent.entries()) {
          const st = value[i];
          if (st && st.err) this._retryOrRefund(w, 'transaction failed on chain');
          else if (st && (st.confirmationStatus === 'finalized' || st.confirmationStatus === 'confirmed')) {
            this._set(w.id, { status: 'confirmed' });
            this.compliance.audit(w.user_id, 'withdraw-confirmed', { id: w.id, signature: w.signature });
          } else if (!st) {
            height ??= await this.rpc('getBlockHeight', [{ commitment: 'finalized' }]);
            if (height > w.last_valid_height + 150) this._retryOrRefund(w, 'transaction expired without landing');
          }
        }
      }
      // 2. send queued payouts, oldest first, while the player-funds wallet can cover them
      const queued = this.db.prepare("SELECT * FROM withdrawals WHERE status = 'queued' ORDER BY id").all();
      if (!queued.length) return;
      let usdcBal = await this.usdcBalance(this.funds.publicKey);
      let solBal = await this.solBalance(this.funds.publicKey);
      const keep = toLamports(this.cfg.houseReserve);
      for (const w of queued) {
        if (w.asset === 'SOL' && !w.lamports) {
          // swap the USDC to SOL first
          if (usdcBal < w.amount || solBal < keep / 2) {
            this._set(w.id, { note: 'waiting for player-funds wallet' });
            continue;
          }
          try {
            const r = await this.swapper.swap({ keypair: this.funds, inputMint: this.mint, outputMint: SOL_MINT, amount: w.amount });
            Object.assign(w, { lamports: r.outAmount });
            this._set(w.id, { lamports: r.outAmount, swap_signature: r.signature, note: null });
            usdcBal -= w.amount;
            solBal += r.outAmount;
          } catch (e) {
            if (e instanceof SwapUnknown) this._set(w.id, { status: 'swap-check', note: e.message.slice(0, 200) });
            else this._set(w.id, { note: e.message.slice(0, 200) });
            continue;
          }
        }
        let ixs;
        if (w.asset === 'SOL') {
          if (solBal - w.lamports - FEE_LAMPORTS < (this.swapper.mode === 'jupiter' ? 0 : keep)) {
            this._set(w.id, { note: 'waiting for player-funds wallet' });
            continue;
          }
          ixs = [systemTransferIx(this.funds.publicKey, w.wallet, w.lamports)];
        } else {
          if (usdcBal < w.amount || solBal < FEE_LAMPORTS * 300) {
            this._set(w.id, { note: 'waiting for player-funds wallet' });
            continue;
          }
          ixs = [
            createAtaIdempotentIx({ payer: this.funds.publicKey, owner: w.wallet, mint: this.mint }), // the player's USDC account (rent paid by the house if new)
            tokenTransferIx({ source: ata(this.funds.publicKey, this.mint), mint: this.mint, destination: ata(w.wallet, this.mint), owner: this.funds.publicKey, amount: w.amount, decimals: USDC_DECIMALS }),
          ];
        }
        const bh = await this._blockhash();
        const { tx, signature } = signCompiled(compileMessage({ payer: this.funds.publicKey, blockhash: bh.blockhash, instructions: [...ixs, memoIx(`withdraw:${w.id}`)] }), [this.funds]);
        // Record before sending: if anything fails after this point, the expiry check above settles it.
        this._set(w.id, { status: 'sent', signature, last_valid_height: bh.lastValidBlockHeight, note: null });
        try {
          await this._send(tx);
          if (w.asset === 'SOL') solBal -= w.lamports + FEE_LAMPORTS;
          else usdcBal -= w.amount;
        } catch (e) {
          this._set(w.id, { note: 'send error: ' + e.message.slice(0, 150) });
        }
      }
    });
  }

  // ---------- reporting ----------
  history(userId) {
    return {
      deposits: this.db.prepare('SELECT signature, asset, amount_in, credited, status, created_at FROM deposits WHERE user_id = ? ORDER BY id DESC LIMIT 20').all(userId),
      withdrawals: this.db.prepare('SELECT id, asset, amount, lamports, status, signature, note, created_at FROM withdrawals WHERE user_id = ? ORDER BY id DESC LIMIT 20').all(userId),
    };
  }

  /** USDC the player-funds wallet must hold: player balances (and free-bet money) + payouts not swapped or sent yet. */
  owed() {
    const balances = this.db.prepare("SELECT COALESCE(SUM(balance), 0) s FROM accounts WHERE currency IN ('USDC', 'USDC_BONUS')").get().s;
    const payouts = this.db.prepare("SELECT COALESCE(SUM(amount), 0) s FROM withdrawals WHERE status IN ('review', 'queued', 'swap-check') AND lamports IS NULL").get().s;
    return balances + payouts;
  }

  fundsTarget() {
    return this.owed();
  }

  // ---------- settlement between the two wallets (USDC) ----------
  /**
   * Whatever the player-funds wallet holds above what players are owed is house money and goes to the
   * bankroll wallet; a shortfall is topped up from the bankroll.
   */
  settle() {
    return this._exclusive(async () => {
      if (!this.split) return null;
      if (this.now() - this.lastSettleAt < 90_000) return null; // let the last one land first
      const fundsBal = await this.usdcBalance(this.funds.publicKey);
      const diff = fundsBal - this.fundsTarget();
      if (Math.abs(diff) < usdc(this.cfg.settleMin)) return null;
      let from = this.funds;
      let to = this.house;
      let amount = diff;
      if (diff < 0) {
        from = this.house;
        to = this.funds;
        amount = Math.min(-diff, await this.usdcBalance(this.house.publicKey));
      }
      if (!(amount > 0)) return null;
      const bh = await this._blockhash();
      const c = compileMessage({
        payer: from.publicKey, blockhash: bh.blockhash,
        instructions: [
          createAtaIdempotentIx({ payer: from.publicKey, owner: to.publicKey, mint: this.mint }),
          tokenTransferIx({ source: ata(from.publicKey, this.mint), mint: this.mint, destination: ata(to.publicKey, this.mint), owner: from.publicKey, amount, decimals: USDC_DECIMALS }),
          memoIx('settle'),
        ],
      });
      const { tx, signature } = signCompiled(c, [from]);
      const direction = from === this.funds ? 'to-bankroll' : 'to-player-funds';
      this.lastSettleAt = this.now();
      this.db.prepare('INSERT INTO settlements (direction, amount, signature, created_at) VALUES (?, ?, ?, ?)').run(direction, amount, signature, this.now());
      await this._send(tx);
      return { direction, amount, signature };
    });
  }

  settlements(limit = 20) {
    return this.db.prepare('SELECT direction, amount, signature, created_at FROM settlements ORDER BY id DESC LIMIT ?').all(limit);
  }

  /** Swap a wallet's SOL above the fee reserve to USDC (creator fees in the bankroll wallet). */
  convertSol(which = 'bankroll', minLamports = toLamports(this.cfg.sweepMin)) {
    return this._exclusive(async () => {
      const kp = which === 'bankroll' ? this.house : this.funds;
      if (!kp || this.swapper.mode !== 'jupiter') return null; // devnet: nothing to convert into
      if (which === 'funds' && this.db.prepare("SELECT 1 FROM deposits WHERE status IN ('swapping', 'swap-check')").get()) return null;
      const bal = await this.solBalance(kp.publicKey);
      const amount = bal - toLamports(this.cfg.houseReserve);
      if (amount < minLamports) return null;
      const t = this.now();
      try {
        const r = await this.swapper.swap({ keypair: kp, inputMint: SOL_MINT, outputMint: this.mint, amount });
        this.db.prepare("INSERT INTO conversions (wallet, lamports, usdc, signature, status, created_at) VALUES (?, ?, ?, ?, 'done', ?)").run(which, amount, r.outAmount, r.signature, t);
        return r;
      } catch (e) {
        this.db.prepare('INSERT INTO conversions (wallet, lamports, status, note, created_at) VALUES (?, ?, ?, ?, ?)').run(which, amount, e instanceof SwapUnknown ? 'check' : 'failed', e.message.slice(0, 200), t);
        return null;
      }
    });
  }

  async houseStatus() {
    const pending = this.db.prepare("SELECT COALESCE(SUM(amount), 0) s FROM withdrawals WHERE status IN ('review', 'queued', 'sent', 'swap-check')").get().s;
    const liabilities = this.db.prepare("SELECT COALESCE(SUM(balance), 0) s FROM accounts WHERE currency IN ('USDC', 'USDC_BONUS')").get().s;
    const out = { ...this.info(), balance: null, fundsBalance: null, bankrollSol: null, fundsSol: null, liabilities, pendingWithdrawals: pending, settlements: this.settlements() };
    if (this.house) {
      out.balance = await this.usdcBalance(this.house.publicKey);
      out.bankrollSol = await this.solBalance(this.house.publicKey);
    }
    if (this.split) {
      out.fundsBalance = await this.usdcBalance(this.funds.publicKey);
      out.fundsSol = await this.solBalance(this.funds.publicKey);
    }
    out.checks = this.db.prepare("SELECT 'deposit' kind, id, note, created_at FROM deposits WHERE status = 'swap-check' UNION ALL SELECT 'withdrawal', id, note, created_at FROM withdrawals WHERE status = 'swap-check'").all();
    return out;
  }

  _exclusive(fn) {
    const run = this._lock.then(fn, fn);
    this._lock = run.catch(() => {});
    return run;
  }
}

export function isSignature(s) {
  if (typeof s !== 'string' || s.length < 80 || s.length > 90) return false;
  try {
    return bs58.decode(s).length === 64;
  } catch {
    return false;
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms).unref?.());
