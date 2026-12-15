// Browser-only preview: runs the real table engine inside the page in place of the Node server,
// with a few bot players so the table looks alive. Build with `npm run demo`.
import { Table } from '../server/table.js';
import { Chat } from '../server/chat.js';
import { InsufficientFunds } from '../server/ledger.js';
import { CURRENCIES, toMinor } from '../server/currencies.js';
import { handValue, rankOf, cardValue } from '../server/engine.js';

// SOL price: fetched live when the page opens (CoinGecko, then Jupiter); $55 if the browser blocks both.
let SOL_USD = 55;
let SOL_LIVE = false;
(async () => {
  const get = async (url, pick) => {
    const ctl = new AbortController();
    setTimeout(() => ctl.abort(), 4000);
    const v = Number(pick(await (await fetch(url, { signal: ctl.signal })).json()));
    if (!(v > 0)) throw new Error('no price');
    return v;
  };
  for (const [url, pick] of [
    ['https://api.coingecko.com/api/v3/simple/price?ids=solana&vs_currencies=usd', (j) => j.solana.usd],
    ['https://lite-api.jup.ag/price/v3?ids=So11111111111111111111111111111111111111112', (j) => j.So11111111111111111111111111111111111111112.usdPrice],
  ]) {
    try { SOL_USD = await get(url, pick); SOL_LIVE = true; return; } catch {}
  }
})();
const cfg = {
  // Balances in dollars (USDC), as on a real table. Max bet $5 = 2.5% of a $200 bankroll.
  brandName: 'LIVEBET', tableName: 'Table One · preview', currency: 'USDC',
  minBet: 0.5, maxBet: 5, chips: [0.5, 1, 5, 10, 25], allowGuests: true, gateEnabled: true, tokenMint: '', minHoldPct: 0.1,
  minTokenBalance: 1, autoDeal: true, autoDealDelayMs: 650, bettingSeconds: 12, decisionSeconds: 12, resultSeconds: 5,
  streamWhepUrl: '', streamHlsUrl: '', chatMaxLength: 200, chatCooldownMs: 1500, chatBannedWords: [], dealerPin: '1234',
  tiers: [
    { name: 'Holder', pct: 0.1, cashbackPct: 0, vipSeat: false }, { name: 'Silver', pct: 0.25, cashbackPct: 0, vipSeat: false },
    { name: 'Gold', pct: 0.5, cashbackPct: 0, vipSeat: false }, { name: 'Diamond', pct: 1, cashbackPct: 0, vipSeat: true },
  ],
  vipSeats: [3], vipPct: 1, maxSkippedRounds: 1, seatCooldownSeconds: 15,
  avatars: ['🂡', '🃏', '♠️', '♥️', '♦️', '♣️', '🎲', '🔥', '💎', '🚀', '🐺', '🦊', '🐸', '👑', '🌙', '⚡'],
};

// ---- in-memory stand-ins for SQLite and the ledger ----
const mutes = new Map();
let rowId = 0;
const db = {
  prepare(sql) {
    return {
      run: (...a) => {
        if (sql.startsWith('UPDATE users SET muted_until')) mutes.set(a[1], a[0]);
        return { lastInsertRowid: ++rowId, changes: 1 };
      },
      get: (id) => (sql.includes('muted_until') ? { muted_until: mutes.get(id) || 0 } : undefined),
      all: () => [],
    };
  },
};
const balances = new Map();
const ledger = {
  balance: (u, c) => balances.get(u + ':' + c) || 0,
  apply(u, c, delta) {
    const b = this.balance(u, c) + delta;
    if (b < 0) throw new InsufficientFunds('insufficient funds');
    balances.set(u + ':' + c, b);
    return b;
  },
  debit(u, c, amt) { return this.apply(u, c, -amt); },
  credit(u, c, amt) { return this.apply(u, c, amt); },
};

// ---- fake socket.io ----
const users = new Map(); // id -> user
const tokens = new Map();
let nextUser = 1;
const sockets = new Set();
const later = (fn) => setTimeout(fn, 0);

class FakeSocket {
  constructor(ns) { this.ns = ns; this.handlers = {}; this.user = null; this.connected = true; }
  on(ev, fn) { (this.handlers[ev] ||= []).push(fn); return this; }
  _deliver(ev, data) { later(() => (this.handlers[ev] || []).forEach((f) => f(data))); }
  emit(ev, payload, ack) { later(() => handle(this, ev, payload || {}, ack || (() => {}))); return this; }
  disconnect() { sockets.delete(this); }
}

