import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../server/db.js';
import { Ledger } from '../server/ledger.js';
import { Auth } from '../server/auth.js';
import { Table } from '../server/table.js';
import { config } from '../server/config.js';

function setup() {
  const db = openDb(':memory:');
  const ledger = new Ledger(db);
  const auth = new Auth(db, ledger);
  const cfg = { ...config, autoDeal: false, bettingSeconds: 999, decisionSeconds: 999, resultSeconds: 999, currency: 'PLAY' };
  const table = new Table({ db, ledger, config: cfg });
  const a = auth.register('Alice', 'password').user;
  const b = auth.register('Bob', 'password').user;
  return { db, ledger, table, a, b };
}

const deal = (t, ...cards) => cards.forEach((c) => t.dealCard(c));

test('full round: win, double, ledger balanced', () => {
  const { table, ledger, a, b, db } = setup();
  table.sit(a, 0);
  table.sit(b, 3);
  assert.equal(table.phase, 'BETTING');
  table.setBet(a.id, 1000); // 10.00
  table.setBet(b.id, 2000);
  assert.equal(ledger.balance(a.id, 'PLAY'), 99000);
  table.closeBetting();
  assert.equal(table.phase, 'DEALING');
  // order: A, B, dealer, A, B
  deal(table, '10S', '5H', '6D', '9C', '6S');
  assert.equal(table.phase, 'PLAYING');
  assert.deepEqual(table.turn, { seat: 0, hand: 0 });
  table.action(a.id, 'stand'); // A has 19
  assert.deepEqual(table.turn, { seat: 3, hand: 0 });
  assert.ok(table.availableActions(b.id).includes('double'));
  table.action(b.id, 'double'); // B 11, doubles to 40.00
  deal(table, 'KD'); // B 21
  assert.equal(table.phase, 'DEALER');
  deal(table, '10H'); // dealer 16
  deal(table, '8C'); // dealer 24 bust
  assert.equal(table.phase, 'RESULT');
  assert.equal(ledger.balance(a.id, 'PLAY'), 101000);
  assert.equal(ledger.balance(b.id, 'PLAY'), 104000);
  // ledger rows sum to balances
  for (const u of [a, b]) {
    const sum = db.prepare('SELECT SUM(l.delta) s FROM ledger l JOIN accounts ac ON ac.id = l.account_id WHERE ac.user_id = ?').get(u.id).s;
    assert.equal(sum, ledger.balance(u.id, 'PLAY'));
  }
});

test('split hands each get a card and settle separately', () => {
  const { table, ledger, a } = setup();
  table.sit(a, 2);
  table.setBet(a.id, 1000);
  table.closeBetting();
  deal(table, '8S', '7D', '8H'); // A: 8,8 dealer 7
  table.action(a.id, 'split');
  assert.equal(ledger.balance(a.id, 'PLAY'), 98000);
  deal(table, '3C'); // hand1 8,3
  table.action(a.id, 'stand');
  deal(table, 'KC'); // hand2 8,K = 18
  table.action(a.id, 'stand');
  assert.equal(table.phase, 'DEALER');
  deal(table, 'QS'); // dealer 17, stands
  assert.equal(table.phase, 'RESULT');
  const [h1, h2] = table.seats[2].hands;
  assert.equal(h1.result, 'lose');
  assert.equal(h2.result, 'win');
  assert.equal(ledger.balance(a.id, 'PLAY'), 100000);
});

test('player blackjack skips the turn and pays 3:2', () => {
  const { table, ledger, a } = setup();
  table.sit(a, 0);
  table.setBet(a.id, 1000);
  table.closeBetting();
  deal(table, 'AS', '9D', 'KH');
  assert.equal(table.phase, 'DEALER'); // only player had blackjack
  deal(table, '5C'); // dealer 14, but only blackjacks remain so dealer stops
  assert.equal(table.phase, 'RESULT');
  assert.equal(ledger.balance(a.id, 'PLAY'), 101500);
});

test('undo during initial deal and void refunds stakes', () => {
  const { table, ledger, a } = setup();
  table.sit(a, 0);
  table.setBet(a.id, 5000);
  table.closeBetting();
  deal(table, '2S');
  table.undoLastCard();
  assert.equal(table.seats[0].hands[0].cards.length, 0);
  deal(table, '4S', '9D');
  table.voidRound();
  assert.equal(ledger.balance(a.id, 'PLAY'), 100000);
});

