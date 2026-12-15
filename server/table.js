// Server-authoritative table state machine.
//
// IDLE -> BETTING -> DEALING -> PLAYING -> DEALER -> RESULT -> BETTING ...
//
// Cards only ever enter through dealCard(). Today that is the dealer tapping a card on the console
// (or the demo auto-dealer). Later an overhead-camera recogniser can propose a card; the dealer confirms
// it on the console and the same dealCard() is called with source 'camera'.
import {
  isCard, handValue, isBlackjack, isBust, dealerShouldDraw, newHand,
  canDouble, canSplit, canHit, settleHand, makeShoe,
} from './engine.js';
import { InsufficientFunds } from './ledger.js';
import { toMinor, CURRENCIES, bonusOf } from './currencies.js';

export const SEAT_COUNT = 7;

export class Table {
  constructor({ db, ledger, config, onChange = () => {}, onEvent = () => {}, guard = null, limitsProvider = null, onSettled = null, onRoundStart = null }) {
    this.db = db;
    this.ledger = ledger;
    this.cfg = config;
    this.currency = config.currency;
    this.bonus = bonusOf(config.currency); // free-bet balance (holder drops)
    this.onChange = onChange; // called after every state change
    this.onRoundStart = onRoundStart; // (roundId) when betting opens: e.g. re-check token holdings
    this.onSettled = onSettled; // ([{ userId, hands: [{ bet, payout, result }] }]) after payouts, for stats and cashback
    this.onEvent = onEvent; // (userId|null, event) for toasts, balance pushes
    this.guard = guard; // (userId, extraStakeMinor) => throws if the player may not stake more (limits, breaks)
    this.limitsProvider = limitsProvider; // () => { min, max, exposureCap } in minor units, read at each round start
    this.behind = []; // Bet Behind: { seat, userId, name, amount, result, payout }
    this.cooldowns = new Map(); // userId -> time they may sit again (after losing a seat for not betting)
    this.vipClaims = new Map(); // VIP seat index -> { user } waiting for a free seat to move the occupant to
    this.onVip = () => {}; // (text) announcements for the chat
    this.now = () => Date.now();

    this.phase = 'IDLE';
    this.seats = Array(SEAT_COUNT).fill(null);
    this.dealer = { cards: [] };
    this.roundId = null;
    this.timer = null; // { kind, endsAt }
    this._timeout = null;
    this.turn = null; // { seat, hand }
    this.pending = null; // where the next card goes: { seat, hand } or { dealer: true }
    this.dealQueue = [];
    this.dealtStack = []; // targets dealt during the initial deal (for undo)
    this.history = []; // last dealer results
    this.message = '';
    this.autoDeal = config.autoDeal;
    this.shoe = makeShoe(6);
    this._autoTimeout = null;
    this.limits = this._staticLimits();
  }

  _staticLimits() {
    return { min: toMinor(this.currency, this.cfg.minBet), max: toMinor(this.currency, this.cfg.maxBet), exposureCap: null };
  }

  /** Table limits for this round. Dynamic tables get them from the bankroll; otherwise from config. */
  _refreshLimits() {
    const l = this.limitsProvider?.();
    this.limits = l ? { ...l, min: Math.min(l.min, l.max) } : this._staticLimits();
  }

  /** Everything staked on the table this round (seats, splits, doubles and Bet Behind). */
  roundStake() {
    let t = 0;
    for (const s of this.seats) if (s) t += s.bet + s.hands.reduce((a, h) => a + h.bet, 0);
    for (const b of this.behind) t += b.amount;
    return t;
  }

  _checkAmount(amount) {
    const c = CURRENCIES[this.currency];
    const fmtM = (m) => (c.symbol === '$' ? '$' + (m / 10 ** c.decimals).toFixed(2) : +(m / 10 ** c.decimals).toFixed(4));
    if (!Number.isInteger(amount) || amount < 0) throw new Error('Bad amount.');
    if (amount > 0 && amount < this.limits.min) throw new Error(`Minimum bet is ${fmtM(this.limits.min)}.`);
    if (amount > this.limits.max) throw new Error(`Maximum bet this round is ${fmtM(this.limits.max)}.`);
  }