function broadcast(ev, data) { for (const s of sockets) s._deliver(ev, data); }
function toUser(userId, ev, data) { for (const s of sockets) if (s.user?.id === userId) s._deliver(ev, data); }

let pending = false;
// Per-player stats for profiles (the server keeps these in SQLite).
const stats = new Map();
const statOf = (id) => stats.get(id) || stats.set(id, { rounds: 0, hands: 0, wins: 0, losses: 0, pushes: 0, blackjacks: 0, wagered: 0, returned: 0, biggest: 0 }).get(id);
const table = new Table({
  db, ledger, config: cfg,
  onSettled: (list) => {
    for (const { userId, hands } of list) {
      const st = statOf(userId);
      const staked = hands.reduce((a, h) => a + h.bet, 0);
      const paid = hands.reduce((a, h) => a + h.payout, 0);
      st.rounds++; st.hands += hands.length; st.wagered += staked; st.returned += paid;
      st.wins += hands.filter((h) => h.result === 'win' || h.result === 'blackjack').length;
      st.blackjacks += hands.filter((h) => h.result === 'blackjack').length;
      st.losses += hands.filter((h) => h.result === 'lose' || h.result === 'bust').length;
      st.biggest = Math.max(st.biggest, paid - staked);
    }
  },
  onChange: () => {
    if (pending) return;
    pending = true;
    queueMicrotask(() => {
      pending = false;
      const snap = { ...table.snapshot(), online: sockets.size + bots.length };
      broadcast('state', snap);
      for (const s of sockets) if (s.user) s._deliver('actions', table.availableActions(s.user.id));
      bots.forEach((b) => b.think());
    });
  },
  onEvent: (userId, ev) => {
    toUser(userId, 'event', ev);
    if (ev.type === 'result') bots.find((b) => b.user.id === userId)?.onResult(ev);
  },
});
const chat = new Chat({ db, config: cfg });
table.onVip = (text) => broadcast('chat', chat.post({ id: 0, name: 'VIP seat' }, text, { role: 'system' }));

function publicConfig() {
  const { dealerPin, ...rest } = cfg;
  return { ...rest, currency: CURRENCIES.USDC, demo: true, payments: { network: 'devnet', minAge: 18, limitIncreaseDelayHours: 24 } };
}

function newUser(name, guest = true, extra = {}) {
  const u = { id: nextUser++, name, is_guest: guest ? 1 : 0, wallet: null, created_at: Date.now() - Math.random() * 3e9, ...extra };
  users.set(u.id, u);
  // New accounts start at $0: the balance is what you deposit.
  return u;
}
const newToken = (u) => { const t = 't' + Math.random().toString(36).slice(2); tokens.set(t, u.id); return t; };

// ---- REST stand-ins: accounts, profiles and a sample cashier ----
const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const fakeAddress = () => Array.from({ length: 44 }, () => B58[Math.floor(Math.random() * 58)]).join('');
const holderOf = (u) =>
  u.username && !u.funding_wallet
    ? { ok: false, amount: null, share: null, tier: null, reason: 'Make your first deposit from the wallet that holds the token to unlock holder perks.' }
    : { ok: true, amount: u.share ? Math.round(u.share * 1e7) : null, share: u.share ?? null, tier: u.tier, reason: null };
