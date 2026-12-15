// SOL <-> USDC conversion.
//
// mode 'jupiter' (mainnet): Jupiter Swap API v2, /order then /execute. Docs:
//   https://developers.jup.ag/docs/swap/order-and-execute
// mode 'simulate' (devnet, tests): no swap happens; amounts are converted at the market price. Use it only
// on devnet: the SOL stays SOL in the wallet while the ledger counts dollars.
import { signSerialized } from './solanaTx.js';

export const SOL_MINT = 'So11111111111111111111111111111111111111112';
const JUP = 'https://api.jup.ag/swap/v2';
const COINGECKO = 'https://api.coingecko.com/api/v3/simple/price?ids=solana&vs_currencies=usd';

/** The swap may or may not have happened (no clear answer from Jupiter). Never retry these blindly. */
export class SwapUnknown extends Error {}

export class Swapper {
  constructor({ config, fetchImpl = globalThis.fetch, now = () => Date.now() }) {
    this.cfg = config;
    this.mode = config.swapMode || 'simulate';
    this.usdc = config.usdcMint;
    this.fetch = fetchImpl;
    this.now = now;
    this.cached = null; // { at, usd }
  }

  _headers(json) {
    const h = json ? { 'content-type': 'application/json' } : {};
    if (this.cfg.jupiterApiKey) h['x-api-key'] = this.cfg.jupiterApiKey;
    return h;
  }

  /**
   * USD per SOL, always from a live feed: Jupiter's quote on mainnet, CoinGecko otherwise. Cached 60 s;
   * if the feed is down, a price up to 10 minutes old is still used. Never a made-up number: with no
   * price, SOL deposits wait and are credited once the feed answers again.
   */
  async solUsd() {
    if (this.cached && this.now() - this.cached.at < 60_000) return this.cached.usd;
    let usd = null;
    try {
      if (this.mode === 'jupiter') {
        const q = await this._order({ inputMint: SOL_MINT, outputMint: this.usdc, amount: 1e9 });
        usd = Number(q.outAmount) / 1e6;
      } else {
        usd = Number((await (await this.fetch(COINGECKO)).json()).solana.usd);
      }
    } catch {}
    if (usd > 0) {
      this.cached = { at: this.now(), usd };
      return usd;
    }
    if (this.cached && this.now() - this.cached.at < 600_000) return this.cached.usd;
    throw new Error('No live SOL price right now. Try again in a minute.');
  }

  /** Price-only conversions, for showing values and minimums (and the simulated swap on devnet). */
  async usdcForLamports(lamports) {
    return Math.floor((lamports / 1e9) * (await this.solUsd()) * 1e6);
  }

  async lamportsForUsdc(usdc) {
    return Math.floor((usdc / 1e6 / (await this.solUsd())) * 1e9);
  }

  async _order(params) {
    const q = new URLSearchParams({ ...params, amount: String(params.amount), slippageBps: String(this.cfg.swapSlippageBps) });
    const res = await this.fetch(`${JUP}/order?${q}`, { headers: this._headers() });
    const j = await res.json().catch(() => ({}));
    if (!res.ok || j.errorCode || j.error) throw new Error('Jupiter order: ' + (j.errorMessage || j.error || res.status));
    return j;
  }

  /**
   * Swap `amount` of inputMint for outputMint from `keypair`'s wallet. Returns { outAmount, signature }.
   * Throws Error when nothing was swapped, SwapUnknown when it may have been.
   */
  async swap({ keypair, inputMint, outputMint, amount }) {
    if (this.mode !== 'jupiter') {
      const outAmount = inputMint === SOL_MINT ? await this.usdcForLamports(amount) : await this.lamportsForUsdc(amount);
      return { outAmount, signature: null, simulated: true };
    }
    const order = await this._order({ inputMint, outputMint, amount, taker: keypair.publicKey });
    if (!order.transaction) throw new Error('Jupiter returned no transaction');
    const signedTransaction = signSerialized(order.transaction, keypair);
    let r;
    try {
      const res = await this.fetch(`${JUP}/execute`, { method: 'POST', headers: this._headers(true), body: JSON.stringify({ signedTransaction, requestId: order.requestId }) });
      r = await res.json();
    } catch (e) {
      throw new SwapUnknown('Jupiter execute did not answer: ' + e.message);
    }
    if (r.status === 'Success') return { outAmount: Number(r.outputAmountResult ?? r.totalOutputAmount ?? order.outAmount), signature: r.signature };
    if (r.status === 'Failed' && !r.signature) throw new Error('Swap failed: ' + (r.error || r.code));
    if (r.status === 'Failed') throw new Error('Swap failed on chain: ' + (r.error || r.code));
    throw new SwapUnknown('Unclear swap result: ' + JSON.stringify(r).slice(0, 200));
  }
}
