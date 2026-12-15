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
import { transferMessage, serializeTx, signMessage, keypairFromSecret, LAMPORTS_PER_SOL } from './solanaTx.js';
import { InsufficientFunds } from './ledger.js';
import { isWallet } from './auth.js';

const FEE_LAMPORTS = 10_000;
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
    this.house = keypairFromSecret(config.houseSecretKey);
    if (config.solanaNetwork === 'mainnet-beta' && !config.allowMainnet) {
      throw new Error('SOLANA_NETWORK=mainnet-beta needs ALLOW_MAINNET=true as well.');
    }
    this._lock = Promise.resolve();
    this.ignoreSources = new Set(); // e.g. the creator wallet: its sweeps are house income, not a player deposit
  }

  get enabled() {
    return !!this.house;
  }

  info() {
    return { network: this.cfg.solanaNetwork, house: this.house?.publicKey || null, minDeposit: this.cfg.minDeposit, minWithdraw: this.cfg.minWithdraw, withdrawAutoMax: this.cfg.withdrawAutoMax, withdrawDailyMax: this.cfg.withdrawDailyMax };
  }

  _need(user) {
    if (!this.house) throw new Error('Payments are not set up on this server (HOUSE_SECRET_KEY).');
    if (!user?.wallet && !user?.username) throw new Error('Sign in first.');
  }

  /** Where a player's deposits come from: the sign-in wallet, or an account's proven deposit wallet. */
  _source(user) {
    return user.wallet || (user.funding_verified ? user.funding_wallet : null);
  }

  // ---------- deposits ----------
  /** Unsigned transfer for the player's wallet to sign and send (Phantom signAndSendTransaction). */
  async prepareDeposit(user, sol, country, from) {
    this._need(user);
    // An account's first deposit comes from whatever wallet the player opens in Phantom. Nothing is
    // stored about that wallet until the signed transfer arrives with this account's deposit code.
    let source = this._source(user);
    if (!source) {
      if (!isWallet(from)) throw new Error('Open the wallet that holds the token in Phantom first.');
      if (this.db.prepare('SELECT 1 FROM users WHERE wallet = ? OR funding_wallet = ?').get(from, from)) throw new Error('That wallet is already linked to another player.');
      source = from;
    }
    const lamports = toLamports(sol);
    if (!(lamports >= toLamports(this.cfg.minDeposit))) throw new Error(`Minimum deposit is ${this.cfg.minDeposit} SOL.`);
    this.compliance.checkDeposit(user.id, lamports, country);
    const { value } = await this.rpc('getLatestBlockhash', [{ commitment: 'finalized' }]);
    const nonce = crypto.randomBytes(8).toString('hex');
    this.db.prepare('DELETE FROM deposit_intents WHERE created_at < ?').run(this.now() - 7 * DAY);
    this.db.prepare('INSERT INTO deposit_intents (nonce, user_id, created_at) VALUES (?, ?, ?)').run(nonce, user.id, this.now());
    const memo = `deposit:${user.id}:${nonce}`;
    const msg = transferMessage({ from: source, to: this.house.publicKey, lamports, blockhash: value.blockhash, memo });
    return { transaction: bs58.encode(serializeTx(msg)), lamports, house: this.house.publicKey, network: this.cfg.solanaNetwork };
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
    if (seen) return { status: seen.status, userId: seen.user_id, lamports: seen.lamports };
    const tx = await this.rpc('getTransaction', [signature, { encoding: 'jsonParsed', commitment: this.cfg.depositCommitment, maxSupportedTransactionVersion: 0 }]);
    if (!tx) return { status: 'pending' };
    if (tx.meta?.err) return { status: 'failed' };
    const ixs = [...(tx.transaction?.message?.instructions || []), ...(tx.meta?.innerInstructions || []).flatMap((x) => x.instructions)];
    const bySource = new Map();
    for (const ix of ixs) {
      const p = ix.parsed;
      if (ix.program !== 'system' || !p || p.type !== 'transfer' || p.info.destination !== this.house.publicKey) continue;
      if (this.ignoreSources.has(p.info.source)) continue;
      bySource.set(p.info.source, (bySource.get(p.info.source) || 0) + Number(p.info.lamports));
    }
    if (bySource.size === 0) return { status: 'ignored' }; // e.g. the house's own payout
    const [[wallet, lamports]] = [...bySource];
    let user = null;
    let bind = false;
    if (bySource.size === 1) {
      user = this.db.prepare('SELECT * FROM users WHERE wallet = ? OR (funding_wallet = ? AND funding_verified = 1)').get(wallet, wallet) || null;
      if (!user) {
        // An account's first deposit: the memo must carry a deposit code we gave that account.
        const m = memoOf(ixs).match(/^deposit:(\d+):([0-9a-f]{16})$/);
        const intent = m && this.db.prepare('SELECT * FROM deposit_intents WHERE nonce = ? AND user_id = ?').get(m[2], Number(m[1]));
        const acct = intent && this.db.prepare('SELECT * FROM users WHERE id = ?').get(intent.user_id);
        if (acct && acct.username && !acct.wallet && !acct.funding_wallet) {
          user = acct;
          bind = true;
        }
      }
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
      const sigs = await this.rpc('getSignaturesForAddress', [this.house.publicKey, opts]);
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
      let { value: houseBal } = await this.rpc('getBalance', [this.house.publicKey, { commitment: 'confirmed' }]);
      const reserve = toLamports(this.cfg.houseReserve);
      for (const w of queued) {
        if (houseBal - w.lamports - FEE_LAMPORTS < reserve) {
          this._set(w.id, { note: 'waiting for house wallet funds' });
          continue;
        }
        const { value: bh } = await this.rpc('getLatestBlockhash', [{ commitment: 'finalized' }]);
        const msg = transferMessage({ from: this.house.publicKey, to: w.wallet, lamports: w.lamports, blockhash: bh.blockhash, memo: `withdraw:${w.id}` });
        const sig = signMessage(msg, this.house.secretKey);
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

  async houseStatus() {
    const liabilities = this.db.prepare("SELECT COALESCE(SUM(balance), 0) s FROM accounts WHERE currency = 'SOL'").get().s;
    const pending = this.db.prepare("SELECT COALESCE(SUM(lamports), 0) s FROM withdrawals WHERE status IN ('review', 'queued', 'sent')").get().s;
    let balance = null;
    if (this.house) balance = (await this.rpc('getBalance', [this.house.publicKey, { commitment: 'confirmed' }])).value;
    return { ...this.info(), balance, liabilities, pendingWithdrawals: pending };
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

/** Text of the first memo instruction in a parsed transaction, or ''. */
function memoOf(ixs) {
  for (const ix of ixs) if (ix.program === 'spl-memo' && typeof ix.parsed === 'string') return ix.parsed;
  return '';
}
