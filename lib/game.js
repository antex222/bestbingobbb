const MAX_CARDS_PER_PLAYER = 2;
const MAX_CARD_NUMBER = 600;
const BINGO_RANGES = [[1, 15], [16, 30], [31, 45], [46, 60], [61, 75]];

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
  if (!Number.isInteger(cardNo) || cardNo < 1 || cardNo > MAX_CARD_NUMBER) {
    throw new Error(`Card number must be between 1 and ${MAX_CARD_NUMBER}`);
  }

  const combinations = (n, k) => {
    let result = 1;
    for (let index = 1; index <= k; index += 1) {
      result = result * (n - index + 1) / index;
    }
    return result;
  };
  const firstColumn = Array.from({ length: 15 }, (_, index) => index + 1);
  let rank = cardNo - 1;
  const uniqueFirstColumn = [];
  let start = 0;

  for (let position = 0; position < 5; position += 1) {
    const remaining = 5 - position;
    for (let index = start; index <= firstColumn.length - remaining; index += 1) {
      const combinationsAfter = combinations(firstColumn.length - index - 1, remaining - 1);
      if (rank < combinationsAfter) {
        uniqueFirstColumn.push(firstColumn[index]);
        start = index + 1;
        break;
      }
      rank -= combinationsAfter;
    }
  }

  const card = Array(25);
  for (let column = 0; column < 5; column += 1) {
    const [min, max] = BINGO_RANGES[column];
    const values = column === 0
      ? uniqueFirstColumn
      : Array.from({ length: max - min + 1 }, (_, index) => min + index);
    const count = column === 2 ? 4 : 5;

    if (column !== 0) {
      let state = (cardNo * 2654435761 + column * 2246822519) >>> 0;
      for (const character of String(seed)) {
        state = Math.imul(state ^ character.charCodeAt(0), 16777619) >>> 0;
      }
      if (state === 0) state = 0x9e3779b9;

      const nextRandom = () => {
        state ^= state << 13;
        state ^= state >>> 17;
        state ^= state << 5;
        return (state >>> 0) / 0x100000000;
      };

      for (let index = values.length - 1; index > 0; index -= 1) {
        const swapIndex = Math.floor(nextRandom() * (index + 1));
        [values[index], values[swapIndex]] = [values[swapIndex], values[index]];
      }
    }

    const columnValues = column === 0
      ? values
      : values.slice(0, count).sort((a, b) => a - b);
    let valueIndex = 0;
    for (let row = 0; row < 5; row += 1) {
      if (column === 2 && row === 2) continue;
      card[row * 5 + column] = columnValues[valueIndex];
      valueIndex += 1;
    }
  }

  card[12] = "FREE";
  return card;
}

function getWinningCells(card, calledNumbers) {
  if (!Array.isArray(card) || card.length !== 25) return [];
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

  return [...new Set(
    lines
      .filter((line) => line.every((index) => marked[index]))
      .flat()
  )];
}

function hasBingo(card, calledNumbers) {
  return getWinningCells(card, calledNumbers).length > 0;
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

module.exports = {
  MAX_CARDS_PER_PLAYER,
  MAX_CARD_NUMBER,
  makeCard,
  makeCardForNumber,
  hasBingo,
  getWinningCells,
  cardPurchaseError,
};
