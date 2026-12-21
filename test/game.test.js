'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const game = require('../lib/game');

test('generated cards are always valid 75-ball cards', () => {
  for (let i = 0; i < 500; i++) {
    const card = game.generateCard();
    assert.equal(game.isValidCard(card), true);
    assert.equal(card[2][2], game.FREE);
  }
});

test('card columns stay in their B/I/N/G/O ranges with no duplicates', () => {
  const card = game.generateCard();
  const seen = new Set();
  for (let col = 0; col < 5; col++) {
    for (let row = 0; row < 5; row++) {
      const v = card[row][col];
      if (v === game.FREE) continue;
      assert.ok(v >= col * 15 + 1 && v <= col * 15 + 15, `${v} in column ${col}`);
      assert.equal(seen.has(v), false);
      seen.add(v);
    }
  }
  assert.equal(seen.size, 24);
});

test('isValidCard rejects broken cards', () => {
  const card = game.generateCard();
  card[0][0] = 75; // wrong column range
  assert.equal(game.isValidCard(card), false);
  assert.equal(game.isValidCard(null), false);
  assert.equal(game.isValidCard([[1, 2]]), false);
});

function cardWithRow(rowNumbers) {
  // Build a valid card, then force row 0 to known in-range numbers.
  const card = game.generateCard();
  card[0] = rowNumbers;
  return card;
}

test('row win needs every number called AND marked', () => {
  const card = cardWithRow([1, 16, 31, 46, 61]);
  const called = new Set([1, 16, 31, 46, 61]);
  assert.ok(game.findWinningLine(card, called, new Set(called)));
  // Called but not marked (manual player missed one): no bingo.
  assert.equal(game.findWinningLine(card, called, new Set([1, 16, 31, 46])), null);
  // Marked but not called: no bingo.
  assert.equal(
    game.findWinningLine(card, new Set([1, 16, 31, 46]), new Set(called)),
    null
  );
});

test('diagonal win through the FREE centre needs only 4 numbers', () => {
  const card = game.generateCard();
  const diag = [card[0][0], card[1][1], card[3][3], card[4][4]];
  const set = new Set(diag);
  const line = game.findWinningLine(card, set, set);
  assert.ok(line);
  assert.equal(game.numbersToBingo(card, set, set), 0);
});

test('numbersToBingo counts the closest line', () => {
  const card = cardWithRow([1, 16, 31, 46, 61]);
  const marked = new Set([1, 16, 31]);
  assert.equal(game.numbersToBingo(card, marked, marked), 2);
  assert.equal(game.numbersToBingo(card, new Set(), new Set()), 4); // diagonal via FREE
});

test('draw order is a permutation of 1..75', () => {
  const draw = game.drawOrder();
  assert.equal(draw.length, 75);
  assert.deepEqual([...draw].sort((a, b) => a - b), Array.from({ length: 75 }, (_, i) => i + 1));
});

test('call labels use the right letter', () => {
  assert.equal(game.callLabel(1), 'B-1');
  assert.equal(game.callLabel(30), 'I-30');
  assert.equal(game.callLabel(45), 'N-45');
  assert.equal(game.callLabel(60), 'G-60');
  assert.equal(game.callLabel(75), 'O-75');
});

test('boards 1-600 are fixed, valid and deterministic', () => {
  assert.equal(game.BOARD_COUNT, 600);
  for (const n of [1, 2, 7, 42, 123, 300, 599, 600]) {
    const card = game.boardCard(n);
    assert.equal(game.isValidCard(card), true, `board ${n} valid`);
    assert.deepEqual(game.boardCard(n), card, `board ${n} same every time`);
  }
  // Every board in the full set is a valid card.
  for (let n = 1; n <= 600; n++) assert.equal(game.isValidCard(game.boardCard(n)), true);
});

test('different board numbers give different cards', () => {
  const seen = new Set();
  for (let n = 1; n <= 600; n++) seen.add(JSON.stringify(game.boardCard(n)));
  assert.equal(seen.size, 600);
  assert.notDeepEqual(game.boardCard(1), game.boardCard(2));
});

test('invalid board numbers are rejected', () => {
  for (const bad of [0, 601, -1, 1.5, '12', NaN, null]) {
    assert.equal(game.isValidBoardNumber(bad), false);
    assert.throws(() => game.boardCard(bad), RangeError);
  }
});
