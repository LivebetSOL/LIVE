# Going live: server, video and the SOL cashier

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

## 4. SOL cashier (devnet first)

The table runs with free chips until you switch it to SOL. **Start on devnet**, where SOL is free test money, and play through deposits, bets and withdrawals before using real funds.

1. Make the two wallets:
   ```bash
   cd /opt/live-blackjack && sudo -u casino npm run house
   ```
   - **House bankroll wallet** (`HOUSE_SECRET_KEY`): the house's own money. Creator fees come in here, and table limits follow its balance.
   - **Player-funds wallet** (`PLAYER_FUNDS_SECRET_KEY`): deposits come in here and withdrawals go out from here. It holds what players are owed.

   Every `SETTLE_MINUTES` (default 5) the server compares the player-funds wallet with what players are owed. Anything above that is house winnings and moves to the bankroll wallet. If players won, the bankroll tops the player-funds wallet up. Every move is listed on the admin page.

   Put the printed lines in `.env`. Anyone with these keys controls the funds, so keep them secret and backed up. Player deposit addresses are derived from the bankroll key, so back that one up first.
2. Fund the bankroll wallet with test SOL at https://faucet.solana.com (choose devnet), or run `npm run house -- --airdrop`.
3. In `.env` set:
   ```
   CURRENCY=SOL
   SOLANA_NETWORK=devnet
   CHIPS=0.01,0.05,0.1,0.5,1
   MIN_BET=0.01
   MAX_BET=2
   ```
4. `systemctl restart live-blackjack`. In Phantom, switch to devnet (**Settings → Developer settings → Testnet mode**), get test SOL from the faucet, sign in at the table and open **Deposit / Withdraw**.
5. Watch the cashier at `https://play.yourdomain.com/admin` (paste `ADMIN_TOKEN` from `.env`). It shows the hot wallet balance, what players are owed, and withdrawals waiting for approval.

How the money moves:
- **Deposits:** the player approves a transfer in Phantom. The server checks it on chain and credits it once, to the wallet that sent it. Transfers sent by hand from the player's own wallet are picked up within about 15 seconds.
- **Withdrawals:** paid only to the wallet the player signed in with. Up to `WITHDRAW_AUTO_MAX` SOL goes out automatically; anything larger waits for you to approve it in the admin page. A payout that fails on chain is refunded to the player's balance only after its transaction has expired, so it can never be paid twice.
- **Keep the hot wallet small.** It only needs enough for a day of withdrawals. Keep the rest in a separate wallet that the server doesn't have the key to, and top up by hand. The admin page's "Cover" figure shows the hot wallet balance minus what players are owed.

### Switching to mainnet

Change `SOLANA_NETWORK=mainnet-beta`, add `ALLOW_MAINNET=true`, use a new house wallet and set `PAYMENTS_RPC_URL` to a paid or free-tier Helius/QuickNode URL. The public RPC rate-limits.

## 5. Table limits from the bankroll

On SOL tables the limits change every round with the house's own money:

- **Bankroll** = bankroll wallet balance, plus or minus the house result not yet settled from the player-funds wallet, minus `HOUSE_RESERVE` per wallet. Between settlements this is the same as (both wallets) − (what players are owed).
- **Max bet per seat** = bankroll × the % you set on the admin page (default 2.5%: $5 at $200, $25 at $1,000). It never goes below the floor (default $0.10) or above the ceiling (default $100; 0 turns the ceiling off).
- **Round cap** = bankroll × % (default 10%). Everything staked in one round has to fit under it: seats, Bet Behind, doubles and splits. Bets that would go over it are refused.
- **Inflow boost** (off by default): counts N hours of recent creator-fee income as bankroll.
- Dollar amounts use the live SOL price from CoinGecko, or the fallback price you set.

Next to the settings, the admin page estimates how likely the bankroll is to halve within an hour, a day and 30 days. The estimate updates as you change the numbers. It's a rough model, but it shows the trade-off between bigger bets and the chance of the bankroll running dry.

## 6. Creator fees into the bankroll wallet

Put the token creator wallet's key in `CREATOR_SECRET_KEY`. Every `SWEEP_MINUTES` the server moves everything above `CREATOR_KEEP` from that wallet into the bankroll wallet, and the admin page lists each sweep. Claiming the rewards from Pump.fun or Meteora into the creator wallet is still a step you do on their site. Each platform does it differently, and an automatic claim needs testing on your actual token first. The code has a hook for it (`claimers` in `server/sweep.js`).

## 7. Player protection settings

These are in `.env`:

| Setting | Default | What it does |
| --- | --- | --- |
| Player limits | on | Players set daily/weekly/monthly deposit and loss limits in the cashier. Lower limits apply straight away; higher ones after `LIMIT_INCREASE_DELAY_HOURS` (24). |
| Breaks | on | 24 hours to 6 months. The player can't bet or deposit until the break ends, and it can't be shortened. Withdrawals still work. |
| `REALITY_CHECK_MINUTES` | 60 | Reminds players how long they've been at the table. 0 turns it off. |
| `MIN_AGE` | 18 | Players confirm their age once before playing for SOL. |
| `MAX_DEPOSIT_PER_DAY` | 0 (none) | Site-wide daily deposit cap per player, in SOL. |
| `WITHDRAW_DAILY_MAX` | 10 | SOL per player per 24 hours. |
| `GEO_BLOCK_ENABLED` / `BLOCKED_COUNTRIES` | off | Blocks real-money play from listed countries, using Cloudflare's `CF-IPCountry` header. |
| `KYC_ENABLED` | off | Hook only. When a verification provider is added, it sets each player's level through `POST /api/admin/kyc`, and players below level 1 can't play for SOL. |

Every deposit, withdrawal, limit change and break is written to the `audit` table.