  _checkExposure(extra) {
    if (extra > 0 && this.limits.exposureCap !== null && this.roundStake() + extra > this.limits.exposureCap) {
      throw new Error('The table is at its limit for this round. Try a smaller bet.');
    }
  }

  // ---------- helpers ----------
  minor(major) {
    return toMinor(this.currency, major);
  }

  seatOf(userId) {
    return this.seats.findIndex((s) => s && s.userId === userId);
  }

  activeSeats() {
    return this.seats.map((s, i) => ({ s, i })).filter(({ s }) => s && s.hands.length > 0);
  }

  _setTimer(kind, seconds, fn) {
    clearTimeout(this._timeout);
    this.timer = { kind, endsAt: Date.now() + seconds * 1000, seconds };
    this._timeout = setTimeout(() => {
      this.timer = null;
      fn();
    }, seconds * 1000);
    this._timeout.unref?.(); // the HTTP server keeps the process alive, timers should not
  }

  _clearTimer() {
    clearTimeout(this._timeout);
    this.timer = null;
  }

  _changed() {
    this.onChange();
  }

  _balanceEvent(userId) {
    this.onEvent(userId, { type: 'balance', balance: this.ledger.balance(userId, this.currency), bonus: this.ledger.balance(userId, this.bonus) });
  }

  /** Return part of a stake: real money first, then free-bet money. */
  _refund(userId, amount, bonusPart, reason) {
    const b = Math.min(amount, bonusPart);
    if (amount - b > 0) this.ledger.credit(userId, this.currency, amount - b, reason, this.roundId);
    if (b > 0) this.ledger.credit(userId, this.bonus, b, reason, this.roundId);
    return b;
  }

  // ---------- seating ----------
  _canSit(user) {
    if (this.seatOf(user.id) !== -1) throw new Error('You already have a seat.');
    const wait = (this.cooldowns.get(user.id) || 0) - this.now();
    if (wait > 0) throw new Error(`You lost your seat for not betting. You can sit again in ${Math.ceil(wait / 1000)} seconds.`);
    if (this.behind.some((b) => b.userId === user.id) && this.phase !== 'BETTING') throw new Error('Your Bet Behind is still in play. Take a seat after this round.');
  }

  _place(user, seatIdx) {
    // Seated players can't bet behind: a Bet Behind is returned when its owner sits down.
    if (this.behind.some((b) => b.userId === user.id)) this._refundBehind((b) => b.userId === user.id, 'You took a seat, so your Bet Behind was returned.');
    this.seats[seatIdx] = { userId: user.id, name: user.name, holder: !!user.tier, tier: user.tier || null, vip: !!user.vip, avatar: user.avatar || null, bet: 0, lastBet: 0, hands: [], leaving: false };
  }

  sit(user, seatIdx) {
    if (!(seatIdx >= 0 && seatIdx < SEAT_COUNT)) throw new Error('No such seat.');
    if (this.seats[seatIdx]) throw new Error('That seat is taken.');
    this._canSit(user);
    this._place(user, seatIdx);
    this._cancelClaimsOf(user.id, seatIdx);
    if (this.phase === 'IDLE') this.startBetting();
    this._changed();
  }

  // ---------- VIP seat ----------
  // Anyone can sit in the VIP seat while it's free. A VIP (a big holder, checked by the caller) can claim it
  // between rounds: if the claimant has a seat they swap; otherwise the occupant moves to a free seat, or,
  // with the table full, the claim waits for the next free seat. A VIP in the seat can't be bumped.
  _between() {
    return ['IDLE', 'BETTING', 'RESULT'].includes(this.phase);
  }

  _moveSeats(moves) {
    // moves: [[from, to], ...] applied at once (a swap is two moves); Bet Behind follows its player
    const snap = this.seats.slice();
    for (const [from] of moves) this.seats[from] = null;
    for (const [from, to] of moves) this.seats[to] = snap[from];
    for (const b of this.behind) {
      const m = moves.find(([from]) => from === b.seat);
      if (m) b.seat = m[1];
    }
  }

