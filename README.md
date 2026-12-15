# Live Blackjack

A live-dealer blackjack table for your own website: a real dealer on camera, players betting from their browser, live chat, and seats for holders of your Solana token.

This is the first prototype. It runs end to end with **free play chips**. No real SOL or tokens move yet.

## Try it locally

You need Node.js 22.13 or newer.

```bash
npm install
npm start
```

- Player table: http://localhost:3000
- Dealer console: http://localhost:3000/dealer (PIN `1234`)

Open the table in two browser windows to see two players. With `AUTO_DEAL=true` (the default) the server deals random cards itself, so you can play without a dealer. Turn auto-deal off in the dealer console to enter cards by hand.

Run the tests with `npm test`.

## What's in it

| Part | Where | What it does |
| --- | --- | --- |
| Game engine | `server/engine.js` | Blackjack rules, pure and unit-tested |
| Table | `server/table.js` | The round loop: betting timer, initial deal, player decisions with a timer, dealer draw, payouts, void round |
| Ledger | `server/ledger.js`, `server/currencies.js` | Balances in integer minor units, append-only history of every change, currency is pluggable |
| Sign-in | `server/auth.js` | Guest (free chips) or Phantom wallet (signs a message, no transaction) |
| Token gate | `server/solana.js` | Checks the wallet holds `MIN_TOKEN_BALANCE` of `TOKEN_MINT` before it can sit |
| Chat | `server/chat.js` | Length limit, slow mode, banned words, dealer can delete and mute |
| Player page | `public/index.html`, `table.js`, `table.css` | Video, 7-seat felt, chip tray, Hit/Stand/Double/Split, countdown, results history, chat |
| Dealer console | `public/dealer.html`, `dealer.js` | 52-card tap grid (or keyboard), shows which seat the next card goes to, close bets, undo, void, chat moderation |

### Rules

European no-hole-card style, which is the usual setup for live tables:

- Blackjack pays 3:2. Dealer stands on all 17s.
- The dealer gets one card in the first deal and draws the rest after the players act.
- Double on any first two cards. Split once. Split aces get one card each.
- If the dealer makes blackjack, all other hands lose, doubles and splits included.
- 15 seconds to bet, 15 seconds per decision, auto-stand when time runs out. All configurable.

### How cards get in

The server never invents cards in live mode. The dealer console shows "Next card → Seat 3" and the dealer taps the card they just dealt. Every card goes through one function, `table.dealCard(card, source)`.

**Camera reading later:** an overhead camera plus a card-recognition model can read each card as it lands and pre-select it on the dealer console. The dealer still confirms with one tap, so a misread never pays out. Nothing in the game needs to change for this; the recogniser just calls the same `card` event with `source: 'camera'`.

If the dealer makes a mistake: **Undo** works during the first deal; after that, **Void round** refunds every stake.

## Configuration

Copy `.env.example` to `.env` and edit. The main switches:

- `DEALER_PIN`: change it before going live.
- `GATE_ENABLED=true` and `TOKEN_MINT=<your mint>`: only token holders can sit. Anyone can watch and chat.
- `ALLOW_GUESTS=false`: wallet required to sit.
- `AUTO_DEAL=false`: a human dealer enters every card.
- `STREAM_WHEP_URL`: your live video. Empty shows the "studio warming up" placeholder.

## Running it cheaply (one server)

Everything fits on one small Linux VPS:

```
Dealer camera ── OBS ──WHIP──▶ MediaMTX ──WHEP──▶ players' browsers (sub-second video)
                                 │
Players' browsers ◀──websocket──▶ Node game server (this repo) ── SQLite file
                                 │
                       free-tier Solana RPC (token balance checks)
```

1. Install Node 22, [Caddy](https://caddyserver.com) and [MediaMTX](https://github.com/bluenviron/mediamtx).
2. Copy this repo to `/opt/live-blackjack`, run `npm ci --omit=dev`, create `.env`.
3. Use `deploy/live-blackjack.service` (systemd), `deploy/Caddyfile` (HTTPS), `deploy/mediamtx.yml` (video).
4. Point Cloudflare DNS at the server. Use Cloudflare's proxy for the game domain only; the stream domain needs UDP, so leave that one DNS-only.
5. Set `SOLANA_RPC_URL` to a free Helius or QuickNode endpoint; the public RPC rate-limits.

To grow later: move video to a managed WebRTC service (LiveKit Cloud, Cloudflare Stream) by changing `STREAM_WHEP_URL`, and move from SQLite to Postgres when you run several tables.

## Not built yet

- Real-money SOL or token deposits and withdrawals. The ledger and `currencies.js` are ready for it: deposits credit the ledger, withdrawals debit it, the game code doesn't change. This is the part that needs the most care before real funds go in.
- Side bets (21+3, Perfect Pairs), bet behind, insurance.
- Several tables at once.
- Camera card recognition (see above).
- Admin page for players and the round history (rounds are stored in the `rounds` table; `GET /api/rounds` lists the last 50).
