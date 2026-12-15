import { test } from 'node:test';
import assert from 'node:assert/strict';
import nacl from 'tweetnacl';
import bs58 from 'bs58';
import { openDb } from '../server/db.js';
import { Ledger } from '../server/ledger.js';
import { Auth, signInMessage } from '../server/auth.js';
import { Players } from '../server/players.js';
import { Compliance } from '../server/compliance.js';
import { Payments } from '../server/payments.js';
import { config } from '../server/config.js';
import { newKeypair } from '../server/solanaTx.js';

const MINT = 'So11111111111111111111111111111111111111112';
const tiers = [
  { name: 'Holder', pct: 0.1, cashbackPct: 0 },
  { name: 'Silver', pct: 1, cashbackPct: 0 },
  { name: 'Gold', pct: 5, cashbackPct: 10 },
];
const SUPPLY = 100_000; // so 1,000 tokens = 1%

function setup(over = {}, balances = {}) {
  const db = openDb(':memory:');
  const ledger = new Ledger(db);
  const cfg = { ...config, tokenMint: MINT, gateEnabled: true, minHoldPct: 0.1, holderTiers: tiers, vipSeats: [3], vipMinTier: 'Gold', ...over };
  const auth = new Auth(db, ledger);
  const players = new Players({ db, ledger, config: cfg, real: cfg.currency === 'SOL', tokenBalance: async (w) => balances[w] ?? 0, tokenSupply: async () => SUPPLY });
  return { db, ledger, cfg, auth, players };
}

test('register and log in with just a username and password', () => {
  const { auth } = setup();
  const r = auth.register('Lucky_Ace', 'secret1');
  assert.ok(r.token);
  assert.equal(r.user.name, 'Lucky_Ace');
  assert.throws(() => auth.register('lucky_ace', 'another1'), /taken/);
  assert.throws(() => auth.register('a', 'secret1'), /3 to 16/);
  assert.throws(() => auth.register('Bob', '123'), /6 characters/);
  assert.equal(auth.login('LUCKY_ACE', 'secret1').user.id, r.user.id);
  assert.throws(() => auth.login('lucky_ace', 'wrong!!'), /Wrong username or password/);
  assert.ok(!auth.db.prepare('SELECT pass_hash FROM users').get().pass_hash.includes('secret1'));
});

test('login is slowed down after repeated wrong passwords', () => {
  const { auth } = setup();
  auth.register('alice', 'goodpass');
  for (let i = 0; i < 8; i++) assert.throws(() => auth.login('alice', 'bad', '1.2.3.4'), /Wrong/);
  assert.throws(() => auth.login('alice', 'goodpass', '1.2.3.4'), /Too many tries/);
  assert.ok(auth.login('alice', 'goodpass', '5.6.7.8').token);
});

test('guests cannot play; wallet users are checked for the token and get a tier', async () => {
  const w = newKeypair().publicKey;
  const { db, auth, players } = setup({}, { [w]: 1500 });
  const g = auth.guest('Watcher').user;
  assert.equal((await players.holder(g)).ok, false);
  db.prepare('INSERT INTO users (name, wallet, created_at) VALUES (?, ?, ?)').run('W', w, Date.now());
  const u = db.prepare('SELECT * FROM users WHERE wallet = ?').get(w);
  const h = await players.holder(u);
  assert.equal(h.ok, true);
  assert.equal(h.tier, 'Silver');
  const empty = newKeypair().publicKey;
  db.prepare('INSERT INTO users (name, wallet, created_at) VALUES (?, ?, ?)').run('E', empty, Date.now());
  const e = await players.holder(db.prepare('SELECT * FROM users WHERE wallet = ?').get(empty));
  assert.equal(e.ok, false);
  assert.match(e.reason, /at least 0.1% of the token supply/);
});

