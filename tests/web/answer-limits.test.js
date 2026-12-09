// Answer boxes are big enough for every answer the app asks for, and a full box refuses a
// key out loud (state.full) instead of dropping it silently. Found in a pilot walkthrough:
// "Round 72,521 to the nearest thousand" typed as 7-3-0-0-0 showed 7300 (the old limit was 4).
// The on-screen keypad and a physical keyboard both go through applyKey, tested here.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createAnswerState, applyKey, toRawAnswer, MAX_DIGITS, MAX_DECIMAL } from '../../web/components/answer-editor.js';
import { MAX_DIGITS as FACTOR_MAX } from '../../web/components/factor-pad.js';
import { generateProblem, generators, DIFFICULTIES } from '../../engine/generators/index.js';
import { checkAnswer } from '../../engine/grading/check-answer.js';
import { toText } from '../../engine/problem/text.js';

const type = (keys, options) => keys.reduce(applyKey, createAnswerState(options));
const digits = (n) => String(n).split('');
const len = (v) => String(Math.abs(v)).length;

test('every generated answer fits its box (all generators, all levels)', () => {
  for (const id of Object.keys(generators)) for (const d of DIFFICULTIES) for (let i = 0; i < 400; i++) {
    const p = generateProblem(id, `lim-${i}`, d);
    const a = p.answer;
    const where = `${id} L${d}: ${toText(p.expression)}`;
    const fits = (v, max = MAX_DIGITS) => assert.ok(len(v) <= max, `${where}: ${v} has ${len(v)} digits, box takes ${max}`);
    if (a.type === 'integer') fits(a.value);
    if (a.type === 'fraction' || a.type === 'inequality') { fits(a.value.n); fits(a.value.d); }
    if (a.type === 'decimal') assert.ok(a.value.replace('-', '').length <= MAX_DECIMAL, `${where}: ${a.value}`);
    if (a.type === 'quotient-remainder') { fits(a.quotient); fits(a.remainder); }
    if (a.type === 'common-multiple') fits(a.least);
    if (a.type === 'set' || a.type === 'multiset') a.values.forEach((v) => fits(v));
    if (a.type === 'linear') { fits(a.coef); fits(a.constant); }
    if (a.type === 'factored') a.boxes.forEach((v) => fits(v, FACTOR_MAX));
    if (a.type === 'point') { fits(a.x, FACTOR_MAX); fits(a.y, FACTOR_MAX); }
  }
});

// A real rounding problem with this answer (searching the generator's own seeds).
function roundingProblem(value) {
  for (let i = 0; i < 5000; i++) for (const d of DIFFICULTIES) {
    const p = generateProblem('whole.place-value.round', `r-${i}`, d);
    if (p.answer.value === value) return p;
  }
  throw new Error(`no rounding problem with answer ${value}`);
}

for (const value of [73000, 100000]) {
  test(`${value}: every digit typed is shown, sent and graded right`, () => {
    const state = type(digits(value));
    assert.equal(state.whole, String(value), 'shown in the box');
    assert.equal(state.full, false);
    assert.deepEqual(toRawAnswer(state), { whole: value }, 'sent to the grader');
    const p = roundingProblem(value);
    assert.equal(p.answer.value, value, toText(p.expression));
    assert.equal(checkAnswer(p, toRawAnswer(state)).status, 'correct', toText(p.expression));
    // The old 4-digit box: what the walkthrough saw (7300) is wrong, as it should be.
    assert.notEqual(checkAnswer(p, { whole: Number(String(value).slice(0, 4)) }).status, 'correct');
  });
}

test('a full box says so and keeps what was typed; any other key clears the message', () => {
  let s = type(Array(MAX_DIGITS).fill('9'));
  assert.equal(s.whole.length, MAX_DIGITS);
  s = applyKey(s, '5');
  assert.equal(s.full, true, 'refused out loud');
  assert.equal(s.whole, '9'.repeat(MAX_DIGITS), 'nothing changed');
  s = applyKey(s, 'backspace');
  assert.equal(s.full, false);
  s = applyKey(s, '5');
  assert.equal(s.whole, `${'9'.repeat(MAX_DIGITS - 1)}5`, 'after deleting one, a new digit goes in');
  // Decimals: the point is refused out loud too when there is no room for a digit after it.
  let d = type(Array(MAX_DECIMAL - 1).fill('1'), { kind: 'decimal' });
  d = applyKey(d, 'point');
  assert.equal(d.full, true);
  assert.ok(!d.whole.includes('.'));
  // Fractions: each box has the same limit.
  let f = type(['1', 'fraction', ...Array(MAX_DIGITS + 1).fill('2')], { allowFractions: true });
  assert.equal(f.den.length, MAX_DIGITS);
  assert.equal(f.full, true);
});
