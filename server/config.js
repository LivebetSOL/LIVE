// All settings come from environment variables (see .env.example). Defaults run a local play-money demo.
import fs from 'node:fs';

// Tiny .env loader so there is no extra dependency.
if (fs.existsSync('.env')) {
  for (const line of fs.readFileSync('.env', 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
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

  // Currency. PLAY is the only one wired up end to end. SOL and TOKEN are pluggable (server/currencies.js).
  currency: env.CURRENCY || 'PLAY',
  playStartingBalance: num(env.PLAY_STARTING_BALANCE, 1000),
  minBet: num(env.MIN_BET, 1),
  maxBet: num(env.MAX_BET, 500),
  chips: (env.CHIPS || '1,5,25,100,500').split(',').map(Number),

  // Who can take a seat
  allowGuests: bool(env.ALLOW_GUESTS, true), // play-money guests without a wallet
  gateEnabled: bool(env.GATE_ENABLED, false), // require holding TOKEN_MINT to sit
  tokenMint: env.TOKEN_MINT || '', // Pump.fun or Meteora mint address
  minTokenBalance: num(env.MIN_TOKEN_BALANCE, 1), // in whole tokens (UI amount)
  solanaRpcUrl: env.SOLANA_RPC_URL || 'https://api.mainnet-beta.solana.com',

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
