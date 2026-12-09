// The student's own skills overview ("My skills"), like the teacher's class overview but for
// one student and in student words. Pure logic; the student page draws it.
//
// For each built skill, one status, best first:
//   verified    your teacher checked it on paper
//   slipping    mastered, then missed a memory check (a refresher is on the path)
//   mastered    platform mastery ("Putting it together" passed)
//   working     a gap the student has started working on
//   gap         a gap from a check, not started
//   review      close in a check (a quick review is on the path)
//   showed      answered right in a check (or credited by something harder)
//   not-taught  the class hasn't been taught it yet (class course)
//   not-checked no check has asked about it yet
//
// input: { areas: [{ id, name, skills: [skillId] }], graph, result (diagnostic result or null),
//          mastered, verified, slipping, held: skill id lists, started: skillId -> bool,
//          hasLesson: skillId -> bool }

export const SKILL_STATUSES = ['verified', 'slipping', 'mastered', 'working', 'gap', 'review', 'showed', 'not-taught', 'not-checked'];

export function mySkills({ areas, graph, result, mastered = [], verified = [], slipping = [], held = [], started = () => false, hasLesson = () => true }) {
  const status = (id) => {
    if (verified.includes(id)) return 'verified';
    if (slipping.includes(id)) return 'slipping';
    if (mastered.includes(id)) return 'mastered';
    if (held.includes(id)) return 'not-taught';
    const node = (x) => result?.nodes?.[x]?.status;
    const parts = graph.subskillsOf(id);
    const whole = result?.skills?.[id] ?? node(id);
    if (whole === 'gap' || parts.some((p) => node(p) === 'gap')) return started(id) ? 'working' : 'gap';
    if (whole === 'shaky' || parts.some((p) => node(p) === 'shaky')) return 'review';
    if (['known', 'known-inferred'].includes(whole)) return 'showed';
    if (whole === 'partly-known' && parts.every((p) => ['known', 'known-inferred', 'not-tested', undefined].includes(node(p))) && parts.some((p) => ['known', 'known-inferred'].includes(node(p)))) return 'showed';
    return 'not-checked';
  };
  const list = areas.map((a) => ({
    id: a.id,
    name: a.name,
    skills: a.skills.filter((id) => graph.has(id) && hasLesson(id)).map((id) => ({ id, name: graph.get(id).name, status: status(id) })),
  })).filter((a) => a.skills.length);
  const counts = Object.fromEntries(SKILL_STATUSES.map((s) => [s, 0]));
  for (const a of list) for (const sk of a.skills) counts[sk.status] += 1;
  return { areas: list, counts };
}