const isVip = (u) => { const h = holderOf(u); return h.ok && (h.share ?? 0) >= cfg.vipPct; };
function walletOf(u) {
  u.deposit_address ||= fakeAddress();
  return {
    network: 'devnet', currency: 'USDC', swapMode: 'jupiter', solUsd: SOL_USD, solLive: SOL_LIVE, minDeposit: 1, minWithdraw: 2, withdrawAutoMax: 100, withdrawDailyMax: 1000, house: null,
    depositAddress: u.deposit_address, wallet: u.funding_wallet || null, kind: 'account', fundingVerified: !!u.funding_wallet, payoutWallet: u.funding_wallet || null,
    balance: ledger.balance(u.id, 'USDC'),
    limits: { ageConfirmed: true, excludedUntil: 0, pending: null, usage: { day: { deposited: 0, lost: 0 } }, deposit_day: null, deposit_week: null, deposit_month: null, loss_day: null, loss_week: null, loss_month: null },
    deposits: u.deposits || [], withdrawals: u.withdrawals || [],
  };
}
const byName = new Map(); // lower-case username -> { user, password }
// Preview only: a ready-made admin account holding 2% of the supply (a VIP), with $100 to play with,
// so the VIP seat claim can be tried right away. The bot mika (0.88%, under the VIP line) sits in the VIP seat.
{
  const adm = newUser('admin', false, { username: 'admin', tier: 'Diamond', share: 2, funding_wallet: fakeAddress(), avatar: '👑', created_at: Date.now() });
  byName.set('admin', { user: adm, password: 'admin123' });
  ledger.credit(adm.id, 'USDC', 100e6);
  adm.deposits = [{ signature: null, asset: 'USDC', amount_in: 100e6, credited: 100e6, status: 'credited', created_at: Date.now() }];
}
const realFetch = window.fetch.bind(window);
const reply = (status, body) => Promise.resolve(new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } }));
function profileOf(u, own) {
  const st = statOf(u.id);
  const p = { id: u.id, name: u.name, avatar: u.avatar || null, kind: u.is_guest ? 'guest' : 'account', joined: u.created_at, tier: u.tier || null, share: u.share ?? null,
    stats: { rounds: st.rounds, hands: st.hands, wins: st.wins, losses: st.losses, pushes: st.pushes, blackjacks: st.blackjacks, winRate: st.hands ? Math.round((st.wins / st.hands) * 100) : 0, biggestWin: st.biggest } };
  if (own) Object.assign(p, { username: u.username, wallet: null, fundingWallet: u.funding_wallet || null, fundingVerified: false,
    holder: holderOf(u), stats: { ...p.stats, wagered: st.wagered, net: st.returned - st.wagered } });
  return p;
}
window.fetch = (url, opts = {}) => {
  const path = String(url);
  if (!path.startsWith('/api/')) return realFetch(url, opts);
  const body = opts.body ? JSON.parse(opts.body) : {};
  const me = users.get(tokens.get(String(opts.headers?.authorization || '').replace('Bearer ', '')));
  try {
    if (path === '/api/auth/register') {
      const name = String(body.username || '').trim();
      if (!/^[A-Za-z0-9_]{3,16}$/.test(name)) throw new Error('Username: 3 to 16 letters, numbers or _.');
      if (String(body.password || '').length < 6) throw new Error('Password needs at least 6 characters.');
      if (byName.has(name.toLowerCase())) throw new Error('That username is taken.');
      const u = newUser(name, false, { username: name.toLowerCase(), tier: null, share: null, created_at: Date.now() }); // verified by the preview's sample deposit
      byName.set(name.toLowerCase(), { user: u, password: body.password });
      return reply(200, { token: newToken(u), user: { id: u.id, name: u.name } });
    }
    if (path === '/api/auth/login') {
      const a = byName.get(String(body.username || '').trim().toLowerCase());
      if (!a || a.password !== body.password) throw Object.assign(new Error('Wrong username or password.'), { status: 401 });
      return reply(200, { token: newToken(a.user), user: { id: a.user.id, name: a.user.name } });
    }
    if (path === '/api/auth/logout') return reply(200, { ok: true });
    const m = path.match(/^\/api\/profile\/(\d+)$/);
    if (m) { const u = users.get(Number(m[1])); if (!u) throw new Error('No such player.'); return reply(200, profileOf(u, false)); }
    if (!me) throw Object.assign(new Error('Sign in first.'), { status: 401 });
    if (path === '/api/profile' && opts.method === 'POST') {
      if (me.is_guest) throw new Error('Guests have no profile. Create an account to keep one.');
      if (body.name !== undefined) { const n = String(body.name).replace(/[^\p{L}\p{N}_.\- ]/gu, '').trim().slice(0, 16); if (n.length < 2) throw new Error('Name needs at least 2 characters.'); me.name = n; }
      if (body.avatar !== undefined) { if (!cfg.avatars.includes(body.avatar)) throw new Error('Pick one of the avatars.'); me.avatar = body.avatar; }
      const i = table.seatOf(me.id);
      if (i !== -1) { table.seats[i].name = me.name; table.seats[i].avatar = me.avatar; table._changed(); }
      return reply(200, profileOf(me, true));
    }
    if (path === '/api/profile') return reply(200, profileOf(me, true));
    // Sample cashier (the real one runs on your server with SOL on devnet or mainnet).
    if (path === '/api/wallet') return reply(200, walletOf(me));
    if (path === '/api/demo/deposit') {
      // SOL is swapped to USDC on arrival (0.25 SOL at the sample price); USDC is credited 1:1.
      const sol = body.asset !== 'USDC';
      const credited = sol ? Math.floor(0.25 * SOL_USD * 1e6 * 0.997) : 50e6;
      ledger.credit(me.id, 'USDC', credited);
      me.deposits = [{ signature: null, asset: sol ? 'SOL' : 'USDC', amount_in: sol ? 25e7 : 50e6, credited, status: 'credited', created_at: Date.now() }, ...(me.deposits || [])];
      if (!me.funding_wallet) Object.assign(me, { funding_wallet: fakeAddress(), tier: 'Diamond', share: 1.24 });
      const seat = table.seats[table.seatOf(me.id)];
      if (seat) Object.assign(seat, { tier: me.tier, holder: true, vip: isVip(me) }) && table._changed();
      toUser(me.id, 'event', { type: 'holder', ...holderOf(me) });
      toUser(me.id, 'event', { type: 'balance', balance: ledger.balance(me.id, 'USDC'), bonus: ledger.balance(me.id, 'USDC_BONUS') });
      return reply(200, { ok: true, credited });
    }
    if (path === '/api/deposit/prepare') throw new Error('Phantom deposits work on your own server. In the preview, use the sample deposit button.');
    if (path === '/api/withdraw') {
      if (!me.funding_wallet) throw new Error('Withdrawals go back to the wallet you deposit from. Make a deposit first.');
      const a = Math.round(Number(body.amount) * 1e6);
      if (!(a >= 2e6)) throw new Error('Minimum withdrawal is $2.');
      if (table.seatOf(me.id) !== -1 && !['IDLE', 'BETTING'].includes(table.phase)) throw new Error('Wait for the round to finish.');
      ledger.debit(me.id, 'USDC', a);
      const asset = body.asset === 'SOL' ? 'SOL' : 'USDC';
      me.withdrawals = [{ id: 1, asset, amount: a, lamports: asset === 'SOL' ? Math.floor((a / 1e6 / SOL_USD) * 1e9) : null, status: 'queued', signature: null, created_at: Date.now() }, ...(me.withdrawals || [])];
      toUser(me.id, 'event', { type: 'balance', balance: ledger.balance(me.id, 'USDC'), bonus: ledger.balance(me.id, 'USDC_BONUS') });
      return reply(200, { status: 'queued', amount: a, asset });
    }
    if (['/api/limits', '/api/break', '/api/confirm-age'].includes(path)) return reply(200, { ok: true, until: Date.now() });
    throw new Error('Not available in the preview.');
  } catch (e) {
    return reply(e.status || 400, { error: e.message });
  }
};

