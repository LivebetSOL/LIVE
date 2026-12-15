import { test } from 'node:test';
import assert from 'node:assert/strict';
import nacl from 'tweetnacl';
import bs58 from 'bs58';
import { openDb } from '../server/db.js';
import { Ledger } from '../server/ledger.js';
import { Compliance } from '../server/compliance.js';
import { Payments } from '../server/payments.js';
import { Swapper } from '../server/swap.js';
import { Table } from '../server/table.js';
import { config } from '../server/config.js';
import { transferMessage, serializeTx, signMessage, newKeypair, keypairFromSecret, SYSTEM_PROGRAM, ata } from '../server/solanaTx.js';
import { fakeChain, SOL, USD, USDC_MINT } from './chain.js';

const house = newKeypair();
const funds = newKeypair();
const player = newKeypair();
const blockhash = bs58.encode(nacl.randomBytes(32));

function setup(over = {}) {
  const db = openDb(':memory:');
  const ledger = new Ledger(db);
  const cfg = { ...config, currency: 'USDC', houseSecretKey: house.secretKey, playerFundsSecretKey: funds.secretKey, usdcMint: USDC_MINT, solanaNetwork: 'devnet', swapMode: 'jupiter', houseReserve: 0.05, minDeposit: 1, minWithdraw: 2, withdrawAutoMax: 100, withdrawDailyMax: 500, settleMin: 1, ...over };
  const compliance = new Compliance({ db, config: cfg, currency: 'USDC' });
  const chain = fakeChain({ price: 200 });
  const swapper = new Swapper({ config: cfg, fetchImpl: chain.jupiterFetch });
  const payments = new Payments({ db, ledger, compliance, config: cfg, rpc: chain.rpc, swapper });
  chain.fundSol(funds.publicKey, 1 * SOL); // fee money
  chain.fundSol(house.publicKey, 1 * SOL);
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

test('SOL deposit: swept to player funds, swapped to USDC, credited once in dollars', async () => {
  const { payments, chain, user, ledger, db } = setup();
  chain.fundSol(player.publicKey, 5 * SOL);
  const prep = await payments.prepareDeposit(user, 0.5, null, player.publicKey, 'SOL');
  assert.equal(prep.approxUsd, 100);
  assert.equal(bs58.decode(prep.transaction)[0], 1);
  const addr = payments.depositAddress(user).address;
  const s = chain.sendSol(player.publicKey, addr, SOL / 2);
  const r = await payments.confirmDeposit(user, s);
  assert.equal(r.status, 'credited');
  // swept (address pays the 5000 fee), swapped at $200, credited what the swap returned
  assert.equal(chain.sol.get(addr), 5000); // the fake chain charges no fees: what is left is the sweep's fee
  assert.equal(chain.swaps.length, 1);
  const credited = Math.floor(((SOL / 2 - 5000) / SOL) * 200 * USD);
  assert.equal(ledger.balance(user.id, 'USDC'), credited);
  assert.equal(chain.usdc.get(funds.publicKey), credited);
  await payments.confirmDeposit(user, s);
  await payments.scanDepositAddresses();
  assert.equal(ledger.balance(user.id, 'USDC'), credited);
  assert.equal(chain.swaps.length, 1);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM deposits').get().n, 1);
});

test('USDC deposit: credited 1:1 and moved to player funds (funds wallet pays the fee)', async () => {
  const { payments, chain, user, ledger } = setup();
  const other = newKeypair().publicKey; // any wallet may send
  chain.fundUsdc(other, 50 * USD);
  const addr = payments.depositAddress(user).address;
  chain.sendUsdc(other, addr, 20 * USD);
  assert.equal(await payments.scanDepositAddresses(), 1);
  assert.equal(ledger.balance(user.id, 'USDC'), 20 * USD);
  assert.equal(chain.usdc.get(addr), 0);
  assert.equal(chain.usdc.get(funds.publicKey), 20 * USD);
  assert.equal(await payments.scanDepositAddresses(), 0);
  assert.equal(ledger.balance(user.id, 'USDC'), 20 * USD);
});

test('an unclear swap is parked for the admin, never repeated', async () => {
  const { payments, chain, user, ledger, db } = setup();
  chain.fundSol(player.publicKey, 2 * SOL);
  chain.sendSol(player.publicKey, payments.depositAddress(user).address, SOL);
  chain.jupiterDown = true;
  await payments.scanDepositAddresses();
  await payments.scanDepositAddresses();
  const d = db.prepare('SELECT * FROM deposits').get();
  assert.equal(d.status, 'swap-check');
  assert.equal(ledger.balance(user.id, 'USDC'), 0);
  payments.resolveDeposit(d.id, 199.5);
  assert.equal(ledger.balance(user.id, 'USDC'), 199.5 * USD);
});

test('USDC withdrawal: sent once to the player, confirmed; expired payout refunded once', async () => {
  const { payments, chain, user, ledger, db } = setup();
  chain.fundUsdc(funds.publicKey, 100 * USD);
  ledger.credit(user.id, 'USDC', 60 * USD, 'deposit');
  const w = payments.requestWithdrawal(user, 25);
  assert.equal(w.status, 'queued');
  await payments.processWithdrawals();
  assert.equal(chain.sent.length, 1);
  assert.equal(chain.usdc.get(player.publicKey), 25 * USD);
  assert.equal(ledger.balance(user.id, 'USDC'), 35 * USD);
  await payments.processWithdrawals();
  assert.equal(db.prepare('SELECT status FROM withdrawals WHERE id = ?').get(w.id).status, 'confirmed');

  chain.failSends = true;
  const w2 = payments.requestWithdrawal(user, 10);
  await payments.processWithdrawals();
  await payments.processWithdrawals(); // not found yet, blockhash still valid: nothing happens
  assert.equal(db.prepare('SELECT status FROM withdrawals WHERE id = ?').get(w2.id).status, 'sent');
  chain.height += 400;
  await payments.processWithdrawals();
  await payments.processWithdrawals();
  assert.equal(db.prepare('SELECT status FROM withdrawals WHERE id = ?').get(w2.id).status, 'failed');
  assert.equal(ledger.balance(user.id, 'USDC'), 35 * USD);
});

test('SOL withdrawal: USDC swapped to SOL once, then sent; a lost send is retried, not re-swapped', async () => {
  const { payments, chain, user, ledger, db } = setup();
  chain.fundUsdc(funds.publicKey, 100 * USD);
  ledger.credit(user.id, 'USDC', 60 * USD, 'deposit');
  chain.failSends = true;
  const w = payments.requestWithdrawal(user, 20, 'SOL');
  await payments.processWithdrawals();
  assert.equal(chain.swaps.length, 1);
  chain.height += 400;
  chain.failSends = false;
  await payments.processWithdrawals(); // expired: back to queued with the SOL amount kept
  await payments.processWithdrawals(); // sent again
  assert.equal(chain.swaps.length, 1);
  assert.equal(chain.sol.get(player.publicKey), 0.1 * SOL);
  assert.equal(ledger.balance(user.id, 'USDC'), 40 * USD);
  await payments.processWithdrawals();
  assert.equal(db.prepare('SELECT status FROM withdrawals WHERE id = ?').get(w.id).status, 'confirmed');
});

test('large withdrawals wait for review; reject refunds; caps hold', async () => {
  const { payments, chain, user, ledger } = setup();
  chain.fundUsdc(funds.publicKey, 1000 * USD);
  ledger.credit(user.id, 'USDC', 1000 * USD, 'deposit');
  const w = payments.requestWithdrawal(user, 150);
  assert.equal(w.status, 'review');
  await payments.processWithdrawals();
  assert.equal(chain.sent.length, 0);
  payments.reject(w.id, 'test');
  assert.equal(ledger.balance(user.id, 'USDC'), 1000 * USD);
  const w2 = payments.requestWithdrawal(user, 400);
  payments.approve(w2.id);
  await payments.processWithdrawals();
  assert.equal(chain.sent.length, 1);
  assert.throws(() => payments.requestWithdrawal(user, 150), /Daily withdrawal limit/);
  assert.throws(() => payments.requestWithdrawal(user, 1), /Minimum withdrawal/);
});

test('player limits, breaks and age check guard real-money stakes', () => {
  const { db, ledger, compliance, user, cfg } = setup({ limitIncreaseDelayHours: 24 });
  ledger.credit(user.id, 'USDC', 100 * USD, 'deposit');
  const table = new Table({ db, ledger, config: { ...cfg, autoDeal: false, bettingSeconds: 999, minBet: 0.5, maxBet: 25 }, guard: (u, x) => compliance.checkStake(u, x) });
  table.sit(user, 0);
  compliance.setLimits(user.id, { loss_day: 10 * USD });
  table.setBet(user.id, 10 * USD);
  assert.throws(() => table.setBet(user.id, 20 * USD), /loss limit/);
  // raising the limit only applies after the delay
  const l = compliance.setLimits(user.id, { loss_day: 30 * USD });
  assert.equal(l.loss_day, 10 * USD);
  assert.equal(l.pending.loss_day, 30 * USD);
  assert.throws(() => compliance.checkDeposit(user.id, 1, null) || compliance.checkStake(user.id, 1), /loss limit/);
  compliance.exclude(user.id, 24 * 3_600_000);
  assert.throws(() => compliance.canPlay(user.id), /break/);
  assert.throws(() => compliance.checkDeposit(user.id, USD), /break/);
});

test('deposit limits and mainnet guard', async () => {
  const { compliance, payments, user } = setup();
  compliance.setLimits(user.id, { deposit_day: 50 * USD });
  await assert.rejects(payments.prepareDeposit(user, 60, null, player.publicKey, 'USDC'), /deposit limit/);
  await assert.rejects(payments.prepareDeposit(user, 1, null, player.publicKey, 'SOL'), /deposit limit/); // $200 of SOL
  await assert.rejects(payments.prepareDeposit(user, 0.001, null, player.publicKey, 'SOL'), /Minimum deposit/);
  assert.ok(await payments.prepareDeposit(user, 20, null, player.publicKey, 'USDC'));
  assert.throws(() => setup({ solanaNetwork: 'mainnet-beta' }), /ALLOW_MAINNET/);
  assert.throws(() => setup({ solanaNetwork: 'mainnet-beta', allowMainnet: true, swapMode: 'simulate' }), /really be swapped/);
});
