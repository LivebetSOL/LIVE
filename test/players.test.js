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
import { Swapper } from '../server/swap.js';
import { fakeChain, SOL, USD, USDC_MINT } from './chain.js';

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
  const cfg = { ...config, tokenMint: MINT, gateEnabled: true, minHoldPct: 0.1, holderTiers: tiers, vipSeats: [3], vipMinPct: 1, ...over };
  const auth = new Auth(db, ledger);
  const players = new Players({ db, ledger, config: cfg, real: cfg.currency === 'USDC', tokenBalance: async (w) => balances[w] ?? 0, tokenSupply: async () => SUPPLY });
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
  const funds = newKeypair();
  const env = setup({ currency: 'USDC', houseSecretKey: house.secretKey, playerFundsSecretKey: funds.secretKey, usdcMint: USDC_MINT, solanaNetwork: 'devnet', swapMode: 'simulate', minWithdraw: 2 }, balances);
  const compliance = new Compliance({ db: env.db, config: env.cfg, currency: 'USDC' });
  const chain = fakeChain({ price: 200 });
  const swapper = new Swapper({ config: env.cfg, fetchImpl: chain.jupiterFetch });
  const payments = new Payments({ db: env.db, ledger: env.ledger, compliance, config: env.cfg, rpc: chain.rpc, swapper });
  payments.onFundingVerified = (id) => env.players.cache.delete(id);
  const send = (source, lamports, destination) => (chain.fundSol(source, lamports), chain.sendSol(source, destination, lamports));
  return { ...env, compliance, payments, send, house, funds, chain };
}

test('account: a deposit to its personal address from any wallet links that wallet, then gets swept', async () => {
  const w = newKeypair().publicKey;
  const { db, ledger, auth, players, payments, compliance, send, house, funds, chain } = solSetup({ [w]: 5000 });
  let acct = auth.register('dep_tester', 'password').user;
  compliance.confirmAge(acct.id);
  assert.match((await players.holder(acct)).reason, /first deposit from the wallet that holds the token to unlock holder perks/);
  const { address } = payments.depositAddress(acct);
  assert.equal(payments.depositAddress(acct).address, address); // stable per account
  assert.notEqual(address, house.publicKey);
  send(w, 2e8, address); // sent by hand, e.g. after scanning the QR code
  assert.equal(await payments.scanDepositAddresses(), 1);
  assert.equal(ledger.balance(acct.id, 'USDC'), 40 * USD - 1000); // 0.2 SOL at $200, less the sweep fee (simulated swap on devnet)
  assert.equal(chain.sol.get(funds.publicKey), 2e8 - 5000); // swept to the player-funds wallet
  acct = players.get(acct.id);
  assert.equal(acct.funding_wallet, w);
  const h = await players.holder(acct);
  assert.equal(h.ok, true);
  assert.equal(h.tier, 'Gold');
  assert.equal(players.payoutWallet(acct), w);
  // The sweep arriving at the house is not a new deposit.
  const sweepSig = chain.history.get(funds.publicKey)[0];
  assert.equal((await payments._processSignature(sweepSig)).status, 'ignored');
  // Running the scan again credits nothing twice.
  assert.equal(await payments.scanDepositAddresses(), 0);
  assert.equal(ledger.balance(acct.id, 'USDC'), 40 * USD - 1000);
  // A second deposit from another wallet is still theirs, but the linked wallet stays.
  const other = newKeypair().publicKey;
  send(other, 1e8, address);
  await payments.scanDepositAddresses();
  assert.equal(ledger.balance(acct.id, 'USDC'), 60 * USD - 2000);
  assert.equal(players.get(acct.id).funding_wallet, w);
  const wd = payments.requestWithdrawal(players.get(acct.id), 5);
  assert.equal(db.prepare('SELECT wallet FROM withdrawals WHERE id = ?').get(wd.id).wallet, w);
});

