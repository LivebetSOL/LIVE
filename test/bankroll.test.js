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
import { Swapper } from '../server/swap.js';
import { fakeChain, SOL, USD, USDC_MINT } from './chain.js';
import { riskOfRuin, RISK_DEFAULTS } from '../public/risk.js';
import { config } from '../server/config.js';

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

test('seated players cannot bet behind; sitting down returns a Bet Behind', () => {
  const { table, ledger, a, b } = playTable();
  table.sit(a, 0);
  table.sit(b, 2);
  assert.throws(() => table.betBehind(b, 0, 100), /with a seat/);
  table.leave(b.id);
  const before = ledger.balance(b.id, 'PLAY');
  table.betBehind(b, 0, 300);
  table.sit(b, 2);
  assert.equal(ledger.balance(b.id, 'PLAY'), before);
  assert.equal(table.behind.length, 0);
});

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
  const cfg = { ...config, currency: 'USDC', houseSecretKey: house.secretKey, playerFundsSecretKey: '', creatorSecretKey: creator.secretKey, usdcMint: USDC_MINT, solanaNetwork: 'devnet', swapMode: 'jupiter', houseReserve: 0.05, minBet: 0.5, sweepMin: 0.05, creatorKeep: 0.01 };
  const chain = fakeChain({ price: 200 });
  chain.fundSol(house.publicKey, 0.05 * SOL);
  chain.fundUsdc(house.publicKey, 2000 * USD);
  const compliance = new Compliance({ db, config: cfg, currency: 'USDC' });
  const payments = new Payments({ db, ledger, compliance, config: cfg, rpc: chain.rpc, swapper: new Swapper({ config: cfg, fetchImpl: chain.jupiterFetch }) });
  const bankroll = new Bankroll({ db, config: cfg, payments });
  const sweeper = new Sweeper({ db, config: cfg, payments });
  return { db, ledger, payments, bankroll, sweeper, chain, house, creator };
}

test('bankroll limits: % of house money, floor, ceiling, player balances excluded', async () => {
  const { db, ledger, bankroll } = cashier();
  assert.equal(bankroll.limits(), null);
  await bankroll.refresh();
  // $2,000 in the wallet, nobody owed: 2.5% = $50 -> ceiling $100 not hit
  assert.equal(bankroll.limits().max, 50 * USD);
  assert.equal(bankroll.limits().exposureCap, 200 * USD);
  // players own $1,800 of it: bankroll $200 -> max $5
  const uid = Number(db.prepare("INSERT INTO users (name, created_at) VALUES ('p', 0)").run().lastInsertRowid);
  ledger.credit(uid, 'USDC', 1800 * USD, 'deposit');
  assert.equal(bankroll.limits().max, 5 * USD);
  bankroll.saveSettings({ ceilingUsd: 3 });
  assert.equal(bankroll.limits().max, 3 * USD);
  ledger.credit(uid, 'USDC', 199 * USD, 'deposit'); // bankroll ~$1: floor $0.50
  assert.equal(bankroll.limits().max, 0.5 * USD);
  assert.equal(bankroll.limits().min, 0.5 * USD);
  assert.throws(() => bankroll.saveSettings({ maxBetPct: 80 }), /too high/);
});

test('creator income is swept to the bankroll wallet, swapped to USDC, and feeds the inflow boost', async () => {
  const { sweeper, chain, bankroll, creator, payments, house } = cashier();
  chain.fundSol(creator.publicKey, 0.03 * SOL);
  assert.equal(await sweeper.run(), null); // below SWEEP_MIN
  chain.fundSol(creator.publicKey, 0.97 * SOL);
  const r = await sweeper.run();
  assert.equal(r.lamports, 1 * SOL - 0.01 * SOL - 5000);
  await sweeper.run(); // settles the first one, then nothing new to send
  assert.equal(sweeper.list()[0].status, 'confirmed');
  assert.equal(sweeper.list().length, 1);
  await bankroll.refresh();
  const before = bankroll.limits().max;
  const c = await payments.convertSol('bankroll');
  assert.equal(c.outAmount, Math.floor(((0.99 * SOL - 5000) / SOL) * 200 * USD));
  assert.equal(chain.sol.get(house.publicKey), 0.05 * SOL); // fee reserve stays SOL
  await bankroll.refresh();
  assert.ok(bankroll.limits().max > before);
  const mid = bankroll.limits().max;
  bankroll.saveSettings({ inflowBoostHours: 24 });
  assert.ok(bankroll.limits().max > mid);
});
