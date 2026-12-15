import { test } from 'node:test';
import assert from 'node:assert/strict';
import nacl from 'tweetnacl';
import bs58 from 'bs58';
import { openDb } from '../server/db.js';
import { Ledger } from '../server/ledger.js';
import { Compliance } from '../server/compliance.js';
import { Payments } from '../server/payments.js';
import { Table } from '../server/table.js';
import { config } from '../server/config.js';
import { transferMessage, serializeTx, signMessage, newKeypair, keypairFromSecret, SYSTEM_PROGRAM } from '../server/solanaTx.js';

const SOL = 1_000_000_000;
const house = newKeypair();
const player = newKeypair();
const blockhash = bs58.encode(nacl.randomBytes(32));
const sig = () => bs58.encode(nacl.randomBytes(64));

function fakeChain() {
  const chain = { txs: new Map(), statuses: new Map(), sent: [], height: 1000, houseBalance: 50 * SOL, addrSigs: [] };
  chain.rpc = async (method, params) => {
    switch (method) {
      case 'getLatestBlockhash': return { value: { blockhash, lastValidBlockHeight: chain.height + 150 } };
      case 'getTransaction': return chain.txs.get(params[0]) || null;
      case 'getSignaturesForAddress': return chain.addrSigs;
      case 'getBalance': return { value: chain.houseBalance };
      case 'getBlockHeight': return chain.height;
      case 'getSignatureStatuses': return { value: params[0].map((s) => chain.statuses.get(s) || null) };
      case 'sendTransaction': chain.sent.push(params[0]); return 'ok';
      default: throw new Error('unexpected ' + method);
    }
  };
  chain.transfer = (source, lamports, destination = house.publicKey) => {
    const s = sig();
    chain.txs.set(s, { meta: { err: null, innerInstructions: [] }, transaction: { message: { instructions: [{ program: 'system', parsed: { type: 'transfer', info: { source, destination, lamports } } }] } } });
    return s;
  };
  return chain;
}

function setup(over = {}) {
  const db = openDb(':memory:');
  const ledger = new Ledger(db);
  const cfg = { ...config, currency: 'SOL', houseSecretKey: house.secretKey, solanaNetwork: 'devnet', withdrawAutoMax: 1, withdrawDailyMax: 10, ...over };
  const compliance = new Compliance({ db, config: cfg });
  const chain = fakeChain();
  const payments = new Payments({ db, ledger, compliance, config: cfg, rpc: chain.rpc });
  const id = Number(db.prepare('INSERT INTO users (name, wallet, created_at) VALUES (?, ?, ?)').run('p', player.publicKey, Date.now()).lastInsertRowid);
  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(id);
  compliance.confirmAge(id);
  return { db, ledger, compliance, payments, chain, user, cfg };
}

test('transfer transaction is well formed and signs correctly', () => {
  const msg = transferMessage({ from: house.publicKey, to: player.publicKey, lamports: 123456789, blockhash, memo: 'withdraw:1' });
  assert.deepEqual([...msg.slice(0, 4)], [1, 0, 2, 4]); // header + 4 account keys
  assert.deepEqual([...msg.slice(4, 36)], [...bs58.decode(house.publicKey)]);
  assert.deepEqual([...msg.slice(68, 100)], [...bs58.decode(SYSTEM_PROGRAM)]);
  assert.deepEqual([...msg.slice(132, 164)], [...bs58.decode(blockhash)]);
  assert.deepEqual([...msg.slice(164, 170)], [2, 2, 2, 0, 1, 12]); // 2 instructions; transfer uses system program, accounts 0 and 1, 12 data bytes
  const kp = keypairFromSecret(house.secretKey);
  const s = signMessage(msg, kp.secretKey);
  assert.ok(nacl.sign.detached.verify(msg, s, bs58.decode(house.publicKey)));
  const tx = serializeTx(msg, s);
  assert.equal(tx[0], 1);
  assert.equal(tx.length, 1 + 64 + msg.length);
  // lamports: u32 instruction index 2, then u64 little endian
  const ixStart = 170;
  const dv = new DataView(msg.buffer, msg.byteOffset + ixStart, 12);
  assert.equal(dv.getUint32(0, true), 2);
  assert.equal(Number(dv.getBigUint64(4, true)), 123456789);
});

test('deposit is credited exactly once, by report or by scan', async () => {
  const { payments, chain, user, ledger } = setup();
  const prep = await payments.prepareDeposit(user, 0.5);
  assert.equal(prep.lamports, SOL / 2);
  assert.equal(bs58.decode(prep.transaction)[0], 1);
  const s = chain.transfer(player.publicKey, SOL / 2);
  const r = await payments.confirmDeposit(user, s);
  assert.equal(r.status, 'credited');
  await payments.confirmDeposit(user, s);
  chain.addrSigs = [{ signature: s, err: null }];
  await payments.scan();
  assert.equal(ledger.balance(user.id, 'SOL'), SOL / 2);
});

