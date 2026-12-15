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
import { CURRENCIES } from './currencies.js';
import { Compliance } from './compliance.js';
import { Payments } from './payments.js';
import { Bankroll } from './bankroll.js';
import { Sweeper } from './sweep.js';
import { Players, AVATARS } from './players.js';
import { Drops } from './drops.js';
import { bonusOf } from './currencies.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export function createServer(cfg = config, { rpc, swapper, tokenBalance, tokenSupply } = {}) {
  const db = openDb(cfg.dbPath);
  const ledger = new Ledger(db);
  const auth = new Auth(db, ledger);
  const chat = new Chat({ db, config: cfg });
  const real = !!CURRENCIES[cfg.currency]?.real;
  if (real && cfg.currency !== 'USDC') throw new Error('Real-money tables run in USDC: set CURRENCY=USDC (players can still deposit SOL).');
  const compliance = new Compliance({ db, config: cfg, currency: cfg.currency });
  const payments = new Payments({
    db, ledger, compliance, config: cfg, rpc, swapper,
    onBalance: (uid) => pushBalance(uid),
    onDeposit: (uid, d) => {
      const text = d.status === 'swapping' ? `${+(d.lamports / 1e9).toFixed(4)} SOL received. Swapping it to USDC…` : `Deposit received: $${(d.credited / 1e6).toFixed(2)}${d.asset === 'SOL' ? ' (SOL swapped to USDC)' : ''}`;
      for (const s of socketsByUser.get(uid) || []) s.emit('event', { type: 'toast', text, kind: d.status === 'credited' ? 'win' : '' });
    },
  });
  const bankroll = new Bankroll({ db, config: cfg, payments });
  const sweeper = new Sweeper({ db, config: cfg, payments });
  const players = new Players({ db, ledger, config: cfg, real, tokenBalance, tokenSupply });
  payments.onFundingVerified = (uid) => {
    players.cache.delete(uid);
    for (const s of socketsByUser.get(uid) || []) s.emit('event', { type: 'toast', text: 'Deposit wallet confirmed. It is now locked to your account.' });
  };
  if (sweeper.creator) payments.ignoreSources.add(sweeper.creator.publicKey);
  const dynamic = real && payments.enabled && cfg.dynamicLimits;
  const countryByUser = new Map(); // last seen country per user (only used when geo-blocking is on)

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
    guard: (userId, extra) => {
      // Anyone signed in may play. Holding the token only unlocks perks (drops, tiers, VIP seat, cashback, Bet Behind).
      if (real) compliance.checkStake(userId, extra, countryByUser.get(userId));
    },
    onRoundStart: (roundId) => recheckHolders(roundId),
    limitsProvider: dynamic ? () => bankroll.limits() : null,
    onSettled: (list, roundId) => {
      for (const { userId, hands } of list) {
        const tier = players.cache.get(userId)?.info?.tier || null;
        const back = players.recordRound(userId, cfg.currency, hands, roundId, tier);
        if (back > 0) {
          pushBalance(userId);
          for (const s of socketsByUser.get(userId) || []) s.emit('event', { type: 'cashback', amount: back, tier });
        }
      }
    },
  });
  table.onVip = (text) => {
    const msg = chat.post({ id: 0, name: 'VIP seat' }, text, { role: 'system' });
    io.emit('chat', msg);
    dealerNs.emit('chat', msg);
  };
  function pushBalance(userId) {
    const balance = ledger.balance(userId, cfg.currency);
    const bonus = ledger.balance(userId, bonusOf(cfg.currency));
    for (const s of socketsByUser.get(userId) || []) s.emit('event', { type: 'balance', balance, bonus });
  }

  // Before every round: re-check each seated player's holding (balances older than 30 s are fetched again,
  // so the RPC sees at most one call per seat per round). Selling only takes away the holder perks:
  // the tier badge, free-bet drops and cashback. Nobody is stood up for it.
  async function recheckHolders(roundId) {
    if (!cfg.gateEnabled) return;
    for (const seat of [...table.seats]) {
      if (!seat || seat.leaving) continue;
      const u = players.get(seat.userId);
      if (!u) continue;
      const h = await players.holder(u, { maxAgeMs: 30_000 }).catch(() => null);
      if (!h || h.amount === null) continue; // a failed RPC call changes nothing
      if (table.roundId !== roundId || table.seats[table.seatOf(u.id)] !== seat) continue;
      const tier = h.ok ? h.tier : null;
      const vip = players.isVip(h);
      if (seat.vip !== vip) {
        seat.vip = vip; // a VIP who sells below the threshold can be bumped from the VIP seat
        table._changed();
      }
      if (seat.tier !== tier) {
        const lost = seat.tier && !tier;
        seat.tier = tier;
        seat.holder = !!tier;
        table._changed();
        for (const s of socketsByUser.get(u.id) || []) {
          s.emit('event', { type: 'holder', ...h });
          if (lost) s.emit('event', { type: 'toast', text: 'You no longer hold enough tokens for holder perks. You can keep playing.' });
        }
      }
    }
  }

  const drops = new Drops({
    db, ledger, config: cfg, table, players,
    priceUsd: () => null, // drops are in dollars
    // Creator-fee income since a time, in USDC: fees swapped in the bankroll wallet (on devnet, where
    // nothing is swapped, confirmed sweeps valued at the last SOL price).
    feeIncome: (since) => {
      if (!real) return 0;
      const swapped = db.prepare("SELECT COALESCE(SUM(usdc), 0) s FROM conversions WHERE wallet = 'bankroll' AND status = 'done' AND created_at >= ?").get(since).s;
      if (payments.swapper.mode === 'jupiter') return swapped;
      const lamports = db.prepare("SELECT COALESCE(SUM(lamports), 0) s FROM sweeps WHERE status = 'confirmed' AND created_at >= ?").get(since).s;
      return swapped + Math.floor((lamports / 1e9) * (payments.swapper.cached?.usd || 0) * 1e6);
    },
    bankroll: () => (dynamic ? bankroll.limits()?.bankroll ?? null : null),
    onDrop: (d) => {
      pushBalance(d.userId);
      io.emit('drop', { userId: d.userId, name: d.name, amount: d.amount, big: d.big });
      const msg = chat.post({ id: 0, name: 'Free bet drop' }, d.big ? `💥 BIG DROP: ${d.name} just got a free bet of ${fmtMinor(d.amount)}!` : `${d.name} just got a free bet of ${fmtMinor(d.amount)} 🎁`, { role: 'system' });
      io.emit('chat', msg);
      dealerNs.emit('chat', msg);
    },
  });
  const fmtMinor = (m) => {
    const c = CURRENCIES[cfg.currency];
    const v = m / 10 ** c.decimals;
    return c.symbol === '$' ? `$${v.toFixed(2)}` : `${+v.toFixed(4)} ${c.code}`;
  };
  if (!rpc) setInterval(() => { try { drops.tick(); } catch (e) { console.warn('drops:', e.message); } }, 5_000).unref();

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
      maxSkippedRounds: cfg.maxSkippedRounds,
      tokenMint: cfg.tokenMint,
      minHoldPct: players.rules().minPct,
      tiers: players.perks(),
      vipSeats: cfg.vipSeats,
      vipPct: cfg.vipSeats.length ? players.rules().vipPct : null,
      avatars: AVATARS,
      streamWhepUrl: cfg.streamWhepUrl,
      streamHlsUrl: cfg.streamHlsUrl,
      decisionSeconds: cfg.decisionSeconds,
      bettingSeconds: cfg.bettingSeconds,
      real,
      dynamicLimits: dynamic,
      payments: real ? { ...payments.info(), enabled: payments.enabled, minAge: cfg.minAge, limitIncreaseDelayHours: cfg.limitIncreaseDelayHours } : null,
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

  const api = (fn) => async (req, res) => {
    try {
      res.json((await fn(req, req.body || {})) ?? { ok: true });
    } catch (e) {
      res.status(e.status || 400).json({ error: e.message });
    }
  };
  const ip = (req) => String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
  app.post('/api/auth/register', (req, res) => {
    try {
      const { username, password } = req.body || {};
      const { token, user } = auth.register(username, password);
      res.json({ token, user: { id: user.id, name: user.name } });
    } catch (e) {
      res.status(400).json({ error: e.message });
    }
  });
  app.post('/api/auth/login', (req, res) => {
    try {
      const { username, password } = req.body || {};
      const { token, user } = auth.login(username, password, ip(req));
      res.json({ token, user: { id: user.id, name: user.name } });
    } catch (e) {
      res.status(401).json({ error: e.message });
    }
  });
  app.post('/api/auth/logout', (req, res) => {
    auth.logout(String(req.headers.authorization || '').replace(/^Bearer\s+/i, ''));
    res.json({ ok: true });
  });

  // ---------- profiles (any table) ----------
  const anyUser = (req) => {
    const u = auth.userBySession(String(req.headers.authorization || '').replace(/^Bearer\s+/i, ''));
    if (!u) throw Object.assign(new Error('Sign in first.'), { status: 401 });
    return u;
  };
  const refreshSeat = (u) => {
    const i = table.seatOf(u.id);
    if (i !== -1) {
      table.seats[i].name = u.name;
      table.seats[i].avatar = u.avatar || null;
      scheduleBroadcast();
    }
  };
  app.get('/api/profile', api(async (req) => players.profile(anyUser(req).id, cfg.currency, { own: true })));
  app.get('/api/profile/:id', api(async (req) => players.profile(Number(req.params.id), cfg.currency)));
  app.post('/api/profile', api(async (req, b) => {
    const u = players.setProfile(anyUser(req), { name: b.name, avatar: b.avatar });
    refreshSeat(u);
    return players.profile(u.id, cfg.currency, { own: true });
  }));

  // ---------- wallet (real money) ----------
  const sessionUser = (req) => {
    const token = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
    const u = auth.userBySession(token);
    if (!u) throw Object.assign(new Error('Sign in first.'), { status: 401 });
    if (!real) throw Object.assign(new Error('This table uses free chips.'), { status: 400 });
    countryByUser.set(u.id, compliance.countryFrom(req.headers));
    return u;
  };
  const busy = new Set(); // one slow wallet call per player at a time
  const once = (u, fn) => {
    if (busy.has(u.id)) throw new Error('Still working on your last request.');
    busy.add(u.id);
    return Promise.resolve().then(fn).finally(() => busy.delete(u.id));
  };

  app.get('/api/wallet', api(async (req) => {
    const u = sessionUser(req);
    const dep = payments.enabled ? payments.depositAddress(u) : null;
    const solUsd = await payments.swapper.solUsd().catch(() => null);
    return { ...payments.info(), solUsd, depositAddress: dep?.address || null, wallet: u.wallet || (u.funding_verified ? u.funding_wallet : null), kind: players.kind(u), fundingVerified: !!u.funding_verified, payoutWallet: players.payoutWallet(u), balance: ledger.balance(u.id, cfg.currency), limits: compliance.limits(u.id), ...payments.history(u.id) };
  }));
  app.post('/api/deposit/prepare', api((req, b) => {
    const u = sessionUser(req);
    return payments.prepareDeposit(u, b.amount, countryByUser.get(u.id), String(b.from || ''), b.asset === 'USDC' ? 'USDC' : 'SOL');
  }));
  app.post('/api/deposit/confirm', api((req, b) => {
    const u = sessionUser(req);
    return once(u, () => payments.confirmDeposit(u, String(b.signature || '')));
  }));
  app.post('/api/withdraw', api((req, b) => {
    const u = sessionUser(req);
    if (table.seatOf(u.id) !== -1 && table.phase !== 'IDLE' && table.phase !== 'BETTING') throw new Error('Wait for the round to finish.');
    return payments.requestWithdrawal(u, b.amount, b.asset === 'SOL' ? 'SOL' : 'USDC');
  }));
  app.post('/api/limits', api((req, b) => compliance.setLimits(sessionUser(req).id, b)));
  app.post('/api/break', api((req, b) => {
    const u = sessionUser(req);
    const until = compliance.exclude(u.id, Number(b.hours) * 3_600_000);
    if (table.seatOf(u.id) !== -1) table.leave(u.id);
    return { until };
  }));
  app.post('/api/confirm-age', api((req) => (compliance.confirmAge(sessionUser(req).id), { ok: true })));

  // ---------- admin (ADMIN_TOKEN) ----------
  const admin = (req) => {
    if (!cfg.adminToken || req.headers['x-admin-token'] !== cfg.adminToken) throw Object.assign(new Error('Not allowed.'), { status: 403 });
  };
  app.get('/api/admin/overview', api(async (req) => {
    admin(req);
    return {
      house: await payments.houseStatus().catch((e) => ({ ...payments.info(), error: e.message })),
      withdrawals: db.prepare('SELECT w.*, u.name FROM withdrawals w JOIN users u ON u.id = w.user_id ORDER BY (w.status = \'review\') DESC, w.id DESC LIMIT 50').all(),
      deposits: db.prepare('SELECT d.*, u.name FROM deposits d LEFT JOIN users u ON u.id = d.user_id ORDER BY d.id DESC LIMIT 50').all(),
    };
  }));
  app.post('/api/admin/withdrawals/:id/approve', api((req) => (admin(req), payments.approve(Number(req.params.id)), { ok: true })));
  app.post('/api/admin/deposits/:id/resolve', api((req, b) => (admin(req), payments.resolveDeposit(Number(req.params.id), b.usd))));
  app.post('/api/admin/withdrawals/:id/reject', api((req, b) => (admin(req), payments.reject(Number(req.params.id), b.note), { ok: true })));
  // KYC hook: a verification provider's webhook (or the admin) would set the level here.
  app.post('/api/admin/kyc', api((req, b) => {
    admin(req);
    compliance.row(Number(b.userId));
    db.prepare('UPDATE player_limits SET kyc_level = ? WHERE user_id = ?').run(Number(b.level) || 0, Number(b.userId));
    compliance.audit(Number(b.userId), 'kyc-level', { level: Number(b.level) || 0 });
  }));

  app.get('/api/admin/bankroll', api((req) => (admin(req), { ...bankroll.status(), sweeps: sweeper.list(), sweeper: sweeper.enabled ? sweeper.creator.publicKey : null })));
  app.post('/api/admin/bankroll', api((req, b) => (admin(req), bankroll.saveSettings(b))));
  app.get('/api/admin/holding', api((req) => (admin(req), players.rules())));
  app.post('/api/admin/holding', api((req, b) => {
    admin(req);
    const r = players.saveRules(b);
    io.emit('config', publicConfig());
    return r;
  }));
  app.get('/api/admin/drops', api((req) => (admin(req), drops.status())));
  app.post('/api/admin/drops', api((req, b) => (admin(req), drops.saveSettings(b))));
  app.post('/api/admin/drops/now', api((req) => (admin(req), { result: drops.dropNow(), ...drops.status() })));
  app.post('/api/admin/drops/manual', api((req, b) => (admin(req), { result: drops.dropManual(b.seat, b.usd), ...drops.status() })));

  if (dynamic) {
    bankroll.refresh();
    const t = setInterval(() => bankroll.refresh(), 20_000);
    t.unref();
  }
  if (real && sweeper.enabled && !rpc) {
    const t = setInterval(async () => {
      await sweeper.run().catch((e) => console.warn('sweep:', e.message));
      await payments.convertSol('bankroll').catch((e) => console.warn('convert:', e.message)); // creator fees -> USDC
    }, cfg.sweepMinutes * 60_000);
    t.unref();
  }
  if (real && payments.enabled && !rpc) {
    const scan = setInterval(() => {
      payments.scanDepositAddresses().catch((e) => console.warn('deposit address scan:', e.message));
    }, cfg.depositScanSeconds * 1000);
    const pay = setInterval(() => payments.processWithdrawals().catch((e) => console.warn('withdrawals:', e.message)), 20_000);
    scan.unref();
    pay.unref();
    if (payments.split) setInterval(() => payments.settle().catch((e) => console.warn('settle:', e.message)), cfg.settleMinutes * 60_000).unref();
  }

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
      countryByUser.set(u.id, compliance.countryFrom(socket.handshake.headers));
      if (real && cfg.realityCheckMinutes > 0 && !socket.data.reality) {
        const started = Date.now();
        socket.data.reality = setInterval(() => socket.emit('event', { type: 'reality', minutes: Math.round((Date.now() - started) / 60000) }), cfg.realityCheckMinutes * 60000);
        socket.data.reality.unref?.();
      }
      // Token check in the background; the badge and seat access update when it answers.
      if (!u.is_guest) players.holder(u).then((h) => socket.emit('event', { type: 'holder', ...h })).catch(() => {});
      return me();
    };
    const fresh = () => (user = players.get(user.id) || user);
    const me = () => ({
      user: {
        id: user.id, name: user.name, wallet: user.wallet, guest: !!user.is_guest, kind: players.kind(user),
        username: user.username || null, avatar: user.avatar || null, fundingWallet: user.funding_wallet || null,
        tier: players.cache.get(user.id)?.info?.tier || null,
      },
      balance: ledger.balance(user.id, cfg.currency),
      bonus: ledger.balance(user.id, bonusOf(cfg.currency)),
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
        if (!cfg.allowGuests) throw new Error('Guest mode is off. Connect a wallet or create an account.');
        const { token, user: u } = auth.guest(name);
        return { token, ...bind(u) };
      })
    );

    // Guests watch and chat. Anyone signed in can sit and bet; holding the token unlocks the perks,
    // and Bet Behind is for holders without a seat.
    const mayPlay = async ({ holderOnly = false } = {}) => {
      need();
      fresh();
      if (user.is_guest) throw new Error('Guests can watch and chat. Connect a wallet or create an account to play.');
      if (real) compliance.canPlay(user.id, countryByUser.get(user.id));
      const h = await players.holder(user).catch(() => ({ ok: false, tier: null, reason: 'Could not check your token balance. Try again shortly.' }));
      socket.emit('event', { type: 'holder', ...h });
      if (holderOnly && !h.ok) throw new Error('Bet Behind is a holder perk. ' + (h.reason || ''));
      return h;
    };

    socket.on('sit', ({ seat } = {}, ack) =>
      reply(ack, async () => {
        const h = await mayPlay();
        const i = Number(seat);
        const tier = h.ok ? h.tier : null;
        table.sit({ ...user, tier, vip: players.isVip(h) }, i); // anyone may sit in the VIP seat while it's free
        return {};
      })
    );
    // VIP holders (vipPct % of supply or more) can claim the VIP seat between rounds.
    socket.on('claimVip', ({ seat } = {}, ack) =>
      reply(ack, async () => {
        const h = await mayPlay();
        if (!players.isVip(h)) throw new Error(`Claiming the VIP seat needs at least ${players.rules().vipPct}% of the token supply. You can still sit there when it's free.`);
        const status = table.claimVip({ ...user, tier: h.tier, vip: true }, Number(seat));
        return { status };
      })
    );
    socket.on('cancelVip', (_p, ack) => reply(ack, () => (need(), table.cancelVipClaim(user.id), {})));

    socket.on('leave', (_p, ack) => reply(ack, () => (need(), table.leave(user.id), {})));
    socket.on('bet', ({ amount } = {}, ack) => reply(ack, () => (need(), table.setBet(user.id, Number(amount)), me())));
    socket.on('behind', ({ seat, amount } = {}, ack) =>
      reply(ack, async () => {
        await mayPlay({ holderOnly: true });
        table.betBehind(user, Number(seat), Number(amount));
        return me();
      })
    );
    socket.on('action', ({ act } = {}, ack) => reply(ack, () => (need(), table.action(user.id, String(act)), {})));

    socket.on('chat', ({ text } = {}, ack) =>
      reply(ack, () => {
        need();
        fresh();
        const msg = chat.post({ ...user, tier: players.cache.get(user.id)?.info?.tier || null }, text);
        io.emit('chat', msg);
        dealerNs.emit('chat', msg);
        return {};
      })
    );

    socket.on('disconnect', () => {
      clearInterval(socket.data.reality);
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

  return { app, server, io, table, db, ledger, payments, compliance, bankroll, sweeper, players, auth, drops };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { server } = createServer();
  server.listen(config.port, () => {
    console.log(`Live blackjack on http://localhost:${config.port}`);
    console.log(`  Player table:   http://localhost:${config.port}/`);
    console.log(`  Dealer console: http://localhost:${config.port}/dealer   (PIN from DEALER_PIN)`);
    if (config.dealerPin === '1234') console.log('  WARNING: change DEALER_PIN before going live.');
    if (CURRENCIES[config.currency]?.real) {
      console.log(`  USDC cashier on ${config.solanaNetwork} (SOL deposits: ${config.swapMode === 'jupiter' ? 'swapped with Jupiter' : 'simulated swap, devnet only'}). Admin: http://localhost:${config.port}/admin`);
      if (!config.houseSecretKey) console.log('  WARNING: HOUSE_SECRET_KEY is empty, deposits and withdrawals are off. Run: npm run house');
      else if (!config.playerFundsSecretKey) console.log('  WARNING: PLAYER_FUNDS_SECRET_KEY is empty, so player money and the house bankroll share one wallet. Run: npm run house');
      if (!config.adminToken) console.log('  WARNING: ADMIN_TOKEN is empty, the admin page is off.');
    }
  });
}
