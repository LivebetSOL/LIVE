import { CURRENCIES } from './currencies.js';

export class InsufficientFunds extends Error {}

export class Ledger {
  constructor(db) {
    this.db = db;
    this.q = {
      getAcct: db.prepare('SELECT * FROM accounts WHERE user_id = ? AND currency = ?'),
      newAcct: db.prepare('INSERT INTO accounts (user_id, currency, balance) VALUES (?, ?, 0)'),
      add: db.prepare('UPDATE accounts SET balance = balance + ? WHERE id = ? AND balance + ? >= 0'),
      log: db.prepare('INSERT INTO ledger (account_id, delta, reason, round_id, created_at) VALUES (?, ?, ?, ?, ?)'),
    };
  }

  account(userId, currency) {
    if (!CURRENCIES[currency]) throw new Error('unknown currency ' + currency);
    let a = this.q.getAcct.get(userId, currency);
    if (!a) {
      this.q.newAcct.run(userId, currency);
      a = this.q.getAcct.get(userId, currency);
    }
    return a;
  }

  balance(userId, currency) {
    return this.account(userId, currency).balance;
  }

  /** Atomic balance change. delta in minor units; negative = debit. Throws InsufficientFunds. */
  apply(userId, currency, delta, reason, roundId = null) {
    if (!Number.isInteger(delta)) throw new Error('delta must be an integer');
    if (delta === 0) return this.balance(userId, currency);
    const a = this.account(userId, currency);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const r = this.q.add.run(delta, a.id, delta);
      if (r.changes !== 1) throw new InsufficientFunds('insufficient funds');
      this.q.log.run(a.id, delta, reason, roundId, Date.now());
      this.db.exec('COMMIT');
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
    return this.balance(userId, currency);
  }

  debit(userId, currency, amount, reason, roundId) {
    return this.apply(userId, currency, -amount, reason, roundId);
  }

  credit(userId, currency, amount, reason, roundId) {
    return this.apply(userId, currency, amount, reason, roundId);
  }
}
