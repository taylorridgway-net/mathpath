// "My skills" on the student's page: one status per built skill, best first, with platform
// mastery and the teacher's paper check kept apart.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mySkills } from '../../../engine/lessons/my-skills.js';
import { loadFractions } from '../../helpers/fractions-setup.js';

const { graph } = loadFractions();
const areas = [
  { id: 'whole', name: 'Whole numbers', skills: ['whole.add-sub', 'whole.mult-div', 'whole.factors-multiples'] },
  { id: 'frac', name: 'Fractions', skills: ['frac.equivalent', 'frac.add-sub', 'frac.multiply', 'frac.divide', 'frac.compare'] },
];
const result = {
  skills: { 'whole.add-sub': 'known', 'whole.mult-div': 'gap', 'frac.equivalent': 'known-inferred', 'frac.add-sub': 'gap', 'frac.multiply': 'known', 'frac.divide': 'not-tested' },
  nodes: { 'frac.compare.like': { status: 'shaky' } },
};

test('each skill gets one status; verified and slipping beat mastered; gaps are "to learn" until started', () => {
  const { areas: out, counts } = mySkills({
    areas, graph, result,
    mastered: ['frac.multiply', 'whole.add-sub'], verified: ['whole.add-sub'], slipping: ['frac.multiply'],
    started: (id) => id === 'frac.add-sub',
  });
  const st = Object.fromEntries(out.flatMap((a) => a.skills.map((s) => [s.id, s.status])));
  assert.equal(st['whole.add-sub'], 'verified', 'the teacher checked it on paper');
  assert.equal(st['frac.multiply'], 'slipping', 'mastered, then missed a memory check');
  assert.equal(st['whole.mult-div'], 'gap', 'a gap not started yet');
  assert.equal(st['frac.add-sub'], 'working', 'a gap the student has started');
  assert.equal(st['frac.equivalent'], 'showed', 'credited counts as showed');
  assert.equal(st['frac.compare'], 'review', 'close in the check: quick review');
  assert.equal(st['frac.divide'], 'not-checked');
  assert.equal(counts.verified + counts.slipping + counts.gap + counts.working + counts.showed + counts.review + counts['not-checked'], 8);
});

test('held-back skills say "not taught yet"; skills without a lesson are left out; no check yet = all not checked', () => {
  const held = mySkills({ areas, graph, result, held: ['frac.add-sub'] });
  assert.equal(held.areas[1].skills.find((s) => s.id === 'frac.add-sub').status, 'not-taught');
  const noLesson = mySkills({ areas, graph, result, hasLesson: (id) => id !== 'whole.mult-div' });
  assert.ok(!noLesson.areas[0].skills.some((s) => s.id === 'whole.mult-div'));
  const fresh = mySkills({ areas, graph, result: null });
  assert.ok(fresh.areas.every((a) => a.skills.every((s) => s.status === 'not-checked')));
  // Platform mastery alone is "mastered", never "verified".
  assert.equal(mySkills({ areas, graph, result, mastered: ['frac.add-sub'] }).areas[1].skills.find((s) => s.id === 'frac.add-sub').status, 'mastered');
});
