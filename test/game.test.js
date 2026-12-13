const assert = require("node:assert/strict");
const test = require("node:test");
const { makeCard, makeCardForNumber, hasBingo } = require("../lib/game");

test("makeCard creates 25 cells with a free center and valid column ranges", () => {
  const card = makeCard();
  assert.equal(card.length, 25);
  assert.equal(card[12], "FREE");
  for (let column = 0; column < 5; column += 1) {
    for (let row = 0; row < 5; row += 1) {
      const number = card[row * 5 + column];
      if (number === "FREE") continue;
      assert.ok(number >= column * 15 + 1 && number <= column * 15 + 15);
    }
  }
});

test("hasBingo detects a row", () => {
  const card = Array(25).fill(0);
  card.splice(0, 5, 1, 2, 3, 4, 5);
  card[12] = "FREE";
  assert.equal(hasBingo(card, [1, 2, 3, 4, 5]), true);
});

test("hasBingo detects the free-center diagonal", () => {
  const card = Array(25).fill(0);
  card.splice(0, 25, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, "FREE", 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0);
  assert.equal(hasBingo(card, [0]), false);
  card[0] = "FREE"; card[6] = "FREE"; card[18] = "FREE"; card[24] = "FREE";
  assert.equal(hasBingo(card, []), true);
});

test("hasBingo rejects an incomplete card", () => {
  const card = Array(25).fill(0);
  card[12] = "FREE";
  assert.equal(hasBingo(card, [1, 2, 3]), false);
});

test("hasBingo detects four-corner patterns", () => {
  const card = Array.from({ length: 25 }, (_, index) => index + 10);
  card[12] = "FREE";
  card[0] = 1; card[4] = 2; card[20] = 3; card[24] = 4;
  assert.equal(hasBingo(card, [1, 2, 3]), false);
  assert.equal(hasBingo(card, [1, 2, 3, 4]), true);
});

test("makeCardForNumber creates a reproducible 25-cell card", () => {
  const first = makeCardForNumber(42);
  const again = makeCardForNumber(42);
  assert.deepEqual(first, again);
  assert.equal(first.length, 25);
  assert.equal(first[12], "FREE");
});
