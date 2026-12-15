// Minimal Solana transaction builder for SOL transfers (legacy format), so the server needs no web3.js.
// Format reference: https://solana.com/docs/core/transactions
import nacl from 'tweetnacl';
import bs58 from 'bs58';
import crypto from 'node:crypto';

export const SYSTEM_PROGRAM = '11111111111111111111111111111111';
export const MEMO_PROGRAM = 'MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr';
export const LAMPORTS_PER_SOL = 1_000_000_000;

function compactU16(n) {
  const out = [];
  for (;;) {
    let b = n & 0x7f;
    n >>= 7;
    if (n) b |= 0x80;
    out.push(b);
    if (!n) return out;
  }
}

const key = (k) => {
  const b = bs58.decode(k);
  if (b.length !== 32) throw new Error('bad public key ' + k);
  return b;
};

/**
 * Build the message for a SOL transfer `from` -> `to`, with an optional memo.
 * Accounts: [from (signer, writable), to (writable), system program, memo program].
 */
export function transferMessage({ from, to, lamports, blockhash, memo }) {
  if (!Number.isSafeInteger(lamports) || lamports <= 0) throw new Error('bad lamports');
  if (from === to) throw new Error('from and to are the same');
  const keys = [from, to, SYSTEM_PROGRAM];
  if (memo) keys.push(MEMO_PROGRAM);
  const data = new Uint8Array(12);
  const dv = new DataView(data.buffer);
  dv.setUint32(0, 2, true); // SystemInstruction::Transfer
  dv.setBigUint64(4, BigInt(lamports), true);
  const ix = [[2, [0, 1], data]];
  if (memo) ix.push([3, [], new TextEncoder().encode(memo)]);

  const bytes = [];
  bytes.push(1, 0, memo ? 2 : 1); // header: 1 signer, 0 readonly signed, N readonly unsigned
  bytes.push(...compactU16(keys.length));
  for (const k of keys) bytes.push(...key(k));
  bytes.push(...key(blockhash));
  bytes.push(...compactU16(ix.length));
  for (const [prog, accts, d] of ix) {
    bytes.push(prog, ...compactU16(accts.length), ...accts, ...compactU16(d.length), ...d);
  }
  return Uint8Array.from(bytes);
}

/** Serialize a one-signer transaction. signature = 64 bytes, or null for an unsigned one (wallet signs). */
export function serializeTx(message, signature = null) {
  const sig = signature || new Uint8Array(64);
  const out = new Uint8Array(1 + 64 + message.length);
  out[0] = 1;
  out.set(sig, 1);
  out.set(message, 65);
  return out;
}

export function signMessage(message, secretKey) {
  return nacl.sign.detached(message, secretKey);
}

/** Keypair from a base58 64-byte secret key (Phantom / solana-keygen export) or a JSON byte array. */
export function keypairFromSecret(secret) {
  if (!secret) return null;
  const s = secret.trim();
  const bytes = s.startsWith('[') ? Uint8Array.from(JSON.parse(s)) : bs58.decode(s);
  if (bytes.length !== 64) throw new Error('HOUSE_SECRET_KEY must be a 64-byte secret key');
  const kp = nacl.sign.keyPair.fromSecretKey(bytes);
  return { publicKey: bs58.encode(kp.publicKey), secretKey: kp.secretKey };
}

/** Keypair from a 32-byte seed (used for per-player deposit addresses). */
export function keypairFromSeed(seed) {
  const kp = nacl.sign.keyPair.fromSeed(Uint8Array.from(seed));
  return { publicKey: bs58.encode(kp.publicKey), secretKey: kp.secretKey };
}

export function newKeypair() {
  const kp = nacl.sign.keyPair();
  return { publicKey: bs58.encode(kp.publicKey), secretKey: bs58.encode(kp.secretKey) };
}

// ---------- general transactions (several instructions, several signers) ----------
export const TOKEN_PROGRAM = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
export const ATA_PROGRAM = 'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL';

