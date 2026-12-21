'use strict';

/**
 * Pure 75-ball bingo logic. No I/O, no timers — everything here is
 * deterministic given an RNG, which makes it easy to unit test.
 *
 * Card layout: card[row][col], 5x5. Columns are B I N G O:
 *   B: 1-15, I: 16-30, N: 31-45, G: 46-60, O: 61-75.
 * The centre cell card[2][2] is the FREE space, represented by 0.
 */

const LETTERS = ['B', 'I', 'N', 'G', 'O'];
const FREE = 0;

function shuffle(arr, rng = Math.random) {
  const a = arr.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

function generateCard(rng = Math.random) {
  const columns = [];
  for (let col = 0; col < 5; col++) {
    const pool = [];
    for (let n = col * 15 + 1; n <= col * 15 + 15; n++) pool.push(n);
    columns.push(shuffle(pool, rng).slice(0, 5));
  }
  const card = [];
  for (let row = 0; row < 5; row++) {
    card.push(columns.map((c) => c[row]));
  }
  card[2][2] = FREE;
  return card;
}

function isValidCard(card) {
  if (!Array.isArray(card) || card.length !== 5) return false;
  const seen = new Set();
  for (let row = 0; row < 5; row++) {
    if (!Array.isArray(card[row]) || card[row].length !== 5) return false;
    for (let col = 0; col < 5; col++) {
      const v = card[row][col];
      if (row === 2 && col === 2) {
        if (v !== FREE) return false;
        continue;
      }
      if (!Number.isInteger(v)) return false;
      if (v < col * 15 + 1 || v > col * 15 + 15) return false;
      if (seen.has(v)) return false;
      seen.add(v);
    }
  }
  return seen.size === 24;
}

/** All 12 winning lines, each a list of [row, col] cells. */
function winningLines() {
  const lines = [];
  for (let r = 0; r < 5; r++) lines.push([0, 1, 2, 3, 4].map((c) => [r, c]));
  for (let c = 0; c < 5; c++) lines.push([0, 1, 2, 3, 4].map((r) => [r, c]));
  lines.push([0, 1, 2, 3, 4].map((i) => [i, i]));
  lines.push([0, 1, 2, 3, 4].map((i) => [i, 4 - i]));
  return lines;
}

const LINES = winningLines();

/**
 * A line counts when every cell is either FREE, or both called by the
 * server and marked by the player. `called` and `marked` are Sets of numbers.
 * Returns the winning line (array of [row,col]) or null.
 */
function findWinningLine(card, called, marked) {
  for (const line of LINES) {
    const complete = line.every(([r, c]) => {
      const v = card[r][c];
      return v === FREE || (called.has(v) && marked.has(v));
    });
    if (complete) return line;
  }
  return null;
}

/**
 * How close a card is to bingo: the smallest number of still-needed
 * (called-and-marked) cells across all lines. 0 means bingo.
 */
function numbersToBingo(card, called, marked) {
  let best = Infinity;
  for (const line of LINES) {
    let missing = 0;
    for (const [r, c] of line) {
      const v = card[r][c];
      if (v !== FREE && !(called.has(v) && marked.has(v))) missing++;
    }
    if (missing < best) best = missing;
  }
  return best;
}

function letterFor(n) {
  return LETTERS[Math.floor((n - 1) / 15)];
}

function callLabel(n) {
  return `${letterFor(n)}-${n}`;
}

/** A fresh shuffled draw order of 1..75. */
function drawOrder(rng = Math.random) {
  return shuffle(
    Array.from({ length: 75 }, (_, i) => i + 1),
    rng
  );
}

module.exports = {
  LETTERS,
  FREE,
  shuffle,
  generateCard,
  isValidCard,
  winningLines,
  findWinningLine,
  numbersToBingo,
  letterFor,
  callLabel,
  drawOrder,
};
