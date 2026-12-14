const express = require("express");
const http = require("http");
const crypto = require("crypto");
const { randomInt } = require("crypto");
const { Server } = require("socket.io");
const TelegramBot = require("node-telegram-bot-api");
const { MAX_CARDS_PER_PLAYER, makeCardForNumber, hasBingo, cardPurchaseError } = require("./lib/game");
const { createRound, startRound, drawBall, settleRound, advanceRound } = require("./lib/round-engine");
const { resolveMiniAppUrl } = require("./lib/mini-app-url");
const { WalletStore } = require("./lib/wallet-store");

const app = express();
const server = http.createServer(app);
const io = new Server(server, { cors: { origin: "*" } });

const PORT = Number(process.env.PORT) || 3000;
const BOT_TOKEN = process.env.BOT_TOKEN;
const miniAppUrl = resolveMiniAppUrl(
  process.env.MINI_APP_URL,
  process.env.RENDER_EXTERNAL_URL,
  "https://bestbingobbb.onrender.com"
);
const versionedMiniAppUrl = new URL(miniAppUrl.url);
versionedMiniAppUrl.searchParams.set("v", process.env.RENDER_GIT_COMMIT || "latest");
const MINI_APP_URL = versionedMiniAppUrl.toString();
if (miniAppUrl.invalidConfigured) {
  console.error("MINI_APP_URL must be a valid HTTPS URL; using the Render URL or BestBingo default.");
}
const STAKE = Math.max(100, Number(process.env.STAKE_CENTS) || 1000);
const CARD_POOL = Math.max(25, Number(process.env.CARD_POOL) || 100);
const HOUSE_PERCENT = Math.min(50, Math.max(0, Number(process.env.HOUSE_PERCENT) || 10));
const STARTING_BALANCE = Math.max(0, Number(process.env.STARTING_BALANCE_CENTS) || 10000);
const MIN_PLAYERS = Math.max(1, Number(process.env.MIN_PLAYERS) || 1);
const ROUND_CONFIG = {
  minPlayers: MIN_PLAYERS,
  lobbyMs: Math.max(1000, Number(process.env.LOBBY_MS) || 30000),
  firstBallMs: Math.max(250, Number(process.env.FIRST_BALL_MS) || 3000),
  ballMs: Math.max(250, Number(process.env.BALL_MS) || 5000),
  resultMs: Math.max(1000, Number(process.env.RESULT_MS) || 10000),
  staleMs: Math.max(1000, Number(process.env.STALE_MS) || 30000),
};
const ADMIN_TELEGRAM_IDS = new Set(
  (process.env.ADMIN_TELEGRAM_IDS || "").split(",").map((id) => id.trim()).filter(Boolean)
);
const wallets = new WalletStore(process.env.WALLET_STORE_FILE || "./data/wallets.json", STARTING_BALANCE);

app.use(express.json());
app.use(express.static("public"));
app.get("/health", (_req, res) => res.json({ ok: true }));

function verifyTelegramInitData(raw) {
  if (!raw) return null;
  const params = new URLSearchParams(raw);
  const hash = params.get("hash");
  if (!hash || !BOT_TOKEN) return null;
  params.delete("hash");
  const pairs = [...params.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([key, value]) => `${key}=${value}`);
  const secret = crypto.createHmac("sha256", "WebAppData").update(BOT_TOKEN).digest();
  const calculated = crypto.createHmac("sha256", secret).update(pairs.join("\n")).digest("hex");
  if (hash.length !== calculated.length) return null;
  if (!crypto.timingSafeEqual(Buffer.from(calculated), Buffer.from(hash))) return null;
  const authDate = Number(params.get("auth_date") || 0);
  if (!authDate || Math.abs(Date.now() / 1000 - authDate) > 86400) return null;
  return JSON.parse(params.get("user") || "null");
}

function getTelegramUser(req) {
  return verifyTelegramInitData(req.get("X-Telegram-Init-Data") || req.query.tgdata);
}

function profileForTelegram(user) {
  return {
    name: [user?.first_name, user?.last_name].filter(Boolean).join(" ") || "Player",
    username: user?.username || null,
  };
}

function apiAuth(req, res) {
  const telegramUser = getTelegramUser(req);
  if (!telegramUser && BOT_TOKEN) {
    res.status(401).json({ ok: false, error: "bad_auth", message: "Open this game from Telegram." });
    return null;
  }
  const id = telegramUser?.id ? String(telegramUser.id) : `dev-${req.ip || "browser"}`;
  const profile = telegramUser ? profileForTelegram(telegramUser) : { name: "Player", username: null };
  return wallets.ensureUser(id, profile);
}

