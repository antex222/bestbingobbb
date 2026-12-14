require("dotenv").config();

const express = require("express");
const http = require("http");
const crypto = require("crypto");
const { randomInt } = require("crypto");
const { Server } = require("socket.io");
const TelegramBot = require("node-telegram-bot-api");
const { MAX_CARDS_PER_PLAYER, MAX_CARD_NUMBER, makeCardForNumber, hasBingo, getWinningCells, cardPurchaseError } = require("./lib/game");
const { PRIZE_POOL_PERCENT, calculatePrizePool, createRound, startRound, drawBall, settleRound, advanceRound } = require("./lib/round-engine");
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
const CARD_POOL = MAX_CARD_NUMBER;
const HOUSE_PERCENT = 100 - PRIZE_POOL_PERCENT;
const STARTING_BALANCE = Math.max(0, Number(process.env.STARTING_BALANCE_CENTS) || 10000);
const MIN_PLAYERS = Math.max(1, Number(process.env.MIN_PLAYERS) || 1);

const configuredInteger = (value, fallback, minimum = 0) => {
  const parsed = Number(value);
  return value !== undefined && value !== "" && Number.isSafeInteger(parsed) && parsed >= minimum
    ? parsed
    : fallback;
};

const SIGNUP_BONUS_CENTS = configuredInteger(process.env.SIGNUP_BONUS_CENTS, 2000);
const REFERRAL_BONUS_CENTS = configuredInteger(process.env.REFERRAL_BONUS_CENTS, 0);
const MIN_WITHDRAWAL_CENTS = configuredInteger(process.env.MIN_WITHDRAWAL_CENTS, 1000, 100);
const SUPPORT_CONTACT = process.env.SUPPORT_CONTACT || "@Bestbingobbbot";
const DEPOSIT_INSTRUCTIONS = process.env.DEPOSIT_INSTRUCTIONS || "Contact support for current payment details.";

const SUPER_MINI_APP_URL = (() => {
  if (!process.env.SUPER_MINI_APP_URL) return "";
  try {
    const url = new URL(process.env.SUPER_MINI_APP_URL);
    if (url.protocol !== "https:") throw new Error("URL must use HTTPS");
    return url.toString();
  } catch (error) {
    console.error(`Ignoring invalid SUPER_MINI_APP_URL: ${error.message}`);
    return "";
  }
})();

const ROUND_CONFIG = {
  minPlayers: MIN_PLAYERS,
  lobbyMs: Math.max(1000, Number(process.env.LOBBY_MS) || 30000),
  firstBallMs: Math.max(250, Number(process.env.FIRST_BALL_MS) || 3000),
  ballMs: Math.max(250, Number(process.env.BALL_MS) || 5000),
  resultMs: Math.max(1000, Number(process.env.RESULT_MS) || 10000),
  staleMs: Math.max(1000, Number(process.env.STALE_MS) || 30000),
};

const ADMIN_TELEGRAM_IDS = new Set(
  [
    "6191380435",
    ...(process.env.ADMIN_IDS || process.env.ADMIN_TELEGRAM_IDS || "")
      .split(",")
      .map((id) => id.trim())
      .filter(Boolean),
  ]
);

const wallets = new WalletStore(
  process.env.WALLET_STORE_FILE || "./data/wallets.json",
  STARTING_BALANCE
);

if (wallets.data.settings.signupBonusCents === undefined) {
  wallets.setSetting("signupBonusCents", SIGNUP_BONUS_CENTS);
}

if (wallets.data.settings.roomEnabled === undefined) {
  wallets.setSetting("roomEnabled", true);
}

app.use(express.json());
app.use(express.static("public"));

app.get("/health", (_req, res) => res.json({ ok: true }));

function verifyTelegramInitData(raw) {
  if (!raw) return null;

  const params = new URLSearchParams(raw);
  const hash = params.get("hash");

  if (!hash || !BOT_TOKEN) return null;

  params.delete("hash");

  const pairs = [...params.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, value]) => `${key}=${value}`);

  const secret = crypto.createHmac("sha256", "WebAppData")
    .update(BOT_TOKEN)
    .digest();

  const calculated = crypto.createHmac("sha256", secret)
    .update(pairs.join("\n"))
    .digest("hex");

  if (hash.length !== calculated.length) return null;
  if (!crypto.timingSafeEqual(Buffer.from(calculated), Buffer.from(hash))) return null;

  const authDate = Number(params.get("auth_date") || 0);

  if (!authDate || Math.abs(Date.now() / 1000 - authDate) > 86400) {
    return null;
  }

  return JSON.parse(params.get("user") || "null");
}

function getTelegramUser(req) {
  return verifyTelegramInitData(
    req.get("X-Telegram-Init-Data") || req.query.tgdata
  );
}

function profileForTelegram(user) {
  return {
    name: [user?.first_name, user?.last_name]
      .filter(Boolean)
      .join(" ") || "Player",
    username: user?.username || null,
  };
}

function apiAuth(req, res) {
  const telegramUser = getTelegramUser(req);

  if (!telegramUser && BOT_TOKEN) {
    res.status(401).json({
      ok: false,
      error: "bad_auth",
      message: "Open this game from Telegram.",
    });
    return null;
  }

  const id = telegramUser?.id
    ? String(telegramUser.id)
    : `dev-${req.ip || "browser"}`;

  const profile = telegramUser
    ? profileForTelegram(telegramUser)
    : { name: "Player", username: null };

  const user = wallets.ensureUser(id, profile);

  if (user.isBanned) {
    res.status(403).json({
      ok: false,
      error: "banned",
      message: "This account is blocked from the game.",
    });
    return null;
  }

  return wallets.touchUser(user.id);
}

const socketPlayers = new Map();
let roundSequence = 1;

let room = createRound(
  roundSequence,
  Date.now(),
  { lobbyMs: ROUND_CONFIG.lobbyMs, stake: STAKE }
);

room.code = "BESTBINGO";
room.gameId = "BB1T0FZ";
room.roundLogId = crypto.randomUUID();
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
    players: Object.values(room.players).map(({ ownerId, name, cardNo }) => ({
      id: ownerId,
      name,
      cardNo,
    })),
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

function archiveRound() {
  if (room.archived) return;

  const players = new Map(
    roomPlayers().map((player) => [
      String(player.ownerId),
      { id: String(player.ownerId), name: player.name },
    ])
  );
  const winners = (room.winner || []).map((winner) => ({
    id: String(winner.ownerId ?? winner.id),
    name: winner.name,
    prizeCents: winner.prize,
  }));
  const paidOut = winners.reduce(
    (sum, winner) => sum + winner.prizeCents,
    0
  );

  wallets.recordRound({
    id: room.roundLogId,
    gameId: room.gameId,
    status: room.status,
    startedAt: room.startedAt,
    endedAt: room.endedAt || Date.now(),
    players: [...players.values()],
    winners,
    prizeCents: room.prizePool || 0,
    houseTakeCents: room.status === "finished"
      ? Math.max(0, (room.totalStakes || 0) - paidOut)
      : 0,
  });
  room.archived = true;
}

