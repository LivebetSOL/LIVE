// All settings come from environment variables (see .env.example). Defaults run a local play-money demo.
import fs from 'node:fs';

// Tiny .env loader so there is no extra dependency.
if (fs.existsSync('.env')) {
  for (const line of fs.readFileSync('.env', 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (!m || process.env[m[1]] !== undefined) continue;
    let v = m[2];
    if (/^["']/.test(v)) v = v.replace(/^(["'])(.*)\1.*$/, '$2');
    else v = v.replace(/(^|\s+)#.*$/, ''); // inline comment
    process.env[m[1]] = v;
  }
}

const env = process.env;
const bool = (v, d) => (v === undefined ? d : /^(1|true|yes|on)$/i.test(v));
const num = (v, d) => (v === undefined || v === '' ? d : Number(v));

export const config = {
  port: num(env.PORT, 3000),
  dbPath: env.DB_PATH || 'data/casino.db',
  tableName: env.TABLE_NAME || 'Table One',
  brandName: env.BRAND_NAME || 'LIVEBET',

  // Dealer console login
  dealerPin: env.DEALER_PIN || '1234',

  // Game timing (seconds)
  bettingSeconds: num(env.BETTING_SECONDS, 15),
  decisionSeconds: num(env.DECISION_SECONDS, 15),
  resultSeconds: num(env.RESULT_SECONDS, 6),

  // Currency. USDC = real money (balances in dollars; players deposit SOL or USDC, SOL is swapped to USDC).
  // PLAY = free play money for testing, shown in $ too.
  currency: env.CURRENCY || 'PLAY',
  playStartingBalance: num(env.PLAY_STARTING_BALANCE, 100),
  minBet: num(env.MIN_BET, 0.5),
  maxBet: num(env.MAX_BET, 25), // fixed max for PLAY tables; USDC tables follow the bankroll (DYNAMIC_LIMITS)
  chips: (env.CHIPS || '0.5,1,5,10,25').split(',').map(Number), // chips above the current max bet are greyed out

  // Idle seats: a player may sit out this many rounds in a row; one more and the seat is freed,
  // with a short cooldown before they can sit again (gives others a chance at the table and its drops).
  maxSkippedRounds: num(env.MAX_SKIPPED_ROUNDS, 1),
  seatCooldownSeconds: num(env.SEAT_COOLDOWN_SECONDS, 15),

  // Who can take a seat
  // Guests can always watch and chat. They can never sit or bet. Any signed-in player can sit and bet.
  allowGuests: bool(env.ALLOW_GUESTS, true), // false hides the guest option (watching needs no sign-in)
  tokenMint: env.TOKEN_MINT || '', // Pump.fun or Meteora mint address
  gateEnabled: bool(env.GATE_ENABLED, !!env.TOKEN_MINT), // holder perks (drops, tiers, VIP seat, cashback, Bet Behind) need TOKEN_MINT; off = everyone gets them
  minHoldPct: num(env.MIN_HOLD_PCT, 0.1), // % of total supply needed for holder perks (editable on /admin); anyone can play
  // Holder tiers: Name:minPercentOfSupply:cashbackPercent, lowest first (editable on /admin).
  // Cashback pays back that % of a losing round.
  holderTiers: parseTiers(env.HOLDER_TIERS || 'Holder:0.1:0,Silver:0.25:0,Gold:0.5:0,Diamond:1:0'),
  vipSeats: (env.VIP_SEATS ?? '3').split(',').filter((x) => x !== '').map(Number), // VIP seat(s) (0-6, 3 = middle). Anyone sits there when free.
  vipMinPct: num(env.VIP_MIN_PCT, 1), // % of supply to claim the VIP seat between rounds (editable on /admin)
  solanaRpcUrl: env.SOLANA_RPC_URL || 'https://api.mainnet-beta.solana.com',

  // ---------- Real-money betting (set CURRENCY=USDC) ----------
  // Amounts below are in dollars unless they say SOL.
  // Network defaults to devnet (test SOL, no value). Mainnet also needs ALLOW_MAINNET=true.
  solanaNetwork: env.SOLANA_NETWORK || 'devnet',
  allowMainnet: bool(env.ALLOW_MAINNET, false),
  paymentsRpcUrl: env.PAYMENTS_RPC_URL || '',
  houseSecretKey: env.HOUSE_SECRET_KEY || '', // house bankroll wallet: creator fees come in here, limits are based on it
  // Player-funds wallet: deposits come in here and withdrawals go out from here. It holds what players
  // are owed; the house result moves between it and the bankroll wallet every SETTLE_MINUTES.
  // Empty = one wallet for both (older setups).
  playerFundsSecretKey: env.PLAYER_FUNDS_SECRET_KEY || '',
  settleMinutes: num(env.SETTLE_MINUTES, 5),
  settleMin: num(env.SETTLE_MIN, 1), // $; smaller differences wait for the next settlement
  usdcMint: env.USDC_MINT || '', // empty = Circle USDC for SOLANA_NETWORK
  // SOL deposits are swapped to USDC through Jupiter (mainnet). 'simulate' credits at the market price without
  // swapping (the default on devnet, where Jupiter does not run). The SOL then stays in the player-funds wallet.
  swapMode: env.SWAP_MODE || '',
  jupiterApiKey: env.JUPITER_API_KEY || '', // optional (keyless works at a low rate); free keys at developers.jup.ag
  swapSlippageBps: num(env.SWAP_SLIPPAGE_BPS, 100),
  depositCommitment: env.DEPOSIT_COMMITMENT || 'finalized',
  depositScanSeconds: num(env.DEPOSIT_SCAN_SECONDS, 15),
  minDeposit: num(env.MIN_DEPOSIT, 1), // $ (SOL deposits: their value)
  minWithdraw: num(env.MIN_WITHDRAW, 2), // $
  withdrawAutoMax: num(env.WITHDRAW_AUTO_MAX, 100), // $; larger withdrawals wait for admin approval
  withdrawDailyMax: num(env.WITHDRAW_DAILY_MAX, 1000), // $ per player per 24 h, 0 = no cap
  houseReserve: num(env.HOUSE_RESERVE, 0.05), // SOL kept in each wallet for network fees (never swapped)
  adminToken: env.ADMIN_TOKEN || '', // for /admin; empty disables the admin API
  creatorSecretKey: env.CREATOR_SECRET_KEY || '', // token creator wallet: its SOL is swept to the bankroll wallet and swapped to USDC
  sweepMinutes: num(env.SWEEP_MINUTES, 10),
  sweepMin: num(env.SWEEP_MIN, 0.05), // SOL; smaller amounts wait for the next sweep
  creatorKeep: num(env.CREATOR_KEEP, 0.01), // SOL left in the creator wallet for fees
  dynamicLimits: bool(env.DYNAMIC_LIMITS, true), // USDC tables: limits follow the bankroll (settings at /admin)

  // ---------- Player protection and compliance hooks ----------
  geoBlockEnabled: bool(env.GEO_BLOCK_ENABLED, false), // off for now
  blockedCountries: (env.BLOCKED_COUNTRIES || '').split(',').map((s) => s.trim().toUpperCase()).filter(Boolean),
  kycEnabled: bool(env.KYC_ENABLED, false), // hook only, no provider wired yet
  maxDepositPerDay: num(env.MAX_DEPOSIT_PER_DAY, 0), // $, 0 = no site-wide cap (players can still set their own)
  limitIncreaseDelayHours: num(env.LIMIT_INCREASE_DELAY_HOURS, 24),
  realityCheckMinutes: num(env.REALITY_CHECK_MINUTES, 60),
  minAge: num(env.MIN_AGE, 18),

  // Demo: the server deals random cards itself when no human dealer is entering them.
  autoDeal: bool(env.AUTO_DEAL, true),
  autoDealDelayMs: num(env.AUTO_DEAL_DELAY_MS, 700),

  // Stream. WHEP URL from MediaMTX / LiveKit ingress / Cloudflare Stream, or empty for the placeholder.
  streamWhepUrl: env.STREAM_WHEP_URL || '',
  streamHlsUrl: env.STREAM_HLS_URL || '',

  // Chat
  chatMaxLength: num(env.CHAT_MAX_LENGTH, 200),
  chatCooldownMs: num(env.CHAT_COOLDOWN_MS, 1500),
  chatBannedWords: (env.CHAT_BANNED_WORDS || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean),
};

export const RPC_BY_NETWORK = {
  devnet: 'https://api.devnet.solana.com',
  testnet: 'https://api.testnet.solana.com',
  'mainnet-beta': 'https://api.mainnet-beta.solana.com',
};
config.paymentsRpcUrl ||= RPC_BY_NETWORK[config.solanaNetwork] || RPC_BY_NETWORK.devnet;
export const USDC_MINTS = {
  'mainnet-beta': 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
  devnet: '4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU', // Circle devnet USDC (faucet.circle.com)
};
config.usdcMint ||= USDC_MINTS[config.solanaNetwork] || USDC_MINTS.devnet;
config.swapMode ||= config.solanaNetwork === 'mainnet-beta' ? 'jupiter' : 'simulate';

function parseTiers(s) {
  return s.split(',').map((t) => {
    const [name, min, cashback] = t.split(':');
    return { name: name.trim(), pct: Number(min) || 0, cashbackPct: Math.min(50, Math.max(0, Number(cashback) || 0)) };
  }).filter((t) => t.name).sort((a, b) => a.pct - b.pct);
}
