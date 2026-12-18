// Saving in this browser, per signed-in student (a shared device keeps each
// student's work apart, and nothing is lost by signing out).
//
//   in progress  one entry per section: the seed and answers so far. A practice
//                session is fully determined by (seed, answers), so that's all it
//                takes to put the student back where they were.
//   finished     one record per finished attempt (diagnostic or section): seed,
//                every answer, timing, attempts, curriculum version.
//   outbox       finished records not yet accepted by the server. Sent in order;
//                kept until the server says it has them, and retried on the next
//                load after a dropped connection or a sleeping Chromebook.

import { isTemporary, loadLocal, saveLocal } from './local.js';

let prefix = 'mathpath.anon.';
const key = (name) => `${prefix}${name}.v1`;

export function setStudent(studentId) {
  prefix = `mathpath.${studentId}.`;
}

// Anything else a page wants to keep for this student (e.g. the diagnostic in progress).
export const loadMine = (name) => loadLocal(key(name));
export const saveMine = (name, value) => saveLocal(key(name), value);

// The path asks for the same history hundreds of times. Read it once per
// synchronous render, then release it so the next render sees new saves.
let snapshot;
export function withSectionSnapshot(render) {
  const previous = snapshot;
  const records = finishedRecords();
  const bySection = new Map();
  for (const record of records) {
    if (!bySection.has(record.section)) bySection.set(record.section, []);
    bySection.get(record.section).push(record);
  }
  snapshot = { records, bySection, progress: loadLocal(key('section-progress')) || {} };
  try {
    return render();
  } finally {
    snapshot = previous;
  }
}

export function loadProgress(sectionId) {
  const progress = snapshot?.progress ?? loadLocal(key('section-progress'));
  return progress?.[sectionId] || null;
}

export function saveProgress(sectionId, run) {
  const all = loadLocal(key('section-progress')) || {};
  all[sectionId] = run;
  saveLocal(key('section-progress'), all);
}

export function clearProgress(sectionId) {
  const all = loadLocal(key('section-progress')) || {};
  delete all[sectionId];
  saveLocal(key('section-progress'), all);
}

export function finishedRecords(sectionId) {
  if (snapshot) return sectionId ? snapshot.bySection.get(sectionId) || [] : snapshot.records;
  const all = loadLocal(key('section-records')) || [];
  return sectionId ? all.filter((r) => r.section === sectionId) : all;
}

// Keep a finished record and queue it for the server.
export function saveFinished(record) {
  if (record.type !== 'diagnostic') saveLocal(key('section-records'), [...finishedRecords(), record]);
  saveLocal(key('outbox'), [...outbox(), record]);
}

export function outbox() {
  return loadLocal(key('outbox')) || [];
}

export const temporaryOutbox = () => isTemporary(key('outbox'));
export const rejectedCount = () => loadLocal(key('rejected'))?.length || 0;

export function removeFromOutbox(saveId) {
  saveLocal(key('outbox'), outbox().filter((r) => r.saveId !== saveId));
}

// The server refused a record (e.g. the app changed under it). Keep it for the record, out of the queue.
export function setAside(record, reason) {
  saveLocal(key('rejected'), [...(loadLocal(key('rejected')) || []), { record, reason }]);
  removeFromOutbox(record.saveId);
}

// Re-read the head after each reply. Another section can finish during a save.
// The active student's storage may also have changed while the request ran.
export async function drainOutbox(send, isCurrent, onSaved) {
  while (isCurrent()) {
    const [record] = outbox();
    if (!record) return;
    const res = await send(record);
    if (!isCurrent()) return;
    if (res.ok) {
      removeFromOutbox(record.saveId);
      onSaved(res.summary);
    } else if (['network', 'busy', 'server', 'unknown-code'].includes(res.error)) {
      return res.error;
    } else {
      setAside(record, res.error);
    }
  }
}

export function clearAllSections() {
  for (const name of ['section-progress', 'section-records', 'outbox', 'rejected', 'diagnostic']) saveLocal(key(name), null);
}

export const outboxCount = () => outbox().length;