test('cannot overbet balance or act out of turn', () => {
  const { table, a, b } = setup();
  table.sit(a, 0);
  table.sit(b, 1);
  assert.throws(() => table.setBet(a.id, 100000 * 10), /Maximum|balance/);
  table.setBet(a.id, 1000);
  table.closeBetting();
  deal(table, '10S', '7D', '9C');
  assert.throws(() => table.action(b.id, 'hit'));
});

test('a player who skips two rounds in a row loses the seat, with a cooldown', () => {
  const { table, a, b } = setup();
  let t = 1e12;
  table.now = () => t;
  table.sit(a, 0);
  table.sit(b, 1);
  table.setBet(a.id, 100);
  table.closeBetting(); // Bob skipped one round: still seated
  assert.equal(table.seatOf(b.id), 1);
  table.voidRound();
  table.startBetting();
  table.setBet(b.id, 100); // Bob bets: count resets
  table.setBet(a.id, 100);
  table.closeBetting();
  table.voidRound();
  table.startBetting();
  table.setBet(a.id, 100);
  table.closeBetting(); // Bob skips once
  table.voidRound();
  table.startBetting();
  table.setBet(a.id, 100);
  table.closeBetting(); // and again: seat freed
  assert.equal(table.seatOf(b.id), -1);
  assert.throws(() => table.sit(b, 1), /sit again in 15 seconds/);
  t += 16_000;
  table.sit(b, 1);
  assert.equal(table.seatOf(b.id), 1);
});

test('VIP seat: anyone sits while free; a VIP claims it between rounds; a VIP cannot be bumped', () => {
  const db = openDb(':memory:');
  const ledger = new Ledger(db);
  const auth = new Auth(db, ledger);
  const cfg = { ...config, autoDeal: false, bettingSeconds: 999, decisionSeconds: 999, resultSeconds: 999, currency: 'PLAY', vipSeats: [3], minBet: 1, maxBet: 500 };
  const table = new Table({ db, ledger, config: cfg });
  const [a, b, c, d] = ['Anna', 'Ben', 'Cleo', 'Dan'].map((n) => auth.register(n, 'password').user);
  const said = [];
  table.onVip = (t) => said.push(t);
  table.sit(a, 3); // not a VIP, but the seat is free
  table.setBet(a.id, 500);
  assert.throws(() => table.claimVip(b, 3), /Only VIP/);
  // a VIP without a seat: Anna moves to a free seat and keeps her bet
  assert.equal(table.claimVip({ ...b, vip: true }, 3), 'moved');
  assert.equal(table.seats[3].userId, b.id);
  const annaSeat = table.seatOf(a.id);
  assert.notEqual(annaSeat, 3);
  assert.equal(table.seats[annaSeat].bet, 500);
  assert.equal(said.length, 1);
  // another VIP can't bump a VIP
  assert.throws(() => table.claimVip({ ...c, vip: true }, 3), /can't be bumped/);
  // not mid-round
  table.leave(b.id);
  table.sit(c, 3);
  table.closeBetting();
  assert.throws(() => table.claimVip({ ...d, vip: true }, 3), /between rounds/);
  table.voidRound();
  table.startBetting();
  // a seated VIP swaps seats with the occupant
  table.sit({ ...d, vip: true }, 5);
  assert.equal(table.claimVip({ ...d, vip: true }, 3), 'swapped');
  assert.equal(table.seats[3].userId, d.id);
  assert.equal(table.seats[5].userId, c.id);
});

test('VIP claim waits when the table is full, and happens when a seat frees up', () => {
  const db = openDb(':memory:');
  const ledger = new Ledger(db);
  const auth = new Auth(db, ledger);
  const cfg = { ...config, autoDeal: false, bettingSeconds: 999, decisionSeconds: 999, resultSeconds: 999, currency: 'PLAY', vipSeats: [3], minBet: 1, maxBet: 500 };
  const table = new Table({ db, ledger, config: cfg });
  const us = ['pl0', 'pl1', 'pl2', 'pl3', 'pl4', 'pl5', 'pl6', 'bigvip'].map((n) => auth.register(n, 'password').user);
  for (let i = 0; i < 7; i++) table.sit(us[i], i);
  const vip = { ...us[7], vip: true };
  assert.equal(table.claimVip(vip, 3), 'waiting');
  assert.equal(table.snapshot().vipClaims[0].userId, vip.id);
  assert.throws(() => table.claimVip({ ...us[0], vip: true }, 3), /already waiting/);
  table.leave(us[5].id); // a seat frees during betting: p3 moves there, the VIP sits in the middle
  assert.equal(table.seats[3].userId, vip.id);
  assert.equal(table.seats[5].userId, us[3].id);
  assert.equal(table.snapshot().vipClaims.length, 0);
  assert.equal(table.snapshot().seats[3].vip, true);
});
