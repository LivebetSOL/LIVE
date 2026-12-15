// Moves creator-fee income from the token creator wallet into the house wallet.
//
// The creator wallet is where your token's creator rewards land once claimed. Claiming itself is
// platform-specific (Pump.fun, Meteora) and is a hook here: add a claimer to `claimers` when it has
// been tested on your token. Until then, claim in the platform's site and this sweeps it over.
// Every sweep is recorded; confirmed sweeps feed the "inflow boost" for table limits.
import bs58 from 'bs58';
import { transferMessage, serializeTx, signMessage, keypairFromSecret, LAMPORTS_PER_SOL } from './solanaTx.js';

const FEE = 5000;

export class Sweeper {
  constructor({ db, config, payments, claimers = [], now = () => Date.now() }) {
    this.db = db;
    this.cfg = config;
    this.payments = payments;
    this.claimers = claimers; // async (creatorKeypair, rpc) => void, run before each sweep
    this.now = now;
    this.creator = keypairFromSecret(config.creatorSecretKey);
    if (this.creator && payments.house && [payments.house.publicKey, payments.funds.publicKey].includes(this.creator.publicKey)) throw new Error('CREATOR_SECRET_KEY must be a different wallet from the house and player-funds wallets.');
  }

  get enabled() {
    return !!(this.creator && this.payments.house);
  }

  async run() {
    if (!this.enabled) return null;
    const rpc = this.payments.rpc;
    // settle earlier sweeps first; never send a new one while one is unsettled
    const open = this.db.prepare("SELECT * FROM sweeps WHERE status = 'sent'").all();
    if (open.length) {
      const { value } = await rpc('getSignatureStatuses', [open.map((x) => x.signature), { searchTransactionHistory: true }]);
      let height = null;
      for (const [i, sw] of open.entries()) {
        const st = value[i];
        if (st && !st.err && ['confirmed', 'finalized'].includes(st.confirmationStatus)) this._set(sw.id, 'confirmed');
        else if (st && st.err) this._set(sw.id, 'failed');
        else if (!st) {
          height ??= await rpc('getBlockHeight', [{ commitment: 'finalized' }]);
          if (height > sw.last_valid_height + 150) this._set(sw.id, 'failed');
        }
      }
      if (this.db.prepare("SELECT COUNT(*) n FROM sweeps WHERE status = 'sent'").get().n) return null;
    }
    for (const claim of this.claimers) {
      try {
        await claim(this.creator, rpc);
      } catch (e) {
        console.warn('claim:', e.message);
      }
    }
    const { value: bal } = await rpc('getBalance', [this.creator.publicKey, { commitment: 'confirmed' }]);
    const amount = bal - Math.round(this.cfg.creatorKeep * LAMPORTS_PER_SOL) - FEE;
    if (amount < Math.round(this.cfg.sweepMin * LAMPORTS_PER_SOL)) return null;
    const { value: bh } = await rpc('getLatestBlockhash', [{ commitment: 'finalized' }]);
    const msg = transferMessage({ from: this.creator.publicKey, to: this.payments.house.publicKey, lamports: amount, blockhash: bh.blockhash, memo: 'creator-fee-sweep' });
    const sig = signMessage(msg, this.creator.secretKey);
    const r = this.db.prepare("INSERT INTO sweeps (lamports, signature, last_valid_height, status, created_at) VALUES (?, ?, ?, 'sent', ?)").run(amount, bs58.encode(sig), bh.lastValidBlockHeight, this.now());
    try {
      await rpc('sendTransaction', [Buffer.from(serializeTx(msg, sig)).toString('base64'), { encoding: 'base64', preflightCommitment: 'confirmed' }]);
    } catch (e) {
      console.warn('sweep send:', e.message); // settles as failed once the blockhash expires
    }
    return { id: Number(r.lastInsertRowid), lamports: amount };
  }

  _set(id, status) {
    this.db.prepare('UPDATE sweeps SET status = ? WHERE id = ?').run(status, id);
  }

  list() {
    return this.db.prepare('SELECT * FROM sweeps ORDER BY id DESC LIMIT 30').all();
  }
}