  _freeSeat() {
    const vip = this.cfg.vipSeats || [];
    return this.seats.findIndex((x, i) => !x && !vip.includes(i));
  }

  /** Try to carry out a claim. Returns 'seated' | 'swapped' | 'moved' | 'waiting'. Throws if it can't happen. */
  _claim(user, seatIdx) {
    const occ = this.seats[seatIdx];
    const mine = this.seatOf(user.id);
    if (occ && occ.userId === user.id) throw new Error('You are already in the VIP seat.');
    if (occ?.vip && !occ.leaving) throw new Error('Another VIP holds that seat, and a VIP can\'t be bumped.');
    if (!occ) {
      if (mine !== -1) this._moveSeats([[mine, seatIdx]]);
      else this._place(user, seatIdx);
      return 'seated';
    }
    if (occ.leaving) return 'waiting'; // frees itself when the round ends
    if (mine !== -1) {
      this._moveSeats([[mine, seatIdx], [seatIdx, mine]]);
      this.onEvent(occ.userId, { type: 'toast', text: `A VIP holder claimed the VIP seat. You swapped seats with them and keep your bet.` });
      return 'swapped';
    }
    const free = this._freeSeat();
    if (free === -1) return 'waiting';
    this._moveSeats([[seatIdx, free]]);
    this._place(user, seatIdx);
    this.onEvent(occ.userId, { type: 'toast', text: `A VIP holder claimed the VIP seat. You were moved to another seat and keep your bet.` });
    return 'moved';
  }

  claimVip(user, seatIdx) {
    if (!(this.cfg.vipSeats || []).includes(seatIdx)) throw new Error('That is not the VIP seat.');
    if (!user.vip) throw new Error('Only VIP holders can claim the VIP seat.');
    if (!this._between()) throw new Error('You can claim the VIP seat between rounds. Try again when this hand is over.');
    if (this.seatOf(user.id) === -1) this._canSit(user);
    const waiting = this.vipClaims.get(seatIdx);
    if (waiting && waiting.user.id !== user.id) throw new Error(`${waiting.user.name} is already waiting to claim the VIP seat.`);
    const r = this._claim(user, seatIdx);
    if (r === 'waiting') this.vipClaims.set(seatIdx, { user, at: this.now() });
    else {
      this.vipClaims.delete(seatIdx);
      this.onVip(`👑 ${user.name} claimed the VIP seat.`);
    }
    if (this.phase === 'IDLE' && r !== 'waiting') this.startBetting();
    this._changed();
    return r;
  }

  cancelVipClaim(userId) {
    for (const [i, c] of this.vipClaims) if (c.user.id === userId) this.vipClaims.delete(i);
    this._changed();
  }

  _cancelClaimsOf(userId, exceptSeat) {
    // sitting somewhere keeps a VIP claim (it becomes a swap); sitting in the claimed seat ends it
    for (const [i, c] of this.vipClaims) if (c.user.id === userId && i === exceptSeat) this.vipClaims.delete(i);
  }

  /** Carry out waiting claims once a seat is free. Called between rounds. */
  _runVipClaims() {
    for (const [i, c] of [...this.vipClaims]) {
      const occ = this.seats[i];
      let r;
      try {
        if (occ?.vip && !occ.leaving) throw new Error('Another VIP took the VIP seat, so your claim was cancelled.');
        if (this.seatOf(c.user.id) === -1) this._canSit(c.user);
        r = this._claim(c.user, i);
      } catch (e) {
        this.vipClaims.delete(i);
        this.onEvent(c.user.id, { type: 'toast', text: e.message });
        continue;
      }
      if (r !== 'waiting') {
        this.vipClaims.delete(i);
        this.onEvent(c.user.id, { type: 'toast', text: 'A seat freed up: you are now in the VIP seat.' });
        this.onVip(`👑 ${c.user.name} claimed the VIP seat.`);
      }
    }
  }

