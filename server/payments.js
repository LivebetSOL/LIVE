// SOL deposits and withdrawals against one house hot wallet.
//
// Deposits: the server builds an unsigned transfer (player wallet -> house) for Phantom to sign and send.
// Anything that lands in the house wallet is verified on chain and credited once per transaction
// signature, to the registered player whose wallet sent it (sign-in wallet, or an account's deposit wallet). A background scan also picks up transfers
// sent by hand (or when the browser closed before reporting back).
//
// Withdrawals: debited from the ledger at request time, paid only to the player's own sign-in wallet
// (or, for username accounts, the wallet their deposits came from).
// Small ones go out automatically; larger ones wait for admin approval. A failed or expired payout
// is refunded only after its blockhash has expired, so a payout can never be sent twice.
import crypto from 'node:crypto';
import bs58 from 'bs58';
import { transferMessage, serializeTx, signMessage, keypairFromSecret, keypairFromSeed, LAMPORTS_PER_SOL } from './solanaTx.js';
import { InsufficientFunds } from './ledger.js';
import { isWallet } from './auth.js';

const FEE_LAMPORTS = 10_000;
const SWEEP_FEE = 5_000; // one signature
const DAY = 86_400_000;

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

const toLamports = (sol) => Math.round(Number(sol) * LAMPORTS_PER_SOL);

export class Payments {
  constructor({ db, ledger, compliance, config, rpc, onBalance = () => {}, now = () => Date.now() }) {
    this.db = db;
    this.ledger = ledger;
    this.compliance = compliance;
    this.cfg = config;
    this.rpc = rpc || makeRpc(config.paymentsRpcUrl);
    this.onBalance = onBalance; // (userId) => push new balance to the player
    this.now = now;
    this.house = keypairFromSecret(config.houseSecretKey); // house bankroll wallet
    this.funds = keypairFromSecret(config.playerFundsSecretKey) || this.house; // player-funds wallet
    this.split = !!this.house && this.funds.publicKey !== this.house.publicKey;
    this.lastSettleAt = 0;
    if (config.solanaNetwork === 'mainnet-beta' && !config.allowMainnet) {
      throw new Error('SOLANA_NETWORK=mainnet-beta needs ALLOW_MAINNET=true as well.');
    }
    this._lock = Promise.resolve();
    this.ignoreSources = new Set(); // e.g. the creator wallet: its sweeps are house income, not a player deposit
    if (this.split) this.ignoreSources.add(this.house.publicKey); // settlement top-ups are not deposits
  }

  get enabled() {
    return !!this.house;
  }

  info() {
    return { network: this.cfg.solanaNetwork, house: this.funds?.publicKey || null, bankrollWallet: this.house?.publicKey || null, split: this.split, minDeposit: this.cfg.minDeposit, minWithdraw: this.cfg.minWithdraw, withdrawAutoMax: this.cfg.withdrawAutoMax, withdrawDailyMax: this.cfg.withdrawDailyMax };
  }

  _need(user) {
    if (!this.house) throw new Error('Payments are not set up on this server (HOUSE_SECRET_KEY).');
    if (!user?.wallet && !user?.username) throw new Error('Sign in first.');
  }

  // ---------- deposits ----------
  /** Unsigned transfer for the player's wallet to sign and send (Phantom signAndSendTransaction). */
  async prepareDeposit(user, sol, country, from) {
    this._need(user);
    // Sign-in wallets pay the house wallet directly. Username accounts pay their own deposit address,
    // so a deposit from any wallet (Phantom here, or sent by hand) is theirs.
    const source = user.wallet || (isWallet(from) ? from : null);
    if (!source) throw new Error('Open your wallet in Phantom first.');
    const to = user.wallet ? this.funds.publicKey : this.depositAddress(user).address;
    const lamports = toLamports(sol);
    if (!(lamports >= toLamports(this.cfg.minDeposit))) throw new Error(`Minimum deposit is ${this.cfg.minDeposit} SOL.`);
    this.compliance.checkDeposit(user.id, lamports, country);
    const { value } = await this.rpc('getLatestBlockhash', [{ commitment: 'finalized' }]);
    const msg = transferMessage({ from: source, to, lamports, blockhash: value.blockhash, memo: `deposit:${user.id}` });
    return { transaction: bs58.encode(serializeTx(msg)), lamports, house: to, network: this.cfg.solanaNetwork };
  }

