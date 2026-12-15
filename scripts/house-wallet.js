// Make the two cashier wallets, or check existing ones.
//   npm run house             -> prints new keys for any wallet missing from .env, and both balances
//   npm run house -- --airdrop -> also asks devnet for 1 test SOL for the bankroll wallet (devnet only)
// HOUSE_SECRET_KEY:          house bankroll wallet (creator fees come in here; table limits are based on it)
// PLAYER_FUNDS_SECRET_KEY:   player-funds wallet (deposits come in, withdrawals go out; holds what players are owed)
import { newKeypair, keypairFromSecret } from '../server/solanaTx.js';
import { config } from '../server/config.js';
import { makeRpc } from '../server/payments.js';

const rpc = makeRpc(config.paymentsRpcUrl);
console.log(`Network: ${config.solanaNetwork} (${config.paymentsRpcUrl})\n`);
const wallets = [
  ['HOUSE_SECRET_KEY', 'House bankroll wallet', config.houseSecretKey],
  ['PLAYER_FUNDS_SECRET_KEY', 'Player-funds wallet', config.playerFundsSecretKey],
];
const made = [];
for (const [env, label, secret] of wallets) {
  const existing = secret ? keypairFromSecret(secret) : null;
  const kp = existing || newKeypair();
  if (!existing) made.push(`${env}=${kp.secretKey}`);
  let bal = '?';
  try {
    bal = (await rpc('getBalance', [kp.publicKey, { commitment: 'confirmed' }])).value / 1e9 + ' SOL';
  } catch (e) {
    bal = 'could not read (' + e.message + ')';
  }
  console.log(`${label}${existing ? '' : ' (new)'}: ${kp.publicKey}  balance ${bal}`);
  if (env === 'HOUSE_SECRET_KEY' && process.argv.includes('--airdrop')) {
    if (config.solanaNetwork !== 'devnet') throw new Error('Airdrops only exist on devnet.');
    try {
      console.log('  airdrop requested:', await rpc('requestAirdrop', [kp.publicKey, 1_000_000_000]));
    } catch (e) {
      console.log('  airdrop failed (' + e.message + '). Use https://faucet.solana.com instead.');
    }
  }
}
if (made.length) {
  console.log('\nAdd these lines to .env and keep them secret (they control the funds):\n');
  for (const l of made) console.log(l);
}
