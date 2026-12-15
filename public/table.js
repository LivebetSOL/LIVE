/* Player table client. The server is authoritative: this file only renders state and sends intents. */
(function () {
  const { cardEl, chipEl, toChips, fmt, handLabel, b58encode, playWhep, sfx } = window.BJ;
  const $ = (id) => document.getElementById(id);
  const socket = io();
  const store = {
    get: (k) => { try { return localStorage.getItem(k); } catch { return null; } },
    set: (k, v) => { try { localStorage.setItem(k, v); } catch {} },
    del: (k) => { try { localStorage.removeItem(k); } catch {} },
  };

  let cfg = null;
  let state = null;
  let me = null; // { user, balance }
  let actions = [];
  let selectedChip = null;
  let betStack = []; // chips added this betting phase (for undo)
  let clockOffset = 0;
  let lastRoundId = null;
  let streak = 0;

  // Simple generated avatar: initials on a colour picked from the name.
  const HUES = [190, 265, 320, 150, 220, 290, 30, 170];
  const tierIdx = (t) => (cfg && t ? cfg.tiers.findIndex((x) => x.name === t) : -1);
  const tierCls = (t) => { const i = tierIdx(t); return i < 0 ? '' : 't' + Math.min(3, i); };
  function avatar(name, emoji, tier) {
    const el = document.createElement('i');
    el.className = 'ava';
    if (emoji) {
      el.classList.add('emoji');
      if (tier) el.classList.add(tierCls(tier));
      el.textContent = emoji;
      return el;
    }
    let h = 0;
    for (const ch of String(name)) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
    const hue = HUES[h % HUES.length];
    el.style.background = `linear-gradient(135deg, hsl(${hue} 90% 62%), hsl(${(hue + 50) % 360} 85% 45%))`;
    el.textContent = String(name).replace(/[^\p{L}\p{N}]/gu, '').slice(0, 2).toUpperCase() || '?';
    return el;
  }

  // ---------- connection ----------
  socket.on('config', (c) => {
    cfg = c;
    $('brandName').textContent = c.brandName;
    $('loginBrand').textContent = c.brandName;
    $('tableName').textContent = c.tableName;
    $('tableLimits').textContent = `${c.tableName} · Min ${fmt(Math.round(c.minBet * 10 ** c.currency.decimals), c.currency)} · Max ${fmt(Math.round(c.maxBet * 10 ** c.currency.decimals), c.currency)}`;
    document.title = `${c.brandName} · Live Blackjack`;
    selectedChip = selectedChip ?? c.chips[1] ?? c.chips[0];
    renderChips();
    setupStream();
    $('gateNote').textContent = c.gateEnabled || c.demo
      ? `Anyone with an account can play. Token holders (at least ${c.minHoldPct}% of the supply) also get free-bet drops, a tier badge and Bet Behind, and big holders (${c.vipPct ?? 1}%+) can claim the VIP seat: connect the wallet that holds it, or make your first deposit from it.${c.demo ? ' The preview has a sample deposit button.' : ''} Guests can watch and chat.`
      : 'Connect a wallet or create an account to play. Guests can watch and chat.';
    $('guestBox').style.display = c.allowGuests ? '' : 'none';
    if (c.demo) {
      $('dealerBtn').classList.remove('hidden');
      $('adminBtn').classList.remove('hidden');
      $('demoAdmin').classList.remove('hidden');
    }
    tryResume();
  });

  const SPEAKER_ON = '<svg viewBox="0 0 24 24" width="18" height="18"><path fill="currentColor" d="M4 9v6h4l5 4V5L8 9H4zm12.5 3a4.5 4.5 0 0 0-2.5-4v8a4.5 4.5 0 0 0 2.5-4zM14 3.2v2.1a7 7 0 0 1 0 13.4v2.1a9 9 0 0 0 0-17.6z"/></svg>';
  const SPEAKER_OFF = '<svg viewBox="0 0 24 24" width="18" height="18"><path fill="currentColor" d="M4 9v6h4l5 4V5L8 9H4zm12.6 3 2.7-2.7-1.4-1.4-2.7 2.7-2.7-2.7-1.4 1.4 2.7 2.7-2.7 2.7 1.4 1.4 2.7-2.7 2.7 2.7 1.4-1.4z"/></svg>';
  const paintSound = () => ($('soundBtn').innerHTML = sfx.on ? SPEAKER_ON : SPEAKER_OFF);
  paintSound();
  $('soundBtn').onclick = () => { sfx.toggle(); paintSound(); sfx.click(); };
  document.addEventListener('pointerdown', () => sfx.unlock(), { once: true });

  // Preview build: the dealer console and a demo admin page open in a side panel.
  const openPanel = (page) => {
    const p = $('dealerPanel');
    const f = $('dealerFrame');
    const same = f.dataset.page === page;
    if (!same) { f.src = page; f.dataset.page = page; }
    p.classList.toggle('wide', page === 'admin.html');
    p.classList.toggle('hidden', same && !p.classList.contains('hidden'));
  };
  $('dealerBtn').onclick = () => openPanel('dealer.html');
  $('adminBtn').onclick = () => openPanel('admin.html');
  $('dealerClose').onclick = () => $('dealerPanel').classList.add('hidden');

  let cardCount = 0;
  socket.on('state', (s) => {
    clockOffset = s.serverNow - Date.now();
    const n = s.dealer.cards.length + s.seats.reduce((a, x) => a + (x ? x.hands.reduce((b, h) => b + h.cards.length, 0) : 0), 0);
    if (n > cardCount) sfx.card();
    cardCount = n;
    if (state && state.phase === 'BETTING' && s.phase === 'DEALING') sfx.closed();
    if (s.roundId !== lastRoundId && s.phase === 'BETTING') {
      betStack = [];
      lastRoundId = s.roundId;
    }
    state = s;
    render();
  });

  socket.on('actions', (a) => {
    if (a.length && !actions.length) sfx.turn();
    actions = a;
    acted = false;
    renderDecision();
  });

  socket.on('event', (ev) => {
    if (ev.type === 'balance' && me) {
      const before = me.bonus || 0;
      me.balance = ev.balance;
      if (ev.bonus !== undefined) me.bonus = ev.bonus;
      if ((me.bonus || 0) > before) { $('bonusPill').classList.remove('pop'); void $('bonusPill').offsetWidth; $('bonusPill').classList.add('pop'); }
      renderBottom();
      window.BJWallet?.refresh();
    } else if (ev.type === 'holder' && me) {
      me.holder = ev;
      me.user.tier = ev.tier;
      renderBottom();
      window.BJProfile?.holder(ev);
    } else if (ev.type === 'cashback') {
      toast(`${ev.tier} cashback: ${fmt(ev.amount, cfg.currency)} back`, 'win');
    } else if (ev.type === 'reality') window.BJWallet?.reality(ev.minutes); else if (ev.type === 'toast') toast(ev.text);
    else if (ev.type === 'result') {
      const bj = ev.hands.includes('blackjack');
      if (bj) sfx.blackjack(); else if (ev.net > 0) sfx.win(); else if (ev.net === 0) sfx.push(); else sfx.lose();
      floatAmount(ev.net, bj);
      streak = ev.net > 0 ? streak + 1 : ev.net < 0 ? 0 : streak;
      $('streakN').textContent = streak;
      $('streak').classList.toggle('hidden', streak < 1);
      if (ev.behind) {
        if (ev.net > 0) toast(`Bet Behind on ${ev.seatName}: you win ${fmt(ev.net, cfg.currency)}`, 'win');
        else if (ev.net === 0) toast(`Bet Behind on ${ev.seatName}: push`);
        else toast(`Bet Behind on ${ev.seatName}: lost ${fmt(-ev.net, cfg.currency)}`, 'lose');
        return;
      }
      if (ev.net > 0) toast(`You win ${fmt(ev.net, cfg.currency)}${ev.free ? ' with your free bet' : ''}`, 'win');
      else if (ev.net === 0 && ev.free) toast(ev.hands.includes('push') ? 'Push. Your free bet is back.' : 'Free bet lost. Better luck next drop.');
      else if (ev.net === 0) toast('Push. Stake returned.');
      else toast(`Dealer wins this one (${fmt(-ev.net, cfg.currency)})`, 'lose');
    }
  });

  socket.on('drop', (d) => {
    const mine = me && d.userId === me.user.id;
    if (mine) sfx.blackjack();
    const el = document.createElement('div');
    el.id = 'dropBanner';
    el.innerHTML = `<b></b><span></span>`;
    el.querySelector('b').textContent = '🎁 ' + (mine ? 'Free bet!' : 'Free bet drop');
    el.querySelector('span').textContent = mine
      ? `You got ${fmt(d.amount, cfg.currency)} to bet. Winnings are yours to keep.`
      : `${d.name} got ${fmt(d.amount, cfg.currency)}. Holders at the table can get the next one.`;
    document.getElementById('dropBanner')?.remove();
    document.body.appendChild(el);
    setTimeout(() => el.remove(), 4200);
  });

  socket.on('connect', () => tryResume());
  socket.on('disconnect', () => setPhaseLabel('RECONNECTING'));

  function tryResume() {
    const token = store.get('bj_token');
    if (!token) return showLogin();
    socket.emit('auth', { token }, (r) => {
      if (r.ok) {
        me = r;
        hideLogin();
        renderAll();
      } else {
        store.del('bj_token');
        showLogin();
      }
    });
  }

  // ---------- login ----------
  function showLogin() {
    $('login').classList.remove('hidden');
  }
  function hideLogin() {
    $('login').classList.add('hidden');
  }
  $('login').addEventListener('click', (e) => {
    if (e.target.id === 'login') hideLogin(); // click outside: watch as spectator
  });
  $('loginClose').onclick = hideLogin;

  async function account(kind) {
    $('loginErr').textContent = '';
    try {
      const res = await fetch('/api/auth/' + kind, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ username: $('acctUser').value.trim(), password: $('acctPass').value }),
      });
      const j = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(j.error || 'Something went wrong.');
      store.set('bj_token', j.token);
      $('acctPass').value = '';
      if (kind === 'register') toast(`Welcome, ${j.user.name}! Your account is ready.`, 'win');
      tryResume();
    } catch (e) {
      $('loginErr').textContent = e.message;
    }
  }
  $('acctForm').onsubmit = (e) => { e.preventDefault(); account('login'); };
  $('acctRegister').onclick = () => account('register');
  // preview only: the ready-made admin account (2% of the supply)
  $('demoAdmin').onclick = () => { $('acctUser').value = 'admin'; $('acctPass').value = 'admin123'; account('login'); };

  $('loginGuest').onclick = () => {
    socket.emit('guest', { name: $('acctUser').value }, (r) => {
      if (!r.ok) return ($('loginErr').textContent = r.error);
      store.set('bj_token', r.token);
      me = r;
      hideLogin();
      renderAll();
    });
  };

  async function connectPhantom() {
    if (cfg?.demo) {
      $('loginErr').textContent = 'Wallet sign-in works once this runs on your own server. In the preview, create an account and use the sample deposit.';
      return toast('Wallet sign-in works on your own server. In the preview, create an account instead.');
    }
    const provider = window.phantom?.solana || (window.solana?.isPhantom ? window.solana : null);
    if (!provider) {
      window.open('https://phantom.app/', '_blank', 'noopener');
      return;
    }
    try {
      const { publicKey } = await provider.connect();
      const wallet = publicKey.toString();
      const n = await (await fetch('/api/auth/nonce?wallet=' + encodeURIComponent(wallet))).json();
      if (n.error) throw new Error(n.error);
      const signed = await provider.signMessage(new TextEncoder().encode(n.message), 'utf8');
      const res = await fetch('/api/auth/wallet', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ wallet, nonce: n.nonce, signature: b58encode(signed.signature) }),
      });
      const j = await res.json();
      if (!res.ok) throw new Error(j.error);
      store.set('bj_token', j.token);
      tryResume();
    } catch (e) {
      $('loginErr').textContent = e.message || 'Wallet sign-in cancelled.';
      showLogin();
    }
  }
  $('loginPhantom').onclick = connectPhantom;
  $('walletBtn').onclick = () => {
    if (me && !me.user.guest) window.BJProfile?.open();
    else showLogin();
  };
  window.BJ.signOut = () => {
    const t = store.get('bj_token');
    fetch('/api/auth/logout', { method: 'POST', headers: { authorization: 'Bearer ' + t } }).catch(() => {});
    store.del('bj_token');
    location.reload();
  };

  // ---------- stream ----------
  let streamStarted = false;
  function setupStream() {
    if (streamStarted) return;
    streamStarted = true;
    const v = $('stream');
    const showVideo = () => {
      $('placeholder').classList.add('hidden');
      $('app').classList.add('live');
      $('unmute').classList.remove('hidden');
    };
    if (cfg.streamWhepUrl) {
      playWhep(v, cfg.streamWhepUrl).then(() => v.addEventListener('playing', showVideo, { once: true }), (e) => console.warn('stream', e));
    } else if (cfg.streamHlsUrl && v.canPlayType('application/vnd.apple.mpegurl')) {
      v.src = cfg.streamHlsUrl;
      v.addEventListener('playing', showVideo, { once: true });
    }
    $('unmute').onclick = () => {
      v.muted = !v.muted;
      $('unmute').textContent = v.muted ? 'Video sound off' : 'Video sound on';
    };
  }

  // ---------- betting ----------
  /** The largest stake one chip may add right now: the table's max bet, and what the player has. */
  function chipCap() {
    let cap = state?.limits?.max ?? minor(cfg.maxBet);
    if (me && !me.user.guest) cap = Math.min(cap, (me.balance || 0) + (me.bonus || 0));
    return cap;
  }

  let chipKey = '';
  let warnedRound = null;
  function renderChips() {
    const cap = chipCap();
    const usable = cfg.chips.filter((c) => minor(c) <= cap);
    // a chip that can no longer be bet hands the selection to the biggest one that can
    if (!usable.includes(selectedChip) && usable.length) selectedChip = usable[usable.length - 1];
    const key = cap + '|' + selectedChip + '|' + cfg.chips.join();
    if (key === chipKey) return;
    chipKey = key;
    const tray = $('chipTray');
    tray.innerHTML = '';
    cfg.chips.forEach((c) => {
      const b = document.createElement('button');
      const off = minor(c) > cap;
      b.className = 'chip' + (c === selectedChip && !off ? ' sel' : '') + (off ? ' off' : '');
      b.disabled = off;
      b.title = off ? `Above the ${fmt(cap, cfg.currency)} you can bet right now` : fmt(minor(c), cfg.currency) + ' chip';
      const face = chipEl(c, cfg.chips);
      b.appendChild(face);
      b.onclick = () => {
        selectedChip = c;
        sfx.click();
        renderChips();
      };
      tray.appendChild(b);
    });
  }

  const minor = (major) => Math.round(major * 10 ** cfg.currency.decimals);
  const mySeatIdx = () => (state && me ? state.seats.findIndex((s) => s && s.userId === me.user.id) : -1);

  function sendBet(amount, onFail) {
    socket.emit('bet', { amount }, (r) => {
      if (r.ok) sfx.chip();
      if (!r.ok) {
        toast(r.error, 'lose');
        if (/Not enough balance/.test(r.error)) window.BJWallet?.open('deposit');
        onFail && onFail();
      }
    });
  }

  function addChip() {
    if (!state || state.phase !== 'BETTING') return toast('Wait for the next betting round.');
    const seat = state.seats[mySeatIdx()];
    const amt = minor(selectedChip);
    betStack.push(amt);
    sendBet(seat.bet + amt, () => betStack.pop());
  }

  $('undoBtn').onclick = () => {
    const seat = state?.seats[mySeatIdx()];
    if (!seat || state.phase !== 'BETTING' || !betStack.length) return;
    const amt = betStack.pop();
    sendBet(Math.max(0, seat.bet - amt));
  };
  $('repeatBtn').onclick = () => {
    const seat = state?.seats[mySeatIdx()];
    if (!seat || state.phase !== 'BETTING' || !seat.lastBet) return;
    betStack = [seat.lastBet];
    sendBet(seat.lastBet);
  };
  $('doubleBetBtn').onclick = () => {
    const seat = state?.seats[mySeatIdx()];
    if (!seat || state.phase !== 'BETTING' || !seat.bet) return;
    betStack.push(seat.bet);
    sendBet(seat.bet * 2, () => betStack.pop());
  };
  $('leaveBtn').onclick = () => socket.emit('leave', {}, (r) => !r.ok && toast(r.error));

  // ---------- decisions ----------
  // Before your turn the bar buttons work as pre-decisions: tap one to queue it, tap again to clear.
  // It is sent the moment your turn starts. It clears when your hand changes, so it never acts on a
  // hand you haven't seen. If your turn starts with nothing queued, big buttons appear mid-screen.
  let pre = null; // { act, key }
  let acted = false; // an action is on its way; ignore the old action list until the server answers
  const CARD_VAL = (c) => { const r = c.slice(0, -1); return r === 'A' ? 11 : ['K', 'Q', 'J'].includes(r) ? 10 : Number(r); };

  function myOpenHand() {
    const seat = state && state.seats[mySeatIdx()];
    if (!seat || !['DEALING', 'PLAYING'].includes(state.phase)) return null;
    const hi = seat.hands.findIndex((h) => !h.done && !h.blackjack && h.value.total < 21);
    if (hi === -1) return null;
    const hand = seat.hands[hi];
    if (hand.cards.length < 2) return null;
    return { seat, hand, hi, key: state.roundId + ':' + hi + ':' + hand.cards.join(',') };
  }

  function preOptions(o) {
    const acts = ['hit', 'stand'];
    const bal = me ? me.balance : 0;
    const firstA = o.hand.fromSplit && o.hand.cards[0].startsWith('A');
    if (o.hand.cards.length === 2 && !o.hand.doubled && !firstA && bal >= o.hand.bet) acts.push('double');
    if (o.hand.cards.length === 2 && o.seat.hands.length === 1 && CARD_VAL(o.hand.cards[0]) === CARD_VAL(o.hand.cards[1]) && bal >= o.hand.bet) acts.push('split');
    return acts;
  }

  function sendAction(act) {
    sfx.click();
    pre = null;
    acted = true;
    document.querySelectorAll('.dec').forEach((x) => (x.disabled = true));
    $('bigDecision').classList.add('hidden');
    socket.emit('action', { act }, (r) => {
      if (!r.ok) { toast(r.error); acted = false; renderDecision(); }
    });
  }

  document.querySelectorAll('#decision .dec').forEach((b) => {
    b.onclick = () => {
      const act = b.dataset.act;
      if (actions.length && !acted) return sendAction(act);
      const o = myOpenHand();
      if (!o) return;
      sfx.click();
      pre = pre && pre.act === act ? null : { act, key: o.key };
      renderDecision();
    };
  });
  document.querySelectorAll('#bigDecision .dec').forEach((b) => (b.onclick = () => sendAction(b.dataset.act)));

  function renderDecision() {
    const myTurn = actions.length > 0 && !acted;
    const o = myTurn ? null : myOpenHand();
    if (pre && (!o || o.key !== pre.key) && !myTurn) pre = null;

    if (myTurn && pre) {
      const act = pre.act;
      pre = null;
      if (actions.includes(act)) return sendAction(act);
      toast(`${act[0].toUpperCase() + act.slice(1)} isn't possible now. Pick again.`);
    }

    const preMode = !myTurn && !!o;
    const allowed = myTurn ? actions : preMode ? preOptions(o) : [];
    $('decision').classList.toggle('active', myTurn);
    $('decision').classList.toggle('pre', preMode);
    document.querySelectorAll('#decision .dec').forEach((b) => {
      b.disabled = !allowed.includes(b.dataset.act);
      b.classList.toggle('chosen', !!pre && pre.act === b.dataset.act);
    });
    $('preHint').textContent = preMode ? (pre ? `${pre.act[0].toUpperCase() + pre.act.slice(1)} is queued for your turn` : 'Pre-select your move') : '';

    const big = $('bigDecision');
    const wasHidden = big.classList.contains('hidden');
    big.classList.toggle('hidden', !myTurn);
    if (myTurn) {
      const o2 = (() => { const seat = state.seats[mySeatIdx()]; return seat && state.turn ? seat.hands[state.turn.hand] : null; })();
      $('bigHand').textContent = o2 ? `Your hand: ${handLabel(o2.value)}` : 'Your turn';
      big.querySelectorAll('.dec').forEach((b) => {
        b.disabled = !actions.includes(b.dataset.act);
        b.classList.toggle('gone', !actions.includes(b.dataset.act));
      });
      if (wasHidden) big.classList.remove('pop'), void big.offsetWidth, big.classList.add('pop');
    }
  }

  // ---------- render ----------
  function renderAll() {
    render();
    renderBottom();
  }

  function render() {
    if (!state || !cfg) return;
    renderStatus();
    renderDealer();
    renderSeats();
    renderHistory();
    renderBottom();
    renderDecision();
    $('tableMessage').textContent = state.message || '';
  }

  const PHASE_LABEL = {
    IDLE: 'Take a seat',
    BETTING: 'Place your bet',
    DEALING: 'Dealing',
    PLAYING: 'Decisions',
    DEALER: 'Dealer plays',
    RESULT: 'Results',
  };
  function setPhaseLabel(t) {
    $('phaseLabel').textContent = t;
  }

  function renderStatus() {
    setPhaseLabel(PHASE_LABEL[state.phase] || state.phase);
    $('phaseSub').textContent = state.phase === 'PLAYING' && state.turn ? (state.seats[state.turn.seat]?.name || '') + ' to act' : state.phase === 'BETTING' ? 'Bets close soon' : '';
    if (state.online) $('onlineN').textContent = state.online;
  }

  function renderDealer() {
    const box = $('dealerCards');
    syncCards(box, state.dealer.cards);
    const v = $('dealerValue');
    v.textContent = handLabel(state.dealer.value);
    v.classList.toggle('hidden', state.dealer.cards.length === 0);
    v.classList.toggle('bust', state.dealer.value.total > 21);
    $('dealerArea').classList.toggle('pending', !!state.pending?.dealer);
  }

  // Only append new cards so existing ones do not re-animate.
  function syncCards(box, cards) {
    const have = [...box.children].map((c) => c.dataset.code);
    if (have.length > cards.length || have.some((c, i) => c !== cards[i])) {
      box.innerHTML = '';
    }
    for (let i = box.children.length; i < cards.length; i++) {
      const el = cardEl(cards[i]);
      el.dataset.code = cards[i];
      el.style.setProperty('--i', i);
      el.classList.add('deal-in');
      box.appendChild(el);
    }
  }

  // Seat geometry, in fractions of the studio picture: an arc along the near edge of the felt.
  // Seat 1 is on the dealer's left (the player's right), seat 7 on the far left.
  const isPhone = () => window.innerWidth <= 760;
  function seatPos(i) {
    const a = (Math.PI * (14 + (i * 152) / 6)) / 180; // 14°..166°
    return isPhone()
      ? { x: 0.5 + 0.15 * Math.cos(a), y: 0.71 + 0.16 * Math.sin(a) }
      : { x: 0.5 + 0.405 * Math.cos(a), y: 0.722 + 0.122 * Math.sin(a) };
  }

  // Size #scene to the 16:9 studio picture and publish sizes as CSS variables.
  function layout() {
    const VW = window.innerWidth;
    const VH = window.innerHeight;
    const root = document.documentElement.style;
    let w, h, left, top;
    if (isPhone()) {
      h = VH - 150 - 46;
      w = (h * 16) / 9;
      left = (VW - w) / 2;
      top = 46;
    } else {
      h = Math.min(VH, (VW * 9) / 16);
      w = (h * 16) / 9;
      left = (VW - w) / 2;
      top = Math.max(0, Math.min(56, VH - 88 - h * 0.9));
    }
    const sc = $('scene').style;
    sc.left = left + 'px';
    sc.top = top + 'px';
    sc.width = w + 'px';
    sc.height = h + 'px';
    root.setProperty('--sw', w + 'px');
    root.setProperty('--cw', (isPhone() ? w * 0.03 : w * 0.03) + 'px');
    root.setProperty('--rw', (isPhone() ? w * 0.04 : w * 0.064) + 'px');
    const chatW = Math.round(Math.max(260, Math.min(380, VW * 0.21)));
    root.setProperty('--chat-w', chatW + 'px');
    root.setProperty('--chat-h', Math.max(200, Math.round(top + h * 0.58 - 72)) + 'px');
    [...$('seats').children].forEach((el, i) => {
      const p = seatPos(i);
      el.style.left = p.x * 100 + '%';
      el.style.top = p.y * 100 + '%';
    });
  }
  window.addEventListener('resize', layout);
  layout();

  function renderSeats() {
    const wrap = $('seats');
    const mine = mySeatIdx();
    if (wrap.children.length !== 7) {
      wrap.innerHTML = '';
      for (let i = 0; i < 7; i++) {
        const el = document.createElement('div');
        el.className = 'seat';
        const p = seatPos(i);
        el.style.left = p.x * 100 + '%';
        el.style.top = p.y * 100 + '%';
        el.innerHTML = `<div class="hands"></div><button class="spot" title="Seat ${i + 1}"><span class="ring"></span><span class="sit-label">Sit</span><span class="stack"></span></button><span class="spot-amt"></span><div class="bb-wrap"><button class="bb">+ Bet behind</button><button class="bb-x" title="Take your Bet Behind back">×</button></div><button class="claim" title="VIP holders can take the VIP seat between rounds">👑 Claim VIP seat</button><span class="vip-crown">👑 VIP</span><span class="bb-count"></span><div class="tag"><span class="ava-slot"></span><div class="who"><div class="seat-name"></div><span class="holder">Holder</span></div></div>`;
        el.querySelector('.tag').onclick = () => { const s = state.seats[i]; if (s) window.BJProfile?.peek(s.userId, el.querySelector('.tag')); };
        el.classList.toggle('vip', (cfg.vipSeats || []).includes(i));
        el.querySelector('.spot').onclick = () => onSpot(i);
        el.querySelector('.bb').onclick = () => betBehind(i, +1);
        el.querySelector('.bb-x').onclick = () => betBehind(i, 0);
        el.querySelector('.claim').onclick = () => claimVip(i);
        wrap.appendChild(el);
      }
    }
    state.seats.forEach((s, i) => {
      const el = wrap.children[i];
      const behind = (state.behind || []).filter((b) => b.seat === i);
      const mineB = me && behind.find((b) => b.userId === me.user.id);
      const canBB = !!(s && me && mine === -1 && state.phase === 'BETTING' && !s.leaving && (!cfg.gateEnabled || me.holder?.ok)); // holders without a seat only
      el.classList.toggle('can-bb', canBB);
      el.querySelector('.bb').textContent = mineB ? `Behind ${fmt(mineB.amount, cfg.currency)} +` : '+ Bet behind';
      el.querySelector('.bb-x').style.display = mineB && state.phase === 'BETTING' ? '' : 'none';
      const total = behind.reduce((a, b) => a + b.amount, 0);
      el.querySelector('.bb-count').textContent = behind.length ? `${behind.length} behind · ${fmt(total, cfg.currency)}` : '';
      el.classList.toggle('my-bb', !!mineB);
      // VIP seat: a VIP sitting there glows gold and can't be bumped; other VIPs can claim it between rounds
      const vipSeat = (cfg.vipSeats || []).includes(i);
      const claim = vipSeat && (state.vipClaims || []).find((c) => c.seat === i);
      const between = ['IDLE', 'BETTING', 'RESULT'].includes(state.phase);
      el.classList.toggle('vip-on', !!(vipSeat && s && s.vip && !s.leaving));
      const showClaim = vipSeat && s && !s.vip && i !== mine && me && !me.user.guest && amVip() && between;
      el.classList.toggle('can-claim', !!(showClaim || (claim && me && claim.userId === me.user.id)));
      el.querySelector('.claim').textContent = claim && me && claim.userId === me.user.id ? '⏳ Waiting for a free seat · cancel' : claim ? `👑 ${claim.name} is waiting` : '👑 Claim VIP seat';
      el.classList.toggle('empty', !s);
      el.classList.toggle('locked', !s && mine !== -1);
      el.classList.toggle('mine', i === mine);
      el.classList.toggle('turn', state.turn?.seat === i);
      el.classList.toggle('pending', state.pending?.seat === i);
      const name = el.querySelector('.seat-name');
      const amt = el.querySelector('.spot-amt');
      const hands = el.querySelector('.hands');
      if (!s) {
        name.textContent = '';
        el.querySelector('.tag').style.display = 'none';
        el.querySelector('.ava-slot').dataset.n = '';
        amt.textContent = '';
        hands.innerHTML = '';
        drawStack(el.querySelector('.stack'), 0);
        el.querySelector('.spot').classList.remove('has-bet');
        amt.style.visibility = 'hidden';
        return;
      }
      name.textContent = s.name + (s.leaving ? ' (leaving)' : '');
      const slot = el.querySelector('.ava-slot');
      const akey = s.name + '|' + (s.avatar || '') + '|' + (s.tier || '');
      if (slot.dataset.n !== akey) {
        slot.dataset.n = akey;
        slot.replaceChildren(avatar(s.name, s.avatar, s.tier));
      }
      const hb = el.querySelector('.holder');
      hb.style.display = s.tier ? '' : 'none';
      hb.textContent = s.tier || '';
      hb.className = 'holder ' + tierCls(s.tier);
      el.querySelector('.tag').style.display = '';
      const totalBet = s.bet + s.hands.reduce((a, h) => a + h.bet, 0);
      amt.textContent = totalBet ? fmt(totalBet, cfg.currency) : i === mine && state.phase === 'BETTING' ? 'Tap to bet' : '';
      amt.style.visibility = totalBet || i === mine ? '' : 'hidden';
      el.querySelector('.spot').classList.toggle('has-bet', totalBet > 0);
      drawStack(el.querySelector('.stack'), totalBet);

      // hands
      if (hands.children.length !== s.hands.length) hands.innerHTML = '';
      s.hands.forEach((h, hi) => {
        let hEl = hands.children[hi];
        if (!hEl) {
          hEl = document.createElement('div');
          hEl.className = 'hand';
          hEl.innerHTML = '<div class="cards"></div><div class="value-badge"></div><div class="result"></div>';
          hands.appendChild(hEl);
        }
        hEl.classList.toggle('active', state.turn?.seat === i && state.turn?.hand === hi);
        syncCards(hEl.querySelector('.cards'), h.cards);
        const vb = hEl.querySelector('.value-badge');
        vb.textContent = h.blackjack ? 'BJ' : handLabel(h.value);
        vb.classList.toggle('bust', h.value.total > 21);
        vb.classList.toggle('bj', h.blackjack);
        vb.style.display = h.cards.length ? '' : 'none';
        const res = hEl.querySelector('.result');
        res.textContent = h.result ? { win: 'WIN', blackjack: 'BLACKJACK', push: 'PUSH', lose: 'LOSE', bust: 'BUST' }[h.result] : '';
        res.className = 'result ' + (h.result || '');
      });
    });
  }

  // Bet chips drawn as an upright stack of ellipses on the felt.
  function drawStack(box, minorAmount) {
    const key = String(minorAmount);
    if (box.dataset.k === key) return;
    box.dataset.k = key;
    box.innerHTML = '';
    if (!minorAmount) return;
    const major = minorAmount / 10 ** cfg.currency.decimals;
    toChips(major, cfg.chips).slice(-8).forEach((c, k) => {
      const ch = document.createElement('i');
      ch.className = 'pchip c' + Math.max(0, cfg.chips.indexOf(c));
      ch.style.setProperty('--k', k);
      box.appendChild(ch);
    });
  }

  function floatAmount(net, bj) {
    const seat = $('seats').children[mySeatIdx()];
    if (!seat) return;
    const f = document.createElement('div');
    f.className = 'float ' + (net > 0 ? 'up' : net < 0 ? 'down' : 'even') + (bj ? ' bj' : '');
    f.textContent = bj ? 'Blackjack  +' + fmt(net, cfg.currency) : net > 0 ? '+' + fmt(net, cfg.currency) : net < 0 ? '−' + fmt(-net, cfg.currency) : 'Push';
    const r = seat.getBoundingClientRect();
    f.style.left = r.left + r.width / 2 + 'px';
    f.style.top = r.top - 30 + 'px';
    document.body.appendChild(f);
    setTimeout(() => f.remove(), 2600);
  }

  function betBehind(i, dir) {
    if (!me || me.user.guest) return showLogin();
    const mineB = (state.behind || []).find((b) => b.seat === i && b.userId === me.user.id);
    const amount = dir === 0 ? 0 : (mineB ? mineB.amount : 0) + minor(selectedChip);
    socket.emit('behind', { seat: i, amount }, (r) => {
      if (r.ok) sfx.chip();
      else toast(r.error, 'lose');
    });
  }

  function amVip() {
    return !!(me?.holder?.ok && cfg.vipPct != null && (me.holder.share ?? 0) >= cfg.vipPct);
  }

  function claimVip(i) {
    const c = (state.vipClaims || []).find((x) => x.seat === i);
    if (c && c.userId === me.user.id) return socket.emit('cancelVip', {}, () => toast('VIP seat claim cancelled.'));
    socket.emit('claimVip', { seat: i }, (r) => {
      if (!r.ok) return toast(r.error, 'lose');
      if (r.status === 'waiting') toast('The table is full. You get the VIP seat as soon as a seat frees up for its player.');
      else toast('👑 The VIP seat is yours.', 'win');
    });
  }

  function onSpot(i) {
    if (!me || me.user.guest) {
      if (me?.user.guest) toast('Guests can watch and chat. Sign in to play.');
      return showLogin();
    }
    const s = state.seats[i];
    const mine = mySeatIdx();
    if (!s && mine === -1) {
      socket.emit('sit', { seat: i }, (r) => {
        if (!r.ok) toast(r.error, 'lose');
        else if (!(me.balance + (me.bonus || 0) > 0)) toast('You have a seat. Deposit to start betting.');
      });
    } else if (i === mine) addChip();
  }

  function renderHistory() {
    const h = $('history');
    h.innerHTML = '';
    for (const r of state.history.slice(0, 12)) {
      const d = document.createElement('span');
      d.className = 'hist' + (r.bust ? ' bust' : '') + (r.blackjack ? ' bj' : '');
      d.textContent = r.blackjack ? 'BJ' : r.total;
      d.title = `Round ${r.roundId}: ${r.cards.join(' ')}`;
      h.appendChild(d);
    }
  }

  function renderBottom() {
    if (!cfg) return;
    window.BJWallet?.update(cfg, me);
    $('balance').textContent = me && !me.user.guest ? fmt(me.balance, cfg.currency) : '–';
    $('balanceTop').textContent = me && !me.user.guest ? fmt(me.balance, cfg.currency) : '–';
    const seat = state && state.seats[mySeatIdx()];
    const myBehind = state && me ? (state.behind || []).filter((b) => b.userId === me.user.id).reduce((a, b) => a + b.amount, 0) : 0;
    const total = (seat ? seat.bet + seat.hands.reduce((a, h) => a + h.bet, 0) : 0) + myBehind;
    $('totalBet').textContent = fmt(total, cfg.currency);
    $('roundNo').textContent = state?.roundId ? '#' + state.roundId : '–';
    const seated = !!seat;
    $('betControls').classList.toggle('disabled', !me || !state || state.phase !== 'BETTING');
    if (state?.limits && cfg) {
      const L = state.limits;
      $('tableLimits').textContent = `${cfg.tableName} · Min ${fmt(L.min, cfg.currency)} · Max ${fmt(L.max, cfg.currency)}`;
    }
    renderChips(); // grey out chips above the max bet or the balance
    // one round sat out already: warn before the seat is freed
    if (seat && state.phase === 'BETTING' && seat.skipped >= (cfg.maxSkippedRounds ?? 1) && warnedRound !== state.roundId) {
      warnedRound = state.roundId;
      toast('Place a bet this round or your seat goes to the next player.');
    }
    $('leaveBtn').classList.toggle('hidden', !seated);
    const wb = $('walletBtn');
    if (me && !me.user.guest) {
      wb.className = 'pill wallet connected ' + tierCls(me.user.tier);
      wb.innerHTML = me.user.tier ? `<span class="tier-dot"></span>` : '';
      wb.append((me.user.avatar ? me.user.avatar + ' ' : '') + me.user.name);
    } else {
      wb.className = 'pill wallet';
      wb.textContent = me ? 'Sign in to play' : 'Sign in';
    }
    const bonus = me?.bonus || 0;
    $('bonusPill').classList.toggle('hidden', !bonus);
    $('bonusTop').textContent = bonus ? fmt(bonus, cfg.currency) : '';
  }

  // ---------- countdown ----------
  let lastTick = 0;
  function tick() {
    const ring = $('ringFg');
    const C = 2 * Math.PI * 19;
    if (state?.timer) {
      const left = Math.max(0, state.timer.endsAt - (Date.now() + clockOffset)) / 1000;
      const frac = left / state.timer.seconds;
      ring.style.strokeDasharray = C;
      ring.style.strokeDashoffset = C * (1 - frac);
      ring.classList.toggle('low', left < 5);
      $('ringText').textContent = Math.ceil(left);
      $('bigTimer').textContent = Math.ceil(left);
      $('bigTimer').style.setProperty('--p', frac);
      const sec = Math.ceil(left);
      const mineNow = (state.timer.kind === 'decision' && actions.length) || (state.timer.kind === 'betting' && mySeatIdx() !== -1);
      if (mineNow && sec <= 5 && sec > 0 && sec !== lastTick) sfx.tick();
      lastTick = sec;
    } else {
      ring.style.strokeDashoffset = C;
      $('ringText').textContent = '';
    }
    requestAnimationFrame(tick);
  }
  requestAnimationFrame(tick);

  // ---------- chat ----------
  const log = $('chatLog');
  function addMsg(m) {
    const row = document.createElement('div');
    row.className = 'msg' + (m.role === 'dealer' ? ' dealer' : m.role === 'system' ? ' system' : '') + (m.tier ? ' tier ' + tierCls(m.tier) : '');
    row.dataset.id = m.id;
    const n = document.createElement('b');
    n.textContent = m.name;
    if (m.role === 'player' && m.userId) n.onclick = () => window.BJProfile?.peek(m.userId, n);
    if (m.tier) {
      const tb = document.createElement('span');
      tb.className = 'tier-badge tb ' + tierCls(m.tier);
      tb.textContent = m.tier;
      n.appendChild(tb);
    }
    const t = document.createElement('span');
    t.textContent = m.text; // textContent: never render user HTML
    const body = document.createElement('div');
    body.append(n, t);
    const time = document.createElement('time');
    time.textContent = new Date(m.at).toTimeString().slice(0, 5);
    row.append(m.role === 'system' ? Object.assign(document.createElement('i'), { className: 'ava emoji', textContent: '🎁' }) : avatar(m.name, m.avatar, m.tier), body, time);
    const stick = log.scrollTop + log.clientHeight >= log.scrollHeight - 30;
    log.appendChild(row);
    while (log.children.length > 100) log.firstChild.remove();
    if (stick) log.scrollTop = log.scrollHeight;
  }
  socket.on('chatHistory', (msgs) => {
    log.innerHTML = '';
    msgs.forEach(addMsg);
    log.scrollTop = log.scrollHeight;
  });
  socket.on('chat', addMsg);
  socket.on('chatRemove', (ids) => ids.forEach((id) => log.querySelector(`[data-id="${id}"]`)?.remove()));
  $('chatForm').onsubmit = (e) => {
    e.preventDefault();
    if (!me) return showLogin();
    const text = $('chatInput').value;
    if (!text.trim()) return;
    socket.emit('chat', { text }, (r) => {
      if (r.ok) $('chatInput').value = '';
      else toast(r.error);
    });
  };
  $('chatToggle').onclick = () => $('chat').classList.toggle('open');
  $('chatClose').onclick = () => $('chat').classList.remove('open');
  if (window.innerWidth < 900) $('chat').classList.remove('open');

  window.BJ.toast = (t, k) => toast(t, k);
  window.BJ.ctx = () => ({ cfg, me, state, store });
  window.BJ.tierCls = tierCls;
  window.BJ.avatarEl = avatar;
  window.BJ.resume = () => tryResume();
  window.BJ.showLogin = () => showLogin();
  // ---------- toast ----------
  let toastT;
  function toast(text, kind = '') {
    const t = $('toast');
    t.textContent = text;
    t.className = 'show ' + kind;
    clearTimeout(toastT);
    toastT = setTimeout(() => (t.className = ''), 3200);
  }
})();
