// The short version of a finished section that the dashboard needs (so it never
// has to load every answer). Worked out once, when the section is saved.
//
// result: a practice session's result(). times: milliseconds per answer.

// Right on the first try, counted two ways (pilot finding: 6/8, then 3/4 after the
// "simplify" hint, was shown as right on the first try). For mastery an answer simplified on
// the retry still counts as first-try right (the platform rule); for summaries it doesn't:
//   firstTry   right on the first try, already in simplest form
//   simplified right value on the first try, simplified on the retry
export function firstTryCounts(problems) {
  const right = problems.filter((p) => p.outcome === 'right-first');
  const simplified = right.filter((p) => p.simplifiedOnRetry).length;
  return { firstTry: right.length - simplified, simplified };
}

// "4 right on the first try", "3 right on the first try, plus 1 after simplifying"
export function firstTryText(problems, { of = null } = {}) {
  const { firstTry, simplified } = firstTryCounts(problems);
  const base = `${firstTry}${of === null ? '' : ` of ${of}`} right on the first try`;
  return simplified ? `${base}, plus ${simplified} after simplifying` : base;
}

export function sectionSummary(result, times = []) {
  const misconceptions = new Set();
  for (const p of result.problems) for (const a of p.attempts) if (a.misconception) misconceptions.add(a.misconception);
  return {
    problemCount: result.problems.filter((p) => p.outcome).length,
    // Clean first tries only (see firstTryCounts); mastery itself is decided by the practice engine.
    firstTry: firstTryCounts(result.problems).firstTry,
    seconds: Math.round(times.reduce((n, t) => n + (t || 0), 0) / 1000),
    misconceptions: [...misconceptions],
  };
}