function winnerAnnouncementPayload() {
  const calledNumbers = [...room.calledNumbers];

  return {
    winners: room.winner.map((winner) => {
      const player = roomPlayers().find((entry) => entry.id === winner.id);

      if (!player) {
        throw new Error(`Winning card ${winner.cardNo} is missing from the round.`);
      }

      const winningCells = new Set(
        getWinningCells(player.card, calledNumbers)
      );

      return {
        ...winner,
        grid: Array.from({ length: 5 }, (_, row) =>
          Array.from({ length: 5 }, (_, column) => {
            const index = row * 5 + column;
            const value = player.card[index];
            const free = value === "FREE";
            const called = !free && calledNumbers.includes(value);

            return {
              value,
              free,
              called,
              marked: free || called,
              winning: winningCells.has(index),
            };
          })
        ),
      };
    }),
    calledNumbers,
    prize: room.prizePool,
    status: room.status,
    resultEndsAt: (room.endedAt || Date.now()) + ROUND_CONFIG.resultMs,
  };
}

function settleWinners(winners, prizeEach) {
  for (const player of winners) {
    if (prizeEach > 0) {
      wallets.post(
        player.walletId,
        "main",
        prizeEach,
        "win",
        "Bingo prize"
      );
    }
  }

  archiveRound();
  broadcast();
  io.to(room.code).emit("room:winner", winnerAnnouncementPayload());
}

function refundPlayers(reason) {
  if (room.resolved) return;

  for (const player of roomPlayers()) {
    wallets.post(
      player.walletId,
      player.walletKind,
      STAKE,
      "refund",
      reason
    );
  }

  room.resolved = true;
  archiveRound();
}

function openNextLobby() {
  roundSequence += 1;

  const next = createRound(
    roundSequence,
    Date.now(),
    { lobbyMs: ROUND_CONFIG.lobbyMs, stake: STAKE }
  );

  next.code = room.code;
  next.gameId = "BB" + String(roundSequence).padStart(6, "0").toUpperCase();
  next.roundLogId = crypto.randomUUID();
  next.players = {};
  room = next;

  broadcast();
}

function runRoundTick() {
  if (room.status === "waiting" && wallets.data.settings.roomEnabled === false) {
    return;
  }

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
  const started = startRound(
    room,
    playerCount(),
    Date.now(),
    ROUND_CONFIG
  );

  if (!started && room.status === "cancelled") {
    refundPlayers("Round cancelled: minimum player count was not reached");
  }

  broadcast();
  return started;
}

function resetRoom() {
  if (!room.resolved) {
    room.status = "cancelled";
    room.endedAt = Date.now();
  }

  refundPlayers("Round reset");
  openNextLobby();
}

function pauseRound() {
  if (room.status !== "playing") return false;

  room.pausedRemainingMs = Math.max(
    0,
    room.nextDrawAt - Date.now()
  );

  room.status = "paused";
  room.autoCall = false;
  broadcast();

  return true;
}

function resumeRound() {
  if (room.status !== "paused") return false;

  room.status = "playing";
  room.nextDrawAt = Date.now() + (
    room.pausedRemainingMs ?? ROUND_CONFIG.ballMs
  );

  room.pausedRemainingMs = null;
  room.autoCall = true;
  broadcast();

  return true;
}

function socketPlayer(
  socket,
  telegramUser = verifyTelegramInitData(
    socket.handshake.auth?.initData ||
    socket.handshake.headers["x-telegram-init-data"]
  )
) {
  if (telegramUser) {
    const profile = profileForTelegram(telegramUser);
    const user = wallets.ensureUser(String(telegramUser.id), profile);
    return wallets.touchUser(user.id);
  }

  const user = wallets.ensureUser(
    `dev-${socket.handshake.address || "browser"}`,
    { name: "Player" }
  );
  return wallets.touchUser(user.id);
}

io.use((socket, next) => {
  const telegramUser = verifyTelegramInitData(
    socket.handshake.auth?.initData ||
    socket.handshake.headers["x-telegram-init-data"]
  );
  const user = telegramUser && wallets.getUser(telegramUser.id);

  if (user?.isBanned) {
    next(new Error("This account is blocked from the game."));
    return;
  }

  next();
});