const socketPlayers = new Map();
let roundSequence = 1;
let room = createRound(roundSequence, Date.now(), { lobbyMs: ROUND_CONFIG.lobbyMs, stake: STAKE });
room.code = "BESTBINGO";
room.gameId = "BB1T0FZ";
room.players = {};

function publicRoom() {
  return {
    id: room.id,
    code: room.code,
    gameId: room.gameId,
    status: room.status,
    calledNumbers: room.calledNumbers,
    autoCall: room.autoCall,
    firstBallMs: ROUND_CONFIG.firstBallMs,
    ballMs: ROUND_CONFIG.ballMs,
    pausedRemainingMs: room.pausedRemainingMs,
    claimPending: room.claimAt !== null,
    winner: room.winner,
    stake: STAKE,
    cardPool: CARD_POOL,
    prize: room.prizePool,
    lobbyEndsAt: room.lobbyEndsAt,
    nextDrawAt: room.nextDrawAt,
    players: Object.values(room.players).map(({ ownerId, name, cardNo }) => ({ id: ownerId, name, cardNo }))
  };
}

function broadcast() {
  io.to(room.code).emit("room:update", publicRoom());
}

function roomPlayers() {
  return Object.values(room.players);
}

function playerCount() {
  return new Set(roomPlayers().map((player) => player.ownerId)).size;
}

function settleWinners(winners, prizeEach) {
  for (const player of winners) {
    if (prizeEach > 0) wallets.post(player.walletId, "main", prizeEach, "win", "Bingo prize");
  }
  broadcast();
  io.to(room.code).emit("room:winner", room.winner);
}

function refundPlayers(reason) {
  if (room.resolved) return;
  for (const player of roomPlayers()) {
    wallets.post(player.walletId, player.walletKind, STAKE, "refund", reason);
  }
  room.resolved = true;
}

function openNextLobby() {
  roundSequence += 1;
  const next = createRound(roundSequence, Date.now(), { lobbyMs: ROUND_CONFIG.lobbyMs, stake: STAKE });
  next.code = room.code;
  next.gameId = "BB" + String(roundSequence).padStart(6, "0").toUpperCase();
  next.players = {};
  room = next;
  broadcast();
}

function runRoundTick() {
  const result = advanceRound(
    room,
    roomPlayers(),
    Date.now(),
    ROUND_CONFIG,
    (remaining) => remaining[randomInt(remaining.length)]
  );
  if (result.type === "started") {
    broadcast();
  } else if (result.type === "draw") {
    broadcast();
  } else if (result.type === "settle") {
    settleWinners(result.winners, result.each);
  } else if (result.type === "cancel") {
    refundPlayers(`Round cancelled: ${result.reason}`);
    broadcast();
  } else if (result.type === "open_lobby") {
    openNextLobby();
  }
}

function startWaitingRound() {
  const started = startRound(room, playerCount(), Date.now(), ROUND_CONFIG);
  if (!started && room.status === "cancelled") {
    refundPlayers("Round cancelled: minimum player count was not reached");
  }
  broadcast();
  return started;
}

function resetRoom() {
  refundPlayers("Round reset");
  openNextLobby();
}

function pauseRound() {
  if (room.status !== "playing") return false;
  room.pausedRemainingMs = Math.max(0, room.nextDrawAt - Date.now());
  room.status = "paused";
  room.autoCall = false;
  broadcast();
  return true;
}

function resumeRound() {
  if (room.status !== "paused") return false;
  room.status = "playing";
  room.nextDrawAt = Date.now() + (room.pausedRemainingMs ?? ROUND_CONFIG.ballMs);
  room.pausedRemainingMs = null;
  room.autoCall = true;
  broadcast();
  return true;
}

function socketPlayer(socket) {
  const telegramUser = verifyTelegramInitData(socket.handshake.auth?.initData || socket.handshake.headers["x-telegram-init-data"]);
  if (telegramUser) {
    const profile = profileForTelegram(telegramUser);
    return wallets.ensureUser(String(telegramUser.id), profile);
  }
  return wallets.ensureUser(`dev-${socket.handshake.address || "browser"}`, { name: "Player" });
}

