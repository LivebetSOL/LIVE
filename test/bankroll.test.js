import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../server/db.js';
import { Ledger } from '../server/ledger.js';
import { Auth } from '../server/auth.js';
import { Table } from '../server/table.js';
import { Bankroll } from '../server/bankroll.js';
import { Sweeper } from '../server/sweep.js';
import { Payments } from '../server/payments.js';
import { Compliance } from '../server/compliance.js';
import { newKeypair } from '../server/solanaTx.js';
import { riskOfRuin, RISK_DEFAULTS } from '../public/risk.js';
import { config } from '../server/config.js';

const SOL = 1e9;
const deal = (t, ...cards) => cards.forEach((c) => t.dealCard(c));

function playTable(extra = {}) {
  const db = openDb(':memory:');
  const ledger = new Ledger(db);
  const auth = new Auth(db, ledger);
  const cfg = { ...config, autoDeal: false, bettingSeconds: 999, decisionSeconds: 999, resultSeconds: 999, currency: 'PLAY' };
  const table = new Table({ db, ledger, config: cfg, ...extra });
  const [a, b, c] = ['Alice', 'Bob', 'Cat'].map((n) => auth.register(n, 'password').user);
  return { db, ledger, table, a, b, c };
}

test('Bet Behind follows the first hand, ignores doubles, pays blackjack 3:2', () => {
  const { table, ledger, a, b, c } = playTable();
  table.sit(a, 0);
  table.setBet(a.id, 1000);
  table.betBehind(b, 0, 500);
  table.betBehind(c, 0, 300);
  assert.throws(() => table.betBehind(a, 0, 100), /your own seat/);
  table.closeBetting();
  deal(table, '6S', '9D', '5H'); // Alice 11 vs dealer 9
  table.action(a.id, 'double');
  deal(table, 'KD'); // Alice 21, doubled
  deal(table, '7C'); // dealer 16 -> draws
  deal(table, '9S'); // dealer 25 bust
  assert.equal(table.phase, 'RESULT');
  assert.equal(ledger.balance(a.id, 'PLAY'), 100000 + 2000);
  assert.equal(ledger.balance(b.id, 'PLAY'), 100000 + 500); // not doubled
  assert.equal(ledger.balance(c.id, 'PLAY'), 100000 + 300);
});

test('Bet Behind is refunded when the seated player does not bet, or the round is void', () => {
  const { table, ledger, a, b, c } = playTable();
  table.sit(a, 0);
  table.sit(c, 2);
  table.setBet(c.id, 1000);
  table.betBehind(b, 0, 500); // Alice never bets
  assert.equal(ledger.balance(b.id, 'PLAY'), 99500);
  table.closeBetting();
  assert.equal(ledger.balance(b.id, 'PLAY'), 100000);
  table.voidRound();
  table.startBetting();
  table.betBehind(b, 2, 700);
  table.voidRound();
  assert.equal(ledger.balance(b.id, 'PLAY'), 100000);
});

test('round cap refuses bets that would go over it; limits come from the provider each round', () => {
  let lim = { min: 100, max: 2000, exposureCap: 3000 };
  const { table, a, b, c } = playTable({ limitsProvider: () => lim });
  table.sit(a, 0);
  table.sit(c, 1);
  table.setBet(a.id, 2000);
  assert.throws(() => table.setBet(a.id, 2500), /Maximum bet/);
  assert.throws(() => table.setBet(c.id, 1500), /limit for this round/);
  table.setBet(c.id, 1000);
  assert.throws(() => table.betBehind(b, 0, 100), /limit for this round/);
  lim = { min: 100, max: 500, exposureCap: 10000 };
  table.voidRound();
  table.startBetting();
  assert.equal(table.limits.max, 500);
  assert.throws(() => table.setBet(a.id, 600), /Maximum bet/);
});

