// Make a new house hot wallet for the cashier, or check an existing one.
//   node scripts/house-wallet.js            -> prints a new keypair to put in .env
//   node scripts/house-wallet.js --airdrop  -> also asks devnet for 1 test SOL (devnet only)
import { newKeypair, keypairFromSecret } from '../server/solanaTx.js';
import { config } from '../server/config.js';
import { makeRpc } from '../server/payments.js';

const existing = config.houseSecretKey ? keypairFromSecret(config.houseSecretKey) : null;
const kp = existing || newKeypair();
if (existing) console.log(`House wallet from .env: ${kp.publicKey}`);
else {
  console.log('New house wallet. Add this line to .env and keep it secret (it controls the funds):\n');
  console.log(`HOUSE_SECRET_KEY=${kp.secretKey}\n`);
  console.log(`Public address: ${kp.publicKey}`);
}
console.log(`Network: ${config.solanaNetwork} (${config.paymentsRpcUrl})`);
const rpc = makeRpc(config.paymentsRpcUrl);
if (process.argv.includes('--airdrop')) {
  if (config.solanaNetwork !== 'devnet') throw new Error('Airdrops only exist on devnet.');
  try {
    const sig = await rpc('requestAirdrop', [kp.publicKey, 1_000_000_000]);
    console.log('Airdrop requested:', sig, '\nIf it is rate-limited, use https://faucet.solana.com instead.');
  } catch (e) {
    console.log('Airdrop failed (' + e.message + '). Use https://faucet.solana.com instead.');
  }
}
try {
  const { value } = await rpc('getBalance', [kp.publicKey, { commitment: 'confirmed' }]);
  console.log(`Balance: ${value / 1e9} SOL`);
} catch (e) {
  console.log('Could not read the balance: ' + e.message);
}