function handle(sock, ev, p, ack) {
  const me = () => ({
    user: { id: sock.user.id, name: sock.user.name, wallet: null, guest: !!sock.user.is_guest, kind: sock.user.is_guest ? 'guest' : 'account', username: sock.user.username || null, avatar: sock.user.avatar || null, tier: sock.user.tier || null },
    balance: ledger.balance(sock.user.id, 'USDC'), bonus: ledger.balance(sock.user.id, 'USDC_BONUS'),
  });
  const mayPlay = () => {
    if (!sock.user) throw new Error('Sign in first.');
    if (sock.user.is_guest) throw new Error('Guests can watch and chat. Connect a wallet or create an account to play.');
  };
  try {
    if (sock.ns === '/dealer') {
      if (ev === 'card') table.dealCard(String(p.card), 'manual');
      else if (ev === 'undo') table.undoLastCard();
      else if (ev === 'void') table.voidRound();
      else if (ev === 'closeBets') table.closeBetting();
      else if (ev === 'autoDeal') table.setAutoDeal(p.on);
      else if (ev === 'chat') broadcast('chat', chat.post({ id: 0, name: 'Dealer' }, p.text, { role: 'dealer' }));
      else if (ev === 'chatRemove') { chat.remove(Number(p.id)); broadcast('chatRemove', [Number(p.id)]); }
      else if (ev === 'mute') broadcast('chatRemove', chat.mute(Number(p.userId), 10));
      return ack({ ok: true });
    }
    switch (ev) {
      case 'auth': {
        const u = users.get(tokens.get(p.token));
        if (!u) throw new Error('Session expired.');
        sock.user = u;
        sock._deliver('actions', table.availableActions(u.id));
        if (!u.is_guest) sock._deliver('event', { type: 'holder', ...holderOf(u) });
        return ack({ ok: true, ...me() });
      }
      case 'guest': {
        const u = newUser((p.name || '').replace(/[^\p{L}\p{N}_.\- ]/gu, '').trim().slice(0, 16) || 'Guest' + Math.floor(1000 + Math.random() * 9000));
        const token = newToken(u);
        sock.user = u;
        return ack({ ok: true, token, ...me() });
      }
      case 'sit': {
        mayPlay();
        table.sit({ ...sock.user, vip: isVip(sock.user) }, Number(p.seat)); // anyone may sit in the VIP seat while it's free
        scheduleDrop(sock.user);
        return ack({ ok: true });
      }
      case 'claimVip': {
        mayPlay();
        if (!isVip(sock.user)) throw new Error(`Claiming the VIP seat needs at least ${cfg.vipPct}% of the token supply. You can still sit there when it's free.`);
        const status = table.claimVip({ ...sock.user, vip: true }, Number(p.seat));
        scheduleDrop(sock.user);
        return ack({ ok: true, status });
      }
      case 'cancelVip': table.cancelVipClaim(sock.user.id); return ack({ ok: true });
      case 'leave': table.leave(sock.user.id); return ack({ ok: true });
      case 'bet': table.setBet(sock.user.id, Number(p.amount)); return ack({ ok: true, ...me() });
      case 'action': table.action(sock.user.id, String(p.act)); return ack({ ok: true });
      case 'behind':
        mayPlay();
        if (!holderOf(sock.user).ok) throw new Error('Bet Behind is a holder perk. ' + holderOf(sock.user).reason);
        table.betBehind(sock.user, Number(p.seat), Number(p.amount)); return ack({ ok: true, ...me() });
      case 'chat': broadcast('chat', chat.post(sock.user, p.text)); return ack({ ok: true });
    }
    ack({ ok: false, error: 'unknown' });
  } catch (e) {
    ack({ ok: false, error: sock.user || ev === 'guest' || sock.ns === '/dealer' ? e.message : 'Sign in first.' });
  }
}