test("account: Phantom deposits go to the account's own address; a wallet already used elsewhere is not linked", async () => {
  const taken = newKeypair().publicKey;
  const { db, auth, players, payments, compliance, send } = solSetup({});
  db.prepare('INSERT INTO users (name, wallet, created_at) VALUES (?, ?, ?)').run('W', taken, Date.now());
  const acct = auth.register('second', 'password').user;
  compliance.confirmAge(acct.id);
  const prep = await payments.prepareDeposit(acct, 0.1, null, taken);
  assert.equal(prep.address, payments.depositAddress(acct).address);
  await assert.rejects(payments.prepareDeposit(acct, 0.1, null, ''), /Phantom/);
  send(taken, 1e8, prep.address);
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

test('VIP is 1% of supply (adjustable), and profile edits are checked', async () => {
  const { auth, players } = setup();
  assert.equal(players.isVip({ ok: true, share: 0.99 }), false);
  assert.equal(players.isVip({ ok: true, share: 1 }), true);
  assert.equal(players.isVip({ ok: false, share: 3 }), false);
  assert.deepEqual(players.perks().map((p) => p.vipSeat), [false, true, true]);
  players.saveRules({ vipPct: 2 });
  assert.equal(players.isVip({ ok: true, share: 1.5 }), false);
  assert.deepEqual(players.perks().map((p) => p.vipSeat), [false, false, true]);
  assert.throws(() => players.saveRules({ vipPct: 0 }), /VIP seat threshold/);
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

test('drops: budget from fee income, fixed sizes, only while enough holders sit, manual drops', () => {
  const { drops, ledger, u, players, auth, table } = tableSetup();
  // play table: no fee income, so only the fixed budget ($1.50 a window, two windows available at first)
  drops.saveSettings({ fixedUsd: 1.5, feePct: 20, minHolders: 1, minTier: '' });
  const d = drops.dropNow();
  assert.equal(d.userId, u.id);
  assert.ok([50, 100, 200].includes(d.amount)); // $0.50, $1 or $2 fit the $3 budget
  for (let i = 0; i < 10; i++) drops.dropNow();
  assert.ok(drops.droppedSince(0) <= 300);
  assert.equal(drops.dropNow().skipped, 'budget used');
  drops.saveSettings({ fixedUsd: 100, minTier: 'Gold' });
  assert.equal(drops.dropNow().skipped, 'no eligible players');
  // A watcher who is not seated never gets one, even as Gold.
  const w = auth.register('watcher', 'password').user;
  players.cache.set(w.id, { at: Date.now(), wallet: 'y', info: { ok: true, tier: 'Gold' } });
  assert.equal(drops.dropNow().skipped, 'no eligible players');
  table.sit({ ...w, tier: 'Gold' }, 2);
  assert.equal(drops.dropNow().userId, w.id);
  assert.throws(() => drops.saveSettings({ minTier: 'Platinum' }), /No such tier/);
  // manual: any seat, any size
  const before = ledger.balance(u.id, 'PLAY_BONUS');
  assert.equal(drops.dropManual(0, 7).amount, 700);
  assert.equal(ledger.balance(u.id, 'PLAY_BONUS'), before + 700);
  assert.throws(() => drops.dropManual(5, 1), /Nobody is sitting/);
});

test('drop pace: hourly budget from the last hour of fees; bigger drops, then more of them; quiet tables wait', () => {
  const { drops, table, players, auth } = tableSetup();
  let hour = 10e2; // fees in the last hour (play table: cents)
  let prev = 0; // fees in the hour before
  let t = 1e12;
  drops.now = () => t;
  drops.feeIncome = (since) => (since <= t - 2 * 3_600_000 + 1 ? hour + prev : hour);
  drops.saveSettings({ fixedUsd: 0, feePct: 20, dropsPerWindow: 3, windowMinutes: 60, minHolders: 2 });
  assert.equal(drops.budget(), 200); // $10 fees -> $2 this hour
  assert.equal(drops.typicalUsd().toFixed(2), '0.67'); // -> drops of 50 cents to $1, 3 in the hour
  assert.equal(Math.round(drops.averageGap() / 60_000), 20);
  hour = 100e2;
  assert.equal(drops.typicalUsd(), 5); // $20 -> $5 drops (capped), every 15 min
  hour = 400e2;
  assert.equal(drops.typicalUsd(), 5); // size stops at $5, frequency goes up
  assert.equal(Math.round(drops.averageGap() / 60_000), 4); // $80 -> 16 drops an hour
  // carry-over: what the hour before earned and didn't drop is still there, for one more hour only
  hour = 0; prev = 100e2;
  assert.equal(drops.budget(), 0);
  assert.equal(drops.available(), 2000);
  drops.saveSettings({ windowMinutes: 30 });
  assert.throws(() => drops.saveSettings({ windowMinutes: 1 }), /5 to 1440/);
  drops.saveSettings({ windowMinutes: 60 });
  hour = 100e2; prev = 0;
  // only one holder seated: no drop however long it waits
  drops.tick();
  t += 3_600_000; drops.tick();
  assert.equal(drops.droppedSince(0), 0);
  const v = auth.register('second', 'password').user;
  players.cache.set(v.id, { at: Date.now(), wallet: 'z', info: { ok: true, tier: 'Holder' } });
  table.sit({ ...v, tier: 'Holder' }, 3);
  for (let i = 0; i < 40; i++) { t += 60_000; drops.tick(); }
  assert.ok(drops.droppedSince(0) > 0);
});

test('a VIP in the VIP seat has double drop odds', () => {
  const { drops, table, players, auth, u } = tableSetup(0.5);
  const v = auth.register('bigholder', 'password').user;
  players.cache.set(v.id, { at: Date.now(), wallet: 'v', info: { ok: true, tier: 'Silver', share: 1.5 } });
  table.sit({ ...v, tier: 'Silver', vip: true }, 3);
  drops.saveSettings({ fixedUsd: 100, minHolders: 1 });
  // weights 1 (seat 0) and 2 (VIP seat): a roll of 0.5 of 3 lands on the VIP
  assert.equal(drops.dropNow().userId, v.id);
  drops.random = () => 0.3; // 0.9 of 3 -> seat 0
  assert.equal(drops.dropNow().userId, u.id);
});

test('a free bet pays only its winnings; a push returns it as free-bet money; it cannot be withdrawn as real money', () => {
  const { drops, ledger, u, table } = tableSetup();
  drops.dropManual(0, 5);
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
  drops.dropManual(0, 5);
  table.startBetting();
  table.setBet(u.id, 500);
  table.closeBetting();
  for (const c of ['10S', '10H', '7D']) table.dealCard(c); // player 17; dealer 10
  table.action(u.id, 'stand');
  table.dealCard('7S'); // dealer 17: push
  assert.equal(ledger.balance(u.id, 'PLAY_BONUS'), 500);
  assert.equal(ledger.balance(u.id, 'PLAY'), real0 + 500);
});

test('two wallets: deposits land in player funds, and the house result is settled with the bankroll wallet in USDC', async () => {
  const p1 = newKeypair().publicKey;
  const env = solSetup({});
  const { db, ledger, payments, chain, house, funds } = env;
  let t = 1e12;
  payments.now = () => t;
  chain.fundSol(funds.publicKey, SOL);
  chain.fundSol(house.publicKey, SOL);
  chain.fundUsdc(house.publicKey, 500 * USD);
  assert.equal(payments.split, true);
  const id = Number(db.prepare('INSERT INTO users (name, wallet, created_at) VALUES (?, ?, ?)').run('p', p1, Date.now()).lastInsertRowid);
  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(id);
  chain.fundUsdc(p1, 100 * USD);
  chain.sendUsdc(p1, payments.depositAddress(user).address, 100 * USD);
  await payments.scanDepositAddresses();
  assert.equal(ledger.balance(id, 'USDC'), 100 * USD);
  assert.equal(chain.usdc.get(funds.publicKey), 100 * USD);
  assert.equal(await payments.settle(), null); // funds hold exactly what is owed: nothing to move
  // The player loses $40 at the table: the player-funds wallet now holds house money.
  ledger.debit(id, 'USDC', 40 * USD, 'bet');
  const s1 = await payments.settle();
  assert.equal(s1.direction, 'to-bankroll');
  assert.equal(s1.amount, 40 * USD);
  assert.equal(chain.usdc.get(house.publicKey), 540 * USD);
  // Later the player wins $100: the bankroll tops the player-funds wallet up.
  ledger.credit(id, 'USDC', 100 * USD, 'payout');
  assert.equal(await payments.settle(), null); // waits 90 s for the last settlement to land
  t += 120_000;
  const s2 = await payments.settle();
  assert.equal(s2.direction, 'to-player-funds');
  assert.equal(s2.amount, 100 * USD);
  assert.equal(chain.usdc.get(funds.publicKey), 160 * USD);
  assert.equal(payments.settlements().length, 2);
});
