import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { Server } from 'socket.io';
import { config } from './config.js';
import { openDb } from './db.js';
import { Ledger } from './ledger.js';
import { Auth } from './auth.js';
import { Table } from './table.js';
import { Chat } from './chat.js';
import { passesGate } from './solana.js';
import { CURRENCIES } from './currencies.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export function createServer(cfg = config) {
  const db = openDb(cfg.dbPath);
  const ledger = new Ledger(db);
  const auth = new Auth(db, ledger);
  const chat = new Chat({ db, config: cfg });

  const app = express();
  app.use(express.json({ limit: '16kb' }));
  app.use(express.static(path.join(__dirname, '..', 'public'), { extensions: ['html'] }));

  const server = http.createServer(app);
  const io = new Server(server, { cors: { origin: false } });
  const dealerNs = io.of('/dealer');

  const socketsByUser = new Map(); // userId -> Set<socket>

  const table = new Table({
    db,
    ledger,
    config: cfg,
    onChange: () => scheduleBroadcast(),
    onEvent: (userId, ev) => {
      for (const s of socketsByUser.get(userId) || []) s.emit('event', ev);
    },
  });

  // Coalesce bursts of changes into one broadcast per tick.
  let pendingBroadcast = false;
  function scheduleBroadcast() {
    if (pendingBroadcast) return;
    pendingBroadcast = true;
    queueMicrotask(() => {
      pendingBroadcast = false;
      const snap = { ...table.snapshot(), online: io.engine.clientsCount };
      io.emit('state', snap);
      dealerNs.emit('state', snap);
      for (const [userId, set] of socketsByUser) {
        const actions = table.availableActions(userId);
        for (const s of set) s.emit('actions', actions);
      }
    });
  }

  function publicConfig() {
    return {
      brandName: cfg.brandName,
      tableName: cfg.tableName,
      currency: CURRENCIES[cfg.currency],
      chips: cfg.chips,
      minBet: cfg.minBet,
      maxBet: cfg.maxBet,
      allowGuests: cfg.allowGuests,
      gateEnabled: cfg.gateEnabled,
      tokenMint: cfg.tokenMint,
      minTokenBalance: cfg.minTokenBalance,
      streamWhepUrl: cfg.streamWhepUrl,
      streamHlsUrl: cfg.streamHlsUrl,
      decisionSeconds: cfg.decisionSeconds,
      bettingSeconds: cfg.bettingSeconds,
    };
  }

  // ---------- REST ----------
  app.get('/api/config', (_req, res) => res.json(publicConfig()));
  app.get('/api/health', (_req, res) => res.json({ ok: true, phase: table.phase }));

  app.get('/api/auth/nonce', (req, res) => {
    try {
      res.json(auth.nonce(String(req.query.wallet || '')));
    } catch (e) {
      res.status(400).json({ error: e.message });
    }
  });

  app.post('/api/auth/wallet', (req, res) => {
    try {
      const { wallet, nonce, signature, name } = req.body || {};
      const { token, user } = auth.verifyWallet(wallet, nonce, signature, name);
      res.json({ token, user: { id: user.id, name: user.name, wallet: user.wallet } });
    } catch (e) {
      res.status(401).json({ error: e.message });
    }
  });

  app.get('/api/rounds', (_req, res) => {
    res.json(db.prepare("SELECT id, started_at, ended_at, status, dealer_cards FROM rounds WHERE status IN ('settled','void') ORDER BY id DESC LIMIT 50").all());
  });

  // ---------- player sockets ----------
  io.on('connection', (socket) => {
    let user = null;
    const reply = (ack, fn) => {
      try {
        const out = fn();
        if (out instanceof Promise) out.then((v) => ack?.({ ok: true, ...v }), (e) => ack?.({ ok: false, error: e.message }));
        else ack?.({ ok: true, ...out });
      } catch (e) {
        ack?.({ ok: false, error: e.message });
      }
    };
    const bind = (u) => {
      user = u;
      if (!socketsByUser.has(u.id)) socketsByUser.set(u.id, new Set());
      socketsByUser.get(u.id).add(socket);
      return me();
    };
    const me = () => ({
      user: { id: user.id, name: user.name, wallet: user.wallet, guest: !!user.is_guest },
      balance: ledger.balance(user.id, cfg.currency),
    });
    const need = () => {
      if (!user) throw new Error('Sign in first.');
    };

    socket.emit('config', publicConfig());
    socket.emit('state', { ...table.snapshot(), online: io.engine.clientsCount });
    scheduleBroadcast();
    socket.emit('chatHistory', chat.messages);

    socket.on('auth', ({ token } = {}, ack) =>
      reply(ack, () => {
        const u = auth.userBySession(token);
        if (!u) throw new Error('Session expired.');
        const out = bind(u);
        socket.emit('actions', table.availableActions(u.id));
        return out;
      })
    );

    socket.on('guest', ({ name } = {}, ack) =>
      reply(ack, () => {
        if (!cfg.allowGuests) throw new Error('Guest play is off. Connect a wallet.');
        const { token, user: u } = auth.guest(name);
        return { token, ...bind(u) };
      })
    );

    socket.on('sit', ({ seat } = {}, ack) =>
      reply(ack, async () => {
        need();
        if (user.is_guest && (cfg.gateEnabled || !cfg.allowGuests)) throw new Error('Connect a wallet that holds the token to sit.');
        if (!user.is_guest) {
          const gate = await passesGate(user.wallet);
          if (!gate.ok) throw new Error(gate.reason);
        }
        table.sit(user, Number(seat));
        return {};
      })
    );

    socket.on('leave', (_p, ack) => reply(ack, () => (need(), table.leave(user.id), {})));
    socket.on('bet', ({ amount } = {}, ack) => reply(ack, () => (need(), table.setBet(user.id, Number(amount)), me())));
    socket.on('action', ({ act } = {}, ack) => reply(ack, () => (need(), table.action(user.id, String(act)), {})));

    socket.on('chat', ({ text } = {}, ack) =>
      reply(ack, () => {
        need();
        const msg = chat.post(user, text);
        io.emit('chat', msg);
        dealerNs.emit('chat', msg);
        return {};
      })
    );

    socket.on('disconnect', () => {
      if (!user) return;
      const set = socketsByUser.get(user.id);
      set?.delete(socket);
      if (set && set.size === 0) socketsByUser.delete(user.id);
    });
  });

  // ---------- dealer console ----------
  dealerNs.use((socket, next) => {
    if (socket.handshake.auth?.pin === cfg.dealerPin) return next();
    next(new Error('Wrong PIN'));
  });

  dealerNs.on('connection', (socket) => {
    const dealerUser = { id: 0, name: 'Dealer' };
    const run = (ack, fn) => {
      try {
        fn();
        ack?.({ ok: true });
      } catch (e) {
        ack?.({ ok: false, error: e.message });
      }
    };
    socket.emit('config', publicConfig());
    socket.emit('state', table.snapshot());
    socket.emit('chatHistory', chat.messages);

    // source is 'manual' today; a camera recogniser would send 'camera' after the dealer confirms.
    socket.on('card', ({ card, source } = {}, ack) => run(ack, () => table.dealCard(String(card), source === 'camera' ? 'camera' : 'manual')));
    socket.on('undo', (_p, ack) => run(ack, () => table.undoLastCard()));
    socket.on('void', (_p, ack) => run(ack, () => table.voidRound()));
    socket.on('closeBets', (_p, ack) => run(ack, () => table.closeBetting()));
    socket.on('autoDeal', ({ on } = {}, ack) => run(ack, () => table.setAutoDeal(on)));
    socket.on('chat', ({ text } = {}, ack) =>
      run(ack, () => {
        const msg = chat.post(dealerUser, text, { role: 'dealer' });
        io.emit('chat', msg);
        dealerNs.emit('chat', msg);
      })
    );
    socket.on('chatRemove', ({ id } = {}, ack) =>
      run(ack, () => {
        chat.remove(Number(id));
        io.emit('chatRemove', [Number(id)]);
        dealerNs.emit('chatRemove', [Number(id)]);
      })
    );
    socket.on('mute', ({ userId, minutes } = {}, ack) =>
      run(ack, () => {
        const ids = chat.mute(Number(userId), Math.min(Number(minutes) || 10, 60 * 24 * 30));
        io.emit('chatRemove', ids);
        dealerNs.emit('chatRemove', ids);
      })
    );
  });

  return { app, server, io, table, db, ledger };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { server } = createServer();
  server.listen(config.port, () => {
    console.log(`Live blackjack on http://localhost:${config.port}`);
    console.log(`  Player table:   http://localhost:${config.port}/`);
    console.log(`  Dealer console: http://localhost:${config.port}/dealer   (PIN from DEALER_PIN)`);
    if (config.dealerPin === '1234') console.log('  WARNING: change DEALER_PIN before going live.');
  });
}
