// Browser-only preview: runs the real table engine inside the page in place of the Node server,
// with a few bot players so the table looks alive. Build with `npm run demo`.
import { Table } from '../server/table.js';
import { Chat } from '../server/chat.js';
import { InsufficientFunds } from '../server/ledger.js';
import { CURRENCIES, toMinor } from '../server/currencies.js';
import { handValue, rankOf, cardValue } from '../server/engine.js';

const cfg = {
  brandName: 'LIVEBET', tableName: 'Table One · preview', currency: 'PLAY', playStartingBalance: 1000,
  minBet: 1, maxBet: 500, chips: [1, 5, 25, 100, 500], allowGuests: true, gateEnabled: false, tokenMint: '',
  minTokenBalance: 1, autoDeal: true, autoDealDelayMs: 650, bettingSeconds: 12, decisionSeconds: 12, resultSeconds: 5,
  streamWhepUrl: '', streamHlsUrl: '', chatMaxLength: 200, chatCooldownMs: 1500, chatBannedWords: [], dealerPin: '1234',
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
const table = new Table({
  db, ledger, config: cfg,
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

function publicConfig() {
  const { dealerPin, ...rest } = cfg;
  return { ...rest, currency: CURRENCIES.PLAY, demo: true };
}

function newUser(name, guest = true) {
  const u = { id: nextUser++, name, is_guest: guest ? 1 : 0, wallet: null };
  users.set(u.id, u);
  ledger.credit(u.id, 'PLAY', toMinor('PLAY', cfg.playStartingBalance));
  return u;
}

function handle(sock, ev, p, ack) {
  const me = () => ({ user: { id: sock.user.id, name: sock.user.name, wallet: null, guest: true }, balance: ledger.balance(sock.user.id, 'PLAY') });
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
        return ack({ ok: true, ...me() });
      }
      case 'guest': {
        const u = newUser((p.name || '').replace(/[^\p{L}\p{N}_.\- ]/gu, '').trim().slice(0, 16) || 'Guest' + Math.floor(1000 + Math.random() * 9000));
        const token = 't' + Math.random().toString(36).slice(2);
        tokens.set(token, u.id);
        sock.user = u;
        return ack({ ok: true, token, ...me() });
      }
      case 'sit': table.sit(sock.user, Number(p.seat)); return ack({ ok: true });
      case 'leave': table.leave(sock.user.id); return ack({ ok: true });
      case 'bet': table.setBet(sock.user.id, Number(p.amount)); return ack({ ok: true, ...me() });
      case 'action': table.action(sock.user.id, String(p.act)); return ack({ ok: true });
      case 'behind': table.betBehind(sock.user, Number(p.seat), Number(p.amount)); return ack({ ok: true, ...me() });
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

// ---- demo bots ----
const LINES = ['gl all', 'dealer bust pls 🙏', 'lets gooo', 'nice one', 'ouch', 'this table is smooth', 'gm', 'one more round', 'hit me baby'];
class Bot {
  constructor(name, seat, style) {
    this.user = newUser(name);
    this.user.holder = true;
    this.seat = seat;
    this.style = style;
    this.busy = false;
    table.sit(this.user, seat);
  }
  say(text) {
    try { broadcast('chat', chat.post(this.user, text)); } catch {}
  }
  think() {
    const s = table.seats[this.seat];
    if (!s || s.userId !== this.user.id || this.busy) return;
    if (table.phase === 'BETTING' && s.bet === 0 && !this.betRound) {
      this.betRound = table.roundId;
      if (Math.random() < 0.15) return; // sit this one out
      this.busy = true;
      setTimeout(() => {
        this.busy = false;
        if (table.phase !== 'BETTING') return;
        if (ledger.balance(this.user.id, 'PLAY') < 10000) ledger.credit(this.user.id, 'PLAY', 100000);
        const amt = this.style[Math.floor(Math.random() * this.style.length)];
        try { table.setBet(this.user.id, toMinor('PLAY', amt)); } catch {}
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
const bots = [new Bot('solwhale', 1, [25, 50, 100]), new Bot('mika', 4, [5, 10, 25]), new Bot('degen_42', 6, [1, 5, 5, 10])];
// A little backlog so the chat is not empty when the preview opens (demo only).
const watchers = ['NeonNova', 'CryptoKai', 'ByteBaddie'].map((n) => newUser(n));
[[watchers[0], 'gm gm, who is dealing tonight?'], [bots[0].user, 'table is hot today 🔥'], [watchers[1], 'LFG'], [bots[2].user, 'one more round then sleep'],
 [watchers[2], 'that 21 last hand was clean'], [bots[1].user, 'gm table']].forEach(([u, t]) => { try { broadcast('chat', chat.post(u, t)); } catch {} });
setInterval(() => { const u = watchers[Math.floor(Math.random() * watchers.length)]; try { broadcast('chat', chat.post(u, LINES[Math.floor(Math.random() * LINES.length)])); } catch {} }, 25000);
