# BestBingo Telegram Mini App

BestBingo is a multiplayer 75-ball Bingo app with an Express/Socket.IO server and Telegram bot entry point. Each player can buy up to two distinct numbered cards from a 600-card pool in the shared lobby. Cards use the standard B-I-N-G-O number ranges and free center; each card number maps to a unique layout. The prize pool is 80% of all stakes, split equally between all cards that win on the same ball. The round runner opens the lobby, starts rounds, calls balls, settles winning cards, refunds cancelled rounds, and starts the next lobby automatically. Wallet balances and payment requests are stored in the local JSON wallet file; active round state is in server memory, so a server restart resets the round state. The runner logic is in `lib/round-engine.js` and is ticked every 200 ms by `server.js`; it is not a separate PHP/CLI process.

## Persistent registration

Telegram users are stored by Telegram user ID in the same wallet JSON file used by the bot and Mini App backend. Phone registration persists `is_registered`, `is_phone_verified`, `phone_number`, and `verified_at`; existing records with `phone` and `registeredAt` are migrated when the file is loaded. Closing and reopening Telegram does not clear this record.

Set `WALLET_STORE_FILE` to a path on persistent storage in hosted environments (for example, a mounted disk). The default `./data/wallets.json` survives process restarts only when the host preserves that directory. Do not run multiple server instances against the same JSON file.

To verify locally, run `npm test`, register once by sharing your Telegram contact, then send `/start` or `/play` again; the bot should go straight to the room options. Close and reopen the Mini App and join: it should not ask for phone verification. For a stronger persistence check, restart the server with the same `WALLET_STORE_FILE`, then repeat `/play` and Mini App join.

## Run locally

Use Node.js 20 or later, then install dependencies and set environment variables in your shell:

```sh
npm install
cp .env.example .env
# Add BOT_TOKEN, ADMIN_IDS, and your public HTTPS MINI_APP_URL to .env
npm start
```