  leave(userId) {
    const i = this.seatOf(userId);
    if (i === -1) return;
    const seat = this.seats[i];
    if (this.phase === 'BETTING' && seat.bet > 0) {
      this._refund(userId, seat.bet, seat.betBonus || 0, 'bet-cancel');
      seat.betBonus = 0;
      this._balanceEvent(userId);
    }
    if (this.phase === 'BETTING') this._refundBehind((b) => b.seat === i, 'The player you bet behind left. Bet returned.');
    if (seat.hands.length > 0 && ['DEALING', 'PLAYING', 'DEALER'].includes(this.phase)) {
      // Mid-round: hands stay and get settled; remaining decisions auto-stand.
      seat.leaving = true;
      for (const h of seat.hands) if (h.cards.length >= 2) h.done = true;
      if (this.turn && this.turn.seat === i && !this.pending) this._nextTurn();
    } else {
      this.seats[i] = null;
      if (['IDLE', 'BETTING'].includes(this.phase)) this._runVipClaims();
    }
    this._changed();
  }

  // ---------- betting ----------
  startBetting() {
    this._clearTimer();
    this.behind = []; // last round's Bet Behinds are settled
    for (let i = 0; i < SEAT_COUNT; i++) {
      const s = this.seats[i];
      if (!s) continue;
      if (s.leaving) {
        this.seats[i] = null;
        continue;
      }
      s.hands = [];
      s.bet = 0;
      s.betBonus = 0;
    }
    this._runVipClaims();
    if (!this.seats.some(Boolean)) {
      this.phase = 'IDLE';
      this.roundId = null;
      this.message = 'Waiting for players';
      this._changed();
      return;
    }
    this.dealer = { cards: [] };
    this.turn = null;
    this.pending = null;
    this.behind = [];
    this._refreshLimits();
    this.message = 'Place your bets';
    const r = this.db.prepare("INSERT INTO rounds (started_at, status) VALUES (?, 'betting')").run(Date.now());
    this.roundId = Number(r.lastInsertRowid);
    this.phase = 'BETTING';
    this._setTimer('betting', this.cfg.bettingSeconds, () => this.closeBetting());
    this._changed();
    try {
      this.onRoundStart?.(this.roundId);
    } catch (e) {
      console.warn('round start:', e.message);
    }
  }

  /** Set this seat's total bet (minor units). The ledger is debited or refunded by the difference. */
  setBet(userId, amount) {
    if (this.phase !== 'BETTING') throw new Error('Betting is closed.');
    const i = this.seatOf(userId);
    if (i === -1) throw new Error('Take a seat first.');
    this._checkAmount(amount);
    const seat = this.seats[i];
    const delta = amount - seat.bet;
    this._checkExposure(delta);
    try {
      if (delta > 0) {
        // Free-bet money is used first. Only the real part counts toward the player's own limits.
        const fromBonus = Math.min(delta, this.ledger.balance(userId, this.bonus));
        if (delta - fromBonus > 0) this.guard?.(userId, delta - fromBonus);
        if (delta - fromBonus > 0) this.ledger.debit(userId, this.currency, delta - fromBonus, 'bet', this.roundId);
        if (fromBonus > 0) this.ledger.debit(userId, this.bonus, fromBonus, 'bet', this.roundId);
        seat.betBonus = (seat.betBonus || 0) + fromBonus;
      }
      if (delta < 0) {
        // Lowering a bet gives back real money first and keeps the free bet on the table.
        const realOn = seat.bet - (seat.betBonus || 0);
        const realBack = Math.min(-delta, realOn);
        if (realBack > 0) this.ledger.credit(userId, this.currency, realBack, 'bet-cancel', this.roundId);
        if (-delta - realBack > 0) {
          this.ledger.credit(userId, this.bonus, -delta - realBack, 'bet-cancel', this.roundId);
          seat.betBonus -= -delta - realBack;
        }
      }
    } catch (e) {
      if (e instanceof InsufficientFunds) throw new Error('Not enough balance.');
      throw e;
    }
    seat.bet = amount;
    this._balanceEvent(userId);
    this._changed();
  }

