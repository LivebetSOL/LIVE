# Live Blackjack

A live-dealer blackjack table for your own website: a real dealer on camera, players betting from their browser, live chat, and seats for holders of your Solana token.

It runs with **free play money** by default. Set `CURRENCY=USDC` to switch on the real cashier: balances in dollars, deposits in SOL or USDC (SOL is swapped to USDC through Jupiter on arrival), withdrawals in USDC or SOL, player limits. It runs on **devnet** unless you change it. See [docs/GO-LIVE.md](docs/GO-LIVE.md) for the server, the camera and the cashier.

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
| Token gate | `server/solana.js`, `server/players.js` | Checks the player's wallet holds `MIN_TOKEN_BALANCE` of `TOKEN_MINT` before they can sit or Bet Behind. Phantom users: the sign-in wallet. Username accounts: the wallet they deposit from (proven by their first deposit) |
| Accounts | `server/auth.js` | Phantom sign-in, or username + password (scrypt). No email, no recovery. Guests watch and chat only |
| Profiles and holder perks | `server/players.js`, `public/profile.js` | Avatar, name, stats; tier badges on seats and in chat, VIP seat (1%+ holders claim it between rounds, can't be bumped), optional cashback per tier |
| Free-bet drops | `server/drops.js` | Free bets for seated holders ($0.50 to $25), paid from a share of the last hour's creator-fee income (rolling window, one hour of carry-over). Bet-only money: wins pay the winnings, the free stake is never paid out. Settings and manual drops to a chosen seat on `/admin` |
| Cashier | `server/payments.js`, `server/swap.js`, `server/solanaTx.js`, `public/wallet.js`, `public/admin.html` | SOL and USDC deposits to personal addresses, SOL swapped to USDC (Jupiter), withdrawals in USDC or SOL to the player's own wallet, admin approval above a threshold |
| Bankroll limits | `server/bankroll.js`, `public/risk.js`, `server/sweep.js` | Max bet and round cap from the house wallet each round, risk estimate on the admin page, creator-fee sweep |
| Player protection | `server/compliance.js` | Deposit and loss limits, breaks, age confirmation, reality checks; geo-blocking and KYC hooks (off) |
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
- `TOKEN_MINT=<your mint>`: only token holders can sit and bet (set `GATE_ENABLED=false` to open it to every signed-in player). Guests can watch and chat, never play.
- `ALLOW_GUESTS=false`: hides the guest option, so chatting needs an account too.
- `AUTO_DEAL=false`: a human dealer enters every card.
- `STREAM_WHEP_URL`: your live video. Empty shows the "studio warming up" placeholder.

## Running it on a server

One small VPS runs everything. `deploy/install.sh` sets it all up in one command. See [docs/GO-LIVE.md](docs/GO-LIVE.md).

## Not built yet

- Betting in your own token (dollars only for now).
- A KYC provider (the hook is there, switched off).
- Side bets and insurance (not planned).
- Several tables at once.
- Camera card recognition (see above).
- Admin page for players and the round history (rounds are stored in the `rounds` table; `GET /api/rounds` lists the last 50).
