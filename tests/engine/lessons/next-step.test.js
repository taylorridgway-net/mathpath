// "Start here": the first unfinished step on the path, with a reason tied to the gap.
// Pilot finding: after the fractions check the top of the page offered another check
// while the student's 13 activities waited below.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { buildPath } from '../../../engine/lessons/path.js';
import { nextStep } from '../../../engine/lessons/next-step.js';
import { loadFractions } from '../../helpers/fractions-setup.js';

const lesson = JSON.parse(readFileSync(new URL('../../../curriculum/lessons/frac.add-sub.json', import.meta.url), 'utf8'));
const { graph } = loadFractions();
const result = (statuses, rootGaps) => ({ nodes: Object.fromEntries(Object.entries(statuses).map(([id, status]) => [id, { status }])), rootGaps });
const gaps = result({ 'frac.add-sub.common-denom': 'gap', 'frac.add-sub.simplify-result': 'gap', 'frac.add-sub.combine': 'known' },
  ['frac.add-sub.common-denom', 'frac.add-sub.simplify-result']);
const path = buildPath({ result: gaps, lessons: [lesson], graph });
const sections = path.filter((i) => i.kind === 'section');
const progressFrom = (map) => (id) => map[id] || 'not-started';

test('the first unfinished step, in the path\'s own order, with the gap as the reason', () => {
  const step = nextStep(path, { progress: progressFrom({}), graph });
  assert.equal(step.item.section, sections[0].section);
  assert.equal(step.action, 'Start here');
  assert.match(step.reason, /Your check showed this step needs work: /);
  assert.match(step.reason, new RegExp(graph.get(sections[0].gap).name.slice(1, 10)));
  // Done steps are skipped; nothing about the path changes.
  const after = nextStep(path, { progress: progressFrom({ [sections[0].section]: 'done' }), graph });
  assert.equal(after.item.section, sections[1].section);
  assert.deepEqual(buildPath({ result: gaps, lessons: [lesson], graph }), path);
});

test('continue / tried / redo / teacher-assigned / quick review / putting it together get their own reasons', () => {
  const first = sections[0].section;
  assert.equal(nextStep(path, { progress: progressFrom({ [first]: 'in-progress' }), graph }).action, 'Continue');
  assert.match(nextStep(path, { progress: progressFrom({ [first]: 'redo' }), graph }).reason, /teacher asked you to redo/);
  assert.match(nextStep(path, { progress: progressFrom({ [first]: 'tried' }), graph }).reason, /tried this before/);
  const assigned = buildPath({ result: gaps, lessons: [lesson], graph, assigned: [{ lesson: lesson.skill, section: sections[1].section }] });
  assert.match(nextStep(assigned, { progress: progressFrom({}), graph }).reason, /teacher put this first/);
  const shaky = buildPath({ result: result({ 'frac.add-sub.combine': 'shaky' }, []), lessons: [lesson], graph });
  assert.match(nextStep(shaky, { progress: progressFrom({}), graph }).reason, /quick review/i);
  const allDone = Object.fromEntries(sections.slice(0, -1).map((s) => [s.section, 'done']));
  assert.match(nextStep(path, { progress: progressFrom(allDone), graph }).reason, /puts the steps of/);
});

test('nothing left to do, or only waiting steps: no "Start here" (the checks lead the page)', () => {
  assert.equal(nextStep(path, { progress: () => 'done', graph }), null);
  assert.equal(nextStep([], { progress: () => 'not-started', graph }), null);
  assert.equal(nextStep(sections.map((s) => ({ ...s, waiting: true })), { progress: () => 'not-started', graph }), null);
});