io.on("connection", (socket) => {
  socket.on("room:automatic", () => {
    if (room.status === "playing") {
      pauseRound();
    } else if (room.status === "paused") {
      resumeRound();
    }
  });
  socket.on("room:join", ({ name, cardNo } = {}) => {
    const walletUser = socketPlayer(socket);
    const playerKey = String(walletUser.id);
    const existing = roomPlayers().filter((player) => player.ownerId === playerKey);
    socket.join(room.code);
    socketPlayers.set(socket.id, playerKey);
    if (cardNo === undefined && existing.length) {
      existing.forEach((player) => { player.socketId = socket.id; });
      socket.emit("room:joined", {
        room: publicRoom(),
        cards: existing.map(({ cardNo: number, card }) => ({ cardNo: number, card })),
        playerId: playerKey,
      });
      return;
    }
    if (room.status !== "waiting") {
      socket.emit("room:update", publicRoom());
      if (cardNo !== undefined) socket.emit("room:error", { message: "The round is already in progress. Join the next lobby.", cardNo: Number(cardNo) });
      return;
    }
    if (cardNo === undefined) {
      socket.emit("room:update", publicRoom());
      return;
    }
    const number = Number(cardNo);
    const purchaseError = cardPurchaseError(
      number,
      existing,
      new Set(roomPlayers().map((player) => player.cardNo)),
      CARD_POOL
    );
    if (purchaseError) {
      socket.emit("room:error", { message: purchaseError, cardNo: number });
      return;
    }
    const balances = wallets.balances(walletUser.id);
    const kind = balances.play >= STAKE ? "play" : "main";
    try {
      wallets.post(walletUser.id, kind, -STAKE, "stake", "Card purchase");
    } catch {
      socket.emit("room:error", { message: "Not enough balance for this card.", cardNo: number });
      return;
    }
    const player = {
      id: `${playerKey}:${number}`,
      ownerId: playerKey,
      walletId: walletUser.id,
      walletKind: kind,
      socketId: socket.id,
      name: String(name || walletUser.name || "Player").trim().slice(0, 30) || "Player",
      cardNo: number,
      card: makeCardForNumber(number),
      claim: false,
    };
    room.players[player.id] = player;
    room.totalStakes += STAKE;
    room.prizePool = Math.floor(room.totalStakes * (100 - HOUSE_PERCENT) / 100);
    const cards = roomPlayers().filter((entry) => entry.ownerId === playerKey)
      .map(({ cardNo: cardNumber, card }) => ({ cardNo: cardNumber, card }));
    socket.emit("room:joined", { room: publicRoom(), cards, playerId: playerKey });
    broadcast();
  });

  socket.on("room:leave", () => {
    const ownerId = socketPlayers.get(socket.id);
    const players = roomPlayers().filter((player) => player.ownerId === ownerId);
    if (!players.length || room.status !== "waiting") {
      socket.emit("room:error", { message: "You can only leave during the lobby." });
      return;
    }
    for (const player of players) {
      wallets.post(player.walletId, player.walletKind, STAKE, "refund", "Left lobby");
      delete room.players[player.id];
    }
    room.totalStakes = Math.max(0, room.totalStakes - STAKE * players.length);
    room.prizePool = Math.floor(room.totalStakes * (100 - HOUSE_PERCENT) / 100);
    socketPlayers.delete(socket.id);
    socket.emit("room:left");
    broadcast();
  });

  socket.on("room:claim", () => {
    const ownerId = socketPlayers.get(socket.id);
    const ownedCards = roomPlayers().filter((player) => player.ownerId === ownerId);
    if (!ownedCards.length || room.status !== "playing" || room.winner) {
      socket.emit("room:claim-result", { valid: false, message: "Bingo can only be claimed during play." });
      return;
    }
    const winners = roomPlayers().filter((entry) => hasBingo(entry.card, room.calledNumbers));
    if (!winners.some((player) => player.ownerId === ownerId)) {
      socket.emit("room:claim-result", { valid: false, message: "No valid Bingo pattern yet." });
      return;
    }
    room.claimAt = Date.now();
    const result = settleRound(room, roomPlayers(), Date.now());
    if (result.type === "settle") settleWinners(result.winners, result.each);
    socket.emit("room:claim-result", { valid: true, message: "Bingo confirmed." });
  });

  socket.on("disconnect", () => {
    socketPlayers.delete(socket.id);
  });
});

app.get("/api/me", (req, res) => {
  const user = apiAuth(req, res);
  if (!user) return;
  res.json({
    ok: true,
    user: { id: user.id, name: user.name, username: user.username },
    config: {
      currency: "ETB",
      stake: STAKE,
      cardPool: CARD_POOL,
      housePct: HOUSE_PERCENT,
      minPlayers: ROUND_CONFIG.minPlayers,
      lobbyMs: ROUND_CONFIG.lobbyMs,
      ballMs: ROUND_CONFIG.ballMs,
    },
  });
});