  /** Bet Behind: stake on another seated player's hand. amount = your new total on that seat (0 cancels). */
  betBehind(user, seatIdx, amount) {
    if (this.phase !== 'BETTING') throw new Error('Betting is closed.');
    const seat = this.seats[seatIdx];
    if (!seat || seat.leaving) throw new Error('Nobody is sitting there.');
    if (seat.userId === user.id) throw new Error('That is your own seat.');
    if (this.seatOf(user.id) !== -1) throw new Error('Players with a seat can\'t bet behind.');
    this._checkAmount(amount);
    let b = this.behind.find((x) => x.seat === seatIdx && x.userId === user.id);
    const delta = amount - (b ? b.amount : 0);
    this._checkExposure(delta);
    try {
      if (delta > 0) this.guard?.(user.id, delta);
      if (delta > 0) this.ledger.debit(user.id, this.currency, delta, 'behind', this.roundId);
      if (delta < 0) this.ledger.credit(user.id, this.currency, -delta, 'behind-cancel', this.roundId);
    } catch (e) {
      if (e instanceof InsufficientFunds) throw new Error('Not enough balance.');
      throw e;
    }
    if (!b) this.behind.push((b = { seat: seatIdx, userId: user.id, name: user.name, amount: 0, result: null, payout: 0 }));
    b.amount = amount;
    if (!amount) this.behind = this.behind.filter((x) => x !== b);
    this._balanceEvent(user.id);
    this._changed();
  }

  _refundBehind(match, text) {
    for (const b of this.behind.filter(match)) {
      this.ledger.credit(b.userId, this.currency, b.amount, 'behind-cancel', this.roundId);
      this._balanceEvent(b.userId);
      this.onEvent(b.userId, { type: 'toast', text });
    }
    this.behind = this.behind.filter((b) => !match(b));
  }

  closeBetting() {
    if (this.phase !== 'BETTING') return;
    this._clearTimer();
    let any = false;
    const idle = []; // seats that sat out more rounds in a row than allowed
    const maxSkip = this.cfg.maxSkippedRounds ?? 1;
    for (const [i, s] of this.seats.entries()) {
      if (!s) continue;
      if (s.bet > 0) {
        s.hands = [{ ...newHand(s.bet), bonus: s.betBonus || 0 }];
        s.lastBet = s.bet;
        s.skipped = 0;
        any = true;
      } else if (!s.leaving) {
        s.skipped = (s.skipped || 0) + 1;
        if (s.skipped > maxSkip) idle.push(i);
      }
      s.bet = 0;
      s.betBonus = 0;
    }
    this._refundBehind((b) => !this.seats[b.seat]?.hands.length, 'The player you bet behind did not bet. Bet returned.');
    // Free the seats of players who keep sitting without betting, so others can play. Short cooldown.
    const cooldown = (this.cfg.seatCooldownSeconds ?? 15) * 1000;
    for (const i of idle) {
      const uid = this.seats[i].userId;
      this.seats[i] = null;
      this.cooldowns.set(uid, this.now() + cooldown);
      this.onEvent(uid, { type: 'toast', text: `You didn't bet ${maxSkip + 1} rounds in a row, so your seat was freed for other players. You can sit again in ${cooldown / 1000} seconds.` });
      this.onEvent(uid, { type: 'seatLost', until: this.now() + cooldown });
    }
    if (!any) {
      this.db.prepare("UPDATE rounds SET status = 'empty', ended_at = ? WHERE id = ?").run(Date.now(), this.roundId);
      this.startBetting();
      return;
    }
    this.db.prepare("UPDATE rounds SET status = 'dealing' WHERE id = ?").run(this.roundId);
    this.phase = 'DEALING';
    this.message = 'Bets closed. Dealing';
    const order = this.activeSeats().map(({ i }) => ({ seat: i, hand: 0 }));
    this.dealQueue = [...order, { dealer: true }, ...order];
    this.dealtStack = [];
    this._requestNext();
  }

  // ---------- cards ----------
  _request(target) {
    this.pending = target;
    this._changed();
    this._scheduleAuto();
  }

  _requestNext() {
    const t = this.dealQueue.shift();
    if (t) this._request(t);
    else this._afterInitialDeal();
  }

  _scheduleAuto() {
    clearTimeout(this._autoTimeout);
    if (!this.autoDeal || !this.pending) return;
    this._autoTimeout = setTimeout(() => {
      if (!this.pending || !this.autoDeal) return;
      if (this.shoe.length < 60) this.shoe = makeShoe(6);
      this.dealCard(this.shoe.pop(), 'auto');
    }, this.cfg.autoDealDelayMs);
  }

