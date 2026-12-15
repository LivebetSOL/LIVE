// Preview only: answers the admin page's API calls with simulated wallet numbers, so the limit
// settings and the risk estimate can be tried without a server. Nothing here touches a chain.
(function () {
  const SOL = 1e9;
  const now = Date.now();
  const H = 3600e3;
  const sig = (n) => Array.from({ length: 88 }, (_, i) => '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz'[(i * 7 + n * 13) % 58]).join('');
  const house = '7Fa66moxve3YpyoEbRy8dpwYs69NvVwqzktFYp8sfoQw';
  const USD = 1e6; // balances are USDC
  let settings = { maxBetPct: 2.5, floorUsd: 0.5, ceilingUsd: 100, exposurePct: 10, inflowBoostHours: 0, players: 3, betShare: 0.6, roundsPerHour: 50, hoursPerDay: 8 };
  const bankWallet = 'BankRo11Wa11etDemo1111111111111111111111111';
  const houseBalance = 196 * USD; // bankroll wallet USDC
  // player-funds wallet: what players are owed + $8 the house won since the last settlement
  const fundsBalance = () => owed() + 8 * USD;
  const sweeps = [
    { created_at: now - 1 * H, lamports: 0.06 * SOL, status: 'confirmed', signature: sig(1) },
    { created_at: now - 4 * H, lamports: 0.11 * SOL, status: 'confirmed', signature: sig(2) },
    { created_at: now - 9 * H, lamports: 0.08 * SOL, status: 'confirmed', signature: sig(3) },
  ];
  const withdrawals = [
    { id: 3, name: 'solwhale', asset: 'USDC', amount: 240 * USD, status: 'review', signature: null, note: null, created_at: now - 0.2 * H },
    { id: 2, name: 'mika', asset: 'SOL', amount: 30 * USD, lamports: 0.15 * SOL, status: 'confirmed', signature: sig(4), note: null, created_at: now - 2 * H },
    { id: 1, name: 'degen_42', asset: 'USDC', amount: 10 * USD, status: 'confirmed', signature: sig(5), note: null, created_at: now - 5 * H },
  ];
  const deposits = [
    { name: 'solwhale', wallet: 'So1wha1eWa11et11111111111111111111111111111', asset: 'SOL', amount_in: 1.5 * SOL, credited: 299.4 * USD, status: 'credited', signature: sig(6), created_at: now - 1.5 * H },
    { name: 'mika', wallet: 'MikaWa11et1111111111111111111111111111111111', asset: 'USDC', amount_in: 60 * USD, credited: 60 * USD, status: 'credited', signature: sig(7), created_at: now - 3 * H },
    { name: 'degen_42', wallet: 'Degen42Wa11et1111111111111111111111111111111', asset: 'SOL', amount_in: 0.1 * SOL, credited: null, status: 'swapping', signature: sig(8), created_at: now - 0.02 * H },
  ];
  const playerBalances = 44 * USD;
  const owed = () => playerBalances + withdrawals.filter((w) => ['review', 'queued'].includes(w.status)).reduce((a, w) => a + w.amount, 0);
  const conversions = [182.4, 211.9, 127.3]; // creator fees swapped to USDC in the last 24 h (~$520)
  const inflow = () => Math.floor((conversions.reduce((a, x) => a + x, 0) * USD) / 24);

  function limits() {
    const usd = (x) => Math.round(x * USD);
    const bankroll = houseBalance + fundsBalance() - owed();
    const effective = Math.max(0, bankroll + Math.round(settings.inflowBoostHours * inflow()));
    let max = Math.max(usd(settings.floorUsd), Math.floor((effective * settings.maxBetPct) / 100));
    if (settings.ceilingUsd > 0) max = Math.min(max, usd(settings.ceilingUsd));
    max = Math.floor(max / 1e5) * 1e5 || 1e5;
    return { min: Math.min(0.5 * USD, max), max, exposureCap: Math.floor((effective * settings.exposurePct) / 100), bankroll, effective };
  }

  const holding = { minPct: 0.1, vipPct: 1, tiers: [{ name: 'Holder', pct: 0.1, cashbackPct: 0 }, { name: 'Silver', pct: 0.25, cashbackPct: 0 }, { name: 'Gold', pct: 0.5, cashbackPct: 0 }, { name: 'Diamond', pct: 1, cashbackPct: 0 }] };
  // Drops: budget = 20% of the creator fees of the last hour (sample: $38 this hour, $31 the hour before), sizes $0.50-$25.
  const feeHours = [38, 31];
  const drops = {
    settings: { enabled: true, windowMinutes: 60, feePct: 20, fixedUsd: 0, bankrollCapPct: 0, dropsPerWindow: 3, sizesUsd: [0.5, 1, 2, 5, 10, 25], bigChancePct: 5, minHolders: 2, minTier: '' },
    tiers: ['Holder', 'Silver', 'Gold', 'Diamond'], currency: 'USDC', open: true,
    eligibleNow: ['solwhale', 'mika', 'degen_42'], outstanding: 3e6,
    seats: [{ seat: 1, name: 'solwhale', tier: 'Diamond' }, { seat: 3, name: 'mika', tier: 'Silver' }, { seat: 6, name: 'degen_42', tier: 'Holder' }],
    recent: [{ at: now - 0.3 * H, name: 'mika', amount: 2e6 }, { at: now - 0.8 * H, name: 'degen_42', amount: 1e6 }, { at: now - 1.4 * H, name: 'solwhale', amount: 10e6 }, { at: now - 2 * H, name: 'mika', amount: 0.5e6 }],
  };
  function dropStatus() {
    const st = drops.settings;
    const w = st.windowMinutes * 60000;
    const fee = feeHours[0] * USD;
    const budget = Math.floor((fee * st.feePct) / 100) + st.fixedUsd * USD;
    const earned2 = Math.floor(((feeHours[0] + feeHours[1]) * USD * st.feePct) / 100) + 2 * st.fixedUsd * USD;
    const droppedIn = (ms) => drops.recent.filter((x) => x.at >= Date.now() - ms).reduce((a, x) => a + x.amount, 0);
    const available = Math.max(0, earned2 - droppedIn(2 * w));
    const z = st.sizesUsd;
    const typ = Math.min(Math.max(available / USD / st.dropsPerWindow, z[0]), z[Math.max(0, z.length - 3)]);
    const count = available / USD / typ;
    const avg = count >= 1 ? st.windowMinutes / count : null;
    return { ...drops, windowMinutes: st.windowMinutes, feeIncome: fee, budgetMinor: budget, available, droppedWindow: droppedIn(w), dropped24h: droppedIn(86400000), typicalUsd: +typ.toFixed(2), dropsPerWindow: Math.floor(count), averageMinutes: avg && Math.max(1, Math.round(avg)), nextAt: avg ? Date.now() + 0.6 * avg * 60000 : null };
  }
  const ok = (body) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
  const realFetch = window.fetch.bind(window);
  window.fetch = async (url, opts = {}) => {
    const u = String(url);
    if (!u.includes('/api/admin/')) return realFetch(url, opts);
    const body = opts.body ? JSON.parse(opts.body) : {};
    if (u.endsWith('/api/admin/overview')) {
      return ok({ house: { network: 'devnet', swapMode: 'simulate', house, bankrollWallet: bankWallet, split: true, balance: houseBalance, fundsBalance: fundsBalance(), bankrollSol: 0.05 * SOL, fundsSol: 0.07 * SOL, liabilities: playerBalances, pendingWithdrawals: owed() - playerBalances, checks: [],
        settlements: [{ direction: 'to-bankroll', amount: 14 * USD, signature: sig(9), created_at: now - 0.1 * H }, { direction: 'to-player-funds', amount: 24 * USD, signature: sig(10), created_at: now - 0.2 * H }, { direction: 'to-bankroll', amount: 10 * USD, signature: sig(11), created_at: now - 0.3 * H }] }, withdrawals, deposits });
    }
    if (u.endsWith('/api/admin/bankroll')) {
      if (opts.method === 'POST') for (const k of Object.keys(settings)) if (k in body && Number.isFinite(+body[k])) settings[k] = +body[k];
      return ok({ settings, houseBalance, fundsBalance: fundsBalance(), split: true, owed: owed(), inflowPerHour: inflow(), limits: limits(), error: null, sweeps, sweeper: 'CreatorWa11etDemo111111111111111111111111111' });
    }
    if (u.endsWith('/api/admin/holding')) {
      if (opts.method === 'POST') Object.assign(holding, body);
      return ok(holding);
    }
    if (u.includes('/api/admin/drops')) {
      const give = (name, amt) => { drops.recent.unshift({ at: Date.now(), name, amount: amt }); drops.outstanding += amt; return { name, amount: amt }; };
      if (u.endsWith('/now')) return ok({ result: give(['solwhale', 'mika', 'degen_42'][Math.floor(Math.random() * 3)], [0.5, 1, 2, 2, 5][Math.floor(Math.random() * 5)] * USD), ...dropStatus() });
      if (u.endsWith('/manual')) {
        const seat = drops.seats.find((x) => x.seat === Number(body.seat));
        if (!seat) return new Response(JSON.stringify({ error: 'Nobody is sitting in that seat.' }), { status: 400 });
        return ok({ result: give(seat.name, Math.round(Number(body.usd) * USD)), ...dropStatus() });
      }
      if (opts.method === 'POST') {
        const { sizesUsd, ...rest } = body;
        Object.assign(drops.settings, rest);
        if (sizesUsd !== undefined) drops.settings.sizesUsd = String(sizesUsd).split(',').map(Number).filter((x) => x > 0).sort((a, b) => a - b);
      }
      return ok(dropStatus());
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
