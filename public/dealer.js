/* Dealer console: manual card entry, round control, chat moderation. */
(function () {
  const { cardEl, fmt, handLabel, SUIT } = window.BJ;
  const $ = (id) => document.getElementById(id);
  const RANKS = ['A', '2', '3', '4', '5', '6', '7', '8', '9', '10', 'J', 'Q', 'K'];
  const SUITS = ['S', 'H', 'D', 'C'];
  let socket = null;
  let cfg = null;
  let state = null;
  let clockOffset = 0;

  let saved = '';
  try { saved = sessionStorage.getItem('dealer_pin') || ''; } catch {}
  if (!saved && window.parent !== window && window.parent.__fakeIo) saved = '1234'; // preview build
  $('pin').value = saved;
  $('pinForm').onsubmit = (e) => {
    e.preventDefault();
    connect($('pin').value);
  };
  if ($('pin').value) connect($('pin').value);

  function connect(pin) {
    socket?.disconnect();
    socket = io('/dealer', { auth: { pin } });
    socket.on('connect_error', (err) => {
      $('pinErr').textContent = err.message;
      $('pinScreen').classList.remove('hidden');
    });
    socket.on('connect', () => {
      try { sessionStorage.setItem('dealer_pin', pin); } catch {}
      $('pinScreen').classList.add('hidden');
      $('console').classList.remove('hidden');
    });
    socket.on('config', (c) => {
      cfg = c;
      $('dBrand').textContent = c.brandName + ' dealer';
      $('dTable').textContent = c.tableName;
    });
    socket.on('state', (s) => {
      clockOffset = s.serverNow - Date.now();
      state = s;
      render();
    });
    socket.on('chatHistory', (msgs) => {
      $('dChat').innerHTML = '';
      msgs.forEach(addMsg);
    });
    socket.on('chat', addMsg);
    socket.on('chatRemove', (ids) => ids.forEach((id) => $('dChat').querySelector(`[data-id="${id}"]`)?.remove()));
  }

  const send = (ev, payload = {}) =>
    new Promise((res) => socket.emit(ev, payload, (r) => (r?.ok ? res(true) : (toast(r?.error || 'Failed'), res(false)))));

  // ---------- picker ----------
  const picker = $('picker');
  for (const s of SUITS) {
    for (const r of RANKS) {
      const b = document.createElement('button');
      b.className = 'pick' + (s === 'H' || s === 'D' ? ' red' : '');
      b.innerHTML = `<span>${r}</span><span>${SUIT[s]}</span>`;
      b.dataset.card = r + s;
      b.onclick = () => submitCard(r + s);
      picker.appendChild(b);
    }
  }

  async function submitCard(card) {
    if (!state?.pending) return toast('No card expected right now.');
    const ok = await send('card', { card, source: 'manual' });
    if (ok) $('lastCard').textContent = `Last entered: ${card.slice(0, -1)}${SUIT[card.slice(-1)]}`;
  }

  // Keyboard entry: rank then suit.
  let armed = null;
  document.addEventListener('keydown', (e) => {
    if (e.target.tagName === 'INPUT') return;
    const k = e.key.toUpperCase();
    const rank = { T: '10', 1: '10', 0: '10' }[k] || (RANKS.includes(k) ? k : null);
    if (!armed && rank) {
      armed = rank;
      highlight();
    } else if (armed && SUITS.includes(k)) {
      submitCard(armed + k);
      armed = null;
      highlight();
    } else if (e.key === 'Escape') {
      armed = null;
      highlight();
    }
  });
  function highlight() {
    picker.querySelectorAll('.pick').forEach((b) => b.classList.toggle('armed', !!armed && b.dataset.card.slice(0, -1) === armed));
  }

  $('closeBets').onclick = () => send('closeBets');
  $('undoCard').onclick = () => send('undo');
  let voidArmed = false;
  $('voidRound').onclick = () => {
    if (!voidArmed) {
      voidArmed = true;
      $('voidRound').textContent = 'Tap again to void and refund';
      setTimeout(() => {
        voidArmed = false;
        $('voidRound').textContent = 'Void round (refund all)';
      }, 3000);
      return;
    }
    voidArmed = false;
    $('voidRound').textContent = 'Void round (refund all)';
    send('void');
  };
  $('autoDeal').onchange = (e) => send('autoDeal', { on: e.target.checked });

  // ---------- render ----------
  function targetLabel(p) {
    if (!p) return null;
    if (p.dealer) return 'DEALER';
    const seat = state.seats[p.seat];
    const split = seat && seat.hands.length > 1 ? ` hand ${p.hand + 1}` : '';
    return `SEAT ${p.seat + 1}${split} · ${seat?.name || ''}`;
  }

  function render() {
    $('dPhase').textContent = state.phase;
    $('dRound').textContent = state.roundId ? '#' + state.roundId : '–';
    $('autoDeal').checked = state.autoDeal;
    const t = targetLabel(state.pending);
    $('nextCard').textContent = t ? `Next card → ${t}` : state.message || 'Waiting';
    $('nextCard').className = 'next ' + (t ? 'want' : 'idle');
    picker.querySelectorAll('.pick').forEach((b) => (b.disabled = !state.pending));
    $('closeBets').disabled = state.phase !== 'BETTING';
    $('undoCard').disabled = state.phase !== 'DEALING';

    const dc = $('dDealerCards');
    dc.innerHTML = '';
    state.dealer.cards.forEach((c) => dc.appendChild(cardEl(c)));
    $('dDealerVal').textContent = handLabel(state.dealer.value);

    const seats = $('dSeats');
    seats.innerHTML = '';
    state.seats.forEach((s, i) => {
      if (!s) return;
      const row = document.createElement('div');
      row.className = 'd-seat' + (state.turn?.seat === i ? ' turn' : '') + (state.pending?.seat === i ? ' pending' : '');
      const totalBet = s.bet + s.hands.reduce((a, h) => a + h.bet, 0);
      const head = document.createElement('div');
      head.innerHTML = `<b>Seat ${i + 1}</b><br><span class="muted small"></span>`;
      head.querySelector('span').textContent = s.name;
      const hands = document.createElement('div');
      hands.className = 'hands';
      s.hands.forEach((h) => {
        const hEl = document.createElement('div');
        hEl.className = 'hand';
        const cards = document.createElement('div');
        cards.className = 'cards';
        h.cards.forEach((c) => cards.appendChild(cardEl(c, { small: true })));
        const v = document.createElement('span');
        v.className = 'value-badge' + (h.value.total > 21 ? ' bust' : '') + (h.blackjack ? ' bj' : '');
        v.textContent = h.blackjack ? 'BJ' : handLabel(h.value) + (h.doubled ? ' ×2' : '') + (h.result ? ' ' + h.result : '');
        hEl.append(cards, v);
        hands.appendChild(hEl);
      });
      const bet = document.createElement('div');
      bet.textContent = totalBet && cfg ? fmt(totalBet, cfg.currency) : '';
      row.append(head, hands, bet);
      seats.appendChild(row);
    });
    if (!seats.children.length) seats.innerHTML = '<p class="muted small">No players seated.</p>';

    const h = $('dHistory');
    h.innerHTML = '';
    for (const r of state.history.slice(0, 15)) {
      const d = document.createElement('span');
      d.className = 'hist' + (r.bust ? ' bust' : '') + (r.blackjack ? ' bj' : '');
      d.textContent = r.blackjack ? 'BJ' : r.total;
      h.appendChild(d);
    }
  }

  function tick() {
    if (state?.timer) {
      const left = Math.max(0, state.timer.endsAt - (Date.now() + clockOffset)) / 1000;
      $('dTimer').textContent = Math.ceil(left) + 's';
    } else $('dTimer').textContent = '';
    requestAnimationFrame(tick);
  }
  requestAnimationFrame(tick);

  // ---------- chat moderation ----------
  function addMsg(m) {
    const row = document.createElement('div');
    row.className = 'msg' + (m.role === 'dealer' ? ' dealer' : '');
    row.dataset.id = m.id;
    const n = document.createElement('b');
    n.textContent = m.name;
    const t = document.createElement('span');
    t.textContent = m.text;
    row.append(n, t);
    if (m.role !== 'dealer') {
      const del = document.createElement('button');
      del.className = 'mod';
      del.textContent = 'Delete';
      del.onclick = () => send('chatRemove', { id: m.id });
      const mute = document.createElement('button');
      mute.className = 'mod';
      mute.textContent = 'Mute 10m';
      mute.onclick = () => send('mute', { userId: m.userId, minutes: 10 });
      row.append(del, mute);
    }
    const log = $('dChat');
    log.appendChild(row);
    log.scrollTop = log.scrollHeight;
  }
  $('dChatForm').onsubmit = async (e) => {
    e.preventDefault();
    const text = $('dChatInput').value;
    if (text.trim() && (await send('chat', { text }))) $('dChatInput').value = '';
  };

  let toastT;
  function toast(text) {
    const t = $('toast');
    t.textContent = text;
    t.className = 'show';
    clearTimeout(toastT);
    toastT = setTimeout(() => (t.className = ''), 3000);
  }
})();