  setAutoDeal(on) {
    this.autoDeal = !!on;
    this._scheduleAuto();
    this._changed();
  }

  /** The single entry point for cards. source: 'manual' | 'camera' | 'auto'. */
  dealCard(card, source = 'manual') {
    if (!isCard(card)) throw new Error('Not a card: ' + card);
    if (!this.pending) throw new Error('No card is expected right now.');
    const t = this.pending;
    this.pending = null;
    clearTimeout(this._autoTimeout);

    if (t.dealer) {
      this.dealer.cards.push(card);
    } else {
      this.seats[t.seat].hands[t.hand].cards.push(card);
    }
    this.lastCard = { card, source, at: Date.now() };

    if (this.phase === 'DEALING') {
      this.dealtStack.push(t);
      this._requestNext();
    } else if (this.phase === 'PLAYING') {
      this._afterPlayerCard(t);
    } else if (this.phase === 'DEALER') {
      this._dealerStep();
    }
    this._changed();
  }

  /** Dealer mis-tap during the initial deal: take the last card back. */
  undoLastCard() {
    if (this.phase !== 'DEALING' || this.dealtStack.length === 0) throw new Error('Undo only works during the initial deal. Use Void round instead.');
    const t = this.dealtStack.pop();
    if (this.pending) this.dealQueue.unshift(this.pending);
    if (t.dealer) this.dealer.cards.pop();
    else this.seats[t.seat].hands[t.hand].cards.pop();
    this._request(t);
  }

  _afterInitialDeal() {
    this.phase = 'PLAYING';
    for (const { s } of this.activeSeats()) {
      const h = s.hands[0];
      if (isBlackjack(h)) h.done = true;
      if (s.leaving) h.done = true;
    }
    this.turn = null;
    this._nextTurn();
  }

  // ---------- player decisions ----------
  _nextTurn() {
    this._clearTimer();
    for (let i = 0; i < SEAT_COUNT; i++) {
      const s = this.seats[i];
      if (!s) continue;
      for (let h = 0; h < s.hands.length; h++) {
        const hand = s.hands[h];
        if (hand.done) continue;
        this.turn = { seat: i, hand: h };
        if (hand.cards.length < 2) {
          // Second card of a split hand.
          this.message = `${s.name}: split hand ${h + 1}`;
          this._request({ seat: i, hand: h });
          return;
        }
        this.message = `${s.name} to act`;
        this._setTimer('decision', this.cfg.decisionSeconds, () => this._autoStand());
        this._changed();
        return;
      }
    }
    this.turn = null;
    this._startDealer();
  }

  _autoStand() {
    if (this.phase !== 'PLAYING' || !this.turn || this.pending) return;
    const { seat, hand } = this.turn;
    this.seats[seat].hands[hand].done = true;
    this.onEvent(this.seats[seat].userId, { type: 'toast', text: 'Time ran out, you stand.' });
    this._nextTurn();
  }

  _afterPlayerCard(t) {
    const hand = this.seats[t.seat].hands[t.hand];
    const total = handValue(hand.cards).total;
    const splitAces = hand.fromSplit && hand.cards[0].startsWith('A');
    if (hand.doubled || total >= 21 || (splitAces && hand.cards.length >= 2) || this.seats[t.seat].leaving) {
      hand.done = true;
      this._nextTurn();
    } else {
      this._setTimer('decision', this.cfg.decisionSeconds, () => this._autoStand());
    }
  }

  availableActions(userId) {
    if (this.phase !== 'PLAYING' || !this.turn || this.pending) return [];
    const seat = this.seats[this.turn.seat];
    if (!seat || seat.userId !== userId) return [];
    const hand = seat.hands[this.turn.hand];
    const bal = this.ledger.balance(userId, this.currency);
    const acts = ['stand'];
    if (canHit(hand)) acts.push('hit');
    if (canDouble(hand) && bal >= hand.bet) acts.push('double');
    if (canSplit(seat, hand) && bal >= hand.bet) acts.push('split');
    return acts;
  }

