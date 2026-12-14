# BestBingo Telegram Mini App

BestBingo is a multiplayer 75-ball Bingo app with an Express/Socket.IO server and Telegram bot entry point. Each player can buy up to two distinct numbered cards in the shared lobby. The round runner opens the lobby, starts rounds, calls balls, settles winning cards, refunds cancelled rounds, and starts the next lobby automatically. Wallet balances and payment requests are stored in the local JSON wallet file; active round state is in server memory, so a server restart resets the round state. The runner logic is in `lib/round-engine.js` and is ticked every 200 ms by `server.js`; it is not a separate PHP/CLI process.

## Run locally

Use Node.js 20 or later, then install dependencies and set environment variables in your shell:

```sh
npm install
cp .env.example .env
# Add BOT_TOKEN, ADMIN_IDS, and your public HTTPS MINI_APP_URL to .env
npm start