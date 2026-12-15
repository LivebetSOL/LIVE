// Rough risk estimate for the house bankroll, shared by the admin page and the tests.
//
// Model: every round the table stakes a fraction f of the bankroll (bets scale with the bankroll,
// capped by the exposure limit). Each unit staked returns the house +EDGE on average with variance
// VAR, and seats are correlated because they all play against the same dealer hand. The log of the
// bankroll then moves like Brownian motion with drift; the chance of falling to a given level within
// T rounds has a closed form. It's an estimate for comparing settings, not a guarantee.
const EDGE = 0.0045; // house edge per unit bet, basic-strategy players, these rules (European, S17, 3:2)
const VAR = 1.27; // variance of one hand per unit bet (doubles and blackjacks included)
const RHO = 0.5; // correlation between seats in the same round

function phi(x) {
  // standard normal CDF (Abramowitz-Stegun 7.1.26)
  const t = 1 / (1 + 0.3275911 * Math.abs(x) / Math.SQRT2);
  const y = 1 - ((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-(x * x) / 2);
  return x >= 0 ? (1 + y) / 2 : (1 - y) / 2;
}

/** P(log-bankroll drops by `a` within T rounds), drift m and variance s2 per round. */
function hit(a, m, s2, T) {
  if (T <= 0) return 0;
  const s = Math.sqrt(s2 * T);
  const p = phi((-a - m * T) / s) + Math.exp((-2 * m * a) / s2) * phi((-a + m * T) / s);
  return Math.min(1, Math.max(0, p));
}

/**
 * @param o.maxBetPct     max bet per seat, % of bankroll
 * @param o.exposurePct   cap on everything staked in one round, % of bankroll
 * @param o.players       average bets per round (seats plus Bet Behind)
 * @param o.betShare      average bet as a share of the max bet (0..1)
 * @param o.roundsPerHour
 * @param o.hoursPerDay
 * @param o.inflowPerHourPct  creator-fee income per hour, % of bankroll
 */
export function riskOfRuin(o) {
  const k = Math.max(1, o.players);
  const f = Math.min((k * o.maxBetPct * o.betShare) / 100, o.exposurePct / 100); // staked per round, share of bankroll
  const unitVar = (VAR * (1 + (k - 1) * RHO)) / k;
  const inflow = (o.inflowPerHourPct || 0) / 100 / o.roundsPerHour;
  const s2 = f * f * unitVar;
  const m = f * EDGE + inflow - s2 / 2; // log drift per round
  const rounds = (h) => Math.round(h * o.roundsPerHour);
  const out = {};
  for (const [label, a] of [['half', Math.log(2)], ['ninety', Math.log(10)]]) {
    out[label] = { hour: hit(a, m, s2, rounds(1)), day: hit(a, m, s2, rounds(o.hoursPerDay)), month: hit(a, m, s2, rounds(o.hoursPerDay * 30)) };
  }
  out.stakePerRoundPct = f * 100;
  out.kellyPct = (EDGE / unitVar) * 100; // stake per round that grows the bankroll fastest
  return out;
}

export const RISK_DEFAULTS = { players: 3, betShare: 0.6, roundsPerHour: 50, hoursPerDay: 8 };