app.get("/api/wallet", (req, res) => {
  const user = apiAuth(req, res);
  if (!user) return;
  res.json({ ok: true, ...wallets.balances(user.id), history: user.history, requests: wallets.data.requests.filter((item) => item.userId === user.id).slice(0, 15) });
});

app.post("/api/wallet/request", (req, res) => {
  const user = apiAuth(req, res);
  if (!user) return;
  const kind = req.body.kind;
  const amount = Math.round(Number(req.body.amount) * 100);
  if (!["deposit", "withdraw"].includes(kind) || !Number.isFinite(amount) || amount < 100) {
    res.status(400).json({ ok: false, error: "bad_amount", message: "Enter a valid amount of at least 1 ETB." });
    return;
  }
  try {
    const detail = kind === "deposit" ? req.body.reference : req.body.account;
    if (!detail || String(detail).trim().length < 3) throw new Error(`Enter ${kind === "deposit" ? "a transaction reference" : "a payout account"}.`);
    const request = wallets.createRequest(user.id, kind, amount, detail);
    res.json({ ok: true, request });
  } catch (error) {
    res.status(kind === "withdraw" && String(error.message).includes("withdraw") ? 402 : 400).json({ ok: false, error: "wallet_error", message: error.message });
  }
});

app.post("/api/wallet/transfer", (req, res) => {
  const user = apiAuth(req, res);
  if (!user) return;
  const amount = Math.round(Number(req.body.amount) * 100);
  if (!Number.isFinite(amount) || amount < 100) {
    res.status(400).json({ ok: false, error: "bad_amount", message: "Minimum transfer is 1.00 ETB." });
    return;
  }
  try {
    const recipient = wallets.transfer(user.id, req.body.to_username, amount);
    res.json({ ok: true, transferred: amount, to: recipient.name });
  } catch (error) {
    res.status(400).json({ ok: false, error: "wallet_error", message: error.message });
  }
});