  // ---------- personal deposit addresses (username accounts) ----------
  _depositKey(userId) {
    const seed = crypto.createHmac('sha256', Buffer.from(this.house.secretKey)).update('deposit-address:' + userId).digest();
    return keypairFromSeed(seed);
  }

  /** The account's own deposit address. Watching starts (again) for 24 hours. */
  depositAddress(user) {
    this._need(user);
    if (user.wallet) throw new Error('Wallet sign-ins deposit with Phantom.');
    const address = this._depositKey(user.id).publicKey;
    this.db.prepare('UPDATE users SET deposit_address = ?, deposit_watch_until = ? WHERE id = ?').run(address, this.now() + DAY, user.id);
    return { address, linkedWallet: user.funding_verified ? user.funding_wallet : null };
  }

  /** Pick up transfers to the deposit addresses players are watching, then move the SOL to the player-funds wallet. */
  scanDepositAddresses() {
    return this._exclusive(async () => {
      if (!this.house) return 0;
      const rows = this.db.prepare('SELECT id, deposit_address FROM users WHERE deposit_address IS NOT NULL AND deposit_watch_until > ?').all(this.now());
      let n = 0;
      for (const u of rows) {
        const key = 'dcur:' + u.deposit_address;
        const cursor = this.db.prepare('SELECT v FROM kv WHERE k = ?').get(key)?.v;
        const opts = { limit: 50, commitment: this.cfg.depositCommitment };
        if (cursor) opts.until = cursor;
        const sigs = await this.rpc('getSignaturesForAddress', [u.deposit_address, opts]);
        for (const s of [...sigs].reverse()) {
          if (!s.err) {
            const r = await this._processSignature(s.signature);
            if (r.status === 'pending') break;
            if (r.status === 'credited' && !r.seen) n++;
          }
          this.db.prepare('INSERT INTO kv (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v').run(key, s.signature);
        }
        try {
          await this._sweepDeposit(u.id, u.deposit_address);
        } catch (e) {
          console.warn('deposit sweep:', e.message);
        }
      }
      return n;
    });
  }

  /** Move everything in a deposit address to the house wallet (the address pays the network fee). */
  async _sweepDeposit(userId, address) {
    this.sweptAt ??= new Map();
    if (this.now() - (this.sweptAt.get(address) || 0) < 60_000) return null; // wait for the last sweep to land
    const { value: bal } = await this.rpc('getBalance', [address, { commitment: 'confirmed' }]);
    if (!(bal > SWEEP_FEE)) return null;
    const kp = this._depositKey(userId);
    if (kp.publicKey !== address) return null;
    const { value: bh } = await this.rpc('getLatestBlockhash', [{ commitment: 'finalized' }]);
    const msg = transferMessage({ from: address, to: this.funds.publicKey, lamports: bal - SWEEP_FEE, blockhash: bh.blockhash });
    const tx = serializeTx(msg, signMessage(msg, kp.secretKey));
    this.sweptAt.set(address, this.now());
    await this.rpc('sendTransaction', [Buffer.from(tx).toString('base64'), { encoding: 'base64' }]);
    return bal - SWEEP_FEE;
  }

  /** The browser reports the signature after Phantom sent it. Waits up to ~60 s for it to settle. */
  async confirmDeposit(user, signature) {
    this._need(user);
    if (!isSignature(signature)) throw new Error('Bad transaction signature.');
    for (let i = 0; i < 30; i++) {
      const r = await this._processSignature(signature);
      if (r.status !== 'pending') {
        if (r.status === 'credited' && r.userId !== user.id) throw new Error('That transfer was not sent from your wallet.');
        return r;
      }
      await sleep(2000);
    }
    return { status: 'pending' };
  }

