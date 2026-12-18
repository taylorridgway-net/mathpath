import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  setStudent, saveFinished, outbox, drainOutbox, temporaryOutbox, rejectedCount,
} from '../../web/storage/sections.js';

function start(t, student) {
  const data = new Map();
  globalThis.window = { localStorage: {
    getItem: (key) => data.get(key),
    setItem: (key, value) => data.set(key, value),
  } };
  t.after(() => { delete globalThis.window; });
  setStudent(student);
}

test('a second finish during a slow save uploads immediately afterward, once', async (t) => {
  start(t, 'slow');
  let finishFirst;
  const first = new Promise((resolve) => { finishFirst = resolve; });
  const sent = [];
  const saved = [];
  saveFinished({ saveId: 'first' });
  const pending = drainOutbox(({ saveId }) => {
    sent.push(saveId);
    return saveId === 'first' ? first : { ok: true, summary: 2 };
  }, () => true, (summary) => saved.push(summary));
  saveFinished({ saveId: 'second' });
  finishFirst({ ok: true, summary: 1 });
  await pending;
  assert.deepEqual(sent, ['first', 'second']);
  assert.deepEqual(saved, [1, 2]);
  assert.deepEqual(outbox(), []);
});

test('a late reply cannot change a new student’s summary or remove their work', async (t) => {
  start(t, 'original');
  let current = true;
  saveFinished({ saveId: 'shared' });
  const pending = drainOutbox(() => ({ ok: true }), () => current, assert.fail);
  current = false;
  setStudent('new');
  saveFinished({ saveId: 'shared' });
  await pending;
  assert.equal(outbox().length, 1);
  setStudent('original');
  assert.equal(outbox().length, 1);
});

test('blocked storage retains submissions in the tab through retries and reports rejections', async (t) => {
  start(t, 'restricted');
  window.localStorage.setItem = () => { throw Error('quota'); };
  saveFinished({ saveId: 'retry' });
  assert.equal(temporaryOutbox(), true);
  assert.equal(await drainOutbox(() => ({ error: 'busy' }), () => true, assert.fail), 'busy');
  assert.equal(outbox().length, 1);
  await drainOutbox(() => ({ error: 'wrong-attempt' }), () => true, assert.fail);
  assert.equal(rejectedCount(), 1);
  assert.deepEqual(outbox(), []);
});