/**
 * Compile a legacy message. instructions: [{ programId, keys: [{ pubkey, isSigner, isWritable }], data }].
 * Account order follows the runtime rules: writable signers (payer first), read-only signers,
 * writable non-signers, read-only non-signers.
 */
export function compileMessage({ payer, instructions, blockhash }) {
  const meta = new Map();
  const touch = (pubkey, s, w) => {
    const m = meta.get(pubkey) || { s: false, w: false };
    m.s ||= s;
    m.w ||= w;
    meta.set(pubkey, m);
  };
  touch(payer, true, true);
  for (const ix of instructions) {
    for (const k of ix.keys) touch(k.pubkey, !!k.isSigner, !!k.isWritable);
  }
  for (const ix of instructions) if (!meta.has(ix.programId)) touch(ix.programId, false, false);
  const rest = [...meta.keys()].filter((k) => k !== payer);
  const group = (s, w) => rest.filter((k) => meta.get(k).s === s && meta.get(k).w === w);
  const keys = [payer, ...group(true, true), ...group(true, false), ...group(false, true), ...group(false, false)];
  const numSigners = 1 + group(true, true).length + group(true, false).length;
  const roSigned = group(true, false).length;
  const roUnsigned = group(false, false).length;
  const idx = (k) => keys.indexOf(k);
  const bytes = [numSigners, roSigned, roUnsigned, ...compactU16(keys.length)];
  for (const k of keys) bytes.push(...key(k));
  bytes.push(...key(blockhash), ...compactU16(instructions.length));
  for (const ix of instructions) {
    const d = Uint8Array.from(ix.data);
    bytes.push(idx(ix.programId), ...compactU16(ix.keys.length), ...ix.keys.map((k) => idx(k.pubkey)), ...compactU16(d.length), ...d);
  }
  return { message: Uint8Array.from(bytes), signers: keys.slice(0, numSigners) };
}

/** Sign a compiled message with every keypair it needs and serialize it. Returns { tx, signature } (first signature, base58). */
export function signCompiled({ message, signers }, keypairs) {
  const sigs = signers.map((pk) => {
    const kp = keypairs.find((k) => k.publicKey === pk);
    if (!kp) throw new Error('missing signer ' + pk);
    return nacl.sign.detached(message, kp.secretKey);
  });
  const out = [...compactU16(sigs.length)];
  for (const s of sigs) out.push(...s);
  out.push(...message);
  return { tx: Uint8Array.from(out), signature: bs58.encode(sigs[0]) };
}

export function systemTransferIx(from, to, lamports) {
  const data = new Uint8Array(12);
  const dv = new DataView(data.buffer);
  dv.setUint32(0, 2, true);
  dv.setBigUint64(4, BigInt(lamports), true);
  return { programId: SYSTEM_PROGRAM, keys: [{ pubkey: from, isSigner: true, isWritable: true }, { pubkey: to, isSigner: false, isWritable: true }], data };
}

export function memoIx(text) {
  return { programId: MEMO_PROGRAM, keys: [], data: new TextEncoder().encode(text) };
}

/** SPL Token TransferChecked: source token account -> destination token account, signed by owner. */
export function tokenTransferIx({ source, mint, destination, owner, amount, decimals }) {
  if (!Number.isSafeInteger(amount) || amount <= 0) throw new Error('bad token amount');
  const data = new Uint8Array(10);
  const dv = new DataView(data.buffer);
  data[0] = 12; // TransferChecked
  dv.setBigUint64(1, BigInt(amount), true);
  data[9] = decimals;
  return {
    programId: TOKEN_PROGRAM,
    keys: [
      { pubkey: source, isSigner: false, isWritable: true },
      { pubkey: mint, isSigner: false, isWritable: false },
      { pubkey: destination, isSigner: false, isWritable: true },
      { pubkey: owner, isSigner: true, isWritable: false },
    ],
    data,
  };
}