  /** Verify one transaction and credit it if it pays the house. Idempotent per signature. */
  async _processSignature(signature) {
    const seen = this.db.prepare('SELECT * FROM deposits WHERE signature = ?').get(signature);
    if (seen) return { status: seen.status, userId: seen.user_id, lamports: seen.lamports, seen: true };
    const tx = await this.rpc('getTransaction', [signature, { encoding: 'jsonParsed', commitment: this.cfg.depositCommitment, maxSupportedTransactionVersion: 0 }]);
    if (!tx) return { status: 'pending' };
    if (tx.meta?.err) return { status: 'failed' };
    const ixs = [...(tx.transaction?.message?.instructions || []), ...(tx.meta?.innerInstructions || []).flatMap((x) => x.instructions)];
    const transfers = ixs.filter((ix) => ix.program === 'system' && ix.parsed?.type === 'transfer').map((ix) => ix.parsed.info);
    const ownerOf = (addr) => this.db.prepare('SELECT * FROM users WHERE deposit_address = ?').get(addr);
    // 1. Paid to the house: matched by the sending wallet. Sweeps from deposit addresses are not deposits.
    const bySource = new Map();
    for (const t of transfers) {
      if (t.destination !== this.funds.publicKey || this.ignoreSources.has(t.source) || ownerOf(t.source)) continue;
      bySource.set(t.source, (bySource.get(t.source) || 0) + Number(t.lamports));
    }
    let user = null;
    let bind = false;
    let wallet;
    let lamports;
    if (bySource.size) {
      [[wallet, lamports]] = [...bySource];
      if (bySource.size === 1) user = this.db.prepare('SELECT * FROM users WHERE wallet = ? OR (funding_wallet = ? AND funding_verified = 1)').get(wallet, wallet) || null;
    } else {
      // 2. Paid to an account's personal deposit address: it is theirs, whichever wallet sent it.
      const toAddr = transfers.find((t) => t.source !== this.funds.publicKey && t.source !== this.house.publicKey && ownerOf(t.destination));
      if (!toAddr) return { status: 'ignored' }; // e.g. the house's own payout, or a sweep
      user = ownerOf(toAddr.destination);
      wallet = toAddr.source;
      lamports = transfers.filter((t) => t.destination === toAddr.destination && t.source === wallet).reduce((a, t) => a + Number(t.lamports), 0);
      // The first wallet that pays in becomes the account's holder wallet, unless another player has it.
      if (!user.funding_wallet && !this.db.prepare('SELECT 1 FROM users WHERE wallet = ? OR funding_wallet = ?').get(wallet, wallet)) bind = true;
    }
    const status = user ? 'credited' : 'unmatched';
    try {
      this.db.prepare('INSERT INTO deposits (signature, user_id, wallet, lamports, status, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(signature, user?.id ?? null, wallet, lamports, status, this.now());
    } catch (e) {
      if (/UNIQUE/.test(e.message)) return this._processSignature(signature);
      throw e;
    }
    if (user) {
      if (bind) {
        // The account's first deposit: the wallet that signed it is now theirs, locked for good.
        this.db.prepare('UPDATE users SET funding_wallet = ?, funding_verified = 1 WHERE id = ?').run(wallet, user.id);
        this.compliance.audit(user.id, 'deposit-wallet-linked', { wallet, signature });
        this.onFundingVerified?.(user.id);
      }
      this.ledger.credit(user.id, 'SOL', lamports, 'deposit');
      this.compliance.audit(user.id, 'deposit', { signature, lamports });
      this.onBalance(user.id);
    } else {
      this.compliance.audit(null, 'deposit-unmatched', { signature, wallet, lamports });
    }
    return { status, userId: user?.id ?? null, lamports };
  }

  /** Pick up any transfers to the house wallet since the last scan. */
  scan() {
    return this._exclusive(async () => {
      if (!this.house) return 0;
      const cursor = this.db.prepare("SELECT v FROM kv WHERE k = 'deposit_cursor'").get()?.v;
      const opts = { limit: 100, commitment: this.cfg.depositCommitment };
      if (cursor) opts.until = cursor;
      const sigs = await this.rpc('getSignaturesForAddress', [this.funds.publicKey, opts]);
      let n = 0;
      for (const s of [...sigs].reverse()) {
        if (!s.err) {
          const r = await this._processSignature(s.signature);
          if (r.status === 'pending') break;
          if (r.status === 'credited' || r.status === 'unmatched') n++;
        }
        this.db.prepare("INSERT INTO kv (k, v) VALUES ('deposit_cursor', ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v").run(s.signature);
      }
      return n;
    });
  }

  // ---------- withdrawals ----------
  requestWithdrawal(user, sol) {
    this._need(user);
    const to = user.wallet || (user.funding_verified ? user.funding_wallet : null);
    if (!to) throw new Error('Withdrawals go to the wallet you deposited from. Make a deposit first.');
    const lamports = toLamports(sol);
    if (!(lamports >= toLamports(this.cfg.minWithdraw))) throw new Error(`Minimum withdrawal is ${this.cfg.minWithdraw} SOL.`);
    const cap = toLamports(this.cfg.withdrawDailyMax);
    if (cap > 0) {
      const used = this.db.prepare("SELECT COALESCE(SUM(lamports), 0) s FROM withdrawals WHERE user_id = ? AND created_at >= ? AND status NOT IN ('rejected', 'failed')").get(user.id, this.now() - DAY).s;
      if (used + lamports > cap) throw new Error(`Daily withdrawal limit is ${this.cfg.withdrawDailyMax} SOL.`);
    }
    try {
      this.ledger.debit(user.id, 'SOL', lamports, 'withdraw');
    } catch (e) {
      if (e instanceof InsufficientFunds) throw new Error('Not enough balance.');
      throw e;
    }
    const status = lamports > toLamports(this.cfg.withdrawAutoMax) ? 'review' : 'queued';
    const t = this.now();
    const r = this.db.prepare('INSERT INTO withdrawals (user_id, wallet, lamports, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)').run(user.id, to, lamports, status, t, t);
    this.compliance.audit(user.id, 'withdraw-request', { id: Number(r.lastInsertRowid), lamports, status });
    this.onBalance(user.id);
    if (status === 'queued') this.processWithdrawals().catch((e) => console.warn('withdrawals', e.message));
    return { id: Number(r.lastInsertRowid), status, lamports };
  }

  _set(id, fields) {
    const keys = Object.keys(fields);
    this.db.prepare(`UPDATE withdrawals SET ${keys.map((k) => k + ' = ?').join(', ')}, updated_at = ? WHERE id = ?`).run(...Object.values(fields), this.now(), id);
  }

  _refund(w, why) {
    this._set(w.id, { status: 'failed', note: why });
    this.ledger.credit(w.user_id, 'SOL', w.lamports, 'withdraw-refund');
    this.compliance.audit(w.user_id, 'withdraw-refund', { id: w.id, why });
    this.onBalance(w.user_id);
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
    this.ledger.credit(w.user_id, 'SOL', w.lamports, 'withdraw-refund');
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
          if (st && st.err) this._refund(w, 'transaction failed on chain');
          else if (st && (st.confirmationStatus === 'finalized' || st.confirmationStatus === 'confirmed')) {
            this._set(w.id, { status: 'confirmed' });
            this.compliance.audit(w.user_id, 'withdraw-confirmed', { id: w.id, signature: w.signature });
          } else if (!st) {
            height ??= await this.rpc('getBlockHeight', [{ commitment: 'finalized' }]);
            if (height > w.last_valid_height + 150) this._refund(w, 'transaction expired without landing');
          }
        }
      }
      // 2. send queued payouts, oldest first, while the hot wallet can cover them
      const queued = this.db.prepare("SELECT * FROM withdrawals WHERE status = 'queued' ORDER BY id").all();
      if (!queued.length) return;
      let { value: houseBal } = await this.rpc('getBalance', [this.funds.publicKey, { commitment: 'confirmed' }]);
      const reserve = toLamports(this.cfg.houseReserve);
      for (const w of queued) {
        if (houseBal - w.lamports - FEE_LAMPORTS < reserve) {
          this._set(w.id, { note: 'waiting for house wallet funds' });
          continue;
        }
        const { value: bh } = await this.rpc('getLatestBlockhash', [{ commitment: 'finalized' }]);
        const msg = transferMessage({ from: this.funds.publicKey, to: w.wallet, lamports: w.lamports, blockhash: bh.blockhash, memo: `withdraw:${w.id}` });
        const sig = signMessage(msg, this.funds.secretKey);
        const signature = bs58.encode(sig);
        // Record before sending: if anything fails after this point, the expiry check above settles it.
        this._set(w.id, { status: 'sent', signature, last_valid_height: bh.lastValidBlockHeight, note: null });
        try {
          await this.rpc('sendTransaction', [Buffer.from(serializeTx(msg, sig)).toString('base64'), { encoding: 'base64', preflightCommitment: 'confirmed' }]);
          houseBal -= w.lamports + FEE_LAMPORTS;
        } catch (e) {
          this._set(w.id, { note: 'send error: ' + e.message.slice(0, 150) });
        }
      }
    });
  }

  // ---------- reporting ----------
  history(userId) {
    return {
      deposits: this.db.prepare('SELECT signature, lamports, status, created_at FROM deposits WHERE user_id = ? ORDER BY id DESC LIMIT 20').all(userId),
      withdrawals: this.db.prepare('SELECT id, lamports, status, signature, note, created_at FROM withdrawals WHERE user_id = ? ORDER BY id DESC LIMIT 20').all(userId),
    };
  }

  // ---------- settlement between the two wallets ----------
  /** What the player-funds wallet must hold: player balances + payouts not yet confirmed + a fee reserve. */
  fundsTarget() {
    const balances = this.db.prepare("SELECT COALESCE(SUM(balance), 0) s FROM accounts WHERE currency = 'SOL'").get().s;
    const payouts = this.db.prepare("SELECT COALESCE(SUM(lamports), 0) s FROM withdrawals WHERE status IN ('review', 'queued', 'sent')").get().s;
    return balances + payouts + toLamports(this.cfg.houseReserve);
  }

  /**
   * Move the house result between the wallets: whatever the player-funds wallet holds above what players
   * are owed is house money and goes to the bankroll wallet; a shortfall is topped up from the bankroll.
   */
  settle() {
    return this._exclusive(async () => {
      if (!this.split) return null;
      if (this.now() - this.lastSettleAt < 90_000) return null; // let the last one land first
      const { value: fundsBal } = await this.rpc('getBalance', [this.funds.publicKey, { commitment: 'confirmed' }]);
      const diff = fundsBal - this.fundsTarget();
      if (Math.abs(diff) < toLamports(this.cfg.settleMin)) return null;
      let from = this.funds;
      let to = this.house;
      let lamports = diff - FEE_LAMPORTS;
      if (diff < 0) {
        const { value: houseBal } = await this.rpc('getBalance', [this.house.publicKey, { commitment: 'confirmed' }]);
        from = this.house;
        to = this.funds;
        lamports = Math.min(-diff, houseBal - toLamports(this.cfg.houseReserve) - FEE_LAMPORTS);
      }
      if (!(lamports > 0)) return null;
      const { value: bh } = await this.rpc('getLatestBlockhash', [{ commitment: 'finalized' }]);
      const msg = transferMessage({ from: from.publicKey, to: to.publicKey, lamports, blockhash: bh.blockhash, memo: 'settle' });
      const signature = bs58.encode(signMessage(msg, from.secretKey));
      const direction = from === this.funds ? 'to-bankroll' : 'to-player-funds';
      this.lastSettleAt = this.now();
      this.db.prepare('INSERT INTO settlements (direction, lamports, signature, created_at) VALUES (?, ?, ?, ?)').run(direction, lamports, signature, this.now());
      await this.rpc('sendTransaction', [Buffer.from(serializeTx(msg, bs58.decode(signature))).toString('base64'), { encoding: 'base64', preflightCommitment: 'confirmed' }]);
      return { direction, lamports, signature };
    });
  }

  settlements(limit = 20) {
    return this.db.prepare('SELECT direction, lamports, signature, created_at FROM settlements ORDER BY id DESC LIMIT ?').all(limit);
  }

  async houseStatus() {
    const liabilities = this.db.prepare("SELECT COALESCE(SUM(balance), 0) s FROM accounts WHERE currency = 'SOL'").get().s;
    const pending = this.db.prepare("SELECT COALESCE(SUM(lamports), 0) s FROM withdrawals WHERE status IN ('review', 'queued', 'sent')").get().s;
    let balance = null;
    let fundsBalance = null;
    if (this.house) balance = (await this.rpc('getBalance', [this.house.publicKey, { commitment: 'confirmed' }])).value;
    if (this.split) fundsBalance = (await this.rpc('getBalance', [this.funds.publicKey, { commitment: 'confirmed' }])).value;
    return { ...this.info(), balance, fundsBalance, liabilities, pendingWithdrawals: pending, settlements: this.settlements() };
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

