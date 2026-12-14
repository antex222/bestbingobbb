const { hasBingo } = require("./game");
const PRIZE_POOL_PERCENT = 80;

function calculatePrizePool(totalStakes) {
  return Math.floor(totalStakes * PRIZE_POOL_PERCENT / 100);
}

function createRound(id, now, { lobbyMs, stake }) {
  return {
    id,
    status: "waiting",
    calledNumbers: [],
    autoCall: true,
    winner: null,
    totalStakes: 0,
    prizePool: 0,
    stake,
    lobbyEndsAt: now + lobbyMs,
    startedAt: null,
    nextDrawAt: null,
    endedAt: null,
    claimAt: null,
    pausedRemainingMs: null,
    resolved: false,
  };
}

function countPlayers(players) {
  return new Set(players.map((player) => player.ownerId ?? player.id)).size;
}

function startRound(round, playerCount, now, { firstBallMs, minPlayers = 1 }) {
  if (round.status !== "waiting") return false;
  if (playerCount < minPlayers) {
    round.status = "cancelled";
    round.endedAt = now;
    return false;
  }
  round.status = "playing";
  round.startedAt = now;
  round.nextDrawAt = now + firstBallMs;
  return true;
}

function drawBall(round, now, { ballMs, staleMs }, chooseNumber, players) {
  if (round.status !== "playing") return { type: "ignored" };
  if (now - round.nextDrawAt > staleMs) {
    round.status = "cancelled";
    round.endedAt = now;
    return { type: "cancel", reason: "engine was offline" };
  }

  const remaining = [];
  for (let number = 1; number <= 75; number += 1) {
    if (!round.calledNumbers.includes(number)) remaining.push(number);
  }
  if (!remaining.length) {
    round.status = "cancelled";
    round.endedAt = now;
    return { type: "cancel", reason: "all balls were exhausted" };
  }

  const number = chooseNumber(remaining);
  round.calledNumbers.push(number);
  const winners = players.filter((player) => hasBingo(player.card, round.calledNumbers));
  if (winners.length) round.claimAt = now;

  const previousNext = round.nextDrawAt;
  round.nextDrawAt = winners.length
    ? now + 60000
    : now - previousNext > ballMs
      ? now + ballMs
      : Math.max(previousNext + ballMs, now + 500);

  return { type: "draw", number, winnerPending: winners.length > 0 };
}

function settleRound(round, players, now) {
  const winners = players.filter((player) => hasBingo(player.card, round.calledNumbers));
  if (!winners.length) {
    round.claimAt = null;
    return { type: "continue" };
  }
  const each = Math.floor(round.prizePool / winners.length);
  round.status = "finished";
  round.endedAt = now;
  round.resolved = true;
  round.winner = winners.map((player) => ({
    id: player.id,
    ownerId: player.ownerId ?? player.id,
    cardNo: player.cardNo,
    name: player.name,
    prize: each,
  }));
  return { type: "settle", winners, each };
}

function advanceRound(round, players, now, config, chooseNumber) {
  if (round.status === "waiting" && now >= round.lobbyEndsAt) {
    const started = startRound(round, countPlayers(players), now, config);
    if (started) return { type: "started" };
    return {
      type: "cancel",
      reason: countPlayers(players) ? "minimum player count was not reached" : "no players joined",
    };
  }
  if (round.status === "playing") {
    if (round.claimAt !== null) return settleRound(round, players, now);
    if (now < round.nextDrawAt) return { type: "idle" };
    return drawBall(round, now, config, chooseNumber, players);
  }
  if (["finished", "cancelled"].includes(round.status) && now >= round.endedAt + config.resultMs) {
    return { type: "open_lobby" };
  }
  return { type: "idle" };
}

module.exports = {
  PRIZE_POOL_PERCENT,
  calculatePrizePool,
  createRound,
  startRound,
  drawBall,
  settleRound,
  advanceRound,
};