/** Create the owner's associated token account if it does not exist yet (payer pays the rent). */
export function createAtaIdempotentIx({ payer, owner, mint }) {
  return {
    programId: ATA_PROGRAM,
    keys: [
      { pubkey: payer, isSigner: true, isWritable: true },
      { pubkey: ata(owner, mint), isSigner: false, isWritable: true },
      { pubkey: owner, isSigner: false, isWritable: false },
      { pubkey: mint, isSigner: false, isWritable: false },
      { pubkey: SYSTEM_PROGRAM, isSigner: false, isWritable: false },
      { pubkey: TOKEN_PROGRAM, isSigner: false, isWritable: false },
    ],
    data: [1],
  };
}

// ---------- program-derived addresses ----------
const P = 2n ** 255n - 19n;
const D = (-121665n * modInv(121666n)) % P;
function modPow(b, e) {
  let r = 1n;
  b %= P;
  for (; e > 0n; e >>= 1n, b = (b * b) % P) if (e & 1n) r = (r * b) % P;
  return r;
}
function modInv(x) {
  return modPow(((x % P) + P) % P, P - 2n);
}
/** True if 32 bytes decode to a point on ed25519 (PDAs must not). */
export function isOnCurve(bytes) {
  let y = 0n;
  for (let i = 31; i >= 0; i--) y = (y << 8n) | BigInt(i === 31 ? bytes[i] & 0x7f : bytes[i]);
  if (y >= P) return false;
  const y2 = (y * y) % P;
  const u = (y2 - 1n + P) % P;
  const v = (((D + P) % P) * y2 + 1n) % P;
  const x2 = (u * modInv(v)) % P;
  if (x2 === 0n) return !(bytes[31] & 0x80);
  return modPow(x2, (P - 1n) / 2n) === 1n; // x² must be a square
}

export function findProgramAddress(seeds, programId) {
  const pid = key(programId);
  for (let bump = 255; bump >= 0; bump--) {
    const h = crypto.createHash('sha256');
    for (const s of seeds) h.update(s);
    h.update(Uint8Array.of(bump)).update(pid).update(Buffer.from('ProgramDerivedAddress'));
    const out = h.digest();
    if (!isOnCurve(out)) return [bs58.encode(out), bump];
  }
  throw new Error('no program address');
}

/** Associated token account of owner for mint (classic SPL Token program). */
export function ata(owner, mint) {
  return findProgramAddress([key(owner), key(TOKEN_PROGRAM), key(mint)], ATA_PROGRAM)[0];
}

// ---------- signing transactions built elsewhere (Jupiter) ----------
/** Add our signature to a base64 transaction (legacy or v0) that names us as a signer. Returns base64. */
export function signSerialized(base64, keypair) {
  const tx = Buffer.from(base64, 'base64');
  let off = 0;
  let n = 0;
  for (let shift = 0; ; shift += 7) {
    const b = tx[off++];
    n |= (b & 0x7f) << shift;
    if (!(b & 0x80)) break;
  }
  const sigStart = off;
  const msg = tx.subarray(sigStart + 64 * n);
  let m = 0;
  if (msg[0] & 0x80) m = 1; // versioned message prefix
  const numSigners = msg[m];
  let p = m + 3;
  let count = 0;
  for (let shift = 0; ; shift += 7) {
    const b = msg[p++];
    count |= (b & 0x7f) << shift;
    if (!(b & 0x80)) break;
  }
  const me = key(keypair.publicKey);
  let slot = -1;
  for (let i = 0; i < Math.min(numSigners, count); i++) {
    if (Buffer.compare(Buffer.from(msg.subarray(p + 32 * i, p + 32 * i + 32)), Buffer.from(me)) === 0) slot = i;
  }
  if (slot < 0) throw new Error('transaction does not ask for our signature');
  const sig = nacl.sign.detached(msg, keypair.secretKey);
  tx.set(sig, sigStart + 64 * slot);
  return tx.toString('base64');
}
