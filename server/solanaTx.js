// Minimal Solana transaction builder for SOL transfers (legacy format), so the server needs no web3.js.
// Format reference: https://solana.com/docs/core/transactions
import nacl from 'tweetnacl';
import bs58 from 'bs58';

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
