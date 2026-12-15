// Pluggable currencies. The game and ledger only ever see integer minor units plus these definitions.
//
// To take real SOL or token bets later, implement deposit detection (watch a house wallet, credit the
// ledger with reason 'deposit') and withdrawals (sign a transfer, debit with reason 'withdraw').
// Game code does not change: it only calls ledger.debit / ledger.credit.
export const CURRENCIES = {
  PLAY: { code: 'PLAY', label: 'Play $', symbol: '$', decimals: 2, real: false },
  // Real money: balances are kept in USDC (dollars). SOL deposits are swapped to USDC when they arrive.
  USDC: { code: 'USDC', label: 'USDC', symbol: '$', decimals: 6, real: true },
  SOL: { code: 'SOL', label: 'SOL', symbol: '◎', decimals: 9, real: true },
  TOKEN: { code: 'TOKEN', label: 'Token', symbol: '', decimals: 6, real: true }, // Pump.fun tokens use 6 decimals
  // Free-bet money from holder drops: can be bet, never withdrawn. Winnings are paid in the real currency.
  USDC_BONUS: { code: 'USDC_BONUS', label: 'Free bet', symbol: '$', decimals: 6, real: false, bonus: true },
  PLAY_BONUS: { code: 'PLAY_BONUS', label: 'Free bet', symbol: '$', decimals: 2, real: false, bonus: true },
  SOL_BONUS: { code: 'SOL_BONUS', label: 'Free bet', symbol: '◎', decimals: 9, real: false, bonus: true },
  TOKEN_BONUS: { code: 'TOKEN_BONUS', label: 'Free bet', symbol: '', decimals: 6, real: false, bonus: true },
};

export const bonusOf = (currency) => currency + '_BONUS';

export function toMinor(currency, amount) {
  return Math.round(amount * 10 ** CURRENCIES[currency].decimals);
}

export function toMajor(currency, minor) {
  return minor / 10 ** CURRENCIES[currency].decimals;
}
