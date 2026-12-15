# Going live: server, video and the cashier

This is the cheapest setup that works: one small Linux server runs the game, the video relay and the database.

```
Dealer camera ─▶ OBS ──WHIP──▶ MediaMTX ──WHEP──▶ players' browsers (under 1 s delay)
                                  │  (same server)
Players' browsers ◀─websocket─▶ game server ─ SQLite file
                                  │
                      Solana RPC (devnet by default)
```

## 1. Get a server and a domain

- **Server:** any Ubuntu 24.04 VPS with 2 vCPU / 4 GB RAM (Hetzner, OVH, Contabo, DigitalOcean…). That's roughly €5–10 a month.
- **Video traffic is the real limit.** Each viewer pulls about 2–3 Mbit/s. A 1 Gbit/s server with generous traffic handles around 150–250 viewers. Check the provider's monthly traffic allowance: 100 viewers for 8 hours a day is roughly 8–10 TB a month. Hetzner includes 20 TB.
- **Domain:** two names pointing at the server's IP, for example `play.yourdomain.com` (the table) and `stream.yourdomain.com` (video). On Cloudflare you can proxy `play` (orange cloud), but leave `stream` as **DNS only**, because WebRTC video needs UDP.

## 2. Install everything (one command)

SSH into the server as root and run:

```bash
curl -fsSL https://raw.githubusercontent.com/LivebetSOL/LIVE/main/deploy/install.sh -o install.sh
bash install.sh play.yourdomain.com stream.yourdomain.com
```

If the repo is private, use a GitHub token with read access: `REPO=https://<token>@github.com/LivebetSOL/LIVE.git bash install.sh …`

The script installs Node 22, Caddy (automatic HTTPS), MediaMTX (video) and the game. It also creates `/opt/live-blackjack/.env` with a random dealer PIN and admin token, opens the firewall and starts the services. It prints the addresses and the OBS password at the end. To update later, run the same command again.

## 3. Camera and OBS

1. Mount the camera above and in front of the dealer. The table layout expects the table edge to sit a little below the middle of the picture, like the sample studio image. Shoot at 1920×1080 (16:9).
2. In OBS 30 or newer: **Settings → Stream → Service: WHIP**.
   - Server: `https://stream.yourdomain.com/table1/whip`
   - Bearer token: the stream password the install script printed (user `dealer`).
3. **Settings → Output:** video bitrate 2500–3500 Kbps, keyframe interval 1 s, x264 or hardware encoder, tune *zerolatency* if offered. **Settings → Video:** 1920×1080, 30 fps.
4. Press **Start Streaming**. The table page switches from the sample picture to the live camera by itself.

The OBS-to-MediaMTX password step hasn't been tested on a real server yet. If OBS gets "unauthorized", check MediaMTX's log with `journalctl -u mediamtx -f`.

The dealer uses `https://play.yourdomain.com/dealer` on a tablet next to the table to enter each card (PIN in `.env`). Set `AUTO_DEAL=false` in `.env` once a real dealer is dealing.

## 4. Cashier: dollars, SOL and USDC deposits (devnet first)

The table runs with free play money until you switch on the cashier. Balances, bets and payouts are in **dollars (USDC)**. Players can deposit **SOL or USDC**:

