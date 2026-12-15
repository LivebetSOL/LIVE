import { test } from 'node:test';
import assert from 'node:assert/strict';
import { handValue, settleHand, newHand, isBlackjack, canSplit, dealerShouldDraw } from '../server/engine.js';

test('hand values with aces', () => {
  assert.deepEqual(handValue(['AS', 'KD']), { total: 21, soft: true });
  assert.deepEqual(handValue(['AS', 'AD', '9C']), { total: 21, soft: true });
  assert.deepEqual(handValue(['AS', '6D', 'KC']), { total: 17, soft: false });
  assert.equal(handValue(['10S', '5D', '9C']).total, 24);
});

test('dealer stands on soft 17', () => {
  assert.equal(dealerShouldDraw(['AS', '6H']), false);
  assert.equal(dealerShouldDraw(['10S', '6H']), true);
});

test('blackjack pays 3:2, split 21 is not blackjack', () => {
  assert.deepEqual(settleHand(newHand(1000, ['AS', 'KD']), ['9S', '8H']), { result: 'blackjack', payout: 2500 });
  const split = newHand(1000, ['AS', 'KD'], true);
  assert.equal(isBlackjack(split), false);
  assert.deepEqual(settleHand(split, ['9S', 'AH']), { result: 'win', payout: 2000 });
});

test('dealer blackjack beats 21 and pushes blackjack', () => {
  assert.deepEqual(settleHand(newHand(1000, ['7S', '7D', '7C']), ['AS', 'QH']), { result: 'lose', payout: 0 });
  assert.deepEqual(settleHand(newHand(1000, ['AS', 'QD']), ['AH', 'KH']), { result: 'push', payout: 1000 });
});

test('bust loses even when dealer busts', () => {
  assert.deepEqual(settleHand(newHand(1000, ['10S', '5D', '9C']), ['10S', '6D', 'KC']), { result: 'bust', payout: 0 });
});

test('split by value (10 and K)', () => {
  const seat = { hands: [newHand(100, ['10S', 'KD'])] };
  assert.equal(canSplit(seat, seat.hands[0]), true);
});