function solSetup(balances) {
  const house = newKeypair();
  const env = setup({ currency: 'SOL', houseSecretKey: house.secretKey, solanaNetwork: 'devnet' }, balances);
  const compliance = new Compliance({ db: env.db, config: env.cfg });
  const txs = new Map();
  const bySig = new Map(); // address -> signatures, newest first
  const chainBal = new Map();
  const sent = [];
  const rpc = async (m, p) => {
    if (m === 'getLatestBlockhash') return { value: { blockhash: bs58.encode(nacl.randomBytes(32)), lastValidBlockHeight: 1000 } };
    if (m === 'getTransaction') return txs.get(p[0]) || null;
    if (m === 'getSignaturesForAddress') {
      const all = bySig.get(p[0]) || [];
      const stop = p[1].until ? all.indexOf(p[1].until) : -1;
      return (stop === -1 ? all : all.slice(0, stop)).map((signature) => ({ signature, err: null }));
    }
    if (m === 'getBalance') return { value: chainBal.get(p[0]) || 0 };
    if (m === 'sendTransaction') { sent.push(p[0]); return 'ok'; }
    throw new Error('unexpected ' + m);
  };
  const payments = new Payments({ db: env.db, ledger: env.ledger, compliance, config: env.cfg, rpc });
  payments.onFundingVerified = (id) => env.players.cache.delete(id);
  // A signed transfer, as getTransaction(jsonParsed) returns it.
  const send = (source, lamports, destination = house.publicKey) => {
    const s = bs58.encode(nacl.randomBytes(64));
    txs.set(s, { meta: { err: null, innerInstructions: [] }, transaction: { message: { instructions: [{ program: 'system', parsed: { type: 'transfer', info: { source, destination, lamports } } }] } } });
    bySig.set(destination, [s, ...(bySig.get(destination) || [])]);
    chainBal.set(destination, (chainBal.get(destination) || 0) + lamports);
    return s;
  };
  return { ...env, compliance, payments, send, house, sent };
}

test('account: a deposit to its personal address from any wallet links that wallet, then gets swept', async () => {
  const w = newKeypair().publicKey;
  const { db, ledger, auth, players, payments, compliance, send, house, sent } = solSetup({ [w]: 5000 });
  let acct = auth.register('dep_tester', 'password').user;
  compliance.confirmAge(acct.id);
  assert.match((await players.holder(acct)).reason, /Deposit from the wallet that holds the token to unlock betting/);
  const { address } = payments.depositAddress(acct);
  assert.equal(payments.depositAddress(acct).address, address); // stable per account
  assert.notEqual(address, house.publicKey);
  send(w, 2e8, address); // sent by hand, e.g. after scanning the QR code
  assert.equal(await payments.scanDepositAddresses(), 1);
  assert.equal(ledger.balance(acct.id, 'SOL'), 2e8);
  assert.equal(sent.length, 1); // swept to the house wallet
  acct = players.get(acct.id);
  assert.equal(acct.funding_wallet, w);
  const h = await players.holder(acct);
  assert.equal(h.ok, true);
  assert.equal(h.tier, 'Gold');
  assert.equal(players.payoutWallet(acct), w);
  // The sweep arriving at the house is not a new deposit.
  const sweepSig = send(address, 2e8 - 5000);
  assert.equal((await payments._processSignature(sweepSig)).status, 'ignored');
  // Running the scan again credits nothing twice.
  assert.equal(await payments.scanDepositAddresses(), 0);
  assert.equal(ledger.balance(acct.id, 'SOL'), 2e8);
  // A second deposit from another wallet is still theirs, but the linked wallet stays.
  const other = newKeypair().publicKey;
  send(other, 1e8, address);
  await payments.scanDepositAddresses();
  assert.equal(ledger.balance(acct.id, 'SOL'), 3e8);
  assert.equal(players.get(acct.id).funding_wallet, w);
  const wd = payments.requestWithdrawal(players.get(acct.id), 0.05);
  assert.equal(db.prepare('SELECT wallet FROM withdrawals WHERE id = ?').get(wd.id).wallet, w);
});

