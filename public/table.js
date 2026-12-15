/* Player table client. The server is authoritative: this file only renders state and sends intents. */
(function () {
  const { cardEl, fmt, handLabel, b58encode, playWhep } = window.BJ;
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

  // ---------- connection ----------
  socket.on('config', (c) => {
    cfg = c;
    $('brandName').textContent = c.brandName;
    $('loginBrand').textContent = c.brandName;
    $('tableName').textContent = c.tableName;
    document.title = `${c.brandName} · Live Blackjack`;
    selectedChip = selectedChip ?? c.chips[1] ?? c.chips[0];
    renderChips();
    setupStream();
    $('gateNote').textContent = c.gateEnabled
      ? `Seats are for holders of the table token (at least ${c.minTokenBalance}). Anyone can watch and chat.`
      : 'Free-chip demo table. Connect a wallet or play as a guest.';
    $('guestBox').style.display = c.allowGuests && !c.gateEnabled ? '' : 'none';
    if (c.demo) {
      $('dealerBtn').classList.remove('hidden');
      document.querySelector('.ph-sub').textContent = 'Preview build: the game runs in your browser with free chips and three demo bots. Open the dealer console to deal cards by hand.';
    }
    tryResume();
  });

  $('dealerBtn').onclick = () => {
    const p = $('dealerPanel');
    if (!$('dealerFrame').src) $('dealerFrame').src = 'dealer.html';
    p.classList.toggle('hidden');
  };
  $('dealerClose').onclick = () => $('dealerPanel').classList.add('hidden');

  socket.on('state', (s) => {
    clockOffset = s.serverNow - Date.now();
    if (s.roundId !== lastRoundId && s.phase === 'BETTING') {
      betStack = [];
      lastRoundId = s.roundId;
    }
    state = s;
    render();
  });

  socket.on('actions', (a) => {
    actions = a;
    renderDecision();
  });

  socket.on('event', (ev) => {
    if (ev.type === 'balance' && me) {
      me.balance = ev.balance;
      renderBottom();
    } else if (ev.type === 'toast') toast(ev.text);
    else if (ev.type === 'result') {
      if (ev.net > 0) toast(`You win ${fmt(ev.net, cfg.currency)}`, 'win');
      else if (ev.net === 0) toast('Push. Stake returned.');
      else toast(`Dealer wins this one (${fmt(-ev.net, cfg.currency)})`, 'lose');
    }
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

  $('loginGuest').onclick = () => {
    socket.emit('guest', { name: $('guestName').value }, (r) => {
      if (!r.ok) return ($('loginErr').textContent = r.error);
      store.set('bj_token', r.token);
      me = r;
      hideLogin();
      renderAll();
    });
  };

  async function connectPhantom() {
    if (cfg?.demo) {
      $('loginErr').textContent = 'Wallet sign-in works once this runs on your own server. The preview uses free chips.';
      return toast('Wallet sign-in works on your own server. This preview uses free chips.');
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
        body: JSON.stringify({ wallet, nonce: n.nonce, signature: b58encode(signed.signature), name: $('guestName').value }),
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
    if (me && !me.user.guest) {
      if (confirmLike('Sign out of this wallet?')) {
        store.del('bj_token');
        location.reload();
      }
    } else connectPhantom();
  };
  function confirmLike(q) {
    // Avoid blocking dialogs: second click within 3 s confirms.
    const b = $('walletBtn');
    if (b.dataset.confirm) return true;
    b.dataset.confirm = '1';
    const old = b.textContent;
    b.textContent = 'Click again to sign out';
    setTimeout(() => {
      delete b.dataset.confirm;
      b.textContent = old;
    }, 3000);
    return false;
  }

  // ---------- stream ----------
  let streamStarted = false;
  function setupStream() {
    if (streamStarted) return;
    streamStarted = true;
    const v = $('stream');
    const showVideo = () => {
      $('placeholder').classList.add('hidden');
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
      $('unmute').textContent = v.muted ? '🔇 Tap for sound' : '🔊 Sound on';
    };
  }

  // ---------- betting ----------
  function renderChips() {
    const tray = $('chipTray');
    tray.innerHTML = '';
    cfg.chips.forEach((c, idx) => {
      const b = document.createElement('button');
      b.className = 'chip c' + idx + (c === selectedChip ? ' sel' : '');
      b.textContent = c >= 1000 ? c / 1000 + 'K' : c;
      b.onclick = () => {
        selectedChip = c;
        renderChips();
      };
      tray.appendChild(b);
    });
  }

  const minor = (major) => Math.round(major * 10 ** cfg.currency.decimals);
  const mySeatIdx = () => (state && me ? state.seats.findIndex((s) => s && s.userId === me.user.id) : -1);

  function sendBet(amount, onFail) {
    socket.emit('bet', { amount }, (r) => {
      if (!r.ok) {
        toast(r.error, 'lose');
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
  document.querySelectorAll('#decision .dec').forEach((b) => {
    b.onclick = () => {
      document.querySelectorAll('#decision .dec').forEach((x) => (x.disabled = true));
      socket.emit('action', { act: b.dataset.act }, (r) => !r.ok && toast(r.error));
    };
  });

  function renderDecision() {
    const show = actions.length > 0;
    $('decision').classList.toggle('hidden', !show);
    document.querySelectorAll('#decision .dec').forEach((b) => {
      const ok = actions.includes(b.dataset.act);
      b.disabled = !ok;
      b.classList.toggle('gone', !ok && (b.dataset.act === 'split' || b.dataset.act === 'double'));
    });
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
    IDLE: 'TAKE A SEAT',
    BETTING: 'PLACE YOUR BETS',
    DEALING: 'DEALING',
    PLAYING: 'DECISIONS',
    DEALER: 'DEALER PLAYS',
    RESULT: 'RESULTS',
  };
  function setPhaseLabel(t) {
    $('phaseLabel').textContent = t;
  }

  function renderStatus() {
    setPhaseLabel(PHASE_LABEL[state.phase] || state.phase);
    const light = state.phase === 'BETTING' ? 'betting' : state.phase === 'IDLE' ? '' : state.phase === 'RESULT' ? 'closed' : 'dealing';
    document.querySelectorAll('#status .lights i').forEach((i) => i.classList.toggle('on', i.dataset.l === light));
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
      el.classList.add('deal-in');
      box.appendChild(el);
    }
  }

  // Seat geometry: seat 1 on the dealer's left (the player's right), seat 7 on the far left.
  function seatPos(i) {
    const a = (Math.PI * (15 + (i * 150) / 6)) / 180; // 15°..165°
    const x = 50 + 42 * Math.cos(a);
    const y = 18 + 58 * Math.sin(a);
    return { x, y };
  }

  function renderSeats() {
    const wrap = $('seats');
    const mine = mySeatIdx();
    if (wrap.children.length !== 7) {
      wrap.innerHTML = '';
      for (let i = 0; i < 7; i++) {
        const el = document.createElement('div');
        el.className = 'seat';
        const p = seatPos(i);
        el.style.left = p.x + '%';
        el.style.top = p.y + '%';
        el.innerHTML = `<div class="hands"></div><button class="spot"><span class="spot-amt"></span><span class="spot-num">${i + 1}</span></button><div class="seat-name"></div>`;
        el.querySelector('.spot').onclick = () => onSpot(i);
        wrap.appendChild(el);
      }
    }
    state.seats.forEach((s, i) => {
      const el = wrap.children[i];
      el.classList.toggle('empty', !s);
      el.classList.toggle('mine', i === mine);
      el.classList.toggle('turn', state.turn?.seat === i);
      el.classList.toggle('pending', state.pending?.seat === i);
      const name = el.querySelector('.seat-name');
      const amt = el.querySelector('.spot-amt');
      const hands = el.querySelector('.hands');
      if (!s) {
        name.textContent = '';
        amt.textContent = mine === -1 ? 'SIT' : '';
        hands.innerHTML = '';
        return;
      }
      name.textContent = s.name + (s.leaving ? ' (leaving)' : '');
      const totalBet = s.bet + s.hands.reduce((a, h) => a + h.bet, 0);
      amt.textContent = totalBet ? fmt(totalBet, cfg.currency) : i === mine && state.phase === 'BETTING' ? 'BET' : '';
      el.querySelector('.spot').classList.toggle('has-bet', totalBet > 0);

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

  function onSpot(i) {
    if (!me) return showLogin();
    const s = state.seats[i];
    const mine = mySeatIdx();
    if (!s && mine === -1) {
      socket.emit('sit', { seat: i }, (r) => {
        if (!r.ok) toast(r.error, 'lose');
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
    $('balance').textContent = me ? fmt(me.balance, cfg.currency) : '–';
    const seat = state && state.seats[mySeatIdx()];
    const total = seat ? seat.bet + seat.hands.reduce((a, h) => a + h.bet, 0) : 0;
    $('totalBet').textContent = fmt(total, cfg.currency);
    $('roundNo').textContent = state?.roundId ? '#' + state.roundId : '–';
    const seated = !!seat;
    $('betControls').classList.toggle('disabled', !seated || state.phase !== 'BETTING');
    $('leaveBtn').classList.toggle('hidden', !seated);
    $('walletBtn').textContent = me && !me.user.guest ? me.user.name + ' ▾' : 'Connect Phantom';
  }

  // ---------- countdown ----------
  function tick() {
    const ring = $('ringFg');
    const C = 2 * Math.PI * 19;
    const dt = $('decTimer');
    if (state?.timer) {
      const left = Math.max(0, state.timer.endsAt - (Date.now() + clockOffset)) / 1000;
      const frac = left / state.timer.seconds;
      ring.style.strokeDasharray = C;
      ring.style.strokeDashoffset = C * (1 - frac);
      ring.classList.toggle('low', left < 5);
      $('ringText').textContent = Math.ceil(left);
      dt.textContent = Math.ceil(left);
      dt.style.setProperty('--p', frac);
    } else {
      ring.style.strokeDashoffset = C;
      $('ringText').textContent = '';
      dt.textContent = '';
    }
    requestAnimationFrame(tick);
  }
  requestAnimationFrame(tick);

  // ---------- chat ----------
  const log = $('chatLog');
  function addMsg(m) {
    const row = document.createElement('div');
    row.className = 'msg' + (m.role === 'dealer' ? ' dealer' : '');
    row.dataset.id = m.id;
    const n = document.createElement('b');
    n.textContent = m.name;
    const t = document.createElement('span');
    t.textContent = ' ' + m.text; // textContent: never render user HTML
    row.append(n, t);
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
