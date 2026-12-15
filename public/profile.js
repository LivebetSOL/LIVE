/* Player profile: my profile (name, avatar, token check, deposit wallet, stats, holder perks)
   and a small card for anyone else's profile from a seat or a chat name. */
(function () {
  const $ = (id) => document.getElementById(id);
  const { fmt } = window.BJ;
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
  const short = (w) => (w ? w.slice(0, 4) + '…' + w.slice(-4) : '');
  const ctx = () => window.BJ.ctx();
  const token = () => ctx().store.get('bj_token');
  let prof = null;

  async function api(path, body) {
    const res = await fetch(path, {
      method: body ? 'POST' : 'GET',
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token() },
      body: body ? JSON.stringify(body) : undefined,
    });
    const j = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(j.error || 'Request failed');
    return j;
  }

  function initials(name) {
    return String(name).replace(/[^\p{L}\p{N}]/gu, '').slice(0, 2).toUpperCase() || '?';
  }
  const shareText = (x) => (x == null ? '' : x < 0.01 ? '<0.01%' : (x < 1 ? x.toFixed(2) : x < 10 ? x.toFixed(2) : x.toFixed(1)) + '%');
  function tierBadge(t) {
    return t ? `<span class="tier-badge ${window.BJ.tierCls(t)}">${esc(t)}</span>` : '<span class="tier-badge none">No tier</span>';
  }

  async function open() {
    $('profile').classList.remove('hidden');
    $('avaPicker').classList.add('hidden');
    try {
      prof = await api('/api/profile');
      render();
    } catch (e) {
      $('profHolder').innerHTML = `<span class="no">${esc(e.message)}</span>`;
    }
  }
  const close = () => $('profile').classList.add('hidden');
  $('profileClose').onclick = close;
  $('profile').addEventListener('click', (e) => e.target.id === 'profile' && close());
  $('signOut').onclick = () => {
    const b = $('signOut');
    if (!b.dataset.sure) {
      b.dataset.sure = '1';
      b.textContent = prof?.kind === 'account' ? 'Sure? There is no password reset. Tap again to sign out' : 'Tap again to sign out';
      setTimeout(() => { delete b.dataset.sure; b.textContent = 'Sign out'; }, 4000);
      return;
    }
    window.BJ.signOut();
  };

  function render() {
    const { cfg } = ctx();
    const p = prof;
    const tc = window.BJ.tierCls(p.tier);
    const ava = $('profAva');
    ava.className = 'big-ava ' + tc;
    ava.textContent = p.avatar || initials(p.name);
    $('profName').value = p.name;
    $('profTier').outerHTML = `<span id="profTier">${tierBadge(p.tier)}</span>`;
    $('profKind').textContent = p.kind === 'wallet' ? 'Wallet ' + short(p.wallet) : '@' + p.username + ' · joined ' + new Date(p.joined).toLocaleDateString();

    // Avatar picker
    $('avaPicker').innerHTML = cfg.avatars.map((a) => `<button data-a="${a}" class="${a === p.avatar ? 'on' : ''}">${a}</button>`).join('');
    $('avaPicker').querySelectorAll('button').forEach((b) => (b.onclick = () => save({ avatar: b.dataset.a })));

    renderHolder();

    const s = p.stats;
    const net = s.net || 0;
    $('profStats').innerHTML = [
      [s.hands, 'Hands'],
      [s.winRate + '%', 'Won'],
      [s.blackjacks, 'Blackjacks'],
      [fmt(s.biggestWin, cfg.currency), 'Biggest win'],
      [fmt(s.wagered || 0, cfg.currency), 'Total bet'],
      [(net > 0 ? '+' : net < 0 ? '−' : '') + fmt(Math.abs(net), cfg.currency), 'Result', net > 0 ? 'pos' : net < 0 ? 'neg' : ''],
    ].map(([v, l, c]) => `<div class="${c || ''}"><b>${esc(v)}</b><span>${l}</span></div>`).join('');

    const tiers = cfg.tiers || [];
    $('perks').innerHTML = tiers.map((t, i) => {
      const list = ['Coloured badge on your seat and in chat', 'Free-bet drops while you sit at the table'];
      if (t.vipSeat) list.push('Claim the VIP seat between rounds (double drop odds there)');
      if (t.cashbackPct) list.push(`${t.cashbackPct}% cashback on losing rounds`);
      return `<div class="perk ${'t' + Math.min(3, i)} ${t.name === p.tier ? 'me' : ''}"><div>${tierBadge(t.name)}<small>${t.pct}%+ of supply</small></div><div>${list.join(' · ')}</div></div>`;
    }).join('') + `<p class="muted small" style="margin-top:6px">Anyone can play. Holder perks start at ${cfg.minHoldPct}% of the supply. Anyone can sit in the VIP seat while it's free; holders with ${cfg.vipPct ?? 1}%+ can claim it, and nobody can bump them from it. Holdings are checked again before every round. Free bets can only be bet, not withdrawn. If one wins, the winnings are yours.</p>`;
  }

  function renderHolder() {
    const { cfg } = ctx();
    const p = prof;
    const h = p.holder || {};
    let html = '';
    if (h.ok && p.tier) html += `<div class="ok">✓ Token holder${h.amount != null ? ' · ' + Number(h.amount).toLocaleString() + ' tokens' : ''}${p.share != null ? ' · ' + shareText(p.share) + ' of supply' : ''}</div>`;
    else if (h.ok) html += `<div class="ok">✓ You can play at this table.</div>`;
    else html += `<div class="no">${esc(h.reason || 'You cannot play yet.')}</div>`;
    if (p.kind === 'account') {
      if (p.fundingWallet) {
        html += `<p>Deposit wallet <code>${esc(p.fundingWallet)}</code><br><span class="muted small">Proven by your first deposit and locked to your account. We check this wallet for the token, and withdrawals go back to it.</span></p>`;
      } else if (cfg.real) {
        html += `<p class="muted small">Your first deposit links the wallet it comes from to your account, so send it from the wallet that holds the token.</p><button class="btn gold" id="profDeposit">Deposit</button>`;
      }
    }
    $('profHolder').innerHTML = html;
    if ($('profDeposit')) $('profDeposit').onclick = () => { close(); window.BJWallet?.open('deposit'); };
  }

  async function save(body) {
    try {
      prof = await api('/api/profile', body);
      const { me } = ctx();
      if (me) Object.assign(me.user, { name: prof.name, avatar: prof.avatar });
      render();
      window.BJ.resume();
      window.BJ.toast('Profile saved.', 'win');
    } catch (e) {
      window.BJ.toast(e.message, 'lose');
    }
  }
  $('profSave').onclick = () => save({ name: $('profName').value });
  $('profAva').onclick = () => $('avaPicker').classList.toggle('hidden');

  // ---------- someone else's profile ----------
  async function peek(id, anchor) {
    const box = $('peek');
    if (box.dataset.id === String(id) && !box.classList.contains('hidden')) return box.classList.add('hidden');
    let p;
    try {
      p = await api('/api/profile/' + id);
    } catch {
      return;
    }
    const { cfg } = ctx();
    box.dataset.id = id;
    box.innerHTML = `<div class="ph"><span class="big-ava ${window.BJ.tierCls(p.tier)}">${esc(p.avatar || initials(p.name))}</span><div><b>${esc(p.name)}</b>${p.kind === 'guest' ? '<span class="tier-badge none">Guest</span>' : tierBadge(p.tier)}${p.share != null ? `<div class="share">Holds <b>${shareText(p.share)}</b> of supply</div>` : ''}</div></div>
      <div class="grid"><div><b>${p.stats.hands}</b><span>Hands</span></div><div><b>${p.stats.winRate}%</b><span>Won</span></div><div><b>${p.stats.blackjacks}</b><span>Blackjacks</span></div></div>
      <p class="muted small" style="margin:8px 0 0">Biggest win ${esc(fmt(p.stats.biggestWin, cfg.currency))} · joined ${new Date(p.joined).toLocaleDateString()}</p>`;
    const r = anchor.getBoundingClientRect();
    box.classList.remove('hidden');
    const w = box.offsetWidth;
    const hgt = box.offsetHeight;
    box.style.left = Math.max(8, Math.min(innerWidth - w - 8, r.left + r.width / 2 - w / 2)) + 'px';
    box.style.top = (r.top - hgt - 10 > 50 ? r.top - hgt - 10 : r.bottom + 10) + 'px';
  }
  document.addEventListener('pointerdown', (e) => {
    const box = $('peek');
    if (!box.classList.contains('hidden') && !box.contains(e.target) && !e.target.closest('.tag, .msg b')) box.classList.add('hidden');
  });

  window.BJProfile = {
    open,
    peek,
    holder(h) {
      if (prof && !$('profile').classList.contains('hidden')) {
        prof.holder = h;
        prof.tier = h.tier;
        render();
      }
    },
  };
})();
