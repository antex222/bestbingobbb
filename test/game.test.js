const assert = require("node:assert/strict");
const test = require("node:test");
const { MAX_CARD_NUMBER, makeCard, makeCardForNumber, hasBingo, getWinningCells, cardPurchaseError } = require("../lib/game");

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
  assert.deepEqual(getWinningCells(card, [1, 2, 3, 4, 5]), [0, 1, 2, 3, 4]);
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

test("card numbers 1 through 600 produce unique standard 75-ball layouts", () => {
  const layouts = new Set();
  const ranges = [[1, 15], [16, 30], [31, 45], [46, 60], [61, 75]];

  for (let cardNo = 1; cardNo <= MAX_CARD_NUMBER; cardNo += 1) {
    const card = makeCardForNumber(cardNo);
    assert.equal(card.length, 25);
    assert.equal(card[12], "FREE");
    layouts.add(JSON.stringify(card));

    for (let column = 0; column < 5; column += 1) {
      const values = [];
      for (let row = 0; row < 5; row += 1) {
        const value = card[row * 5 + column];
        if (value !== "FREE") values.push(value);
      }

      assert.equal(values.length, column === 2 ? 4 : 5);
      assert.equal(new Set(values).size, values.length);
      assert.ok(values.every((value) =>
        value >= ranges[column][0] && value <= ranges[column][1]
      ));
      assert.deepEqual(values, [...values].sort((a, b) => a - b));
    }
  }

  assert.equal(layouts.size, MAX_CARD_NUMBER);
  assert.throws(() => makeCardForNumber(601), /between 1 and 600/);
});

test("a player can buy a second distinct card but no third card", () => {
  const owned = [{ cardNo: 12 }];
  assert.equal(cardPurchaseError(18, owned, new Set([12]), 100), null);
  assert.match(cardPurchaseError(19, [...owned, { cardNo: 18 }], new Set([12, 18]), 100), /up to 2 cards/);
});

test("card purchase rejects an unavailable or out-of-range card", () => {
  assert.match(cardPurchaseError(12, [], new Set([12]), 100), /just taken/);
  assert.match(cardPurchaseError(101, [], new Set(), 100), /between 1 and 100/);
  assert.equal(cardPurchaseError(600, [], new Set(), MAX_CARD_NUMBER), null);
  assert.match(cardPurchaseError(601, [], new Set(), MAX_CARD_NUMBER), /between 1 and 600/);
});