window.io = function (ns = '/', opts = {}) {
  const sock = new FakeSocket(ns);
  sockets.add(sock);
  later(() => {
    if (ns === '/dealer' && opts.auth?.pin !== cfg.dealerPin) return sock._deliver('connect_error', new Error('Wrong PIN (preview PIN is 1234)'));
    sock._deliver('connect');
    sock._deliver('config', publicConfig());
    sock._deliver('state', { ...table.snapshot(), online: sockets.size + 3 });
    sock._deliver('chatHistory', chat.messages);
  });
  return sock;
};
// The dealer console opens in an iframe and borrows this page's fake server.
window.__fakeIo = window.io;

// ---- free-bet drops (the server picks a random seated holder; the preview drops on you soon after you sit) ----
let dropTimer = null;
function giveDrop(u) {
  // sizes like the server's: mostly small, now and then a big one
  const r = Math.random();
  const usd = r < 0.05 ? [10, 25][Math.floor(Math.random() * 2)] : r < 0.3 ? 5 : [0.5, 1, 1, 2, 2][Math.floor(Math.random() * 5)];
  const amount = usd * 1e6;
  ledger.credit(u.id, 'USDC_BONUS', amount);
  toUser(u.id, 'event', { type: 'balance', balance: ledger.balance(u.id, 'USDC'), bonus: ledger.balance(u.id, 'USDC_BONUS') });
  broadcast('drop', { userId: u.id, name: u.name, amount, big: usd >= 10 });
  const txt = '$' + usd.toFixed(2);
  broadcast('chat', chat.post({ id: 0, name: 'Free bet drop' }, usd >= 10 ? `💥 BIG DROP: ${u.name} just got a free bet of ${txt}!` : `${u.name} just got a free bet of ${txt} 🎁`, { role: 'system' }));
}
function scheduleDrop(u) {
  if (dropTimer) return;
  dropTimer = setTimeout(function next() {
    const seated = table.seats.filter((s) => s && !s.leaving).map((s) => users.get(s.userId)).filter((x) => x && !x.is_guest && holderOf(x).ok); // drops are a holder perk
    const human = seated.find((x) => x.username && !ledger.balance(x.id, 'USDC_BONUS'));
    const pick = human && Math.random() < 0.7 ? human : seated[Math.floor(Math.random() * seated.length)];
    if (pick) giveDrop(pick);
    dropTimer = setTimeout(next, 60000 + Math.random() * 60000);
  }, 15000);
}