test("account: Phantom deposits go to the account's own address; a wallet already used elsewhere is not linked", async () => {
  const taken = newKeypair().publicKey;
  const { db, auth, players, payments, compliance, send } = solSetup({});
  db.prepare('INSERT INTO users (name, wallet, created_at) VALUES (?, ?, ?)').run('W', taken, Date.now());
  const acct = auth.register('second', 'password').user;
  compliance.confirmAge(acct.id);
  const prep = await payments.prepareDeposit(acct, 0.1, null, taken);
  assert.equal(prep.house, payments.depositAddress(acct).address);
  await assert.rejects(payments.prepareDeposit(acct, 0.1, null, ''), /Phantom/);
  send(taken, 1e8, prep.house);
  await payments.scanDepositAddresses();
  assert.equal(players.get(acct.id).funding_wallet, null); // credited, but a sign-in wallet is never linked to an account
  assert.equal(db.prepare('SELECT status FROM deposits').get().status, 'credited');
});

test('a linked deposit wallet cannot sign in with Phantom on its own', () => {
  const kp = nacl.sign.keyPair();
  const w = bs58.encode(kp.publicKey);
  const { db, auth } = setup();
  const a = auth.register('first', 'password').user;
  db.prepare('UPDATE users SET funding_wallet = ?, funding_verified = 1 WHERE id = ?').run(w, a.id);
  const { nonce } = auth.nonce(w);
  const sigB58 = bs58.encode(nacl.sign.detached(new TextEncoder().encode(signInMessage(w, nonce)), kp.secretKey));
  assert.throws(() => auth.verifyWallet(w, nonce, sigB58), /belongs to the account "first"/);
});

test('holders see their share of the total supply', async () => {
  const w = newKeypair().publicKey;
  const db = openDb(':memory:');
  const ledger = new Ledger(db);
  const cfg = { ...config, tokenMint: MINT, gateEnabled: true, minHoldPct: 0.1, holderTiers: tiers };
  const players = new Players({ db, ledger, config: cfg, real: false, tokenBalance: async () => 8_800_000, tokenSupply: async () => 1_000_000_000 });
  db.prepare('INSERT INTO users (name, wallet, created_at) VALUES (?, ?, ?)').run('W', w, Date.now());
  const u = db.prepare('SELECT * FROM users WHERE wallet = ?').get(w);
  const pub = await players.profile(u.id, 'PLAY');
  assert.equal(pub.share.toFixed(2), '0.88');
});

test('stats add up per round and Gold holders get cashback on a losing round', () => {
  const { auth, players, ledger } = setup();
  const u = auth.register('stats_guy', 'password').user;
  const start = ledger.balance(u.id, 'PLAY');
  players.recordRound(u.id, 'PLAY', [{ bet: 1000, payout: 2500, result: 'blackjack' }], 1, 'Silver');
  const back = players.recordRound(u.id, 'PLAY', [{ bet: 500, payout: 0, result: 'bust' }, { bet: 500, payout: 1000, result: 'win' }, { bet: 400, payout: 0, result: 'lose' }], 2, 'Gold');
  assert.equal(back, 40); // 10% of the 400 net loss
  assert.equal(ledger.balance(u.id, 'PLAY'), start + 40);
  const st = players.stats(u.id, 'PLAY');
  assert.deepEqual([st.rounds, st.hands, st.wins, st.losses, st.blackjacks, st.biggest_win], [2, 4, 2, 2, 1, 1500]);
  assert.equal(players.recordRound(u.id, 'PLAY', [{ bet: 100, payout: 0, result: 'lose' }], 3, 'Silver'), 0);
});

