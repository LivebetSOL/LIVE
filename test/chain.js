// A small fake Solana for tests: SOL and USDC balances, signed transactions really applied, address
// histories for scans, and a fake Jupiter (fixed price) that executes swaps it was asked to sign.
import nacl from 'tweetnacl';
import bs58 from 'bs58';
import { ata, compileMessage, memoIx, SYSTEM_PROGRAM, TOKEN_PROGRAM, ATA_PROGRAM, MEMO_PROGRAM } from '../server/solanaTx.js';
import { SOL_MINT } from '../server/swap.js';

export const SOL = 1_000_000_000;
export const USD = 1_000_000;
export const USDC_MINT = '4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU';

function readU16(b, o) {
  let n = 0;
  let shift = 0;
  for (;;) {
    const x = b[o.i++];
    n |= (x & 0x7f) << shift;
    if (!(x & 0x80)) return n;
    shift += 7;
  }
}

export function fakeChain({ price = 200 } = {}) {
  const c = {
    sol: new Map(), // address -> lamports
    usdc: new Map(), // owner -> base units
    atas: new Map(), // token account -> owner
    txs: new Map(),
    history: new Map(), // address -> [signature] newest first
    statuses: new Map(),
    sent: [],
    height: 1000,
    price,
    failSends: false,
    blockhash: bs58.encode(nacl.randomBytes(32)),
  };
  const add = (m, k, d) => m.set(k, (m.get(k) || 0) + d);
  const know = (owner) => c.atas.set(ata(owner, USDC_MINT), owner);
  c.know = know;
  c.fundSol = (a, l) => add(c.sol, a, l);
  c.fundUsdc = (owner, amt) => (know(owner), add(c.usdc, owner, amt));
  const record = (sig, addrs, tx) => {
    c.txs.set(sig, tx);
    for (const a of new Set(addrs)) c.history.set(a, [sig, ...(c.history.get(a) || [])]);
    c.statuses.set(sig, { err: null, confirmationStatus: 'finalized' });
  };
  const parsedTx = (sys, tok) => {
    const pre = [];
    const post = [];
    tok.forEach((t, k) => {
      pre.push({ accountIndex: 2 * k, mint: USDC_MINT, owner: t.from, uiTokenAmount: { amount: String(t.amount) } });
      post.push({ accountIndex: 2 * k, mint: USDC_MINT, owner: t.from, uiTokenAmount: { amount: '0' } });
      pre.push({ accountIndex: 2 * k + 1, mint: USDC_MINT, owner: t.to, uiTokenAmount: { amount: '0' } });
      post.push({ accountIndex: 2 * k + 1, mint: USDC_MINT, owner: t.to, uiTokenAmount: { amount: String(t.amount) } });
    });
    return {
      meta: { err: null, innerInstructions: [], preTokenBalances: pre, postTokenBalances: post },
      transaction: { message: { instructions: sys.map((s) => ({ program: 'system', parsed: { type: 'transfer', info: { source: s.from, destination: s.to, lamports: s.lamports } } })) } },
    };
  };

  /** A player sends SOL by hand. */
  c.sendSol = (from, to, lamports) => {
    const s = bs58.encode(nacl.randomBytes(64));
    add(c.sol, from, -lamports);
    add(c.sol, to, lamports);
    record(s, [from, to], parsedTx([{ from, to, lamports }], []));
    return s;
  };
  /** A player sends USDC by hand (to the owner's associated token account). */
  c.sendUsdc = (from, to, amount) => {
    const s = bs58.encode(nacl.randomBytes(64));
    know(to);
    add(c.usdc, from, -amount);
    add(c.usdc, to, amount);
    record(s, [ata(from, USDC_MINT), ata(to, USDC_MINT)], parsedTx([], [{ from, to, amount }]));
    return s;
  };

  /** Apply a serialized transaction we built: check every signature, then run its instructions. */
  c.apply = (bytes) => {
    const o = { i: 0 };
    const nsig = readU16(bytes, o);
    const sigs = [];
    for (let k = 0; k < nsig; k++, o.i += 64) sigs.push(bytes.subarray(o.i, o.i + 64));
    const msg = bytes.subarray(o.i);
    const m = { i: 3 };
    const nkeys = readU16(msg, m);
    const keys = [];
    for (let k = 0; k < nkeys; k++, m.i += 32) keys.push(bs58.encode(msg.subarray(m.i, m.i + 32)));
    m.i += 32; // blockhash
    for (let k = 0; k < nsig; k++) {
      if (!nacl.sign.detached.verify(msg, sigs[k], bs58.decode(keys[k]))) throw new Error('bad signature for ' + keys[k]);
    }
    const nix = readU16(msg, m);
    const sys = [];
    const tok = [];
    for (let k = 0; k < nix; k++) {
      const prog = keys[msg[m.i++]];
      const na = readU16(msg, m);
      const accts = [...msg.subarray(m.i, m.i + na)].map((x) => keys[x]);
      m.i += na;
      const nd = readU16(msg, m);
      const data = msg.subarray(m.i, m.i + nd);
      m.i += nd;
      const dv = new DataView(data.buffer, data.byteOffset, data.length);
      if (prog === SYSTEM_PROGRAM && dv.getUint32(0, true) === 2) {
        const lamports = Number(dv.getBigUint64(4, true));
        if ((c.sol.get(accts[0]) || 0) < lamports) throw new Error('insufficient SOL in ' + accts[0]);
        add(c.sol, accts[0], -lamports);
        add(c.sol, accts[1], lamports);
        sys.push({ from: accts[0], to: accts[1], lamports });
      } else if (prog === TOKEN_PROGRAM && data[0] === 12) {
        const amount = Number(dv.getBigUint64(1, true));
        const from = c.atas.get(accts[0]);
        const to = c.atas.get(accts[2]);
        if (!from || !to) throw new Error('token account does not exist');
        if (from !== accts[3]) throw new Error('wrong token owner');
        if ((c.usdc.get(from) || 0) < amount) throw new Error('insufficient USDC');
        add(c.usdc, from, -amount);
        add(c.usdc, to, amount);
        tok.push({ from, to, amount });
      } else if (prog === ATA_PROGRAM) {
        if (ata(accts[2], accts[3]) !== accts[1]) throw new Error('bad ATA');
        know(accts[2]);
      } else if (prog !== MEMO_PROGRAM) throw new Error('unknown program ' + prog);
    }
    const s = bs58.encode(sigs[0]);
    record(s, keys, parsedTx(sys, tok));
    return s;
  };

  c.rpc = async (method, p = []) => {
    switch (method) {
      case 'getLatestBlockhash': return { value: { blockhash: c.blockhash, lastValidBlockHeight: c.height + 150 } };
      case 'getBalance': return { value: c.sol.get(p[0]) || 0 };
      case 'getTokenAccountBalance': {
        const owner = c.atas.get(p[0]);
        if (!owner) throw new Error('Invalid param: could not find account');
        return { value: { amount: String(c.usdc.get(owner) || 0), decimals: 6 } };
      }
      case 'getTransaction': return c.txs.get(p[0]) || null;
      case 'getSignaturesForAddress': {
        const all = c.history.get(p[0]) || [];
        const stop = p[1]?.until ? all.indexOf(p[1].until) : -1;
        return (stop >= 0 ? all.slice(0, stop) : all).map((signature) => ({ signature, err: null }));
      }
      case 'getBlockHeight': return c.height;
      case 'getSignatureStatuses': return { value: p[0].map((s) => c.statuses.get(s) || null) };
      case 'sendTransaction': {
        const bytes = Buffer.from(p[0], 'base64');
        c.sent.push(p[0]);
        if (c.failSends) throw new Error('node is down');
        return c.apply(bytes);
      }
      default: throw new Error('unexpected ' + method);
    }
  };

  // ---------- fake Jupiter (Swap API v2) ----------
  const orders = new Map();
  c.swaps = [];
  c.jupiterFetch = async (url, opts = {}) => {
    const u = new URL(url);
    const json = (x, ok = true) => ({ ok, status: ok ? 200 : 400, json: async () => x });
    if (u.pathname.endsWith('/order')) {
      const q = Object.fromEntries(u.searchParams);
      const amount = Number(q.amount);
      const outAmount = q.inputMint === SOL_MINT ? Math.floor((amount / SOL) * c.price * USD) : Math.floor((amount / USD / c.price) * SOL);
      if (!q.taker) return json({ outAmount: String(outAmount), transaction: null });
      const requestId = 'r' + orders.size;
      const { message } = compileMessage({ payer: q.taker, blockhash: c.blockhash, instructions: [memoIx('jup:' + requestId)] });
      orders.set(requestId, { ...q, amount, outAmount });
      return json({ requestId, outAmount: String(outAmount), transaction: Buffer.from([1, ...new Uint8Array(64), ...message]).toString('base64') });
    }
    if (u.pathname.endsWith('/execute')) {
      const b = JSON.parse(opts.body);
      const o = orders.get(b.requestId);
      const bytes = Buffer.from(b.signedTransaction, 'base64');
      const msg = bytes.subarray(65);
      if (!nacl.sign.detached.verify(msg, bytes.subarray(1, 65), bs58.decode(o.taker))) return json({ status: 'Failed', error: 'bad signature', code: -1 });
      if (c.jupiterDown) throw new Error('socket hang up');
      const inBal = o.inputMint === SOL_MINT ? c.sol : c.usdc;
      const outBal = o.inputMint === SOL_MINT ? c.usdc : c.sol;
      if ((inBal.get(o.taker) || 0) < o.amount) return json({ status: 'Failed', error: 'insufficient funds', code: -2 });
      add(inBal, o.taker, -o.amount);
      add(outBal, o.taker, o.outAmount);
      if (outBal === c.usdc) know(o.taker);
      c.swaps.push(o);
      return json({ status: 'Success', signature: bs58.encode(nacl.randomBytes(64)), outputAmountResult: String(o.outAmount), code: 0 });
    }
    if (u.hostname.includes('coingecko')) return json({ solana: { usd: c.price } });
    throw new Error('unexpected fetch ' + url);
  };
  return c;
}
