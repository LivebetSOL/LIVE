/* Cashier for real-money tables: deposit SOL or USDC, withdraw, limits, breaks, history.
   Balances are dollars (USDC); SOL deposits are swapped to USDC when they arrive. All checks happen on the server. */
(function () {
  const $ = (id) => document.getElementById(id);
  const LAMPORTS = 1e9;
  const UNIT = 1e6; // USDC base units per dollar
  let cfg = null;
  let asset = 'SOL'; // what the player deposits
  let wdAsset = 'USDC'; // what the player gets paid in
  let me = null;
  let data = null;
  let tab = 'deposit';

  const token = () => { try { return localStorage.getItem('bj_token'); } catch { return null; } };
  const toast = (t, k) => window.BJ.toast?.(t, k);
  const sol = (l) => (l / LAMPORTS).toLocaleString(undefined, { maximumFractionDigits: 4 });
  const usd = (m) => '$' + (m / UNIT).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const short = (w) => (w ? w.slice(0, 4) + '…' + w.slice(-4) : '');
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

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

  function update(c, m) {
    cfg = c;
    me = m;
    const on = !!(cfg && cfg.real);
    const cashier = on || !!cfg?.demo; // the preview shows a sample cashier
    document.body.classList.toggle('real-money', on);
    $('netBadge').textContent = on ? (cfg.payments.network === 'mainnet-beta' ? 'MAINNET' : cfg.payments.network.toUpperCase()) : '';
    $('netBadge').classList.toggle('hidden', !on);
    $('cashierBtn').classList.toggle('hidden', !cashier);
    $('balCash').classList.toggle('hidden', !cashier || !me || me.user.guest);
  }

  async function open(which) {
    if (!me || me.user.guest) return window.BJ.showLogin?.();
    tab = which || tab;
    $('cashier').classList.remove('hidden');
    await refresh();
  }
  const close = () => $('cashier').classList.add('hidden');

  async function refresh() {
    try {
      data = await api('/api/wallet');
    } catch (e) {
      $('cashBody').innerHTML = `<p class="muted">${esc(e.message)}</p>`;
      return;
    }
    render();
  }

  function render() {
    $('cashBal').textContent = usd(data.balance);
    $('cashNet').textContent = data.network === 'mainnet-beta' ? 'Solana mainnet' : 'Solana ' + data.network + ' (test money)';
    document.querySelectorAll('#cashTabs button').forEach((b) => b.classList.toggle('on', b.dataset.tab === tab));
    const body = $('cashBody');
    const L = data.limits;
    if (!L.ageConfirmed) {
      body.innerHTML = `<div class="age"><p>Real-money play is for adults only.</p>
        <label class="check"><input type="checkbox" id="ageBox"> I am ${cfg.payments.minAge} or older and playing is legal where I am.</label>
        <button class="btn gold" id="ageBtn" disabled>Continue</button></div>`;
      $('ageBox').onchange = (e) => ($('ageBtn').disabled = !e.target.checked);
      $('ageBtn').onclick = async () => { await api('/api/confirm-age', {}); refresh(); };
      return;
    }
    const breakOn = L.excludedUntil > Date.now();
    const breakNote = breakOn ? `<p class="note warn">Your break is on until ${new Date(L.excludedUntil).toLocaleString()}. You can still withdraw.</p>` : '';
    const net = data.network === 'mainnet-beta' ? 'Solana' : 'Solana ' + esc(data.network);
    if (tab === 'deposit') {
      // Everyone has a personal deposit address. For username accounts, the first wallet that pays in is
      // linked and checked for the token; after that, deposits from any wallet are simply credited.
      const linked = data.wallet;
      const verify = data.kind === 'account'
        ? `<div class="verify ${linked ? 'done' : ''}">
            <b>${linked ? '✓ Holder wallet linked' : 'Verify you\'re a holder'}</b>
            <p>${linked
              ? `Your wallet <b class="w">${esc(short(linked))}</b> is linked. We check it for the token before every round, and withdrawals go back to it. You can top up from any wallet.`
              : 'Your first deposit must come from the wallet that holds the token. That wallet gets linked to your account for good, and once we see it holds enough you can play. Use your own wallet, not an exchange.'}</p>
          </div>`
        : '';
      const step = asset === 'SOL' ? 0.01 : 1;
      const quick = asset === 'SOL' ? [0.1, 0.25, 0.5, 1] : [10, 25, 50, 100];
      body.innerHTML = `${breakNote}${verify}
        <div class="seg" id="depAsset"><button data-a="SOL" class="${asset === 'SOL' ? 'on' : ''}">Deposit SOL</button><button data-a="USDC" class="${asset === 'USDC' ? 'on' : ''}">Deposit USDC</button></div>
        <div class="swapnote ${asset === 'SOL' ? '' : 'usdc'}">${asset === 'SOL'
          ? `<b>SOL is swapped to USDC.</b> When your SOL arrives we swap it to USDC at the market rate${data.swapMode === 'jupiter' ? ' (Jupiter)' : ''} and credit the dollars to your balance${data.solUsd ? `. 1 SOL ≈ ${usd(data.solUsd * UNIT)} right now` : ''}. Bets and winnings are in dollars, so your balance doesn't move with the SOL price.`
          : '<b>USDC is credited 1:1.</b> Send USDC on Solana. Your balance, bets and winnings are in dollars.'}</div>
        <label class="lbl">Your deposit address</label>
        <div class="dep-addr">
          <div id="depQr" class="qr"></div>
          <div class="addr-box"><code id="depAddr">${esc(data.depositAddress || 'not set up')}</code>
            <button class="ctl" id="copyAddr">Copy address</button>
            <p class="note">Send only ${asset === 'SOL' ? 'SOL' : 'USDC'} on ${net}${data.network === 'mainnet-beta' ? '' : ' (test money)'}. Minimum $${data.minDeposit}${asset === 'SOL' ? ' worth' : ''}. It shows up within a minute or two.</p>
          </div>
        </div>
        <div class="or">or send it straight from Phantom</div>
        <div class="amt"><input id="depAmt" type="number" min="0" step="${step}" value="${quick[1]}"><span>${asset}</span></div>
        <div class="quick">${quick.map((v) => `<button data-v="${v}">${v}</button>`).join('')}</div>
        ${asset === 'SOL' && data.solUsd ? '<p class="note" id="depUsd"></p>' : ''}
        <button class="btn gold" id="depBtn" ${breakOn ? 'disabled' : ''}>Deposit ${asset} with Phantom</button>
        ${cfg.demo ? `<button class="btn" id="simDep">Preview: pretend ${data.kind === 'account' && !linked ? 'a holder wallet' : 'your wallet'} sent ${asset === 'SOL' ? '0.25 SOL' : '50 USDC'}</button>` : ''}`;
      const showUsd = () => $('depUsd') && ($('depUsd').textContent = `≈ ${usd(Number($('depAmt').value || 0) * data.solUsd * UNIT)} after the swap`);
      body.querySelectorAll('.quick button').forEach((b) => (b.onclick = () => (($('depAmt').value = b.dataset.v), showUsd())));
      $('depAmt').oninput = showUsd;
      showUsd();
      body.querySelectorAll('#depAsset button').forEach((b) => (b.onclick = () => { asset = b.dataset.a; render(); }));
      $('depBtn').onclick = deposit;
      if ($('simDep')) $('simDep').onclick = async () => {
        const r = await api('/api/demo/deposit', { asset });
        toast(asset === 'SOL' ? `0.25 SOL received and swapped to USDC: +${usd(r.credited)}` : `+${usd(r.credited)} USDC received`, 'win');
        refresh();
      };
      $('copyAddr').onclick = () => navigator.clipboard?.writeText(data.depositAddress).then(() => toast('Address copied.'), () => {});
      if (data.depositAddress && window.qrcode) {
        const q = window.qrcode(0, 'M');
        q.addData('solana:' + data.depositAddress);
        q.make();
        $('depQr').innerHTML = q.createSvgTag({ cellSize: 4, margin: 2, scalable: true });
      }
    } else if (tab === 'withdraw') {
      body.innerHTML = `<label class="lbl">Amount</label>
        <div class="amt"><span class="pre">$</span><input id="wdAmt" type="number" min="${data.minWithdraw}" step="0.01" value="${Math.max(0, Math.floor((data.balance / UNIT) * 100) / 100)}"><span>USD</span></div>
        <label class="lbl">Receive as</label>
        <div class="seg" id="wdAsset"><button data-a="USDC" class="${wdAsset === 'USDC' ? 'on' : ''}">USDC</button><button data-a="SOL" class="${wdAsset === 'SOL' ? 'on' : ''}">SOL</button></div>
        ${wdAsset === 'SOL' ? '<p class="note">We swap the dollars to SOL at the market rate when it\'s sent.</p>' : ''}
        ${data.payoutWallet ? `<button class="btn gold" id="wdBtn">Withdraw to ${esc(short(data.payoutWallet))}</button>` : '<p class="note warn">Withdrawals go back to the wallet you deposit from. Make a deposit first.</p>'}
        <p class="note">Payouts go only to ${data.kind === 'account' ? 'the wallet linked by your first deposit' : 'the wallet you signed in with'}. Up to $${data.withdrawAutoMax} is sent automatically; larger amounts are checked by the team first. Daily limit ${data.withdrawDailyMax ? '$' + data.withdrawDailyMax : 'none'}.</p>`;
      body.querySelectorAll('#wdAsset button').forEach((b) => (b.onclick = () => { wdAsset = b.dataset.a; render(); }));
      if ($('wdBtn')) $('wdBtn').onclick = withdraw;
    } else if (tab === 'limits') {
      const f = (k) => (L[k] === null || L[k] === undefined ? '' : L[k] / UNIT);
      const pend = L.pending ? `<p class="note">Higher limits you asked for start ${new Date(L.pendingFrom).toLocaleString()}.</p>` : '';
      body.innerHTML = `<p class="note">Lower limits apply straight away. Higher limits wait ${cfg.payments.limitIncreaseDelayHours} hours.</p>
        <table class="lim"><tr><th></th><th>Deposit $</th><th>Loss $</th></tr>
        ${['day', 'week', 'month'].map((w) => `<tr><td>${{ day: 'Daily', week: 'Weekly', month: 'Monthly' }[w]}</td>
          <td><input data-k="deposit_${w}" type="number" min="0" step="1" placeholder="none" value="${f('deposit_' + w)}"></td>
          <td><input data-k="loss_${w}" type="number" min="0" step="1" placeholder="none" value="${f('loss_' + w)}"></td></tr>`).join('')}
        </table>
        <p class="note">Today: deposited ${usd(L.usage.day.deposited)}, net loss ${usd(L.usage.day.lost)}.</p>${pend}
        <button class="btn" id="limBtn">Save limits</button>
        <h4>Take a break</h4>
        <p class="note">You can't play or deposit until it ends, and it can't be shortened. Withdrawals still work.</p>
        <div class="quick brk">${[[24, '24 hours'], [168, '1 week'], [720, '30 days'], [4320, '6 months']].map(([h, t]) => `<button data-h="${h}">${t}</button>`).join('')}</div>`;
      $('limBtn').onclick = saveLimits;
      body.querySelectorAll('.brk button').forEach((b) => (b.onclick = () => takeBreak(b)));
    } else {
      const row = (t, amt, st, sig) => `<tr><td>${new Date(t).toLocaleDateString()}</td><td>${amt}</td><td><span class="st ${st}">${st}</span></td><td>${sig ? `<a target="_blank" rel="noopener" href="https://explorer.solana.com/tx/${encodeURIComponent(sig)}?cluster=${data.network === 'mainnet-beta' ? 'mainnet' : data.network}">view</a>` : ''}</td></tr>`;
      const dep = (d) => (d.credited !== null && d.credited !== undefined ? '+' + usd(d.credited) : '') + (d.asset === 'SOL' ? ` <span class="muted">${sol(d.amount_in)} SOL${d.status === 'credited' ? ' → USDC' : ''}</span>` : '');
      const wd = (w) => '−' + usd(w.amount) + (w.asset === 'SOL' ? ` <span class="muted">as ${w.lamports ? sol(w.lamports) + ' ' : ''}SOL</span>` : '');
      body.innerHTML = `<h4>Deposits</h4><table class="hist-t">${data.deposits.map((d) => row(d.created_at, dep(d), d.status, d.signature)).join('') || '<tr><td class="muted">None yet</td></tr>'}</table>
        <h4>Withdrawals</h4><table class="hist-t">${data.withdrawals.map((w) => row(w.created_at, wd(w), w.status, w.signature)).join('') || '<tr><td class="muted">None yet</td></tr>'}</table>`;
    }
  }

  async function deposit() {
    const btn = $('depBtn');
    const provider = window.phantom?.solana || (window.solana?.isPhantom ? window.solana : null);
    if (!provider) return window.open('https://phantom.app/', '_blank', 'noopener');
    btn.disabled = true;
    try {
      const { publicKey } = await provider.connect({ onlyIfTrusted: false });
      const pk = publicKey.toString();
      if (data.kind === 'wallet' && data.wallet && pk !== data.wallet) throw new Error(`Switch Phantom to ${short(data.wallet)} first.`);
      btn.textContent = 'Preparing…';
      const prep = await api('/api/deposit/prepare', { amount: Number($('depAmt').value), from: pk, asset });
      btn.textContent = 'Approve in Phantom…';
      const { signature } = await provider.request({ method: 'signAndSendTransaction', params: { message: prep.transaction } });
      btn.textContent = 'Waiting for the network…';
      const r = await api('/api/deposit/confirm', { signature });
      if (r.status === 'credited') toast(`Deposit received: +${usd(r.credited)}${r.asset === 'SOL' ? ' (SOL swapped to USDC)' : ''}`, 'win');
      else if (r.status === 'swapping') toast('SOL received. Swapping it to USDC, your balance updates in a moment.');
      else toast('Deposit sent. It will show up once the network confirms it.');
    } catch (e) {
      toast(e.message || 'Deposit cancelled.', 'lose');
    }
    btn.disabled = false;
    btn.textContent = `Deposit ${asset} with Phantom`;
    refresh();
  }

  async function withdraw() {
    $('wdBtn').disabled = true;
    try {
      const r = await api('/api/withdraw', { amount: Number($('wdAmt').value), asset: wdAsset });
      toast(r.status === 'review' ? 'Withdrawal requested. The team checks large amounts first.' : 'Withdrawal on its way.', 'win');
    } catch (e) {
      toast(e.message, 'lose');
    }
    refresh();
  }

  async function saveLimits() {
    const body = {};
    document.querySelectorAll('#cashBody input[data-k]').forEach((i) => (body[i.dataset.k] = i.value === '' ? null : Math.round(Number(i.value) * UNIT)));
    try {
      await api('/api/limits', body);
      toast('Limits saved.');
    } catch (e) {
      toast(e.message, 'lose');
    }
    refresh();
  }

  async function takeBreak(b) {
    if (!b.dataset.sure) {
      b.dataset.sure = '1';
      b.textContent = 'Tap again to confirm';
      return setTimeout(() => refresh(), 4000);
    }
    try {
      await api('/api/break', { hours: Number(b.dataset.h) });
      toast('Your break has started.');
    } catch (e) {
      toast(e.message, 'lose');
    }
    refresh();
  }

  function reality(minutes) {
    $('realityText').textContent = `You've been at the table for ${minutes} minutes.`;
    $('reality').classList.remove('hidden');
  }

  $('cashierBtn').onclick = () => open();
  $('balCash').onclick = () => open('deposit');
  $('cashClose').onclick = close;
  $('cashier').addEventListener('click', (e) => e.target.id === 'cashier' && close());
  $('cashTabs').addEventListener('click', (e) => {
    const t = e.target.closest('button')?.dataset.tab;
    if (t) { tab = t; render(); }
  });
  $('realityOk').onclick = () => $('reality').classList.add('hidden');
  $('realityLimits').onclick = () => { $('reality').classList.add('hidden'); open('limits'); };

  window.BJWallet = { update, open, reality, refresh: () => !$('cashier').classList.contains('hidden') && refresh() };
})();