test('scan credits hand-sent transfers and parks unknown senders', async () => {
  const { payments, chain, user, ledger, db } = setup();
  const a = chain.transfer(player.publicKey, 2 * SOL);
  const b = chain.transfer(newKeypair().publicKey, SOL);
  chain.addrSigs = [{ signature: b, err: null }, { signature: a, err: null }]; // newest first
  assert.equal(await payments.scan(), 2);
  assert.equal(ledger.balance(user.id, 'SOL'), 2 * SOL);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM deposits WHERE status = 'unmatched'").get().n, 1);
  assert.equal(db.prepare("SELECT v FROM kv WHERE k = 'deposit_cursor'").get().v, b);
});

test('withdrawal: sent once, confirmed; expired payout refunded once', async () => {
  const { payments, chain, user, ledger, db } = setup();
  ledger.credit(user.id, 'SOL', 3 * SOL, 'deposit');
  const w = payments.requestWithdrawal(user, 0.4);
  assert.equal(w.status, 'queued');
  await payments.processWithdrawals();
  assert.equal(chain.sent.length, 1);
  assert.equal(ledger.balance(user.id, 'SOL'), 2.6 * SOL);
  const row = db.prepare('SELECT * FROM withdrawals WHERE id = ?').get(w.id);
  assert.equal(row.status, 'sent');
  // the signed transfer goes to the player's own wallet
  const raw = Buffer.from(chain.sent[0], 'base64');
  assert.deepEqual([...raw.subarray(65 + 4 + 32, 65 + 4 + 64)], [...bs58.decode(player.publicKey)]);
  chain.statuses.set(row.signature, { err: null, confirmationStatus: 'finalized' });
  await payments.processWithdrawals();
  assert.equal(db.prepare('SELECT status FROM withdrawals WHERE id = ?').get(w.id).status, 'confirmed');

  const w2 = payments.requestWithdrawal(user, 0.5);
  await payments.processWithdrawals();
  await payments.processWithdrawals(); // not found yet, blockhash still valid: nothing happens
  assert.equal(db.prepare('SELECT status FROM withdrawals WHERE id = ?').get(w2.id).status, 'sent');
  chain.height += 400;
  await payments.processWithdrawals();
  await payments.processWithdrawals();
  assert.equal(db.prepare('SELECT status FROM withdrawals WHERE id = ?').get(w2.id).status, 'failed');
  assert.equal(ledger.balance(user.id, 'SOL'), 2.6 * SOL);
  assert.equal(chain.sent.length, 2);
});

test('large withdrawals wait for review; reject refunds; caps hold', async () => {
  const { payments, chain, user, ledger } = setup();
  ledger.credit(user.id, 'SOL', 20 * SOL, 'deposit');
  const w = payments.requestWithdrawal(user, 5);
  assert.equal(w.status, 'review');
  await payments.processWithdrawals();
  assert.equal(chain.sent.length, 0);
  payments.reject(w.id, 'test');
  assert.equal(ledger.balance(user.id, 'SOL'), 20 * SOL);
  const w2 = payments.requestWithdrawal(user, 6);
  payments.approve(w2.id);
  await payments.processWithdrawals();
  assert.equal(chain.sent.length, 1);
  assert.throws(() => payments.requestWithdrawal(user, 5), /Daily withdrawal limit/);
  assert.throws(() => payments.requestWithdrawal(user, 100), /Daily withdrawal limit|Not enough/);
});

test('player limits, breaks and age check guard real-money stakes', () => {
  const { db, ledger, compliance, user, cfg } = setup({ limitIncreaseDelayHours: 24 });
  ledger.credit(user.id, 'SOL', 10 * SOL, 'deposit');
  const table = new Table({ db, ledger, config: { ...cfg, autoDeal: false, bettingSeconds: 999, minBet: 0.01, maxBet: 5 }, guard: (u, x) => compliance.checkStake(u, x) });
  table.sit(user, 0);
  compliance.setLimits(user.id, { loss_day: SOL });
  table.setBet(user.id, SOL);
  assert.throws(() => table.setBet(user.id, 2 * SOL), /loss limit/);
  // raising the limit only applies after the delay
  const l = compliance.setLimits(user.id, { loss_day: 3 * SOL });
  assert.equal(l.loss_day, SOL);
  assert.equal(l.pending.loss_day, 3 * SOL);
  assert.throws(() => compliance.checkDeposit(user.id, 1, null) || compliance.checkStake(user.id, 1), /loss limit/);
  compliance.exclude(user.id, 24 * 3_600_000);
  assert.throws(() => compliance.canPlay(user.id), /break/);
  assert.throws(() => compliance.checkDeposit(user.id, SOL), /break/);
});

test('deposit limits and mainnet guard', async () => {
  const { compliance, payments, user } = setup();
  compliance.setLimits(user.id, { deposit_day: SOL });
  await assert.rejects(payments.prepareDeposit(user, 2), /deposit limit/);
  assert.throws(() => setup({ solanaNetwork: 'mainnet-beta' }), /ALLOW_MAINNET/);
});
