// Preview only: answers the admin page's API calls with simulated wallet numbers, so the limit
// settings and the risk estimate can be tried without a server. Nothing here touches a chain.
(function () {
  const SOL = 1e9;
  const now = Date.now();
  const H = 3600e3;
  const sig = (n) => Array.from({ length: 88 }, (_, i) => '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz'[(i * 7 + n * 13) % 58]).join('');
  const house = '7Fa66moxve3YpyoEbRy8dpwYs69NvVwqzktFYp8sfoQw';
  let settings = { maxBetPct: 2.5, floorUsd: 0.1, ceilingUsd: 100, exposurePct: 10, inflowBoostHours: 0, solUsdFallback: 150, players: 3, betShare: 0.6, roundsPerHour: 50, hoursPerDay: 8 };
  const price = 200;
  const bankWallet = 'BankRo11Wa11etDemo1111111111111111111111111';
  const houseBalance = 0.98 * SOL; // bankroll wallet
  // player-funds wallet: what players are owed + reserve + 0.04 SOL the house won since the last settlement
  const fundsBalance = () => owed() + 0.01 * SOL + 0.04 * SOL;
  const sweeps = [
    { created_at: now - 1 * H, lamports: 0.06 * SOL, status: 'confirmed', signature: sig(1) },
    { created_at: now - 4 * H, lamports: 0.11 * SOL, status: 'confirmed', signature: sig(2) },
    { created_at: now - 9 * H, lamports: 0.08 * SOL, status: 'confirmed', signature: sig(3) },
  ];
  const withdrawals = [
    { id: 3, name: 'solwhale', lamports: 1.2 * SOL, status: 'review', signature: null, note: null, created_at: now - 0.2 * H },
    { id: 2, name: 'mika', lamports: 0.15 * SOL, status: 'confirmed', signature: sig(4), note: null, created_at: now - 2 * H },
    { id: 1, name: 'degen_42', lamports: 0.05 * SOL, status: 'confirmed', signature: sig(5), note: null, created_at: now - 5 * H },
  ];
  const deposits = [
    { name: 'solwhale', wallet: 'So1wha1eWa11et11111111111111111111111111111', lamports: 1.5 * SOL, status: 'credited', signature: sig(6), created_at: now - 1.5 * H },
    { name: 'mika', wallet: 'MikaWa11et1111111111111111111111111111111111', lamports: 0.3 * SOL, status: 'credited', signature: sig(7), created_at: now - 3 * H },
    { name: null, wallet: 'Unkn0wnWa11et111111111111111111111111111111', lamports: 0.02 * SOL, status: 'unmatched', signature: sig(8), created_at: now - 6 * H },
  ];
  const playerBalances = 0.22 * SOL;
  const owed = () => playerBalances + withdrawals.filter((w) => ['review', 'queued', 'sent'].includes(w.status)).reduce((a, w) => a + w.lamports, 0);
  const inflow = () => Math.floor(sweeps.filter((x) => x.status === 'confirmed' && x.created_at > now - 24 * H).reduce((a, x) => a + x.lamports, 0) / 24);

  function limits() {
    const usd = (x) => Math.round((x / price) * SOL);
    const bankroll = houseBalance + fundsBalance() - owed() - 0.02 * SOL;
    const effective = Math.max(0, bankroll + Math.round(settings.inflowBoostHours * inflow()));
    let max = Math.max(usd(settings.floorUsd), Math.floor((effective * settings.maxBetPct) / 100));
    if (settings.ceilingUsd > 0) max = Math.min(max, usd(settings.ceilingUsd));
    max = Math.floor(max / 1e6) * 1e6 || 1e6;
    return { min: Math.min(0.01 * SOL, max), max, exposureCap: Math.floor((effective * settings.exposurePct) / 100), bankroll, effective };
  }

  const holding = { minPct: 0.1, tiers: [{ name: 'Holder', pct: 0.1, cashbackPct: 0 }, { name: 'Silver', pct: 0.25, cashbackPct: 0 }, { name: 'Gold', pct: 0.5, cashbackPct: 0 }, { name: 'Diamond', pct: 1, cashbackPct: 0 }] };
  const drops = {
    settings: { enabled: true, amountUsd: 5, everyMinutes: 30, dailyBudgetUsd: 50, minTier: '' },
    tiers: ['Holder', 'Silver', 'Gold', 'Diamond'], currency: 'SOL', droppedToday: 0, budgetMinor: 0, outstanding: 0,
    eligibleNow: ['solwhale', 'mika', 'degen_42'], nextAt: Date.now() + 17 * 60000,
    recent: [{ at: Date.now() - 41 * 60000, name: 'mika', amount: 25e6 }, { at: Date.now() - 95 * 60000, name: 'solwhale', amount: 25e6 }],
  };
  drops.droppedToday = drops.outstanding = 50e6;
  const ok = (body) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
  const realFetch = window.fetch.bind(window);
  window.fetch = async (url, opts = {}) => {
    const u = String(url);
    if (!u.includes('/api/admin/')) return realFetch(url, opts);
    const body = opts.body ? JSON.parse(opts.body) : {};
    if (u.endsWith('/api/admin/overview')) {
      return ok({ house: { network: 'devnet', house, bankrollWallet: bankWallet, split: true, balance: houseBalance, fundsBalance: fundsBalance(), liabilities: playerBalances, pendingWithdrawals: owed() - playerBalances,
        settlements: [{ direction: 'to-bankroll', lamports: 0.07 * SOL, signature: sig(9), created_at: now - 0.1 * H }, { direction: 'to-player-funds', lamports: 0.12 * SOL, signature: sig(10), created_at: now - 0.2 * H }, { direction: 'to-bankroll', lamports: 0.05 * SOL, signature: sig(11), created_at: now - 0.3 * H }] }, withdrawals, deposits });
    }
    if (u.endsWith('/api/admin/bankroll')) {
      if (opts.method === 'POST') for (const k of Object.keys(settings)) if (k in body && Number.isFinite(+body[k])) settings[k] = +body[k];
      return ok({ settings, houseBalance, fundsBalance: fundsBalance(), split: true, owed: owed(), inflowPerHour: inflow(), solUsd: price, priceLive: true, limits: limits(), error: null, sweeps, sweeper: 'CreatorWa11etDemo111111111111111111111111111' });
    }
    if (u.endsWith('/api/admin/holding')) {
      if (opts.method === 'POST') Object.assign(holding, body);
      return ok(holding);
    }
    if (u.includes('/api/admin/drops')) {
      if (u.endsWith('/now')) {
        const pick = ['solwhale', 'mika', 'degen_42'][Math.floor(Math.random() * 3)];
        const amt = Math.round((drops.settings.amountUsd / price) * 1e9);
        drops.recent.unshift({ at: Date.now(), name: pick, amount: amt });
        drops.droppedToday += amt;
        drops.outstanding += amt;
        return ok({ result: { name: pick, amount: amt }, ...drops });
      }
      if (opts.method === 'POST') Object.assign(drops.settings, body);
      drops.budgetMinor = Math.round((drops.settings.dailyBudgetUsd / price) * 1e9);
      return ok(drops);
    }
    const m = u.match(/withdrawals\/(\d+)\/(approve|reject)$/);
    if (m) {
      const w = withdrawals.find((x) => x.id === +m[1]);
      if (w && w.status === 'review') w.status = m[2] === 'approve' ? 'confirmed' : 'rejected';
      return ok({ ok: true });
    }
    return ok({ ok: true });
  };
  sessionStorage.setItem('adm', 'demo');
})();
