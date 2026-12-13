const MAX_CARDS_PER_PLAYER = 2;

function makeCard() {
  const card = [];
  const ranges = [[1, 15], [16, 30], [31, 45], [46, 60], [61, 75]];

  for (let row = 0; row < 5; row += 1) {
    for (let column = 0; column < 5; column += 1) {
      if (row === 2 && column === 2) {
        card.push("FREE");
        continue;
      }

      const [min, max] = ranges[column];
      let number;
      do {
        number = Math.floor(Math.random() * (max - min + 1)) + min;
      } while (card.includes(number));
      card.push(number);
    }
  }
  return card;
}

function makeCardForNumber(cardNo, seed = "bestbingo") {
  if (!Number.isInteger(cardNo) || cardNo < 1) throw new Error("Invalid card number");
  const ranges = [[1, 15], [16, 30], [31, 45], [46, 60], [61, 75]];
  const card = [];
  for (let row = 0; row < 5; row += 1) {
    for (let column = 0; column < 5; column += 1) {
      if (row === 2 && column === 2) {
        card.push("FREE");
        continue;
      }
      const [min, max] = ranges[column];
      const step = ((cardNo * 1000003) + (column * 9176) + (row * 31337) + seed.length) >>> 0;
      const picked = new Set();
      for (let attempt = 0; attempt < 5; attempt += 1) {
        const candidate = min + ((step + attempt * (column + 3) * 7919 + cardNo * 97) % (max - min + 1));
        picked.add(candidate);
      }
      let value = [...picked][row % picked.size];
      while (card.some((existing) => existing === value)) {
        value = min + ((value - min + 1) % (max - min + 1));
      }
      card.push(value);
    }
  }
  return card;
}

function hasBingo(card, calledNumbers) {
  if (!Array.isArray(card) || card.length !== 25) return false;
  const called = new Set(calledNumbers);
  const marked = card.map((number) => number === "FREE" || called.has(number));
  const lines = [];

  for (let row = 0; row < 5; row += 1) {
    lines.push(Array.from({ length: 5 }, (_, column) => row * 5 + column));
  }
  for (let column = 0; column < 5; column += 1) {
    lines.push(Array.from({ length: 5 }, (_, row) => row * 5 + column));
  }
  lines.push([0, 6, 12, 18, 24], [4, 8, 12, 16, 20], [0, 4, 20, 24]);

  return lines.some((line) => line.every((index) => marked[index]));
}

function cardPurchaseError(cardNo, ownedCards, takenNumbers, cardPool) {
  if (ownedCards.length >= MAX_CARDS_PER_PLAYER) return "You can buy up to 2 cards in each round.";
  const number = Number(cardNo);
  if (!Number.isInteger(number) || number < 1 || number > cardPool) {
    return `Pick a card between 1 and ${cardPool}.`;
  }
  if (takenNumbers.has(number)) return "That card was just taken. Pick another.";
  return null;
}

module.exports = { MAX_CARDS_PER_PLAYER, makeCard, makeCardForNumber, hasBingo, cardPurchaseError };