  action(userId, act) {
    if (!this.availableActions(userId).includes(act)) throw new Error('You cannot do that now.');
    const { seat: si, hand: hi } = this.turn;
    const seat = this.seats[si];
    const hand = seat.hands[hi];
    if (act === 'double' || act === 'split') this.guard?.(userId, hand.bet); // before the timer stops
    this._clearTimer();
    switch (act) {
      case 'stand':
        hand.done = true;
        this._nextTurn();
        break;
      case 'hit':
        this._request({ seat: si, hand: hi });
        break;
      case 'double':
        this.ledger.debit(userId, this.currency, hand.bet, 'double', this.roundId);
        hand.bet *= 2;
        hand.doubled = true;
        this._balanceEvent(userId);
        this._request({ seat: si, hand: hi });
        break;
      case 'split': {
        this.ledger.debit(userId, this.currency, hand.bet, 'split', this.roundId);
        const [a, b] = hand.cards;
        seat.hands = [{ ...newHand(hand.bet, [a], true), bonus: hand.bonus || 0 }, newHand(hand.bet, [b], true)]; // free stake stays on the first hand
        this._balanceEvent(userId);
        this._nextTurn();
        break;
      }
    }
    this._changed();
  }

  // ---------- dealer ----------
  _startDealer() {
    this.phase = 'DEALER';
    this.message = 'Dealer plays';
    const live = this.activeSeats().flatMap(({ s }) => s.hands).filter((h) => !isBust(h.cards));
    if (live.length === 0) return this._settle(); // everyone bust: dealer does not draw
    this._request({ dealer: true }); // dealer's second card
  }

  _dealerStep() {
    const live = this.activeSeats().flatMap(({ s }) => s.hands).filter((h) => !isBust(h.cards));
    const onlyBlackjacks = live.every((h) => isBlackjack(h));
    if (onlyBlackjacks || !dealerShouldDraw(this.dealer.cards)) return this._settle();
    this._request({ dealer: true });
  }

  // ---------- settlement ----------
  _settle() {
    this._clearTimer();
    this.pending = null;
    this.turn = null;
    const detail = [];
    const played = new Map(); // userId -> hands for stats
    const note = (userId, h) => (played.get(userId) || played.set(userId, []).get(userId)).push(h);
    for (const { s, i } of this.activeSeats()) {
      let paid = 0;
      let bonusBack = 0;
      for (const h of s.hands) {
        const { result, payout } = settleHand(h, this.dealer.cards);
        h.result = result;
        h.done = true;
        // A free bet pays only its winnings: the free stake itself is not paid out as real money.
        // On a push the free stake goes back to the free-bet balance.
        const free = h.bonus || 0;
        if (free && result === 'push') bonusBack += free;
        h.payout = payout > 0 ? payout - free : 0;
        paid += h.payout;
      }
      if (paid > 0) this.ledger.credit(s.userId, this.currency, paid, 'payout', this.roundId);
      if (bonusBack > 0) this.ledger.credit(s.userId, this.bonus, bonusBack, 'payout', this.roundId);
      for (const h of s.hands) note(s.userId, { bet: h.bet - (h.bonus || 0), payout: h.payout, result: h.result });
      const staked = s.hands.reduce((a, h) => a + h.bet - (h.bonus || 0), 0);
      const free = s.hands.reduce((a, h) => a + (h.bonus || 0), 0);
      this.onEvent(s.userId, { type: 'result', net: paid - staked, free, hands: s.hands.map((h) => h.result) });
      this._balanceEvent(s.userId);
      detail.push({ seat: i, userId: s.userId, hands: s.hands });
    }
    // Bet Behind follows the seated player's first hand. It does not double or split with them.
    for (const b of this.behind) {
      const h = this.seats[b.seat]?.hands[0];
      const { result, payout } = h ? settleHand({ ...h, bet: b.amount }, this.dealer.cards) : { result: 'push', payout: b.amount };
      b.result = result;
      b.payout = payout;
      if (payout > 0) this.ledger.credit(b.userId, this.currency, payout, 'payout', this.roundId);
      note(b.userId, { bet: b.amount, payout, result });
      this.onEvent(b.userId, { type: 'result', net: payout - b.amount, hands: [result], behind: true, seatName: this.seats[b.seat]?.name });
      this._balanceEvent(b.userId);
    }
    try {
      this.onSettled?.([...played].map(([userId, hands]) => ({ userId, hands })), this.roundId);
    } catch (e) {
      console.warn('stats', e.message);
    }
    if (this.behind.length) detail.push({ behind: this.behind.map(({ seat, userId, amount, result, payout }) => ({ seat, userId, amount, result, payout })) });
    const dv = handValue(this.dealer.cards).total;
    const dealerBJ = this.dealer.cards.length === 2 && dv === 21;
    this.history.unshift({ roundId: this.roundId, total: dv, blackjack: dealerBJ, bust: dv > 21, cards: [...this.dealer.cards] });
    this.history = this.history.slice(0, 20);
    this.db
      .prepare("UPDATE rounds SET status = 'settled', ended_at = ?, dealer_cards = ?, detail = ? WHERE id = ?")
      .run(Date.now(), JSON.stringify(this.dealer.cards), JSON.stringify(detail), this.roundId);
    this.phase = 'RESULT';
    this.message = dealerBJ ? 'Dealer has blackjack' : dv > 21 ? `Dealer busts with ${dv}` : `Dealer has ${dv}`;
    this._setTimer('result', this.cfg.resultSeconds, () => this.startBetting());
    this._changed();
  }

