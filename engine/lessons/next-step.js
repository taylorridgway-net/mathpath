// The one thing a student should do next, for the "Start here" card at the top of their
// path (pilot walkthrough: after the fractions check the top of the page offered another
// check while 13 activities waited below). Pure logic; the student page draws it.
//
// path: buildPath() output. progress(sectionId): 'done' | 'in-progress' | 'tried' | 'redo' |
// 'not-started' (from the student's records). graph: for the names of gaps.
// Returns null when nothing on the path is left to do (checks then lead the page).
// Never changes the path itself: the first unfinished step, in the path's own order.

export function nextStep(path, { progress, graph }) {
  const item = path.find((i) => i.kind === 'section' && !i.waiting && progress(i.section) !== 'done');
  if (!item) return null;
  const state = progress(item.section);
  const action = state === 'in-progress' ? 'Continue' : 'Start here';
  return { item, action, reason: reasonFor(item, state, graph) };
}

function reasonFor(item, state, graph) {
  if (state === 'in-progress') return 'You started this. Pick up where you left off.';
  if (state === 'redo') return 'Your teacher asked you to redo this one.';
  if (item.assigned) return 'Your teacher put this first on your path.';
  if (item.review && state === 'not-started') return 'You were close on this in your check. A quick review: 3 right in a row and it’s done.';
  if (state === 'tried') return 'You tried this before. One more go.';
  const node = graph.has(item.gap) ? graph.get(item.gap) : null;
  if (node?.kind === 'skill') return `This puts the steps of ${item.lessonTitle.toLowerCase()} together, to show you can do the whole thing.`;
  return `Your check showed this step needs work: ${node ? lower(node.name) : item.title.toLowerCase()}.`;
}

const lower = (s) => s.charAt(0).toLowerCase() + s.slice(1);
