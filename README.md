# BestBingo Telegram Mini App

BestBingo is a multiplayer 75-ball Bingo app with an Express/Socket.IO server and Telegram bot entry point. Each player can buy up to two distinct numbered cards in the shared lobby. The round runner opens the lobby, starts rounds, calls balls, settles winning cards, refunds cancelled rounds, and starts the next lobby automatically. Wallet balances and payment requests are stored in the local JSON wallet file; active round state is in server memory, so a server restart resets the round state. The runner logic is in `lib/round-engine.js` and is ticked every 200 ms by `server.js`; it is not a separate PHP/CLI process.

## Run locally

Use Node.js 20 or later, then install dependencies and set environment variables in your shell:

```sh
npm install
export PORT=3000
npm start
```

Open <http://localhost:3000> in a browser. Telegram bot integration requires `BOT_TOKEN`; `MINI_APP_URL` is optional and defaults to Render's `RENDER_EXTERNAL_URL`, then `https://bestbingobbb.onrender.com`.

## Paid cards and wallets

The Mini App supports numbered card selection, a Main wallet, a Play wallet, deposit and withdrawal requests, and Main-wallet transfers. Card stake and prize calculations use integer cents. Configure:

- `STAKE_CENTS`: card price in cents (default 1000)
- `CARD_POOL`: number of selectable cards (default 100)
- `HOUSE_PERCENT`: house percentage deducted from stakes (default 10)
- `WALLET_STORE_FILE`: JSON wallet ledger path (default `./data/wallets.json`)
- `STARTING_BALANCE_CENTS`: welcome Main-wallet balance in cents (default 10000, which is 100 ETB)
- `MIN_PLAYERS`: minimum cards required to start a round (default 1)
- `LOBBY_MS`: lobby duration in milliseconds (default 30000)
- `FIRST_BALL_MS`: delay before the first ball (default 3000)
- `BALL_MS`: delay between balls (default 5000)
- `RESULT_MS`: results display duration before the next lobby (default 10000)
- `STALE_MS`: overdue draw limit before a round is cancelled and refunded (default 30000)

Wallet requests are persisted locally. `/approve <request_id>` and `/reject <request_id>` resolve deposit and withdrawal requests from admin chat.

## Connect the Telegram bot

Set these variables in the hosting provider's secret/environment settings:

- `BOT_TOKEN`: token for `@Bestbingobbbot`
- `ADMIN_TELEGRAM_IDS`: comma-separated Telegram numeric user IDs allowed to run admin commands
- `MINI_APP_URL`: optional public HTTPS URL; invalid values fall back to `RENDER_EXTERNAL_URL` or `https://bestbingobbb.onrender.com`
- `PORT`: usually supplied by the hosting provider

Send `/myid` to the bot to see your Telegram numeric ID, add that ID to `ADMIN_TELEGRAM_IDS`, then redeploy. Rounds run automatically; admins can use `/newgame`, `/startgame`, `/pause`, `/call`, `/auto`, `/stopauto`, and `/reset` in the bot chat. Other users can use `/start` or `/play` to open the Mini App and are automatically joined to the same lobby. The bot's default menu button and its `/start`/`/play` buttons all use `MINI_APP_URL`.

The host must allow WebSocket connections for real-time updates. The only frontend entrypoint is `public/index.html`, served by Express; do not add a separate root `index.html`.

Human voice recordings are supported for ball calls; add the numbered MP3s to `public/snd/calls/`. Number calls do not use generated speech when a clip is missing. Round-start and Bingo announcements have Google Translate TTS and device Web Speech fallbacks. See `public/snd/README.md`.