  /** Cancel the round and return every stake. For dealer mistakes, stream failure, misdeals. */
  voidRound(reason = 'Round cancelled by the dealer. All bets returned.') {
    if (!this.roundId || this.phase === 'IDLE' || this.phase === 'RESULT') throw new Error('No round in progress to void.');
    this._clearTimer();
    clearTimeout(this._autoTimeout);
    for (const s of this.seats) {
      if (!s) continue;
      const stake = s.bet + s.hands.reduce((a, h) => a + h.bet, 0);
      const free = (s.betBonus || 0) + s.hands.reduce((a, h) => a + (h.bonus || 0), 0);
      if (stake > 0) {
        this._refund(s.userId, stake, free, 'void-refund');
        this._balanceEvent(s.userId);
        this.onEvent(s.userId, { type: 'toast', text: reason });
      }
      s.bet = 0;
      s.betBonus = 0;
      s.hands = [];
    }
    this._refundBehind(() => true, reason);
    this.db.prepare("UPDATE rounds SET status = 'void', ended_at = ? WHERE id = ?").run(Date.now(), this.roundId);
    this.pending = null;
    this.turn = null;
    this.dealQueue = [];
    this.phase = 'RESULT';
    this.message = 'Round void, bets returned';
    this._setTimer('result', 3, () => this.startBetting());
    this._changed();
  }

  // ---------- views ----------
  snapshot() {
    return {
      phase: this.phase,
      roundId: this.roundId,
      message: this.message,
      timer: this.timer && { kind: this.timer.kind, endsAt: this.timer.endsAt, seconds: this.timer.seconds },
      serverNow: Date.now(),
      turn: this.turn,
      pending: this.pending,
      autoDeal: this.autoDeal,
      dealer: { cards: this.dealer.cards, value: handValue(this.dealer.cards) },
      seats: this.seats.map((s) =>
        s && {
          userId: s.userId,
          name: s.name,
          holder: s.holder,
          tier: s.tier,
          avatar: s.avatar,
          bet: s.bet,
          lastBet: s.lastBet,
          leaving: s.leaving,
          skipped: s.skipped || 0,
          vip: !!s.vip,
          hands: s.hands.map((h) => ({ ...h, value: handValue(h.cards), blackjack: isBlackjack(h) })),
        }
      ),
      history: this.history,
      limits: this.limits,
      vipClaims: [...this.vipClaims].map(([seat, c]) => ({ seat, userId: c.user.id, name: c.user.name })),
      behind: this.behind.map(({ seat, userId, name, amount, result }) => ({ seat, userId, name, amount, result })),
    };
  }
}
