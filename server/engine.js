// Pure blackjack rules. No I/O, no timers: everything here is deterministic and unit-tested.
//
// Rules (European no-hole-card, common for live tables):
//  - Dealer takes one up card during the initial deal; the second card comes after all players act.
//  - Dealer stands on all 17s (S17).
//  - Blackjack pays 3:2. A 21 after a split is not blackjack.
//  - Double on any first two cards. Split once (two hands max per seat). Split aces get one card each.
//  - If the dealer gets blackjack, every player hand that is not blackjack loses, doubles and splits included.

export const RANKS = ['A', '2', '3', '4', '5', '6', '7', '8', '9', '10', 'J', 'Q', 'K'];
export const SUITS = ['S', 'H', 'D', 'C'];

export function isCard(c) {
  return typeof c === 'string' && /^(A|[2-9]|10|J|Q|K)[SHDC]$/.test(c);
}

export function rankOf(card) {
  return card.slice(0, -1);
}

export function cardValue(card) {
  const r = rankOf(card);
  if (r === 'A') return 11;
  if (r === 'J' || r === 'Q' || r === 'K') return 10;
  return Number(r);
}

/** @returns {{total:number, soft:boolean}} */
export function handValue(cards) {
  let total = 0;
  let aces = 0;
  for (const c of cards) {
    total += cardValue(c);
    if (rankOf(c) === 'A') aces++;
  }
  while (total > 21 && aces > 0) {
    total -= 10;
    aces--;
  }
  return { total, soft: aces > 0 };
}

export function isBlackjack(hand) {
  return hand.cards.length === 2 && !hand.fromSplit && handValue(hand.cards).total === 21;
}

export function isBust(cards) {
  return handValue(cards).total > 21;
}

export function dealerShouldDraw(cards) {
  return handValue(cards).total < 17; // S17: stand on soft 17 too
}

export function newHand(bet, cards = [], fromSplit = false) {
  return { cards, bet, doubled: false, fromSplit, done: false, result: null, payout: 0 };
}

export function canDouble(hand) {
  return !hand.done && hand.cards.length === 2 && !hand.doubled && !(hand.fromSplit && rankOf(hand.cards[0]) === 'A');
}

export function canSplit(seat, hand) {
  if (hand.done || seat.hands.length > 1 || hand.cards.length !== 2) return false;
  return cardValue(hand.cards[0]) === cardValue(hand.cards[1]);
}

export function canHit(hand) {
  if (hand.done) return false;
  if (hand.fromSplit && rankOf(hand.cards[0]) === 'A') return false; // split aces: one card only
  return handValue(hand.cards).total < 21;
}

/**
 * Settle one hand against the dealer.
 * payout = total returned to the player (stake included). 0 means the stake is lost.
 */
export function settleHand(hand, dealerCards) {
  const p = handValue(hand.cards).total;
  const d = handValue(dealerCards).total;
  const dealerBJ = dealerCards.length === 2 && d === 21;
  const playerBJ = isBlackjack(hand);
  const stake = hand.bet;

  if (p > 21) return { result: 'bust', payout: 0 };
  if (playerBJ && dealerBJ) return { result: 'push', payout: stake };
  if (playerBJ) return { result: 'blackjack', payout: stake + Math.floor((stake * 3) / 2) };
  if (dealerBJ) return { result: 'lose', payout: 0 };
  if (d > 21) return { result: 'win', payout: stake * 2 };
  if (p > d) return { result: 'win', payout: stake * 2 };
  if (p === d) return { result: 'push', payout: stake };
  return { result: 'lose', payout: 0 };
}

/** A shuffled multi-deck shoe, used only for demo auto-dealing (a real dealer enters cards). */
export function makeShoe(decks = 6, rand = Math.random) {
  const shoe = [];
  for (let d = 0; d < decks; d++) for (const s of SUITS) for (const r of RANKS) shoe.push(r + s);
  for (let i = shoe.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [shoe[i], shoe[j]] = [shoe[j], shoe[i]];
  }
  return shoe;
}