if (BOT_TOKEN) {
  const bot = new TelegramBot(BOT_TOKEN, { polling: true });
  bot.getMe()
    .then(({ username }) => console.log(`Telegram bot connected as @${username}.`))
    .catch(() => console.error("Telegram bot authentication failed; check the BOT_TOKEN in Render."));
  if (MINI_APP_URL) {
    bot.setChatMenuButton({ menu_button: { type: "web_app", text: "Play BestBingo", web_app: { url: MINI_APP_URL } } }).catch((error) => console.error(error.message));
  }
  bot.on("polling_error", (error) => console.error("Telegram polling error:", error.message));

  bot.onText(/\/start(?:@\w+)?(?:\s|$)/, (msg) => {
    bot.sendMessage(msg.chat.id, "Welcome to BestBingo!", MINI_APP_URL ? { reply_markup: { inline_keyboard: [[{ text: "Open BestBingo", web_app: { url: MINI_APP_URL } }]] } } : {});
  });
  bot.onText(/\/play(?:@\w+)?(?:\s|$)/, (msg) => {
    if (!MINI_APP_URL) return bot.sendMessage(msg.chat.id, "The Mini App URL is not configured.");
    bot.sendMessage(msg.chat.id, "Open BestBingo:", { reply_markup: { inline_keyboard: [[{ text: "Play now", web_app: { url: MINI_APP_URL } }]] } });
  });
  bot.onText(/\/myid(?:@\w+)?(?:\s|$)/, (msg) => bot.sendMessage(msg.chat.id, `Your Telegram ID: ${msg.from.id}`));

  function requireAdmin(msg) {
    if (ADMIN_TELEGRAM_IDS.has(String(msg.from.id))) return true;
    bot.sendMessage(msg.chat.id, "This command is only available to a configured BestBingo admin.");
    return false;
  }
  bot.onText(/\/newgame(?:@\w+)?(?:\s|$)/, (msg) => { if (requireAdmin(msg)) { resetRoom(); bot.sendMessage(msg.chat.id, "A new shared round is ready."); } });
  bot.onText(/\/startgame(?:@\w+)?(?:\s|$)/, (msg) => {
    if (!requireAdmin(msg)) return;
    if (room.status === "paused") {
      resumeRound();
      bot.sendMessage(msg.chat.id, "The round has resumed.");
      return;
    }
    if (room.status !== "waiting") return bot.sendMessage(msg.chat.id, "The round is not waiting.");
    if (!startWaitingRound()) return bot.sendMessage(msg.chat.id, "No players have joined yet.");
    bot.sendMessage(msg.chat.id, "The shared round has started.");
  });
  bot.onText(/\/pause(?:@\w+)?(?:\s|$)/, (msg) => {
    if (!requireAdmin(msg)) return;
    if (!pauseRound()) return bot.sendMessage(msg.chat.id, "There is no active round to pause.");
    bot.sendMessage(msg.chat.id, "The round is paused.");
  });
  bot.onText(/\/call(?:@\w+)?(?:\s|$)/, (msg) => {
    if (!requireAdmin(msg)) return;
    if (room.status !== "playing") return bot.sendMessage(msg.chat.id, "There is no active round.");
    room.nextDrawAt = Date.now();
    const result = drawBall(
      room,
      Date.now(),
      ROUND_CONFIG,
      (remaining) => remaining[randomInt(remaining.length)],
      roomPlayers()
    );
    if (result.type !== "draw") {
      if (result.type === "cancel") refundPlayers(`Round cancelled: ${result.reason}`);
      broadcast();
      return bot.sendMessage(msg.chat.id, "No number was called.");
    }
    broadcast();
    const number = result.number;
    const letter = number <= 15 ? "B" : number <= 30 ? "I" : number <= 45 ? "N" : number <= 60 ? "G" : "O";
    bot.sendMessage(msg.chat.id, `Called ${letter}-${number}.`);
  });
  bot.onText(/\/auto(?:@\w+)?(?:\s|$)/, (msg) => {
    if (!requireAdmin(msg)) return;
    if (room.status !== "playing") return bot.sendMessage(msg.chat.id, "Rounds start automatically after the lobby closes.");
    bot.sendMessage(msg.chat.id, "Automatic number calls are already on.");
  });
  bot.onText(/\/stopauto(?:@\w+)?(?:\s|$)/, (msg) => {
    if (!requireAdmin(msg)) return;
    if (!pauseRound()) return bot.sendMessage(msg.chat.id, "There is no active round to pause.");
    bot.sendMessage(msg.chat.id, "Automatic calls paused. Use /startgame to resume.");
  });
  bot.onText(/\/reset(?:@\w+)?(?:\s|$)/, (msg) => { if (requireAdmin(msg)) { resetRoom(); bot.sendMessage(msg.chat.id, "The shared room has been reset."); } });

  bot.onText(/\/approve(?:@\w+)?\s+(\d+)/, (msg, match) => {
    if (!requireAdmin(msg)) return;
    try {
      const request = wallets.resolveRequest(match[1], true);
      const user = wallets.data.users[request.userId];
      if (user) bot.sendMessage(Number(request.userId), `${request.amount / 100} ETB deposit approved.`);
      bot.sendMessage(msg.chat.id, `Request #${request.id} approved.`);
    } catch (error) { bot.sendMessage(msg.chat.id, error.message); }
  });
  bot.onText(/\/reject(?:@\w+)?\s+(\d+)/, (msg, match) => {
    if (!requireAdmin(msg)) return;
    try {
      const request = wallets.resolveRequest(match[1], false);
      if (wallets.data.users[request.userId]) bot.sendMessage(Number(request.userId), `Your request #${request.id} was rejected.`);
      bot.sendMessage(msg.chat.id, `Request #${request.id} rejected.`);
    } catch (error) { bot.sendMessage(msg.chat.id, error.message); }
  });

  bot.setMyCommands([
    { command: "start", description: "Open BestBingo" }, { command: "play", description: "Open the Mini App" },
    { command: "myid", description: "Show your Telegram ID" }, { command: "newgame", description: "Prepare a new round (admin)" },
    { command: "startgame", description: "Start the round (admin)" }, { command: "pause", description: "Pause the round (admin)" },
    { command: "call", description: "Call the next number (admin)" }, { command: "auto", description: "Check automatic calls (admin)" },
    { command: "stopauto", description: "Pause automatic calls (admin)" }, { command: "reset", description: "Reset the round (admin)" },
  ]).catch((error) => console.error(error.message));
}

server.listen(PORT, "0.0.0.0", () => {
  console.log(`BestBingo server listening on port ${PORT}`);
  console.log(`Round runner active: lobby ${ROUND_CONFIG.lobbyMs}ms, first ball ${ROUND_CONFIG.firstBallMs}ms, balls every ${ROUND_CONFIG.ballMs}ms.`);
  setInterval(() => {
    try {
      runRoundTick();
    } catch (error) {
      console.error("Round runner error:", error);
    }
  }, 200);
  if (!BOT_TOKEN) console.log("BOT_TOKEN is not set; Telegram polling and initData verification are disabled.");
  if (!ADMIN_TELEGRAM_IDS.size) console.log("WARNING: ADMIN_TELEGRAM_IDS is empty.");
});