- **USDC** is credited 1:1.
- **SOL** is swapped to USDC as soon as it arrives, through Jupiter at the market rate, and the dollars that come out of the swap are credited. The Deposit tab tells players this.
- **Withdrawals** are paid in USDC, or in SOL if the player picks it (the dollars are swapped to SOL when it's sent).

**Start on devnet**, where everything is free test money. Jupiter doesn't run on devnet, so there SOL deposits are credited at the market price without a real swap (`SWAP_MODE=simulate`); the SOL just stays in the wallet. Devnet USDC comes from https://faucet.circle.com.

1. Make the two wallets:
   ```bash
   cd /opt/live-blackjack && sudo -u casino npm run house
   ```
   - **House bankroll wallet** (`HOUSE_SECRET_KEY`): the house's own money, in USDC. Creator fees come in here (and are swapped to USDC), and table limits follow its balance.
   - **Player-funds wallet** (`PLAYER_FUNDS_SECRET_KEY`): deposits come in here and withdrawals go out from here. It holds what players are owed, in USDC.

   Every `SETTLE_MINUTES` (default 5) the server compares the player-funds wallet's USDC with what players are owed. Anything above that is house winnings and moves to the bankroll wallet. If players won, the bankroll tops the player-funds wallet up. Every move is listed on the admin page.

   Put the printed lines in `.env`. Anyone with these keys controls the funds, so keep them secret and backed up. Player deposit addresses are derived from the bankroll key, so back that one up first.
2. Each wallet needs a little SOL for network fees (`HOUSE_RESERVE`, default 0.05 SOL each; it is never swapped). On devnet get it at https://faucet.solana.com or run `npm run house -- --airdrop`. Put some USDC in the bankroll wallet: that's the bankroll.
3. In `.env` set:
   ```
   CURRENCY=USDC
   SOLANA_NETWORK=devnet
   ```
4. `systemctl restart live-blackjack`. In Phantom, switch to devnet (**Settings → Developer settings → Testnet mode**), sign in at the table and open **Deposit / Withdraw**.
5. Watch the cashier at `https://play.yourdomain.com/admin` (paste `ADMIN_TOKEN` from `.env`). It shows both wallets (USDC, plus SOL for fees), what players are owed, withdrawals waiting for approval, and any swap that needs checking.

How the money moves:
- **Deposits:** every player has a personal deposit address (with a QR code). Whatever arrives there is theirs, whichever wallet sent it. For username accounts, the first wallet that pays in is linked for good: the token is checked there and withdrawals go back to it. Later top-ups can come from any wallet. Deposits are moved on to the player-funds wallet automatically.
- **Swaps:** if Jupiter gives no clear answer (for example the connection drops mid-swap), the deposit or withdrawal is parked as "swap-check" and never repeated on its own. Look at the player-funds wallet on the explorer and settle it on the admin page.
- **Withdrawals:** paid only to the player's own wallet. Up to `WITHDRAW_AUTO_MAX` dollars goes out automatically; anything larger waits for you to approve it on the admin page. A USDC payout that fails on chain is refunded only after its transaction has expired, so it can never be paid twice. A SOL payout that was already swapped is sent again instead.
- **Keep the hot wallets small.** They only need enough for a day of withdrawals. Keep the rest in a wallet the server doesn't have the key to.

### Switching to mainnet

Change `SOLANA_NETWORK=mainnet-beta`, add `ALLOW_MAINNET=true`, use new wallets and set `PAYMENTS_RPC_URL` to a Helius/QuickNode URL (the public RPC rate-limits). SOL deposits are then really swapped through Jupiter. A free `JUPITER_API_KEY` from https://developers.jup.ag gives a higher rate limit. Do one small real deposit and withdrawal of each kind first: the Jupiter path has only been tested against a simulated Jupiter, not the live one.

## 5. Table limits from the bankroll

On real-money tables the limits change every round with the house's own money:

- **Bankroll** = USDC in both wallets − what players are owed. Between settlements this includes the house result still sitting in the player-funds wallet.
- **Max bet per seat** = bankroll × the % you set on the admin page (default 2.5%: $5 at $200, $25 at $1,000). It never goes below the floor (default $0.50, the smallest chip) or above the ceiling (default $100; 0 turns the ceiling off). Chips above the max bet are greyed out for players.
- **Round cap** = bankroll × % (default 10%). Everything staked in one round has to fit under it: seats, Bet Behind, doubles and splits. Bets that would go over it are refused.
- **Inflow boost** (off by default): counts N hours of recent creator-fee income (after its swap to USDC) as bankroll.

Next to the settings, the admin page estimates how likely the bankroll is to halve within an hour, a day and 30 days. The estimate updates as you change the numbers. It's a rough model, but it shows the trade-off between bigger bets and the chance of the bankroll running dry.

## 6. Creator fees into the bankroll wallet

Put the token creator wallet's key in `CREATOR_SECRET_KEY`. Every `SWEEP_MINUTES` the server moves everything above `CREATOR_KEEP` from that wallet into the bankroll wallet, then swaps the bankroll wallet's SOL above `HOUSE_RESERVE` to USDC (mainnet). The admin page lists each sweep. Claiming the rewards from Pump.fun or Meteora into the creator wallet is still a step you do on their site. Each platform does it differently, and an automatic claim needs testing on your actual token first. The code has a hook for it (`claimers` in `server/sweep.js`).

## 7. Player protection settings

These are in `.env`:

| Setting | Default | What it does |
| --- | --- | --- |
| Player limits | on | Players set daily/weekly/monthly deposit and loss limits in the cashier. Lower limits apply straight away; higher ones after `LIMIT_INCREASE_DELAY_HOURS` (24). |
| Breaks | on | 24 hours to 6 months. The player can't bet or deposit until the break ends, and it can't be shortened. Withdrawals still work. |
| `REALITY_CHECK_MINUTES` | 60 | Reminds players how long they've been at the table. 0 turns it off. |
| `MIN_AGE` | 18 | Players confirm their age once before playing for real money. |
| `MAX_DEPOSIT_PER_DAY` | 0 (none) | Site-wide daily deposit cap per player, in dollars. |
| `WITHDRAW_DAILY_MAX` | 1000 | Dollars per player per 24 hours. |
| `GEO_BLOCK_ENABLED` / `BLOCKED_COUNTRIES` | off | Blocks real-money play from listed countries, using Cloudflare's `CF-IPCountry` header. |
| `KYC_ENABLED` | off | Hook only. When a verification provider is added, it sets each player's level through `POST /api/admin/kyc`, and players below level 1 can't play for real money. |

Every deposit, withdrawal, limit change and break is written to the `audit` table.