// ---- demo bots ----
const LINES = ['gl all', 'dealer bust pls 🙏', 'lets gooo', 'nice one', 'ouch', 'this table is smooth', 'gm', 'one more round', 'hit me baby'];
class Bot {
  constructor(name, seat, style, tier, avatar, share) {
    this.user = newUser(name, false, { tier, avatar, share });
    this.style = style;
    this.busy = false;
    table.sit({ ...this.user, vip: isVip(this.user) }, seat);
  }
  get seat() {
    return table.seatOf(this.user.id); // a VIP claim can move the bot
  }
  say(text) {
    try { broadcast('chat', chat.post(this.user, text)); } catch {}
  }
  think() {
    const s = table.seats[this.seat];
    if (!s || this.busy) return;
    if (table.phase === 'BETTING' && s.bet === 0 && !this.betRound) {
      this.betRound = table.roundId;
      if (Math.random() < 0.15 && !s.skipped) return; // sit this one out (never twice in a row)
      this.busy = true;
      setTimeout(() => {
        this.busy = false;
        if (table.phase !== 'BETTING') return;
        if (ledger.balance(this.user.id, 'USDC') < 50e6) ledger.credit(this.user.id, 'USDC', 200e6);
        const amt = this.style[Math.floor(Math.random() * this.style.length)];
        try { table.setBet(this.user.id, toMinor('USDC', amt)); } catch {}
      }, 1500 + Math.random() * 5000);
    }
    if (table.phase === 'RESULT' || table.phase === 'IDLE') this.betRound = null;
    if (table.phase === 'PLAYING' && table.turn?.seat === this.seat && !table.pending) {
      this.busy = true;
      setTimeout(() => {
        this.busy = false;
        const acts = table.availableActions(this.user.id);
        if (!acts.length) return;
        try { table.action(this.user.id, this.decide(acts)); } catch {}
      }, 1200 + Math.random() * 2000);
    }
  }
  decide(acts) {
    const hand = table.seats[this.seat].hands[table.turn.hand];
    const up = cardValue(table.dealer.cards[0]);
    const { total, soft } = handValue(hand.cards);
    if (acts.includes('split') && ['A', '8'].includes(rankOf(hand.cards[0]))) return 'split';
    if (acts.includes('double') && (total === 11 || (total === 10 && up < 10))) return 'double';
    if (soft) return total <= 17 ? 'hit' : 'stand';
    if (total <= 11) return 'hit';
    if (total >= 17) return 'stand';
    if (total === 12) return up >= 4 && up <= 6 ? 'stand' : 'hit';
    return up >= 7 ? 'hit' : 'stand';
  }
  onResult(ev) {
    if (Math.random() < 0.3) setTimeout(() => this.say(ev.net > 0 ? ['ez', 'lets gooo', 'nice one', 'ty dealer'][Math.floor(Math.random() * 4)] : LINES[Math.floor(Math.random() * LINES.length)]), 800 + Math.random() * 2500);
  }
}
// mika (not a VIP) sits in the VIP seat, so the preview's sample deposit (1.24% of supply, a VIP) can claim it.
const bots = [new Bot('solwhale', 1, [2, 5, 5], 'Diamond', '🐺', 2.75), new Bot('mika', 3, [1, 2, 5], 'Silver', '🦊', 0.88), new Bot('degen_42', 6, [0.5, 1, 1, 2], 'Holder', null, 0.004)];
for (const b of bots) {
  const st = statOf(b.user.id);
  Object.assign(st, { rounds: 40 + b.user.id * 17, hands: 44 + b.user.id * 18, wins: 20 + b.user.id * 8, losses: 22 + b.user.id * 9, blackjacks: 2 + b.user.id, biggest: 2500 * b.user.id });
}
// A little backlog so the chat is not empty when the preview opens (demo only).
const watchers = [['NeonNova', 'Gold', '👑', 1.4], ['CryptoKai', null, null, null], ['ByteBaddie', 'Silver', '🌙', 0.31]].map(([n, tier, avatar, share]) => newUser(n, false, { tier, avatar, share }));
[[watchers[0], 'gm gm, who is dealing tonight?'], [bots[0].user, 'table is hot today 🔥'], [watchers[1], 'LFG'], [bots[2].user, 'one more round then sleep'],
 [watchers[2], 'that 21 last hand was clean'], [bots[1].user, 'gm table']].forEach(([u, t]) => { try { broadcast('chat', chat.post(u, t)); } catch {} });
setInterval(() => { const u = watchers[Math.floor(Math.random() * watchers.length)]; try { broadcast('chat', chat.post(u, LINES[Math.floor(Math.random() * LINES.length)])); } catch {} }, 25000);