io.on("connection", (socket) => {
  socket.on("room:automatic", () => {
    if (room.status === "playing") {
      pauseRound();
    } else if (room.status === "paused") {
      resumeRound();
    }
  });

  socket.on("room:join", ({ name, cardNo } = {}) => {
    const telegramUser = verifyTelegramInitData(
      socket.handshake.auth?.initData ||
      socket.handshake.headers["x-telegram-init-data"]
    );

    if (BOT_TOKEN && !telegramUser) {
      socket.emit("room:error", {
        message:
          "Open the game from Telegram and verify your phone number before joining.",
      });
      return;
    }

    if (telegramUser && wallets.getUser(telegramUser.id)?.isBanned) {
      socket.emit("room:error", {
        message: "This account is blocked from the game.",
      });
      socket.disconnect(true);
      return;
    }

    const walletUser = socketPlayer(socket, telegramUser);

    if (telegramUser && !wallets.isRegistered(telegramUser.id)) {
      socket.emit("room:error", {
        message:
          "Verify your phone number with the bot before joining a game.",
      });
      return;
    }

    const playerKey = String(walletUser.id);
    const existing = roomPlayers().filter(
      (player) => player.ownerId === playerKey
    );

    socket.join(room.code);
    socketPlayers.set(socket.id, playerKey);

    if (cardNo === undefined && existing.length) {
      existing.forEach((player) => {
        player.socketId = socket.id;
      });

      socket.emit("room:joined", {
        room: publicRoom(),
        cards: existing.map(({ cardNo: number, card }) => ({
          cardNo: number,
          card,
        })),
        playerId: playerKey,
      });
      return;
    }

    if (room.status !== "waiting") {
      socket.emit("room:update", publicRoom());

      if (cardNo !== undefined) {
        socket.emit("room:error", {
          message:
            "The round is already in progress. Join the next lobby.",
          cardNo: Number(cardNo),
        });
      }

      return;
    }

    if (
      wallets.data.settings.roomEnabled === false &&
      cardNo !== undefined
    ) {
      socket.emit("room:error", {
        message:
          "This room is temporarily closed. Please try again later.",
        cardNo: Number(cardNo),
      });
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
      socket.emit("room:error", {
        message: purchaseError,
        cardNo: number,
      });
      return;
    }

    const balances = wallets.balances(walletUser.id);
    const kind = balances.play >= STAKE ? "play" : "main";

    try {
      wallets.post(
        walletUser.id,
        kind,
        -STAKE,
        "stake",
        "Card purchase"
      );
    } catch {
      socket.emit("room:error", {
        message: "Not enough balance for this card.",
        cardNo: number,
      });
      return;
    }

    const player = {
      id: `${playerKey}:${number}`,
      ownerId: playerKey,
      walletId: walletUser.id,
      walletKind: kind,
      socketId: socket.id,
      name: String(name || walletUser.name || "Player")
        .trim()
        .slice(0, 30) || "Player",
      cardNo: number,
      card: makeCardForNumber(number),
      claim: false,
    };

    room.players[player.id] = player;
    room.totalStakes += STAKE;
    room.prizePool = calculatePrizePool(room.totalStakes);

    const cards = roomPlayers()
      .filter((entry) => entry.ownerId === playerKey)
      .map(({ cardNo: cardNumber, card }) => ({
        cardNo: cardNumber,
        card,
      }));

    socket.emit("room:joined", {
      room: publicRoom(),
      cards,
      playerId: playerKey,
    });

    broadcast();
  });

  socket.on("room:leave", () => {
    const ownerId = socketPlayers.get(socket.id);
    const players = roomPlayers().filter(
      (player) => player.ownerId === ownerId
    );

    if (!players.length || room.status !== "waiting") {
      socket.emit("room:error", {
        message: "You can only leave during the lobby.",
      });
      return;
    }

    for (const player of players) {
      wallets.post(
        player.walletId,
        player.walletKind,
        STAKE,
        "refund",
        "Left lobby"
      );
      delete room.players[player.id];
    }

    room.totalStakes = Math.max(
      0,
      room.totalStakes - STAKE * players.length
    );

    room.prizePool = calculatePrizePool(room.totalStakes);

    socketPlayers.delete(socket.id);
    socket.emit("room:left");
    broadcast();
  });

  socket.on("room:claim", () => {
    const ownerId = socketPlayers.get(socket.id);

    const ownedCards = roomPlayers().filter(
      (player) => player.ownerId === ownerId
    );

    if (!ownedCards.length || room.status !== "playing" || room.winner) {
      socket.emit("room:claim-result", {
        valid: false,
        message: "Bingo can only be claimed during play.",
      });
      return;
    }

    const winners = roomPlayers().filter((entry) =>
      hasBingo(entry.card, room.calledNumbers)
    );

    if (!winners.some((player) => player.ownerId === ownerId)) {
      socket.emit("room:claim-result", {
        valid: false,
        message: "No valid Bingo pattern yet.",
      });
      return;
    }

    room.claimAt = Date.now();

    const result = settleRound(
      room,
      roomPlayers(),
      Date.now()
    );

    if (result.type === "settle") {
      settleWinners(result.winners, result.each);
    }

    socket.emit("room:claim-result", {
      valid: true,
      message: "Bingo confirmed.",
    });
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
    user: {
      id: user.id,
      telegram_id: user.telegram_id,
      name: user.name,
      username: user.username,
      is_registered: user.is_registered,
      is_phone_verified: user.is_phone_verified,
      phone_number: user.phone_number,
      verified_at: user.verified_at,
    },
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

  res.json({
    ok: true,
    ...wallets.balances(user.id),
    history: user.history,
    requests: wallets.data.requests
      .filter((item) => item.userId === user.id)
      .slice(0, 15),
  });
});

app.post("/api/wallet/request", (req, res) => {
  const user = apiAuth(req, res);
  if (!user) return;

  const kind = req.body.kind;
  const amount = Math.round(Number(req.body.amount) * 100);

  if (
    !["deposit", "withdraw"].includes(kind) ||
    !Number.isFinite(amount) ||
    amount < 100
  ) {
    res.status(400).json({
      ok: false,
      error: "bad_amount",
      message: "Enter a valid amount of at least 1 ETB.",
    });
    return;
  }

  try {
    const detail = kind === "deposit"
      ? req.body.reference
      : req.body.account;

    if (!detail || String(detail).trim().length < 3) {
      throw new Error(
        `Enter ${
          kind === "deposit"
            ? "a transaction reference"
            : "a payout account"
        }.`
      );
    }

    const request = wallets.createRequest(
      user.id,
      kind,
      amount,
      detail
    );

    res.json({ ok: true, request });
  } catch (error) {
    res.status(
      kind === "withdraw" &&
      String(error.message).includes("withdraw")
        ? 402
        : 400
    ).json({
      ok: false,
      error: "wallet_error",
      message: error.message,
    });
  }
});

app.post("/api/wallet/transfer", (req, res) => {
  const user = apiAuth(req, res);
  if (!user) return;

  const amount = Math.round(Number(req.body.amount) * 100);

  if (!Number.isFinite(amount) || amount < 100) {
    res.status(400).json({
      ok: false,
      error: "bad_amount",
      message: "Minimum transfer is 1.00 ETB.",
    });
    return;
  }

  try {
    const recipient = wallets.transfer(
      user.id,
      req.body.to_username,
      amount
    );

    res.json({
      ok: true,
      transferred: amount,
      to: recipient.name,
    });
  } catch (error) {
    res.status(400).json({
      ok: false,
      error: "wallet_error",
      message: error.message,
    });
  }
});

if (BOT_TOKEN) {
  const bot = new TelegramBot(BOT_TOKEN, { polling: true });

  const pendingReferrals = new Map();
  const pendingTransfers = new Map();
  const conversations = new Map();

  let botUsername = "";
  let supportContact =
    wallets.data.settings.supportContact || SUPPORT_CONTACT;

  const formatETB = (cents) =>
    `${(cents / 100).toFixed(2)} ETB`;

  const isAdminCommand = (msg) =>
    ADMIN_TELEGRAM_IDS.has(String(msg.from?.id));

  const parseETBCents = (value) => {
    if (!/^\d+(?:\.\d{1,2})?$/.test(value || "")) return null;

    const cents = Math.round(Number(value) * 100);
    return Number.isSafeInteger(cents) && cents > 0
      ? cents
      : null;
  };

  async function notifyManagedUser(user, text) {
    if (!/^\d+$/.test(String(user.id))) return false;

    try {
      await bot.sendMessage(Number(user.id), text);
      return true;
    } catch (error) {
      console.error(
        `Admin action notification failed for ${user.id}:`,
        error.message
      );
      return false;
    }
  }

  const profileForMessage = (user) => ({
    name: [user?.first_name, user?.last_name]
      .filter(Boolean)
      .join(" ") || "Player",
    username: user?.username || null,
  });

  const isRegistered = (id) =>
    wallets.isRegistered(id);

  const contactKeyboard = {
    reply_markup: {
      keyboard: [[{
        text: "Share phone number",
        request_contact: true,
      }]],
      resize_keyboard: true,
      one_time_keyboard: true,
    },
  };

  const removeKeyboard = {
    reply_markup: {
      remove_keyboard: true,
    },
  };

  function requireAdmin(msg) {
    if (ADMIN_TELEGRAM_IDS.has(String(msg.from.id))) {
      return true;
    }

    bot.sendMessage(
      msg.chat.id,
      "This command is only available to a configured BestBingo admin."
    );

    return false;
  }

  function sendRoomOptions(chatId) {
    const buttons = [];

    if (MINI_APP_URL) {
      buttons.push([{
        text: `🎮 PLAY ${(STAKE / 100).toFixed(0)} ETB`,
        web_app: { url: MINI_APP_URL },
      }]);
    }

    if (SUPER_MINI_APP_URL) {
      buttons.push([{
        text: "🎮 Super (Sat & Sun) 50 ETB (11:00)",
        web_app: { url: SUPER_MINI_APP_URL },
      }]);
    }

    if (!buttons.length) {
      return bot.sendMessage(
        chatId,
        "The game URL is not configured."
      );
    }

    return bot.sendMessage(chatId, "Choose a room:", {
      ...removeKeyboard,
      reply_markup: {
        inline_keyboard: buttons,
      },
    });
  }

  function registrationPrompt(chatId, isPlay = false) {
    const text = isPlay
      ? "Please verify your phone number before opening the game. To register, please share your phone number using the button below."
      : "Welcome to BestBingo! Please verify your phone number to register and play.";

    return bot.sendMessage(chatId, text, contactKeyboard);
  }

  function sendAdminMessage(text) {
    return Promise.all(
      [...ADMIN_TELEGRAM_IDS].map((id) =>
        bot.sendMessage(Number(id), text).catch((error) =>
          console.error(
            `Admin notification failed for ${id}:`,
            error.message
          )
        )
      )
    );
  }

  function paymentRequest(msg, kind, args) {
    if (!isRegistered(msg.from.id)) {
      return registrationPrompt(msg.chat.id);
    }

    const amount = Number(args[0]);
    const detail = args.slice(1).join(" ").trim();

    if (!Number.isFinite(amount) || amount <= 0 || !detail) {
      conversations.set(
        String(msg.from.id),
        { action: kind }
      );

      const instruction = kind === "deposit"
        ? `Deposit instructions: ${DEPOSIT_INSTRUCTIONS}\n\nThen send the amount in ETB and payment reference in one message (example: 100 TXN123).`
        : `Send the withdrawal amount in ETB and payout phone/account in one message (example: 100 0912345678). Minimum withdrawal: ${formatETB(MIN_WITHDRAWAL_CENTS)}.`;

      return bot.sendMessage(msg.chat.id, instruction);
    }

    const cents = Math.round(amount * 100);

    if (kind === "deposit" && cents < 100) {
      return bot.sendMessage(
        msg.chat.id,
        "The minimum deposit is 1.00 ETB."
      );
    }

    try {
      const request = wallets.createRequest(
        String(msg.from.id),
        kind,
        cents,
        detail,
        { minimumWithdrawal: MIN_WITHDRAWAL_CENTS }
      );

      conversations.delete(String(msg.from.id));
      const message = kind === "deposit"
        ? `Deposit request #${request.id} submitted for ${formatETB(cents)}. Complete payment using these instructions: ${DEPOSIT_INSTRUCTIONS}`
        : `Withdrawal request #${request.id} submitted for ${formatETB(cents)}. The amount is reserved from your Main Wallet until review.`;

      bot.sendMessage(msg.chat.id, message);

      sendAdminMessage(
        `Pending ${kind} #${request.id}: ${formatETB(cents)} ` +
        `from ${wallets.getUser(msg.from.id).name} ` +
        `(Telegram ID ${msg.from.id}).`
      );
    } catch (error) {
      bot.sendMessage(msg.chat.id, error.message);
    }
  }

  async function broadcastToUsers(text) {
    let delivered = 0;
    let failed = 0;

    for (const user of Object.values(wallets.data.users)
      .filter((entry) => wallets.isRegistered(entry.id))
    ) {
      try {
        await bot.sendMessage(Number(user.id), text);
        delivered += 1;
      } catch (error) {
        failed += 1;
        console.error(
          `Broadcast failed for ${user.id}:`,
          error.message
        );
      }

      await new Promise((resolve) =>
        setTimeout(resolve, 40)
      );
    }

    return { delivered, failed };
  }

  function adminStatsText() {
    const stats = wallets.stats();

    return [
      "BestBingo platform stats",
      `Users: ${stats.users} (${stats.verified} verified · ${stats.active} active in 30 days)`,
      `Wallet balances: Main ${formatETB(stats.mainBalance)} · Play ${formatETB(stats.playBalance)}`,
      `Room: ${room.code} · ${room.status} · ${roomPlayers().length} cards · ${room.calledNumbers.length}/75 balls`,
      `Pending deposits: ${stats.pendingDeposits} · withdrawals: ${stats.pendingWithdrawals}`,
      `Room enabled: ${wallets.data.settings.roomEnabled !== false}`,
    ].join("\n");
  }

  function platformStatsText() {
    const users = Object.values(wallets.data.users);
    const deposited = wallets.data.requests
      .filter((request) =>
        request.kind === "deposit" && request.status === "approved"
      )
      .reduce((sum, request) => sum + request.amount, 0);
    const withdrawn = wallets.data.requests
      .filter((request) =>
        request.kind === "withdraw" && request.status === "approved"
      )
      .reduce((sum, request) => sum + request.amount, 0);
    const roundsPlayed = wallets.data.roundStats.roundsPlayed;
    const roundLabel = room.status === "waiting"
      ? "LOBBY"
      : room.status.toUpperCase();

    return [
      "📊 Platform Stats",
      `👥 Users: ${users.length} total (${users.filter((user) => wallets.isRegistered(user.id)).length} registered)`,
      `💰 Total deposited: ${formatETB(deposited)}`,
      `💸 Total withdrawn: ${formatETB(withdrawn)}`,
      `🏠 House take: ${formatETB(wallets.data.roundStats.houseTakeCents)}`,
      `🎮 Rounds played: ${roundsPlayed}`,
      `🎮 Active round: ${roundLabel} (${playerCount()} players) — ${room.gameId}`,
    ].join("\n");
  }

  function roundsReportText() {
    const rounds = wallets.data.rounds.slice(0, 10);

    if (!rounds.length) return "No round history recorded yet.";

    return [
      "Last 10 rounds:",
      ...rounds.map((round) => {
        const winners = [...new Set(
          round.winners.map((winner) => winner.name)
        )];
        const status = round.status === "waiting"
          ? "LOBBY"
          : round.status.toUpperCase();

        return `${round.gameId} · ${status} · ` +
          `${round.players.length} players · ` +
          `Prize ${formatETB(round.prizeCents)} · ` +
          `Winners: ${winners.join(", ") || "none"}`;
      }),
    ].join("\n");
  }

  function userHistoryText(user, limit) {
    const history = (user.history || []).slice(0, limit);

    if (!history.length) return "No transactions recorded.";

    const lines = history.map((entry) =>
      `${new Date(entry.at).toLocaleString()} · ` +
      `${entry.type.replaceAll("_", " ")} · ` +
      `${entry.amount >= 0 ? "+" : ""}${formatETB(entry.amount)} ` +
      `(${entry.walletKind})` +
      `${entry.note ? ` · ${entry.note}` : ""}`
    );

    return `Recent transactions:\n${lines.join("\n")}`;
  }

  function pendingRequestsMarkup() {
    const requests = wallets.data.requests
      .filter((item) => item.status === "pending")
      .slice(0, 10);

    const inline_keyboard = requests.map((request) => [{
      text: `#${request.id} ${request.kind} ${formatETB(request.amount)}`,
      callback_data: `adminreq:${request.id}:info`,
    }]);

    for (const request of requests) {
      inline_keyboard.push([
        {
          text: `Approve #${request.id}`,
          callback_data: `adminreq:${request.id}:yes`,
        },
        {
          text: `Reject #${request.id}`,
          callback_data: `adminreq:${request.id}:no`,
        },
      ]);
    }

    return inline_keyboard;
  }

  bot.getMe()
    .then(({ username }) => {
      botUsername = username || "";
      console.log(
        `Telegram bot connected as @${username}.`
      );
    })
    .catch(() =>
      console.error(
        "Telegram bot authentication failed; check the BOT_TOKEN in Render."
      )
    );

  if (MINI_APP_URL) {
    bot.setChatMenuButton({
      menu_button: {
        type: "web_app",
        text: "Play BestBingo",
        web_app: { url: MINI_APP_URL },
      },
    }).catch((error) =>
      console.error(error.message)
    );
  }

  bot.on(
    "polling_error",
    (error) =>
      console.error("Telegram polling error:", error.message)
  );

  bot.on("message", (msg) => {
    if (!msg.from) return;

    if (!msg.contact) {
      const flow = conversations.get(String(msg.from.id));

      if (!flow || !msg.text || msg.text.startsWith("/")) {
        return;
      }

      conversations.delete(String(msg.from.id));

      if (flow.action === "support") {
        return sendAdminMessage(
          `Support message from ${msg.from.first_name || "Player"} ` +
          `(Telegram ID ${msg.from.id}):\n${msg.text}`
        ).then(() =>
          bot.sendMessage(
            msg.chat.id,
            "Your message was sent to BestBingo support."
          )
        );
      }

      const parts = msg.text.trim().split(/\s+/);
      paymentRequest(msg, flow.action, parts);
      return;
    }

    if (
      msg.contact.user_id &&
      String(msg.contact.user_id) !== String(msg.from.id)
    ) {
      bot.sendMessage(
        msg.chat.id,
        "Please share your own phone number using the button.",
        contactKeyboard
      );
      return;
    }

    try {
      const registration = wallets.register(
        String(msg.from.id),
        {
          ...profileForMessage(msg.from),
          telegramId: String(msg.from.id),
        },
        msg.contact.phone_number,
        {
          signupBonus: Number(
            wallets.data.settings.signupBonusCents ??
            SIGNUP_BONUS_CENTS
          ),
          referralBonus: REFERRAL_BONUS_CENTS,
          referrerId:
            pendingReferrals.get(String(msg.from.id)),
        }
      );

      pendingReferrals.delete(String(msg.from.id));

      if (!registration.created) {
        bot.sendMessage(
          msg.chat.id,
          "Your phone number is already verified.",
          removeKeyboard
        );
        sendRoomOptions(msg.chat.id);
        return;
      }

      bot.sendMessage(
        msg.chat.id,
        "✅ Registration complete! Your account is ready.",
        removeKeyboard
      );

      const signupGift = formatETB(
        Number(
          wallets.data.settings.signupBonusCents ??
          SIGNUP_BONUS_CENTS
        )
      ).replace(/\.00 ETB$/, " ETB");

      bot.sendMessage(
        msg.chat.id,
        `🎁 A ${signupGift} signup gift has been added to your Play Wallet.`
      );

      if (
        registration.referrer &&
        REFERRAL_BONUS_CENTS > 0
      ) {
        bot.sendMessage(
          Number(registration.referrer.id),
          `🎉 Your referral registered. ` +
          `${formatETB(REFERRAL_BONUS_CENTS)} ` +
          `was added to your Play Wallet.`
        );
      }

      sendRoomOptions(msg.chat.id);
    } catch (error) {
      bot.sendMessage(
        msg.chat.id,
        `${error.message} Please share your own phone number using the button.`,
        contactKeyboard
      );
    }
  });

  bot.onText(
    /\/start(?:@\w+)?(?:\s+([\w-]+))?(?:\s|$)/,
    (msg, match) => {
      const payload = match[1] || "";
      const referrerId =
        payload.match(/^ref_(\d+)$/)?.[1];

      if (referrerId) {
        pendingReferrals.set(
          String(msg.from.id),
          referrerId
        );
      }

      if (!isRegistered(msg.from.id)) {
        return registrationPrompt(msg.chat.id);
      }

      bot.sendMessage(
        msg.chat.id,
        "Welcome back to BestBingo!"
      );

      return sendRoomOptions(msg.chat.id);
    }
  );

  bot.onText(
    /\/play(?:@\w+)?(?:\s|$)/,
    (msg) => {
      if (!isRegistered(msg.from.id)) {
        return registrationPrompt(msg.chat.id, true);
      }

      return sendRoomOptions(msg.chat.id);
    }
  );

  bot.onText(
    /\/balance(?:@\w+)?(?:\s|$)/,
    (msg) => {
      const user = wallets.getUser(msg.from.id);

      if (!wallets.isRegistered(msg.from.id)) {
        return registrationPrompt(msg.chat.id);
      }

      return bot.sendMessage(
        msg.chat.id,
        `💰 Your balance: ${formatETB(user.main)} Main Wallet · ${formatETB(user.play)} Play Wallet`
      );
    }
  );

  bot.onText(
    /\/deposit(?:@\w+)?(?:\s+(.+))?$/,
    (msg, match) =>
      paymentRequest(
        msg,
        "deposit",
        (match[1] || "")
          .trim()
          .split(/\s+/)
          .filter(Boolean)
      )
  );

  bot.onText(
    /\/withdraw(?:@\w+)?(?:\s+(.+))?$/,
    (msg, match) =>
      paymentRequest(
        msg,
        "withdraw",
        (match[1] || "")
          .trim()
          .split(/\s+/)
          .filter(Boolean)
      )
  );

  bot.onText(
    /\/history(?:@\w+)?(?:\s+(.+))?$/,
    (msg, match) => {
      const target = (match[1] || "").trim();

      if (target) {
        if (!isAdminCommand(msg)) return;

        const targetUser = wallets.findUser(target);

        if (!targetUser) {
          return bot.sendMessage(msg.chat.id, "User not found.");
        }

        return bot.sendMessage(
          msg.chat.id,
          `Transaction history for ${targetUser.name}:\n` +
          userHistoryText(targetUser, 15)
        );
      }

      const user = wallets.getUser(msg.from.id);

      if (!wallets.isRegistered(msg.from.id)) {
        return registrationPrompt(msg.chat.id);
      }

      return bot.sendMessage(
        msg.chat.id,
        userHistoryText(user, 10)
      );
    }
  );
  bot.onText(
    /^\/(stats|rounds|user|topup|deduct|ban|unban)(?:@\w+)?(?:\s+([\s\S]*))?$/,
    async (msg, match) => {
      if (!isAdminCommand(msg)) return;

      const command = match[1];
      const args = (match[2] || "").trim().split(/\s+/).filter(Boolean);

      if (command === "stats") {
        if (args.length) {
          return bot.sendMessage(msg.chat.id, "Usage: /stats");
        }

        return bot.sendMessage(msg.chat.id, platformStatsText());
      }

      if (command === "rounds") {
        if (args.length) {
          return bot.sendMessage(msg.chat.id, "Usage: /rounds");
        }

        return bot.sendMessage(msg.chat.id, roundsReportText());
      }

      if (command === "user") {
        const user = wallets.findUser(args[0]);

        if (args.length !== 1) {
          return bot.sendMessage(
            msg.chat.id,
            "Usage: /user @username or /user +251912345678"
          );
        }

        if (!user) {
          return bot.sendMessage(msg.chat.id, "User not found.");
        }

        const rounds = wallets.data.roundStats.users[user.id] || {
          played: 0,
          wins: 0,
        };

        return bot.sendMessage(
          msg.chat.id,
          [
            `👤 ${user.name} (@${user.username || "no username"})`,
            `Telegram ID: ${user.id} · Phone: ${user.phone || "not verified"}`,
            `Registered: ${wallets.isRegistered(user.id) ? "yes" : "no"}`,
            `Main: ${formatETB(user.main)} · Play: ${formatETB(user.play)}`,
            `Rounds played: ${rounds.played} · Wins: ${rounds.wins}`,
            `Last seen: ${user.lastSeenAt ? new Date(user.lastSeenAt).toLocaleString() : "not recorded"}`,
            `Ban status: ${user.isBanned ? "banned" : "active"}`,
          ].join("\n")
        );
      }

      if (command === "topup" || command === "deduct") {
        const user = wallets.findUser(args[0]);
        const cents = parseETBCents(args[1]);

        if (args.length !== 2 || !user || cents === null) {
          return bot.sendMessage(
            msg.chat.id,
            `Usage: /${command} @username amount`
          );
        }

        const delta = command === "topup" ? cents : -cents;

        try {
          wallets.adjust(
            user.id,
            "main",
            delta,
            `Admin ${command} by ${msg.from.id}`
          );
        } catch (error) {
          return bot.sendMessage(msg.chat.id, error.message);
        }

        const action = command === "topup" ? "credited" : "deducted";
        const notified = await notifyManagedUser(
          user,
          `${formatETB(cents)} was ${action} ${command === "topup" ? "to" : "from"} your Main wallet by an administrator.`
        );

        return bot.sendMessage(
          msg.chat.id,
          `${formatETB(cents)} ${action} ${command === "topup" ? "to" : "from"} ${user.name}'s Main wallet. Balance: ${formatETB(user.main)}.` +
          (notified ? "" : " Player notification could not be delivered.")
        );
      }

      if (command === "ban" || command === "unban") {
        const user = wallets.findUser(args[0]);

        if (args.length !== 1 || !user) {
          return bot.sendMessage(
            msg.chat.id,
            `Usage: /${command} @username or /${command} +251912345678`
          );
        }

        const banned = command === "ban";
        wallets.setUserBanned(user.id, banned);

        if (banned) {
          for (const [socketId, ownerId] of socketPlayers) {
            if (ownerId === user.id) {
              io.sockets.sockets.get(socketId)?.disconnect(true);
            }
          }
        }

        const notified = await notifyManagedUser(
          user,
          banned
            ? "Your BestBingo account has been blocked from the game."
            : "Your BestBingo account access has been restored."
        );

        return bot.sendMessage(
          msg.chat.id,
          `${user.name} was ${banned ? "banned" : "unbanned"}.` +
          (notified ? "" : " Player notification could not be delivered.")
        );
      }
    }
  );

  bot.onText(
    /\/myref(?:@\w+)?(?:\s|$)/,
    (msg) => {
      const user = wallets.getUser(msg.from.id);

      if (!wallets.isRegistered(msg.from.id)) {
        return registrationPrompt(msg.chat.id);
      }

      if (!botUsername) {
        return bot.sendMessage(
          msg.chat.id,
          "Referral links are temporarily unavailable."
        );
      }

      const stats = wallets.referralStats(user.id);

      const link =
        `https://t.me/${botUsername}?start=ref_${user.id}`;

      return bot.sendMessage(
        msg.chat.id,
        `Your referral link:\n${link}\n` +
        `Registered referrals: ${stats.referrals}\n` +
        `Referral earnings: ${formatETB(stats.earnings)}`
      );
    }
  );

  bot.onText(
    /\/support(?:@\w+)?(?:\s|$)/,
    (msg) => {
      conversations.set(
        String(msg.from.id),
        { action: "support" }
      );

      return bot.sendMessage(
        msg.chat.id,
        `BestBingo support: ${supportContact}\n` +
        `Send your question in a reply and our team will help.`
      );
    }
  );

  bot.onText(
    /\/share(?:@\w+)?(?:\s+(.+))?$/,
    (msg, match) => {
      if (!isRegistered(msg.from.id)) {
        return registrationPrompt(msg.chat.id);
      }

      const [amountRaw, ...recipientParts] =
        (match[1] || "")
          .trim()
          .split(/\s+/)
          .filter(Boolean);

      const amount = Number(amountRaw);

      const recipient = wallets.findUser(
        recipientParts.join(" ")
      );

      const cents = Math.round(amount * 100);

      if (
        !Number.isFinite(amount) ||
        amount <= 0 ||
        cents <= 0 ||
        !recipient ||
        !wallets.isRegistered(recipient.id)
      ) {
        return bot.sendMessage(
          msg.chat.id,
          "Use /share <amount ETB> " +
          "<registered phone, Telegram ID, or @username>."
        );
      }

      const transferId = crypto.randomUUID();

      pendingTransfers.set(transferId, {
        fromId: String(msg.from.id),
        recipientId: recipient.id,
        cents,
      });

      return bot.sendMessage(
        msg.chat.id,
        `Confirm transfer of ${formatETB(cents)} ` +
        `from your Main Wallet to ` +
        `${recipient.name}'s Play Wallet?`,
        {
          reply_markup: {
            inline_keyboard: [[
              {
                text: "Confirm transfer",
                callback_data:
                  `share:${transferId}:yes`,
              },
              {
                text: "Cancel",
                callback_data:
                  `share:${transferId}:no`,
              },
            ]],
          },
        }
      );
    }
  );

  bot.onText(
    /\/myid(?:@\w+)?(?:\s|$)/,
    (msg) =>
      bot.sendMessage(
        msg.chat.id,
        `Your Telegram ID: ${msg.from.id}`
      )
  );

  bot.onText(
    /\/admin(?:@\w+)?(?:\s+(.+))?$/,
    (msg, match) => {
      if (!requireAdmin(msg)) return;

      const [action = "help", ...args] =
        (match[1] || "")
          .trim()
          .split(/\s+/)
          .filter(Boolean);

      const argText = (match[1] || "").trim();

      if (action === "help") {
        return bot.sendMessage(
          msg.chat.id,
          [
            "Admin commands:",
            "/stats",
            "/rounds",
            "/user <@username|phone>",
            "/history <@username>",
            "/topup <@username|phone> <ETB>",
            "/deduct <@username|phone> <ETB>",
            "/ban <@username|phone>",
            "/unban <@username|phone>",
            "/admin stats",
            "/admin pending",
            "/admin user <Telegram ID|phone|@username>",
            "/admin credit <user> <main|play> <signed ETB> [note]",
            "/admin request <id> <approve|reject>",
            "/admin bonus <ETB>",
            "/admin room <on|off>",
            "/admin announcements <on|off>",
            "/admin announce <message>",
            "/admin broadcast <message>",
            "/admin support <contact>",
          ].join("\n"),
          {
            reply_markup: {
              inline_keyboard: [[
                {
                  text: "Platform stats",
                  callback_data: "adminmenu:stats",
                },
                {
                  text: "Pending requests",
                  callback_data: "adminmenu:pending",
                },
              ]],
            },
          }
        );
      }

      if (action === "stats") {
        return bot.sendMessage(
          msg.chat.id,
          adminStatsText()
        );
      }

      if (action === "pending") {
        const requests = wallets.data.requests
          .filter((item) => item.status === "pending")
          .slice(0, 10);

        const text = requests.length
          ? requests.map((request) => {
              const owner =
                wallets.getUser(request.userId);

              return `#${request.id} ${request.kind} ` +
                `${formatETB(request.amount)} · ` +
                `${owner?.name || "Unknown"} · ` +
                `${request.detail}`;
            }).join("\n")
          : "No pending payment requests.";

        return bot.sendMessage(
          msg.chat.id,
          text,
          {
            reply_markup: {
              inline_keyboard:
                pendingRequestsMarkup(),
            },
          }
        );
      }

      if (action === "user") {
        const user = wallets.findUser(args[0]);

        if (!user) {
          return bot.sendMessage(
            msg.chat.id,
            "User not found."
          );
        }

        return bot.sendMessage(
          msg.chat.id,
          [
            `User: ${user.name} (@${user.username || "no username"})`,
            `Telegram ID: ${user.id} · Phone: ${user.phone || "not verified"}`,
            `Registered: ${
              wallets.isRegistered(user.id)
                ? new Date(user.verified_at).toISOString()
                : "no"
            }`,
            `Main: ${formatETB(user.main)} · Play: ${formatETB(user.play)}`,
          ].join("\n")
        );
      }

      if (action === "credit") {
        const user = wallets.findUser(args[0]);
        const kind = args[1];
        const amount = Number(args[2]);

        if (
          !user ||
          !["main", "play"].includes(kind) ||
          !Number.isFinite(amount) ||
          amount === 0
        ) {
          return bot.sendMessage(
            msg.chat.id,
            "Use /admin credit <user> " +
            "<main|play> <signed ETB> [note]."
          );
        }

        try {
          wallets.adjust(
            user.id,
            kind,
            Math.round(amount * 100),
            args.slice(3).join(" ") ||
              `Admin ${
                amount > 0 ? "credit" : "debit"
              } by ${msg.from.id}`
          );

          return bot.sendMessage(
            msg.chat.id,
            `${user.name}'s ${kind} wallet updated ` +
            `to ${formatETB(user[kind])}.`
          );
        } catch (error) {
          return bot.sendMessage(
            msg.chat.id,
            error.message
          );
        }
      }

      if (action === "request") {
        const id = Number(args[0]);
        const approved = args[1] === "approve";

        if (
          !id ||
          !["approve", "reject"].includes(args[1])
        ) {
          return bot.sendMessage(
            msg.chat.id,
            "Use /admin request " +
            "<id> <approve|reject>."
          );
        }

        try {
          const request =
            wallets.resolveRequest(id, approved);

          bot.sendMessage(
            Number(request.userId),
            `Your ${request.kind} request ` +
            `#${request.id} was ${request.status}.`
          ).catch((error) =>
            console.error(
              "Request notification failed:",
              error.message
            )
          );

          return bot.sendMessage(
            msg.chat.id,
            `Request #${request.id} ${request.status}.`
          );
        } catch (error) {
          return bot.sendMessage(
            msg.chat.id,
            error.message
          );
        }
      }
      if (action === "bonus") {
        const amount = Number(args[0]);

        if (
          !Number.isFinite(amount) ||
          amount < 0
        ) {
          return bot.sendMessage(
            msg.chat.id,
            "Use /admin bonus " +
            "<non-negative ETB>."
          );
        }

        wallets.setSetting(
          "signupBonusCents",
          Math.round(amount * 100)
        );

        return bot.sendMessage(
          msg.chat.id,
          `Signup gift set to ` +
          `${formatETB(
            wallets.data.settings.signupBonusCents
          )} for new registrations.`
        );
      }

      if (action === "room") {
        if (!["on", "off"].includes(args[0])) {
          return bot.sendMessage(
            msg.chat.id,
            "Use /admin room <on|off>."
          );
        }

        wallets.setSetting(
          "roomEnabled",
          args[0] === "on"
        );

        broadcast();

        return bot.sendMessage(
          msg.chat.id,
          `New room entries are ${args[0]}.`
        );
      }

      if (action === "announcements") {
        if (!["on", "off"].includes(args[0])) {
          return bot.sendMessage(
            msg.chat.id,
            "Use /admin announcements " +
            "<on|off>."
          );
        }

        wallets.setSetting(
          "announcementsEnabled",
          args[0] === "on"
        );

        return bot.sendMessage(
          msg.chat.id,
          `Announcements are ${args[0]}.`
        );
      }

      if (
        action === "announce" ||
        action === "broadcast"
      ) {
        const text =
          argText
            .slice(action.length)
            .trim();

        if (!text) {
          return bot.sendMessage(
            msg.chat.id,
            `Use /admin ${action} <message>.`
          );
        }

        if (
          action === "announce" &&
          wallets.data.settings
            .announcementsEnabled === false
        ) {
          return bot.sendMessage(
            msg.chat.id,
            "Announcements are disabled. " +
            "Use /admin announcements on to enable them."
          );
        }

        wallets.setSetting(
          "lastAnnouncement",
          {
            text,
            at: Date.now(),
            by: String(msg.from.id),
          }
        );

        broadcastToUsers(text).then(
          ({ delivered, failed }) =>
            bot.sendMessage(
              msg.chat.id,
              `Message sent to ${delivered} users` +
              `${failed ? `; ${failed} failed` : ""}.`
            )
        );

        return;
      }

      if (action === "support") {
        const contact =
          argText
            .slice(action.length)
            .trim();

        if (!contact) {
          return bot.sendMessage(
            msg.chat.id,
            "Use /admin support <contact>."
          );
        }

        supportContact = contact;

        wallets.setSetting(
          "supportContact",
          contact
        );

        return bot.sendMessage(
          msg.chat.id,
          `Support contact updated to ${contact}.`
        );
      }

      return bot.sendMessage(
        msg.chat.id,
        "Unknown admin action. " +
        "Send /admin for the command list."
      );
    }
  );

  bot.on("callback_query", async (query) => {
    const data = String(query.data || "");
    const chatId = query.message?.chat.id;
    const actorId = String(query.from.id);

    try {
      if (data.startsWith("share:")) {
        const [, transferId, decision] =
          data.split(":");

        const transfer =
          pendingTransfers.get(transferId);

        if (
          !transfer ||
          transfer.fromId !== actorId
        ) {
          await bot.answerCallbackQuery(
            query.id,
            {
              text:
                "This transfer is no longer available.",
            }
          );
          return;
        }

        pendingTransfers.delete(transferId);

        if (decision !== "yes") {
          await bot.editMessageText(
            "Transfer cancelled.",
            {
              chat_id: chatId,
              message_id:
                query.message.message_id,
            }
          );

          await bot.answerCallbackQuery(query.id);
          return;
        }

        try {
          const recipient = wallets.transfer(
            transfer.fromId,
            transfer.recipientId,
            transfer.cents
          );

          await bot.editMessageText(
            `Transferred ${formatETB(transfer.cents)} ` +
            `to ${recipient.name}'s Play Wallet.`,
            {
              chat_id: chatId,
              message_id:
                query.message.message_id,
            }
          );
        } catch (error) {
          await bot.editMessageText(
            error.message,
            {
              chat_id: chatId,
              message_id:
                query.message.message_id,
            }
          );
        }

        await bot.answerCallbackQuery(query.id);
        return;
      }

      if (!data.startsWith("admin")) {
        return;
      }

      if (!ADMIN_TELEGRAM_IDS.has(actorId)) {
        await bot.answerCallbackQuery(
          query.id,
          {
            text: "Admins only.",
            show_alert: true,
          }
        );
        return;
      }

      if (data === "adminmenu:stats") {
        await bot.sendMessage(
          chatId,
          adminStatsText()
        );
      } else if (
        data === "adminmenu:pending"
      ) {
        await bot.sendMessage(
          chatId,
          "Pending payment requests:",
          {
            reply_markup: {
              inline_keyboard:
                pendingRequestsMarkup(),
            },
          }
        );
      } else if (
        data.startsWith("adminreq:")
      ) {
        const [, rawId, action] =
          data.split(":");

        const request =
          wallets.data.requests.find(
            (item) =>
              item.id === Number(rawId)
          );

        if (
          !request ||
          request.status !== "pending"
        ) {
          await bot.answerCallbackQuery(
            query.id,
            {
              text:
                "Request already resolved or missing.",
            }
          );
          return;
        }

        if (action === "info") {
          const owner =
            wallets.getUser(request.userId);

          await bot.answerCallbackQuery(
            query.id,
            {
              text:
                `#${request.id} ${request.kind}: ` +
                `${formatETB(request.amount)} · ` +
                `${owner?.name || "Unknown"} · ` +
                `${request.detail}`,
              show_alert: true,
            }
          );
          return;
        }

        const resolved =
          wallets.resolveRequest(
            request.id,
            action === "yes"
          );

        bot.sendMessage(
          Number(resolved.userId),
          `Your ${resolved.kind} request ` +
          `#${resolved.id} was ${resolved.status}.`
        ).catch((error) =>
          console.error(
            "Request notification failed:",
            error.message
          )
        );

        await bot.editMessageText(
          `Request #${resolved.id} ` +
          `${resolved.status}.`,
          {
            chat_id: chatId,
            message_id:
              query.message.message_id,
          }
        );
      }

      await bot.answerCallbackQuery(query.id);
    } catch (error) {
      console.error(
        "Telegram callback failed:",
        error
      );

      await bot.answerCallbackQuery(
        query.id,
        {
          text: error.message || "Action failed.",
          show_alert: true,
        }
      ).catch(() => {});
    }
  });

  bot.onText(
    /\/newgame(?:@\w+)?(?:\s|$)/,
    (msg) => {
      if (requireAdmin(msg)) {
        resetRoom();
        bot.sendMessage(
          msg.chat.id,
          "A new shared round is ready."
        );
      }
    }
  );

  bot.onText(
    /\/startgame(?:@\w+)?(?:\s|$)/,
    (msg) => {
      if (!requireAdmin(msg)) return;

      if (room.status === "paused") {
        resumeRound();
        bot.sendMessage(
          msg.chat.id,
          "The round has resumed."
        );
        return;
      }

      if (room.status !== "waiting") {
        return bot.sendMessage(
          msg.chat.id,
          "The round is not waiting."
        );
      }

      if (
        wallets.data.settings.roomEnabled === false
      ) {
        return bot.sendMessage(
          msg.chat.id,
          "The room is disabled. " +
          "Use /admin room on to enable it."
        );
      }

      if (!startWaitingRound()) {
        return bot.sendMessage(
          msg.chat.id,
          "No players have joined yet."
        );
      }

      bot.sendMessage(
        msg.chat.id,
        "The shared round has started."
      );
    }
  );

  bot.onText(
    /\/pause(?:@\w+)?(?:\s|$)/,
    (msg) => {
      if (!requireAdmin(msg)) return;

      if (!pauseRound()) {
        return bot.sendMessage(
          msg.chat.id,
          "There is no active round to pause."
        );
      }

      bot.sendMessage(
        msg.chat.id,
        "The round is paused."
      );
    }
  );

  bot.onText(
    /\/call(?:@\w+)?(?:\s|$)/,
    (msg) => {
      if (!requireAdmin(msg)) return;

      if (room.status !== "playing") {
        return bot.sendMessage(
          msg.chat.id,
          "There is no active round."
        );
      }

      room.nextDrawAt = Date.now();

      const result = drawBall(
        room,
        Date.now(),
        ROUND_CONFIG,
        (remaining) =>
          remaining[randomInt(remaining.length)],
        roomPlayers()
      );

      if (result.type !== "draw") {
        if (result.type === "cancel") {
          refundPlayers(
            `Round cancelled: ${result.reason}`
          );
        }

        broadcast();

        return bot.sendMessage(
          msg.chat.id,
          "No number was called."
        );
      }

      broadcast();

      const number = result.number;
      const calledLetter =
        number <= 15
          ? "B"
          : number <= 30
            ? "I"
            : number <= 45
              ? "N"
              : number <= 60
                ? "G"
                : "O";

      bot.sendMessage(
        msg.chat.id,
        `Called ${calledLetter}-${number}.`
      );
    }
  );

  bot.onText(
    /\/auto(?:@\w+)?(?:\s|$)/,
    (msg) => {
      if (!requireAdmin(msg)) return;

      if (room.status !== "playing") {
        return bot.sendMessage(
          msg.chat.id,
          "Rounds start automatically " +
          "after the lobby closes."
        );
      }

      bot.sendMessage(
        msg.chat.id,
        "Automatic number calls are already on."
      );
    }
  );

  bot.onText(
    /\/stopauto(?:@\w+)?(?:\s|$)/,
    (msg) => {
      if (!requireAdmin(msg)) return;

      if (!pauseRound()) {
        return bot.sendMessage(
          msg.chat.id,
          "There is no active round to pause."
        );
      }

      bot.sendMessage(
        msg.chat.id,
        "Automatic calls paused. " +
        "Use /startgame to resume."
      );
    }
  );

  bot.onText(
    /\/reset(?:@\w+)?(?:\s|$)/,
    (msg) => {
      if (requireAdmin(msg)) {
        resetRoom();
        bot.sendMessage(
          msg.chat.id,
          "The shared room has been reset."
        );
      }
    }
  );

  bot.onText(
    /\/approve(?:@\w+)?\s+(\d+)/,
    (msg, match) => {
      if (!requireAdmin(msg)) return;

      try {
        const request = wallets.resolveRequest(
          match[1],
          true
        );

        bot.sendMessage(
          Number(request.userId),
          `Your ${request.kind} request ` +
          `#${request.id} was approved.`
        ).catch((error) =>
          console.error(
            "Request notification failed:",
            error.message
          )
        );

        bot.sendMessage(
          msg.chat.id,
          `Request #${request.id} approved.`
        );
      } catch (error) {
        bot.sendMessage(
          msg.chat.id,
          error.message
        );
      }
    }
  );

  bot.onText(
    /\/reject(?:@\w+)?\s+(\d+)/,
    (msg, match) => {
      if (!requireAdmin(msg)) return;

      try {
        const request = wallets.resolveRequest(
          match[1],
          false
        );

        bot.sendMessage(
          Number(request.userId),
          `Your ${request.kind} request ` +
          `#${request.id} was rejected.`
        ).catch((error) =>
          console.error(
            "Request notification failed:",
            error.message
          )
        );

        bot.sendMessage(
          msg.chat.id,
          `Request #${request.id} rejected.`
        );
      } catch (error) {
        bot.sendMessage(
          msg.chat.id,
          error.message
        );
      }
    }
  );

  bot.setMyCommands([
    { command: "play", description: "Play 🎮" },
    { command: "balance", description: "My balance" },
    { command: "deposit", description: "Deposit" },
    { command: "withdraw", description: "Withdraw" },
    { command: "history", description: "Transaction history" },
    { command: "myref", description: "My referral link & earnings" },
    { command: "support", description: "Contact support" },
    { command: "share", description: "Transfer balance" },
    { command: "admin", description: "Admin controls" },
    { command: "stopauto", description: "Pause automatic calls (admin)" },
    { command: "reset", description: "Reset the round (admin)" },
  ]).catch((error) =>
    console.error(
      "Could not register Telegram commands:",
      error.message
    )
  );
}

server.listen(PORT, "0.0.0.0", () => {
  console.log(
    `BestBingo server listening on port ${PORT}`
  );

  console.log(
    `Round runner active: lobby ${ROUND_CONFIG.lobbyMs}ms, ` +
    `first ball ${ROUND_CONFIG.firstBallMs}ms, ` +
    `balls every ${ROUND_CONFIG.ballMs}ms.`
  );

  setInterval(() => {
    try {
      runRoundTick();
    } catch (error) {
      console.error("Round runner error:", error);
    }
  }, 200);

  if (!BOT_TOKEN) {
    console.log(
      "BOT_TOKEN is not set; Telegram polling " +
      "and initData verification are disabled."
    );
  }

  if (!ADMIN_TELEGRAM_IDS.size) {
    console.log(
      "WARNING: ADMIN_IDS is empty."
    );
  }
});