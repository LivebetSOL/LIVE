// SQLite via Node's built-in driver: no native build step, one file on disk, fine for one VPS.
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { config } from './config.js';

export function openDb(file = config.dbPath) {
  if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      wallet TEXT UNIQUE,
      is_guest INTEGER NOT NULL DEFAULT 0,
      muted_until INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS sessions (
      token TEXT PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id),
      created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS nonces (
      nonce TEXT PRIMARY KEY,
      wallet TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
    -- Balances are integers in the currency's minor unit (PLAY: cents, SOL: lamports, TOKEN: base units).
    CREATE TABLE IF NOT EXISTS accounts (
      id INTEGER PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id),
      currency TEXT NOT NULL,
      balance INTEGER NOT NULL DEFAULT 0 CHECK (balance >= 0),
      UNIQUE (user_id, currency)
    );
    -- Append-only ledger. Every balance change has a row; sum(delta) per account == balance.
    CREATE TABLE IF NOT EXISTS ledger (
      id INTEGER PRIMARY KEY,
      account_id INTEGER NOT NULL REFERENCES accounts(id),
      delta INTEGER NOT NULL,
      reason TEXT NOT NULL,
      round_id INTEGER,
      created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS rounds (
      id INTEGER PRIMARY KEY,
      started_at INTEGER NOT NULL,
      ended_at INTEGER,
      status TEXT NOT NULL,
      dealer_cards TEXT,
      detail TEXT
    );
    -- Real-money (SOL) side. Amounts in lamports.
    CREATE TABLE IF NOT EXISTS deposits (
      id INTEGER PRIMARY KEY,
      signature TEXT NOT NULL UNIQUE,         -- one credit per on-chain transaction, ever
      user_id INTEGER REFERENCES users(id),   -- null if the sender wallet is not a registered player
      wallet TEXT NOT NULL,
      lamports INTEGER NOT NULL,
      status TEXT NOT NULL,                   -- credited | unmatched
      created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS withdrawals (
      id INTEGER PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id),
      wallet TEXT NOT NULL,                   -- always the player's own sign-in wallet
      lamports INTEGER NOT NULL,
      status TEXT NOT NULL,                   -- review | queued | sent | confirmed | rejected | failed
      signature TEXT,
      last_valid_height INTEGER,
      note TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    -- Limits a player sets for themselves. Lower limits apply at once; higher ones after a delay.
    CREATE TABLE IF NOT EXISTS player_limits (
      user_id INTEGER PRIMARY KEY REFERENCES users(id),
      deposit_day INTEGER, deposit_week INTEGER, deposit_month INTEGER,
      loss_day INTEGER, loss_week INTEGER, loss_month INTEGER,
      pending TEXT,                           -- JSON of raised limits waiting for the delay
      pending_at INTEGER,
      excluded_until INTEGER NOT NULL DEFAULT 0, -- cool-off or self-exclusion end (ms)
      age_confirmed_at INTEGER,
      kyc_level INTEGER NOT NULL DEFAULT 0    -- hook for a future KYC provider
    );
    CREATE TABLE IF NOT EXISTS audit (
      id INTEGER PRIMARY KEY,
      user_id INTEGER,
      kind TEXT NOT NULL,
      detail TEXT,
      created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT);
    -- Creator-fee sweeps: creator wallet -> house wallet.
    CREATE TABLE IF NOT EXISTS sweeps (
      id INTEGER PRIMARY KEY,
      lamports INTEGER NOT NULL,
      signature TEXT,
      last_valid_height INTEGER,
      status TEXT NOT NULL,                   -- sent | confirmed | failed
      created_at INTEGER NOT NULL
    );
    -- Per-player results, kept up to date at settlement (profiles and stats).
    CREATE TABLE IF NOT EXISTS player_stats (
      user_id INTEGER NOT NULL REFERENCES users(id),
      currency TEXT NOT NULL,
      rounds INTEGER NOT NULL DEFAULT 0,
      hands INTEGER NOT NULL DEFAULT 0,
      wins INTEGER NOT NULL DEFAULT 0,
      losses INTEGER NOT NULL DEFAULT 0,
      pushes INTEGER NOT NULL DEFAULT 0,
      blackjacks INTEGER NOT NULL DEFAULT 0,
      wagered INTEGER NOT NULL DEFAULT 0,
      returned INTEGER NOT NULL DEFAULT 0,
      biggest_win INTEGER NOT NULL DEFAULT 0,
      cashback INTEGER NOT NULL DEFAULT 0,
      last_played INTEGER,
      PRIMARY KEY (user_id, currency)
    );
  `);
  // Columns added after the first release. ALTER is skipped where the column already exists.
  const cols = new Set(db.prepare('PRAGMA table_info(users)').all().map((c) => c.name));
  const add = (name, def) => cols.has(name) || db.exec(`ALTER TABLE users ADD COLUMN ${name} ${def}`);
  add('username', 'TEXT');             // registered accounts (no wallet): lower-case login name
  add('pass_hash', 'TEXT');
  add('funding_wallet', 'TEXT');       // accounts: the wallet their first deposit came from (token is checked here)
  add('funding_verified', 'INTEGER NOT NULL DEFAULT 0'); // always 1 when funding_wallet is set (kept for older databases)
  db.exec('UPDATE users SET funding_wallet = NULL WHERE funding_verified = 0'); // drop any unproven wallets from older builds
  db.exec('CREATE TABLE IF NOT EXISTS settlements (id INTEGER PRIMARY KEY, direction TEXT NOT NULL, lamports INTEGER NOT NULL, signature TEXT, created_at INTEGER NOT NULL)');
  add('deposit_address', 'TEXT');      // accounts: personal deposit address (key derived from the house key)
  add('deposit_watch_until', 'INTEGER NOT NULL DEFAULT 0'); // scan this address until then (set when the player opens Deposit)
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS users_deposit_addr ON users(deposit_address)');
  add('avatar', 'TEXT');
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS users_username ON users(username)');
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS users_funding ON users(funding_wallet)');
  return db;
}