function cashier() {
  const db = openDb(':memory:');
  const ledger = new Ledger(db);
  const house = newKeypair();
  const creator = newKeypair();
  const cfg = { ...config, currency: 'SOL', houseSecretKey: house.secretKey, creatorSecretKey: creator.secretKey, houseReserve: 0, minBet: 0.001, sweepMin: 0.05, creatorKeep: 0.01 };
  const chain = { bal: { [house.publicKey]: 10 * SOL, [creator.publicKey]: 0 }, sent: [], statuses: new Map(), height: 100 };
  const rpc = async (m, p) => {
    if (m === 'getBalance') return { value: chain.bal[p[0]] };
    if (m === 'getLatestBlockhash') return { value: { blockhash: house.publicKey, lastValidBlockHeight: chain.height + 150 } };
    if (m === 'sendTransaction') return chain.sent.push(p[0]);
    if (m === 'getSignatureStatuses') return { value: p[0].map((s) => chain.statuses.get(s) || null) };
    if (m === 'getBlockHeight') return chain.height;
    throw new Error(m);
  };
  const compliance = new Compliance({ db, config: cfg });
  const payments = new Payments({ db, ledger, compliance, config: cfg, rpc });
  const bankroll = new Bankroll({ db, config: cfg, payments, fetchPrice: async () => 200 });
  const sweeper = new Sweeper({ db, config: cfg, payments });
  return { db, ledger, payments, bankroll, sweeper, chain, house, creator };
}

test('bankroll limits: % of house money, floor, ceiling, player balances excluded', async () => {
  const { db, ledger, bankroll } = cashier();
  assert.equal(bankroll.limits(), null);
  await bankroll.refresh();
  // 10 SOL in the wallet, nobody owed: 2.5% = 0.25 SOL ($50) -> ceiling $100 not hit
  assert.equal(bankroll.limits().max, 0.25 * SOL);
  assert.equal(bankroll.limits().exposureCap, 1 * SOL);
  // players own 6 SOL of it: bankroll 4 SOL -> max 0.1 SOL
  const uid = Number(db.prepare("INSERT INTO users (name, created_at) VALUES ('p', 0)").run().lastInsertRowid);
  ledger.credit(uid, 'SOL', 6 * SOL, 'deposit');
  assert.equal(bankroll.limits().max, 0.1 * SOL);
  bankroll.saveSettings({ ceilingUsd: 10 }); // $10 at $200/SOL = 0.05 SOL
  assert.equal(bankroll.limits().max, 0.05 * SOL);
  ledger.debit(uid, 'SOL', 0, 'x');
  ledger.credit(uid, 'SOL', 3.99 * SOL, 'deposit'); // bankroll ~0: floor $0.10 = 0.0005 SOL -> rounds to 0.001
  assert.equal(bankroll.limits().max, 0.001 * SOL);
  assert.ok(bankroll.limits().exposureCap <= 0.001 * SOL);
  assert.throws(() => bankroll.saveSettings({ maxBetPct: 80 }), /too high/);
});

test('sweeper moves creator income to the house once, and it feeds the inflow boost', async () => {
  const { sweeper, chain, bankroll, creator } = cashier();
  chain.bal[creator.publicKey] = 0.03 * SOL;
  assert.equal(await sweeper.run(), null); // below SWEEP_MIN
  chain.bal[creator.publicKey] = 1 * SOL;
  const r = await sweeper.run();
  assert.equal(r.lamports, 1 * SOL - 0.01 * SOL - 5000);
  assert.equal(await sweeper.run(), null); // previous one still unsettled: no second send
  assert.equal(chain.sent.length, 1);
  chain.statuses.set(sweeper.list()[0].signature, { err: null, confirmationStatus: 'finalized' });
  chain.bal[creator.publicKey] = 0.01 * SOL; // the transfer left the creator wallet
  await sweeper.run();
  assert.equal(sweeper.list()[0].status, 'confirmed');
  await bankroll.refresh();
  const before = bankroll.limits().max;
  bankroll.saveSettings({ inflowBoostHours: 24 });
  assert.ok(bankroll.limits().max > before);
});

test('risk estimate rises with bet size', () => {
  const lo = riskOfRuin({ ...RISK_DEFAULTS, maxBetPct: 0.5, exposurePct: 10 });
  const hi = riskOfRuin({ ...RISK_DEFAULTS, maxBetPct: 2.5, exposurePct: 10 });
  assert.ok(hi.half.day > lo.half.day);
  assert.ok(hi.half.month <= 1 && lo.half.hour >= 0);
});
