const test = require("node:test");
const assert = require("node:assert/strict");
const { advanceRound, calculatePrizePool, createRound, settleRound } = require("../lib/round-engine");

const config = { lobbyMs: 1000, firstBallMs: 100, ballMs: 500, staleMs: 2000, resultMs: 300 };

test("prize pool is 80 percent of all stakes", () => {
  assert.equal(calculatePrizePool(1000), 800);
  assert.equal(calculatePrizePool(3000), 2400);
  assert.equal(calculatePrizePool(1001), 800);
});

function player(id, card) {
  return { id, name: id, card };
}

test("round runner opens play after the lobby deadline and draws on schedule", () => {
  const round = createRound(1, 0, config);
  const card = [1, 16, 31, 46, 61, 2, 17, 32, 47, 62, 3, 18, "FREE", 48, 63, 4, 19, 34, 49, 64, 5, 20, 35, 50, 65];
  const players = [player("one", card)];
  assert.equal(advanceRound(round, players, 999, config, () => 1).type, "idle");
  assert.equal(advanceRound(round, players, 1000, config, () => 1).type, "started");
  assert.equal(round.status, "playing");
  assert.equal(advanceRound(round, players, 1099, config, () => 1).type, "idle");
  assert.deepEqual(advanceRound(round, players, 1100, config, () => 1), {
    type: "draw", number: 1, winnerPending: false,
  });
  assert.deepEqual(round.calledNumbers, [1]);
});

test("round runner splits the prize between simultaneous winners", () => {
  const round = createRound(1, 0, config);
  round.status = "playing";
  round.prizePool = 999;
  round.calledNumbers = [1, 16, 31, 46, 61];
  const card = [1, 16, 31, 46, 61, 2, 17, 32, 47, 62, 3, 18, "FREE", 48, 63, 4, 19, 34, 49, 64, 5, 20, 35, 50, 65];
  const result = settleRound(round, [player("one", card), player("two", card)], 500);
  assert.equal(result.type, "settle");
  assert.equal(result.each, 499);
  assert.deepEqual(round.winner.map(({ name }) => name), ["one", "two"]);
  assert.deepEqual(round.winner.map(({ prize }) => prize), [499, 499]);
  assert.equal(round.status, "finished");
});

test("round runner cancels an empty lobby at its deadline", () => {
  const round = createRound(1, 0, config);
  assert.equal(advanceRound(round, [], 1000, config, () => 1).type, "cancel");
  assert.equal(round.status, "cancelled");
});

test("round runner cancels a round when the engine is too far behind", () => {
  const round = createRound(1, 0, config);
  round.status = "playing";
  round.nextDrawAt = 100;
  const result = advanceRound(round, [player("one", [])], 2201, config, () => 1);
  assert.deepEqual(result, { type: "cancel", reason: "engine was offline" });
  assert.equal(round.status, "cancelled");
});

test("round runner enforces configured minimum players", () => {
  const round = createRound(1, 0, config);
  const result = advanceRound(round, [player("one", [])], 1000, { ...config, minPlayers: 2 }, () => 1);
  assert.equal(result.type, "cancel");
  assert.match(result.reason, /minimum player count/);
});

test("two cards owned by one person still count as one player", () => {
  const round = createRound(1, 0, config);
  const result = advanceRound(
    round,
    [
      { ...player("one:1", []), ownerId: "one" },
      { ...player("one:2", []), ownerId: "one" },
      { ...player("one:3", []), ownerId: "one" },
    ],
    1000,
    { ...config, minPlayers: 2 },
    () => 1
  );
  assert.equal(result.type, "cancel");
  assert.match(result.reason, /minimum player count/);
});

test("multiple cards from one person are settled as separate winning tickets", () => {
  const round = createRound(1, 0, config);
  round.status = "playing";
  round.prizePool = 900;
  round.calledNumbers = [1, 16, 31, 46, 61];
  const card = [1, 16, 31, 46, 61, 2, 17, 32, 47, 62, 3, 18, "FREE", 48, 63, 4, 19, 34, 49, 64, 5, 20, 35, 50, 65];
  const otherCard = Array(25).fill(0);
  otherCard[12] = "FREE";
  const result = settleRound(round, [
    { id: "one:1", ownerId: "one", cardNo: 1, name: "one", card },
    { id: "one:2", ownerId: "one", cardNo: 2, name: "one", card: otherCard },
  ], 500);
  assert.equal(result.type, "settle");
  assert.equal(result.each, 900);
  assert.deepEqual(round.winner.map(({ ownerId, cardNo }) => ({ ownerId, cardNo })), [{ ownerId: "one", cardNo: 1 }]);
});