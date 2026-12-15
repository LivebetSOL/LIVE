import crypto from 'node:crypto';
import nacl from 'tweetnacl';
import bs58 from 'bs58';
import { config } from './config.js';
import { toMinor } from './currencies.js';

const NONCE_TTL_MS = 5 * 60_000;

export function signInMessage(wallet, nonce) {
  return `Sign in to ${config.brandName} live blackjack.\n\nWallet: ${wallet}\nNonce: ${nonce}\n\nThis does not cost anything or send a transaction.`;
}

export class Auth {
  constructor(db, ledger) {
    this.db = db;
    this.ledger = ledger;
  }

  _newSession(userId) {
    const token = crypto.randomBytes(24).toString('base64url');
    this.db.prepare('INSERT INTO sessions (token, user_id, created_at) VALUES (?, ?, ?)').run(token, userId, Date.now());
    return token;
  }

  _seedPlayMoney(userId) {
    const acct = this.ledger.account(userId, 'PLAY');
    if (acct.balance === 0) {
      const had = this.db.prepare('SELECT COUNT(*) n FROM ledger WHERE account_id = ?').get(acct.id).n;
      if (!had) this.ledger.credit(userId, 'PLAY', toMinor('PLAY', config.playStartingBalance), 'welcome');
    }
  }

  userBySession(token) {
    if (!token) return null;
    return this.db.prepare('SELECT u.* FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token = ?').get(token) || null;
  }

  guest(name) {
    const clean = sanitizeName(name) || 'Guest' + Math.floor(1000 + Math.random() * 9000);
    const r = this.db.prepare('INSERT INTO users (name, is_guest, created_at) VALUES (?, 1, ?)').run(clean, Date.now());
    const id = Number(r.lastInsertRowid);
    this._seedPlayMoney(id);
    return { token: this._newSession(id), user: this.db.prepare('SELECT * FROM users WHERE id = ?').get(id) };
  }

  nonce(wallet) {
    if (!isWallet(wallet)) throw new Error('bad wallet address');
    const nonce = crypto.randomBytes(16).toString('hex');
    this.db.prepare('DELETE FROM nonces WHERE created_at < ?').run(Date.now() - NONCE_TTL_MS);
    this.db.prepare('INSERT INTO nonces (nonce, wallet, created_at) VALUES (?, ?, ?)').run(nonce, wallet, Date.now());
    return { nonce, message: signInMessage(wallet, nonce) };
  }

  /** Verify a Phantom signMessage signature (ed25519) and log the wallet in. */
  verifyWallet(wallet, nonce, signatureB58, name) {
    const row = this.db.prepare('SELECT * FROM nonces WHERE nonce = ? AND wallet = ?').get(nonce, wallet);
    if (!row || Date.now() - row.created_at > NONCE_TTL_MS) throw new Error('sign-in expired, try again');
    this.db.prepare('DELETE FROM nonces WHERE nonce = ?').run(nonce);
    const msg = new TextEncoder().encode(signInMessage(wallet, nonce));
    const ok = nacl.sign.detached.verify(msg, bs58.decode(signatureB58), bs58.decode(wallet));
    if (!ok) throw new Error('signature check failed');

    let user = this.db.prepare('SELECT * FROM users WHERE wallet = ?').get(wallet);
    if (!user) {
      const display = sanitizeName(name) || wallet.slice(0, 4) + '…' + wallet.slice(-4);
      const r = this.db.prepare('INSERT INTO users (name, wallet, created_at) VALUES (?, ?, ?)').run(display, wallet, Date.now());
      user = this.db.prepare('SELECT * FROM users WHERE id = ?').get(Number(r.lastInsertRowid));
    }
    this._seedPlayMoney(user.id);
    return { token: this._newSession(user.id), user };
  }
}

export function isWallet(s) {
  if (typeof s !== 'string' || s.length < 32 || s.length > 44) return false;
  try {
    return bs58.decode(s).length === 32;
  } catch {
    return false;
  }
}

export function sanitizeName(name) {
  if (typeof name !== 'string') return '';
  return name.replace(/[^\p{L}\p{N}_.\- ]/gu, '').trim().slice(0, 16);
}