test('VIP seat needs the VIP tier, and profile edits are checked', async () => {
  const { auth, players } = setup();
  assert.equal(players.canUseVipSeat('Silver'), false);
  assert.equal(players.canUseVipSeat('Gold'), true);
  assert.equal(players.canUseVipSeat(null), false);
  assert.deepEqual(players.perks().map((p) => p.vipSeat), [false, false, true]);
  const u = auth.register('profiled', 'password').user;
  players.setProfile(u, { name: 'Neon Ace', avatar: '🐺' });
  assert.throws(() => players.setProfile(u, { avatar: '<script>' }), /avatars/);
  const g = auth.guest('g').user;
  assert.throws(() => players.setProfile(g, { name: 'x y' }), /Guests/);
  const pub = await players.profile(u.id, 'PLAY');
  assert.equal(pub.name, 'Neon Ace');
  assert.equal(pub.avatar, '🐺');
  assert.equal(pub.username, undefined);
  const own = await players.profile(u.id, 'PLAY', { own: true });
  assert.equal(own.username, 'profiled');
});

import { Table } from '../server/table.js';
import { Drops } from '../server/drops.js';

function tableSetup(seed = 0.1) {
  const env = setup({ currency: 'PLAY', bettingSeconds: 999, decisionSeconds: 999, resultSeconds: 999, autoDeal: false, minBet: 1, maxBet: 500 });
  const { db, ledger, cfg, auth, players } = env;
  const table = new Table({ db, ledger, config: cfg });
  const u = auth.register('dropper', 'password').user;
  players.cache.set(u.id, { at: Date.now(), wallet: 'x', info: { ok: true, tier: 'Silver' } });
  table.sit({ ...u, tier: 'Silver' }, 0);
  const drops = new Drops({ db, ledger, config: cfg, table, players, random: () => seed });
  return { ...env, table, u, drops };
}

test('free-bet drop goes to a seated holder, within the daily budget and tier rule', () => {
  const { drops, ledger, u, players, auth, table } = tableSetup();
  drops.saveSettings({ amountUsd: 5, dailyBudgetUsd: 12, minTier: '' });
  const d = drops.dropNow();
  assert.equal(d.userId, u.id);
  assert.equal(ledger.balance(u.id, 'PLAY_BONUS'), 500);
  drops.dropNow();
  assert.equal(drops.dropNow().skipped, 'daily budget used');
  drops.saveSettings({ dailyBudgetUsd: 100, minTier: 'Gold' });
  assert.equal(drops.dropNow().skipped, 'no eligible players');
  // A watcher who is not seated never gets one, even as Gold.
  const w = auth.register('watcher', 'password').user;
  players.cache.set(w.id, { at: Date.now(), wallet: 'y', info: { ok: true, tier: 'Gold' } });
  assert.equal(drops.dropNow().skipped, 'no eligible players');
  table.sit({ ...w, tier: 'Gold' }, 2);
  assert.equal(drops.dropNow().userId, w.id);
  assert.throws(() => drops.saveSettings({ minTier: 'Platinum' }), /No such tier/);
});

test('a free bet pays only its winnings; a push returns it as free-bet money; it cannot be withdrawn as real money', () => {
  const { drops, ledger, u, table } = tableSetup();
  drops.saveSettings({ amountUsd: 5, dailyBudgetUsd: 100 });
  drops.dropNow();
  const real0 = ledger.balance(u.id, 'PLAY');
  table.setBet(u.id, 700); // 5.00 free + 2.00 real
  assert.equal(ledger.balance(u.id, 'PLAY_BONUS'), 0);
  assert.equal(ledger.balance(u.id, 'PLAY'), real0 - 200);
  table.setBet(u.id, 600); // lowering gives back real first
  assert.equal(ledger.balance(u.id, 'PLAY'), real0 - 100);
  table.setBet(u.id, 300); // then free-bet money
  assert.equal(ledger.balance(u.id, 'PLAY'), real0);
  assert.equal(ledger.balance(u.id, 'PLAY_BONUS'), 200);
  table.setBet(u.id, 500);
  table.closeBetting();
  for (const c of ['10S', '9H', 'QD']) table.dealCard(c); // player 10,Q = 20; dealer 9
  table.action(u.id, 'stand');
  table.dealCard('8S'); // dealer 17, stands: player wins
  assert.equal(table.phase, 'RESULT');
  assert.equal(ledger.balance(u.id, 'PLAY'), real0 + 500); // winnings only, not the free stake
  assert.equal(ledger.balance(u.id, 'PLAY_BONUS'), 0);

  // Push: the free stake goes back to the free-bet balance.
  drops.dropNow();
  table.startBetting();
  table.setBet(u.id, 500);
  table.closeBetting();
  for (const c of ['10S', '10H', '7D']) table.dealCard(c); // player 17; dealer 10
  table.action(u.id, 'stand');
  table.dealCard('7S'); // dealer 17: push
  assert.equal(ledger.balance(u.id, 'PLAY_BONUS'), 500);
  assert.equal(ledger.balance(u.id, 'PLAY'), real0 + 500);
});

