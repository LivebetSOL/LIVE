// Token-holding check over plain JSON-RPC (works with the free tier of Helius, QuickNode, or the public RPC).
import { config } from './config.js';

const cache = new Map(); // wallet -> { at, amount }
const TTL_MS = 60_000;

async function rpc(method, params) {
  const res = await fetch(config.solanaRpcUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  if (!res.ok) throw new Error(`RPC HTTP ${res.status}`);
  const j = await res.json();
  if (j.error) throw new Error(j.error.message);
  return j.result;
}

/** Whole-token (UI) balance of config.tokenMint held by wallet. Covers SPL Token and Token-2022 accounts. */
export async function tokenBalance(wallet, mint = config.tokenMint) {
  if (!mint) return 0;
  const hit = cache.get(wallet);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.amount;
  const result = await rpc('getTokenAccountsByOwner', [wallet, { mint }, { encoding: 'jsonParsed', commitment: 'confirmed' }]);
  let amount = 0;
  for (const acc of result.value) amount += Number(acc.account.data.parsed.info.tokenAmount.uiAmount || 0);
  cache.set(wallet, { at: Date.now(), amount });
  return amount;
}

export async function passesGate(wallet) {
  if (!config.gateEnabled) return { ok: true, amount: null };
  if (!wallet) return { ok: false, amount: 0, reason: 'Connect a wallet that holds the token to sit.' };
  try {
    const amount = await tokenBalance(wallet);
    const ok = amount >= config.minTokenBalance;
    return { ok, amount, reason: ok ? null : `You need at least ${config.minTokenBalance} tokens to sit (you hold ${amount}).` };
  } catch (e) {
    return { ok: false, amount: null, reason: 'Could not check your token balance. Try again shortly.' };
  }
}

let supplyCache = { at: 0, mint: '', amount: null };
/** Total supply of the token in whole tokens. Cached for 10 minutes. */
export async function tokenSupply(mint = config.tokenMint) {
  if (!mint) return null;
  if (supplyCache.mint === mint && Date.now() - supplyCache.at < 600_000) return supplyCache.amount;
  const r = await rpc('getTokenSupply', [mint, { commitment: 'confirmed' }]);
  const amount = Number(r.value.uiAmount || 0) || null;
  supplyCache = { at: Date.now(), mint, amount };
  return amount;
}