test('two wallets: deposits land in player funds, and the house result is settled with the bankroll wallet', async () => {
  const bank = newKeypair();
  const funds = newKeypair();
  const p1 = newKeypair().publicKey;
  const env = setup({ currency: 'SOL', houseSecretKey: bank.secretKey, playerFundsSecretKey: funds.secretKey, solanaNetwork: 'devnet', houseReserve: 0.01, settleMin: 0.01 }, {});
  const { db, ledger } = env;
  const compliance = new Compliance({ db, config: env.cfg });
  const bal = new Map([[bank.publicKey, 5e9], [funds.publicKey, 0]]);
  const sent = [];
  let t = 1e12;
  const rpc = async (m, p) => {
    if (m === 'getBalance') return { value: bal.get(p[0]) || 0 };
    if (m === 'getLatestBlockhash') return { value: { blockhash: bs58.encode(nacl.randomBytes(32)), lastValidBlockHeight: 1 } };
    if (m === 'sendTransaction') { sent.push(p[0]); return 'ok'; }
    if (m === 'getTransaction') return { meta: { err: null, innerInstructions: [] }, transaction: { message: { instructions: [{ program: 'system', parsed: { type: 'transfer', info: { source: p1, destination: funds.publicKey, lamports: 1e9 } } }] } } };
    throw new Error('unexpected ' + m);
  };
  const payments = new Payments({ db, ledger, compliance, config: env.cfg, rpc, now: () => t });
  assert.equal(payments.split, true);
  assert.equal(payments.info().house, funds.publicKey); // players pay the player-funds wallet
  const id = Number(db.prepare('INSERT INTO users (name, wallet, created_at) VALUES (?, ?, ?)').run('p', p1, Date.now()).lastInsertRowid);
  const r = await payments._processSignature(bs58.encode(nacl.randomBytes(64)));
  assert.equal(r.status, 'credited');
  bal.set(funds.publicKey, 1e9 + 1e7);
  assert.equal(await payments.settle(), null); // funds hold exactly what is owed (+ reserve): nothing to move
  // The player loses 0.4 SOL at the table: the player-funds wallet now holds house money.
  ledger.debit(id, 'SOL', 4e8, 'bet');
  const s1 = await payments.settle();
  assert.equal(s1.direction, 'to-bankroll');
  assert.equal(s1.lamports, 4e8 - 10_000); // what it holds above owed + reserve, minus the fee
  // Later the player wins 1 SOL: the bankroll tops the player-funds wallet up.
  bal.set(funds.publicKey, 1e9 + 1e7 - s1.lamports - 10_000);
  ledger.credit(id, 'SOL', 1e9, 'payout');
  assert.equal(await payments.settle(), null); // waits 90 s for the last settlement to land
  t += 120_000;
  const s2 = await payments.settle();
  assert.equal(s2.direction, 'to-player-funds');
  assert.equal(s2.lamports, 1.6e9 + 1e7 - (1e9 + 1e7 - s1.lamports - 10_000));
  assert.equal(payments.settlements().length, 2);
});
