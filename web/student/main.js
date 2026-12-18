// The student page: sign in -> diagnostic -> path -> lesson sections.
//
// The same page runs on Google Apps Script (the real app) and in the claude.ai
// preview (web/api/client.js runs the server code in the browser there).
// Work is saved in this browser first, then uploaded once per finished
// diagnostic or section; anything not uploaded yet is retried on the next load.

import { domainsIndex, graphFiles, misconceptionList, lessons as allLessons, diagnosticConfig as fracDiagnostic, masteryRules, courses } from '../../curriculum/all.js';
import { buildGraphIndex } from '../../engine/graph/graph-index.js';
import { generators } from '../../engine/generators/index.js';
import { replayDiagnostic, compactResult, catchUpTargets, catchUpName, fixedGaps, recheckPlan } from '../../engine/diagnostic/diagnostic.js';
import { buildPath } from '../../engine/lessons/path.js';
import { nextStep } from '../../engine/lessons/next-step.js';
import { mySkills } from '../../engine/lessons/my-skills.js';
import { memoryState } from '../../engine/lessons/memory.js';
import { seedFor } from '../../engine/seeds.js';
import { renderMath } from '../components/render-math.js';
import { createKeypad, keypadOptionsFor } from '../components/keypad.js';
import { loadLocal, saveLocal, removeLocal } from '../storage/local.js';
import {
  setStudent, loadMine, saveMine, loadProgress, finishedRecords, clearAllSections,
  saveFinished, outbox, drainOutbox, temporaryOutbox, rejectedCount, withSectionSnapshot,
} from '../storage/sections.js';
import { createApi, PREVIEW_CODE } from '../api/client.js';
import { openSection } from './lesson.js';
import { diagnosticReport } from '../components/diagnostic-report.js';
import { h, section, btn, pill, list, split, swap as swapInto } from '../components/dom.js';

const PROFILE_KEY = 'mathpath.profile.v1'; // { code, id, nickname, summary } of the signed-in student
const lessons = allLessons;
const sectionsById = new Map(lessons.flatMap((lesson) =>
  lesson.sections.map((section) => [section.id, { ...section, lesson: lesson.skill }])));

const graph = buildGraphIndex(domainsIndex, graphFiles);
const misconceptions = misconceptionList;
const api = createApi({
  setup: { graph, generators, misconceptions, diagnosticConfig: fracDiagnostic, lessons, rules: masteryRules.default, courses },
});
// Skills this student's class hasn't been taught yet (the server works it out from the class's course).
const held = () => profile?.summary?.held || [];
// A catch-up check starts from the saved result and asks only about skills added since.
const setupFor = (seed, catchUp = null) => ({
  graph, generators, misconceptions, seed,
  config: catchUp ? { ...fracDiagnostic, targets: catchUp.targets || catchUpTargets({ graph, generators, config: fracDiagnostic, prior: catchUp.prior, held: held() }) } : fracDiagnostic,
  prior: catchUp?.prior || null,
});
// A finished diagnostic as saved: used as it is, never re-run (re-running old answers
// through a newer diagnostic can ask different questions).
const savedDiagnostic = (result) => ({ result: () => result, nextQuestion: () => null, submit() {} });

// "Now": the real time, except in the preview, where the pretend clock can be moved forward.
const clock = () => api.now();
const app = document.getElementById('app');
let profile = null;
let session = null; // the diagnostic: { attemptNo, seed, saveId, answers, times, startedAt, finished, catchUp?, result? }
let diagnostic = null;
let keypad = null;
let shownAt = 0;
let previewOpen = false;
let uploadState = 'idle'; // idle | uploading | offline

if (!api.preview) document.querySelector('.preview-banner')?.remove();

// ---------- sign in ----------

function showLogin(message) {
  const screen = section('screen screen-start');
  screen.append(h('p', 'eyebrow', 'MathPath'), h('h1', 'title', 'Sign in'));
  screen.append(h('p', 'lede', 'Type the code your teacher gave you. This device will remember it.'));
  const form = h('form', 'login');
  const label = h('label', 'login-label', 'Your code');
  label.htmlFor = 'code';
  const input = h('input', 'login-input');
  Object.assign(input, { id: 'code', name: 'code', autocomplete: 'off', spellcheck: false, placeholder: 'e.g. maple-tiger-42' });
  input.setAttribute('autocapitalize', 'none');
  const submit = h('button', 'button button-primary', 'Sign in');
  submit.type = 'submit';
  const error = h('p', 'login-error', message || '');
  error.setAttribute('role', 'alert');
  form.append(label, input, submit, error);
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!input.value.trim()) return;
    submit.disabled = true;
    submit.textContent = 'Signing in…';
    const res = await api.student('login', input.value);
    if (res.error) {
      submit.disabled = false;
      submit.textContent = 'Sign in';
      error.textContent = res.error === 'network'
        ? 'Can’t reach MathPath right now. Check the Wi-Fi and try again.'
        : res.message;
      return;
    }
    signedIn({ code: input.value.trim().toLowerCase(), ...res.student, summary: res.summary });
  });
  screen.append(form);
  if (api.preview) screen.append(h('p', 'fine', `Preview: sign in with the pretend student’s code, ${PREVIEW_CODE}.`));
  swap(screen);
  input.focus();
}

function signedIn(p) {
  profile = p;
  saveLocal(PROFILE_KEY, profile);
  setStudent(profile.id);
  loadDiagnostic();
  route();
  upload();
}

function signOut(message) {
  // Nothing is deleted: unsent work stays on this device (under this student)
  // and uploads the next time they sign in here.
  clearTimeout(retryTimer);
  retries = 0;
  uploadState = 'idle';
  removeLocal(PROFILE_KEY);
  profile = null;
  session = null;
  diagnostic = null;
  showLogin(message);
}

function accountBar() {
  const bar = h('div', 'account');
  const who = profile.nickname ? `Signed in as ${profile.nickname}` : `Signed in with code ${profile.code}`;
  bar.append(h('span', 'account-who', who), btn('account-out', 'Not you? Sign out', () => signOut()));
  bar.append(saveStatus());
  return bar;
}

function saveStatus() {
  const n = outbox().length;
  const rejected = rejectedCount();
  const el = h('span', 'save-status');
  el.setAttribute('aria-live', 'polite');
  if (n && temporaryOutbox()) el.textContent = 'Keep this tab open. Your work is waiting to upload and can’t be saved on this device.';
  else if (n && uploadState === 'uploading') el.textContent = 'Saved on this device · Uploading…';
  else if (n) el.textContent = 'Saved on this device · Upload will retry automatically.';
  else if (!rejected) el.textContent = api.preview ? 'Preview only' : 'Finished work synced';
  if (rejected) el.append(` ${rejected} submission${rejected === 1 ? '' : 's'} couldn’t sync. Tell your teacher.`);
  el.classList.toggle('is-waiting', n > 0 || rejected > 0);
  return el;
}

// Send queued records in order. If the server is busy (a whole class saving at
// once) or the connection drops, try again after 15 s, 30 s, 1 min, 2 min, then
// every 2 min while the page is open; and always on the next load.
const RETRY_SECONDS = [15, 30, 60, 120];
let retries = 0;
let retryTimer = null;

async function upload() {
  if (!profile || uploadState === 'uploading') return;
  const owner = profile;
  clearTimeout(retryTimer);
  uploadState = 'uploading';
  refreshStatus();
  const error = await drainOutbox(
    (record) => api.student('saveRecord', owner.code, record),
    () => profile === owner,
    (summary) => {
      owner.summary = summary;
      saveLocal(PROFILE_KEY, owner);
    },
  );
  if (profile !== owner) return;
  if (error === 'unknown-code') return signOut('Your code has changed. Ask your teacher for your new one.');
  if (error) {
    uploadState = 'offline';
    refreshStatus();
    const wait = RETRY_SECONDS[Math.min(retries, RETRY_SECONDS.length - 1)];
    retries++;
    // Spread retries when a class saves together.
    retryTimer = setTimeout(upload, (wait + Math.random() * 10) * 1000);
    return;
  }
  uploadState = 'idle';
  retries = 0;
  if (outbox().length) return upload();
  refreshStatus();
  // A quick check can only be offered once the server has the work it rests on: if the path
  // is showing and one has just become available (or gone), draw the path again.
  if (document.querySelector('.screen-done') && Boolean(recheck()) !== Boolean(document.querySelector('[data-quick-check]'))) showDone();
}

function refreshStatus() {
  const old = document.querySelector('.save-status');
  if (old) old.replaceWith(saveStatus());
}

// ---------- the diagnostic ----------

// The diagnostic to show: the one in progress or finished on this device, or the
// one the server has (e.g. on a new Chromebook), whichever is newer.
function loadDiagnostic() {
  session = loadMine('diagnostic');
  const server = profile.summary.diagnostic;
  const serverIsNewer = server && (!session || session.attemptNo < server.attemptNo
    || (session.attemptNo === server.attemptNo && (!session.finished || (server.result && !session.result))));
  if (serverIsNewer) {
    session = { attemptNo: server.attemptNo, seed: server.seed, answers: server.answers, times: server.times || [], finished: true, result: server.result || null };
    saveMine('diagnostic', session);
  }
  diagnostic = null;
  if (session?.finished && session.result) {
    diagnostic = savedDiagnostic(session.result);
  } else if (session) {
    try {
      diagnostic = replayDiagnostic(setupFor(session.seed, session.catchUp), session.answers, session.times);
      if (session.finished) {
        session.result = compactResult(diagnostic.result());
        saveMine('diagnostic', session);
      }
    } catch {
      session = null; // doesn't fit the current questions (the app changed); start again
    }
  }
}

// A quick re-check: questions that couldn't be checked because of a gap the student
// has since fixed. Only offered once everything is uploaded, so the server sees the
// same progress (it re-checks the fixes itself).
function recheck() {
  if (!session?.finished || !diagnostic || outbox().length) return null;
  const prior = diagnostic.result();
  const fixed = fixedGaps({ graph, prior, summary: profile.summary, lessons });
  if (!fixed.length) return null;
  const plan = recheckPlan({ graph, generators, prior, fixed });
  return plan.targets.length ? { ...plan, fixed } : null;
}

// Skills with questions now that this student's diagnostic didn't have yet.
function catchUpSkills() {
  if (!session?.finished || !diagnostic) return [];
  return catchUpTargets({ graph, generators, config: fracDiagnostic, prior: diagnostic.result(), held: held() });
}

function route() {
  if (session?.finished) showDone();
  else showStart();
}

function showStart() {
  const canResume = session && session.answers.length > 0 && !session.finished;
  const screen = section('screen screen-start');
  screen.append(accountBar());
  if (session?.catchUp?.recheck && !session.finished) {
    screen.append(
      h('p', 'eyebrow', 'Quick check'),
      h('h1', 'title', 'Let’s check what you can do now'),
      h('p', 'lede', 'You’ve fixed something that some questions depended on, so now we can check those. Everything else you showed still counts.'),
      h('p', 'lede', 'If you don’t know an answer, tap “I’m not sure”. That helps too.'),
    );
  } else if (session?.catchUp && !session.finished) {
    const named = catchUpName(fracDiagnostic, catchUpTargets({ graph, generators, config: fracDiagnostic, prior: session.catchUp.prior, held: held() }));
    screen.append(
      h('p', 'eyebrow', named || 'Catch-up check'),
      h('h1', 'title', named ? 'Let’s see what you already know' : 'A few questions on new topics'),
      h('p', 'lede', named
        ? 'Short questions on new topics. This isn’t graded. Everything you showed in your first check still counts, so nothing is asked twice.'
        : 'MathPath has new topics since your first check. These questions are only about those. Everything you already showed still counts.'),
      h('p', 'lede', 'If you don’t know an answer, tap “I’m not sure”. That helps too.'),
    );
  } else {
    screen.append(
      h('p', 'eyebrow', 'Fractions check'),
      h('h1', 'title', 'Let’s see what you already know'),
      h('p', 'lede', 'About 5 to 25 short questions. This isn’t graded. It shows your teacher where to start, so you don’t redo things you already know.'),
      h('p', 'lede', 'If you don’t know an answer, tap “I’m not sure”. That helps too.'),
    );
  }
  const actions = h('div', 'actions');
  actions.append(btn('button button-primary', canResume ? `Continue from question ${session.answers.length + 1}` : 'Start', begin));
  screen.append(actions);
  if (api.preview) screen.append(previewSections());
  swap(screen);
}

function begin() {
  if (!session || session.finished) {
    const attemptNo = (profile.summary.diagnosticAttempts || 0) + 1;
    const seed = seedFor(profile.id, 'diagnostic', attemptNo);
    session = { attemptNo, seed, saveId: `${seed}|${clock()}`, answers: [], times: [], startedAt: clock(), finished: false };
  }
  diagnostic = replayDiagnostic(setupFor(session.seed, session.catchUp), session.answers, session.times);
  saveMine('diagnostic', session);
  showQuestion();
}

// Start a catch-up check from the finished diagnostic's result (or a quick re-check, from its plan).
function beginCatchUp(plan = null) {
  const prior = plan ? plan.prior : diagnostic.result();
  const attemptNo = Math.max(profile.summary.diagnosticAttempts || 0, session.attemptNo) + 1;
  const seed = seedFor(profile.id, 'diagnostic', attemptNo);
  session = {
    attemptNo, seed, saveId: `${seed}|${clock()}`, answers: [], times: [], startedAt: clock(),
    finished: false, catchUp: plan ? { prior, targets: plan.targets, recheck: true, fixed: plan.fixed } : { prior },
  };
  begin();
}

function showQuestion() {
  const q = diagnostic.nextQuestion();
  if (!q) return finishDiagnostic();

  const screen = section('screen screen-question');
  const top = h('div', 'question-top');
  top.append(h('span', 'counter', `Question ${q.index + 1}`), h('span', 'counter-note', 'No grades'));
  const cols = split();
  const card = h('div', 'question-card');
  const instruction = h('p', 'instruction', q.problem.instruction);
  instruction.id = 'instruction';
  const math = h('div', 'question-math');
  math.append(renderMath(q.problem.expression));
  card.append(instruction, math);
  card.setAttribute('aria-labelledby', 'instruction');
  const answerHost = h('div', '');
  cols.main.append(card);
  cols.side.append(answerHost);
  screen.append(top, cols.el);
  swap(screen);

  keypad = createKeypad({
    host: answerHost,
    ...keypadOptionsFor(q.problem),
    onSubmit: (raw) => answer(raw),
    onSkip: () => answer({}),
  });
  shownAt = performance.now();
}

function answer(raw) {
  keypad?.destroy();
  keypad = null;
  const ms = Math.round(performance.now() - shownAt);
  diagnostic.submit(raw, ms);
  session.answers.push(raw);
  session.times.push(ms);
  saveMine('diagnostic', session);
  showQuestion();
}

function finishDiagnostic() {
  if (!session.finished) {
    session.finished = true;
    session.finishedAt = clock();
    session.result = compactResult(diagnostic.result());
    saveMine('diagnostic', session);
    saveFinished({
      type: 'diagnostic', saveId: session.saveId, studentId: profile.id, attemptNo: session.attemptNo, seed: session.seed,
      answers: session.answers, times: session.times, startedAt: session.startedAt, finishedAt: session.finishedAt,
      curriculumVersion: graph.curriculumVersion, ...(session.catchUp ? { catchUp: true } : {}),
      ...(session.catchUp?.recheck ? { recheck: true, fixed: session.catchUp.fixed } : {}),
    });
    upload();
  }
  showDone();
}

// ---------- the path ----------

function showDone() {
  return withSectionSnapshot(renderPath);
}

function currentPath(result) {
  return buildPath({
    result, lessons, graph, cleared: profile.summary.cleared || [], waitForTeacher: masteryRules.default.paths?.waitForTeacherChecks,
    assigned: profile.summary.assigned || [], skipped: profile.summary.skipped || [], held: held(),
  });
}

// Only local records include completion dates. Use school-day boundaries in
// the student's time zone and count a step once per day, even on a replay.
const WARMUP_GOAL = 2;
function activityThisWeek() {
  const now = new Date(clock());
  const monday = new Date(now);
  monday.setDate(now.getDate() - (now.getDay() + 6) % 7);
  monday.setHours(0, 0, 0, 0);
  const days = Array.from({ length: 7 }, () => new Set());
  for (const record of finishedRecords()) {
    if (record.type !== 'lesson-section' || !(record.passed || record.provisionalMastery)) continue;
    const date = new Date(record.finishedAt);
    if (date >= monday && date <= now) days[(date.getDay() + 6) % 7].add(record.section);
  }
  const today = (now.getDay() + 6) % 7;
  const todayCount = days[today].size;
  return { days, today, todayCount, warmupComplete: todayCount >= WARMUP_GOAL };
}

function warmupCard(activity, hasStep) {
  const { days, today, todayCount, warmupComplete } = activity;
  const card = h('section', 'done-block warmup-card');
  const row = h('div', 'warmup-row');
  const ring = h('div', 'warmup-ring', warmupComplete ? '✓' : `${todayCount}/${WARMUP_GOAL}`);
  ring.style.setProperty('--completed', String(Math.min(1, todayCount / WARMUP_GOAL)));
  ring.setAttribute('aria-hidden', 'true');
  const description = h('div');
  const title = warmupComplete ? 'Warm-up complete!' : hasStep ? 'Today’s warm-up' : 'Today’s progress';
  const message = warmupComplete ? 'You can stop here or keep going.'
    : hasStep ? `Pass ${WARMUP_GOAL} different lesson steps. ${todayCount ? 'One to go!' : ''}`
      : `${todayCount} lesson ${todayCount === 1 ? 'step' : 'steps'} passed today.`;
  description.append(h('h2', 'block-title', title), h('p', 'path-note', message));
  row.append(ring, description);
  const week = h('ol', 'week-days');
  const labels = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
  days.forEach((steps, index) => {
    const day = h('li', steps.size ? 'has-steps' : '');
    if (index === today) day.setAttribute('aria-current', 'date');
    day.append(h('span', '', labels[index]), h('strong', '', index > today ? '·' : String(steps.size)));
    week.append(day);
  });
  card.append(row, h('p', 'week-label', 'Steps passed this week on this device'), week);
  return card;
}

function getNextStep() {
  if (!session?.finished) return null;
  return withSectionSnapshot(() => {
    const step = nextStep(currentPath(diagnostic.result()), { progress: sectionProgress, graph });
    if (!step) return null;
    const { item } = step;
    const { warmupComplete } = activityThisWeek();
    return {
      title: item.title === 'Putting it together' ? item.lessonTitle : item.title,
      start: () => goToSection(item.section, { review: item.review && !triedBefore(item.section) }),
      warmupComplete,
    };
  });
}

function renderPath() {
  const result = diagnostic.result();
  const name = (id) => graph.get(id).name;
  const path = currentPath(result);

  const screen = section('screen screen-done');
  const header = h('header', 'path-header');
  header.append(h('strong', 'path-brand', 'MathPath'), accountBar());
  screen.append(header, h('h1', 'title', profile.nickname ? `${profile.nickname}’s path` : 'Your path'));

  const step = nextStep(path, { progress: sectionProgress, graph });
  const sections = path.filter((item) => item.kind === 'section');
  const doneSteps = sections.filter((item) => sectionProgress(item.section) === 'done');
  const foundations = path.filter((item) => item.kind !== 'section' && !item.cleared);
  const checks = [];
  const focus = h('div', 'path-focus');
  const activity = activityThisWeek();
  if (step) focus.append(startHereCard(step, activity.warmupComplete));

  // A quick check on questions that were "can't check yet" (the student has since fixed
  // what they rested on): short, about what they just worked on. Either it or the next check can go first.
  const plan = recheck();
  if (plan) {
    const card = h('div', 'done-block catch-up');
    card.dataset.quickCheck = 'yes';
    card.append(
      h('p', 'eyebrow', 'Diagnostic'),
      h('h2', 'block-title', 'Ready for a quick check'),
      h('p', 'lede', `You worked on ${plan.fixed.map(name).join(', ').toLowerCase()}. Now we can check ${plan.targets.map(name).join(', ').toLowerCase()}, which builds on it. A few questions.`),
    );
    const actions = h('div', 'actions');
    actions.append(btn(step ? 'button' : 'button button-primary', 'Start the quick check', () => beginCatchUp(plan)));
    card.append(actions);
    checks.push(card);
  }
  const newSkills = catchUpSkills();
  if (newSkills.length) {
    const named = catchUpName(fracDiagnostic, newSkills);
    const card = h('div', 'done-block catch-up');
    card.dataset.nextCheck = 'yes';
    card.append(
      h('p', 'eyebrow', 'Next diagnostic'),
      h('h2', 'block-title', named ? `The ${named.toLowerCase()}` : 'New topics to check'),
      h('p', 'lede', named
        ? `A few questions about: ${newSkills.map(name).join('; ')}. It isn’t graded. Anything you need to work on gets added to your path.`
        : `MathPath has new topics since your check: ${newSkills.map(name).join(', ')}. Answer a few questions so your path includes them.`),
    );
    const actions = h('div', 'actions');
    actions.append(btn(plan || step ? 'button' : 'button button-primary', named ? `Start the ${named.toLowerCase()}` : 'Start the catch-up check', () => beginCatchUp()));
    card.append(actions);
    checks.push(card);
  }

  const memory = memoryCard({ primary: !step && !checks.length });
  if (memory) checks.push(memory);
  if (!step && checks.length) {
    const next = checks.shift();
    next.classList.add('start-here');
    focus.append(next);
  } else if (!step && foundations.length) {
    focus.append(pathList(foundations));
  } else if (!step) {
    const complete = h('div', 'done-block start-here');
    complete.append(h('h2', 'block-title', 'You’re caught up!'),
      h('p', 'lede', 'You can stop here or choose a skill for extra practice.'));
    focus.append(complete);
  }
  focus.append(warmupCard(activity, Boolean(step)));
  screen.append(focus);

  const options = h('div', 'path-options');
  const work = h('section', 'path-stack');
  const progressPanel = h('section', 'path-stack');
  work.append(h('h2', 'path-heading', 'Choose your work'));
  progressPanel.append(h('h2', 'path-heading', 'Your progress'));
  options.append(work, progressPanel);
  screen.append(options);
  if (sections.length) {
    const progress = h('progress', 'path-progress');
    progress.max = sections.length;
    progress.value = doneSteps.length;
    progress.setAttribute('aria-label', 'Steps completed on this path');
    const meter = h('div', 'path-meter');
    meter.append(h('strong', '', `${doneSteps.length} of ${sections.length} path steps complete`), progress);
    progressPanel.append(meter);
  }
  if ((step || plan || newSkills.length || memory) && foundations.length) work.append(pathList(foundations));
  const upcoming = sections.filter((item) => item !== step?.item && !doneSteps.includes(item));
  if (upcoming.length) {
    const todo = pathPanel('Other steps on your path', String(upcoming.length));
    todo.dataset.todo = 'yes';
    todo.append(pathList(upcoming));
    work.append(todo);
  }
  if (checks.length) {
    const other = pathPanel('More checks', 'See what’s ready');
    other.append(...checks);
    work.append(other);
  }
  work.append(practiceCard());
  progressPanel.append(mySkillsCard(result));
  if (doneSteps.length) {
    const done = pathPanel(`Completed steps (${doneSteps.length})`, 'Practice again');
    done.append(pathList(doneSteps));
    progressPanel.append(done);
  }
  const me = pathPanel('Nickname');
  me.append(nicknameForm());
  screen.append(me);

  if (api.preview) {
    const tools = pathPanel('Preview tools');
    tools.append(teacherView(result), previewSections());
    const actions = h('div', 'actions');
    // PREVIEW ONLY: memory checks come weeks after mastery; this moves the pretend clock forward.
    actions.append(btn('button preview-only', `Preview: pretend 2 weeks have passed${api.daysSkipped() ? ` (${api.daysSkipped()} days so far)` : ''}`, () => {
      api.skipDays(14);
      refreshFromServer();
    }));
    actions.append(btn('button', 'Start over (preview: forget everything)', () => {
      api.reset();
      clearAllSections();
      signOut();
    }));
    tools.append(actions);
    screen.append(tools);
  }
  swap(screen);
}

function nicknameForm() {
  const form = h('form', 'nickname');
  const label = h('label', 'nickname-label', 'Nickname (optional)');
  label.htmlFor = 'nickname';
  const input = h('input', 'login-input');
  Object.assign(input, { id: 'nickname', maxLength: 20, value: profile.nickname || '', placeholder: 'What should we call you?' });
  const save = h('button', 'button', 'Save');
  save.type = 'submit';
  const note = h('span', 'fine', 'Don’t use your real name. Your teacher already knows it’s you.');
  form.append(label, input, save, note);
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const owner = profile;
    const res = await api.student('setNickname', profile.code, input.value);
    if (owner !== profile) return;
    if (res.ok) {
      profile.nickname = res.nickname;
      saveLocal(PROFILE_KEY, profile);
      showDone();
    } else {
      note.textContent = res.error === 'network' ? 'Couldn’t save right now. Try again later.' : res.message;
    }
  });
  return form;
}

// A section's state, from this device's records and what the server knows.
function sectionState(sectionId) {
  const sec = sectionsById.get(sectionId);
  const s = profile.summary;
  // If the teacher sent the student back to redo this skill, earlier "Putting it together" work doesn't count.
  const resetAt = sec.mode === 'skill' ? s.resets?.[sec.lesson] : null;
  const records = finishedRecords(sectionId).filter((r) => !resetAt || String(r.finishedAt) > resetAt);
  if (sec.mode === 'skill' && (records.some((r) => r.provisionalMastery) || s.mastered?.includes(sec.lesson))) {
    return ['Platform mastery (provisional)', 'good', 'Practice again'];
  }
  if (records.some((r) => r.passed) || s.sectionsPassed?.includes(sectionId)) return ['Done', 'good', 'Practice again'];
  if (loadProgress(sectionId)) return ['In progress', 'warn', 'Continue'];
  if (records.length || (!resetAt && s.sectionAttempts?.[sectionId])) return ['Tried, not finished', 'warn', 'Try again'];
  if (resetAt) return ['Your teacher asked you to redo this', 'warn', 'Start'];
  return ['Not started', 'muted', 'Start'];
}

function pathPanel(title, hint = '') {
  const panel = h('details', 'done-block path-panel');
  const summary = h('summary', 'block-title', title);
  if (hint) summary.append(h('span', 'path-hint', hint));
  panel.append(summary);
  return panel;
}

function pathList(path) {
  const ol = h('ol', 'path');


  // Foundations the teacher handles (no lesson yet, or can't be checked yet), as one item.
  const foundations = path.filter((item) => item.kind !== 'section');
  if (foundations.length) {
    const allCleared = foundations.every((f) => f.cleared);
    const li = h('li', 'path-item');
    const text = h('div', 'path-text');
    text.append(
      h('span', 'path-title', 'Ask your teacher to check these skills'),
      h('span', 'path-note', allCleared
        ? 'Your teacher has checked these. You can go on.'
        : 'Show this list to your teacher. You can work on any unlocked step while you wait.'),
    );
    const ul = h('ul', 'plain-list');
    for (const f of foundations) {
      const row = h('li', f.cleared ? 'is-cleared' : '', f.name);
      if (f.kind === 'not-built') row.append(h('span', 'path-why', ' (missed in the check)'));
      if (f.cleared) row.append(h('span', 'path-why', ' ✓ checked'));
      ul.append(row);
    }
    text.append(ul);
    if (!allCleared && api.preview) {
      // PREVIEW ONLY: in the real app the teacher clears these in the dashboard.
      text.append(btn('button preview-only', 'Teacher (preview only): mark these checked', async () => {
        for (const f of foundations) await api.teacher('clearFoundation', profile.id, f.gap);
        const res = await api.student('login', profile.code);
        if (res.summary) profile.summary = res.summary;
        saveLocal(PROFILE_KEY, profile);
        showDone();
      }));
    } else if (!allCleared) {
      text.append(btn('button', 'Check again', refreshFromServer));
    }
    li.append(text, pill(allCleared ? 'Checked' : 'Teacher', allCleared ? 'good' : 'warn'));
    ol.append(li);
  }

  let lastLesson = null;
  path.filter((item) => item.kind === 'section').forEach((item) => {
    // A heading for each skill, so "Putting it together" is clear about what it puts together.
    // What the teacher assigned comes first, under its own heading.
    const group = `${item.assigned ? 'teacher:' : ''}${item.lesson}`;
    if (group !== lastLesson) {
      ol.append(h('li', `path-group${item.assigned ? ' path-teacher' : ''}`, item.assigned ? `From your teacher: ${item.lessonTitle}` : item.lessonTitle));
      lastLesson = group;
    }
    const li = h('li', 'path-item');
    const text = h('div', 'path-text');
    const [label, tone, action] = sectionState(item.section);
    // A "shaky" subskill starts as a quick review, until the student has tried it once.
    const review = item.review && !triedBefore(item.section);
    text.append(h('span', 'path-title', review ? `Quick review: ${item.title}` : item.title));
    if (review && tone === 'muted') text.append(h('span', 'path-note', 'You were close on this in the check. Get 3 right in a row and it’s done.'));
    if (item.waiting) {
      text.append(pill('Waiting for your teacher', 'muted'));
      const b = btn('button', action, () => {});
      b.disabled = true;
      li.append(text, b);
    } else {
      text.append(pill(label, tone));
      li.append(text, btn('button', action, () => goToSection(item.section, { review })));
    }
    ol.append(li);
  });
  return ol;
}

// A path step's progress, for nextStep(): 'done' | 'in-progress' | 'tried' | 'redo' | 'not-started'.
function sectionProgress(sectionId) {
  const [label, tone] = sectionState(sectionId);
  if (tone === 'good') return 'done';
  // A step of a skill the student has mastered as a whole ("Putting it together") is done too.
  const lesson = lessons.find((l) => l.sections.some((x) => x.id === sectionId));
  const whole = lesson?.sections.find((x) => x.mode === 'skill');
  if (whole && whole.id !== sectionId && sectionState(whole.id)[0].startsWith('Platform mastery')) return 'done';
  return { 'In progress': 'in-progress', 'Tried, not finished': 'tried', 'Your teacher asked you to redo this': 'redo' }[label] || 'not-started';
}

// "Start here": the first unfinished step on the path, why it's first, one big button.
function startHereCard(step, warmupComplete) {
  const { item, action, reason } = step;
  const review = item.review && !triedBefore(item.section);
  const card = h('div', 'done-block start-here');
  card.dataset.startHere = item.section;
  card.append(
    h('p', 'eyebrow', warmupComplete ? 'Keep going · Optional' : 'Recommended next'),
    h('strong', 'path-topic', item.assigned ? `From your teacher: ${item.lessonTitle}` : item.lessonTitle),
    h('h2', 'block-title', review ? `Quick review: ${item.title}` : item.title),
    h('p', 'lede', reason),
  );
  const actions = h('div', 'actions');
  actions.append(btn('button button-primary', action === 'Continue' ? 'Continue lesson' : review ? 'Start review' : 'Start lesson', () => goToSection(item.section, { review })));
  card.append(actions);
  return card;
}

function triedBefore(sectionId) {
  return finishedRecords(sectionId).length > 0 || (profile.summary.sectionAttempts?.[sectionId] || 0) > 0;
}

// Ask the server for the latest (e.g. the teacher just cleared a check).
async function refreshFromServer() {
  const owner = profile;
  const res = await api.student('login', profile.code);
  if (owner !== profile) return;
  if (res.error === 'unknown-code') return signOut('Your code has changed. Ask your teacher for your new one.');
  if (res.summary) {
    profile.summary = res.summary;
    profile.nickname = res.student.nickname;
    saveLocal(PROFILE_KEY, profile);
    loadDiagnostic();
  }
  route();
}

// ---------- memory checks (retention) ----------

// Each mastered skill's memory-check state: what the server knows, plus finished
// work on this device that hasn't uploaded yet.
function memoryStates() {
  const s = profile.summary;
  const waiting = outbox();
  const wholeOf = new Map(lessons.map((l) => [l.skill, l.sections.find((x) => x.mode === 'skill')?.id]));
  const out = [];
  for (const lesson of lessons) {
    const skill = lesson.skill;
    const events = [
      ...(s.memory?.[skill] || []),
      ...waiting.filter((r) => r.type === 'lesson-section' && r.section === wholeOf.get(skill) && r.provisionalMastery)
        .map((r) => ({ type: 'mastered', at: r.finishedAt })),
      ...waiting.filter((r) => r.type === 'memory-check' && r.skill === skill).map((r) => ({ type: 'check', at: r.finishedAt, held: r.held })),
    ];
    const state = memoryState(events, masteryRules.default.retention, api.now());
    if (state.status !== 'none') out.push({ lesson, whole: wholeOf.get(skill), ...state });
  }
  return out;
}

// "Memory check" items when one is due, and a refresher for anything that slipped.
// "My skills": every built skill with where the student stands, by area (like the teacher's
// class overview, for one student). Platform mastery and the teacher's paper check are shown apart.
const SKILL_LOOK = {
  verified: ['Verified by your teacher', 'good'],
  mastered: ['Mastered', 'good'],
  slipping: ['Needs a refresher', 'warn'],
  working: ['Working on it', 'warn'],
  gap: ['To learn', 'bad'],
  review: ['Quick review', 'warn'],
  showed: ['You showed it', 'info'],
  'not-taught': ['Not taught yet', 'muted'],
  'not-checked': ['Not checked yet', 'muted'],
};
function mySkillsCard(result) {
  const areas = domainsIndex.domains.map((d) => ({ id: d.id, name: d.name, skills: graphFiles[d.file].skills.map((sk) => sk.id) }));
  const wholeOf = (skill) => lessons.find((l) => l.skill === skill)?.sections.find((x) => x.mode === 'skill');
  const mastered = lessons.map((l) => l.skill).filter((skill) => {
    const whole = wholeOf(skill);
    return whole && sectionState(whole.id)[0].startsWith('Platform mastery');
  });
  const started = (skill) => (lessons.find((l) => l.skill === skill)?.sections || []).some((x) => sectionProgress(x.section || x.id) !== 'not-started');
  const overview = mySkills({
    areas, graph, result, mastered, held: held(),
    verified: profile.summary.verified || [],
    slipping: memoryStates().filter((m) => m.status === 'slipping').map((m) => m.lesson.skill),
    started, hasLesson: (id) => lessons.some((l) => l.skill === id),
  });
  const card = pathPanel('My skills');
  card.classList.add('my-skills');
  const c = overview.counts;
  const tally = h('div', 'my-skills-tally');
  for (const [count, label, tone] of [
    [c.verified, 'verified on paper', 'good'],
    [c.mastered, 'mastered in MathPath', 'good'],
    [c.showed, 'shown in checks', 'info'],
    [c.working + c.gap + c.review + c.slipping, 'to work on', 'muted'],
  ]) {
    if (count) tally.append(pill(`${count} ${label}`, tone));
  }
  if (tally.childElementCount) card.querySelector('summary').append(tally);
  card.append(h('p', 'path-note', '“Mastered” counts once you pass “Putting it together”. Your teacher then checks it on paper: that makes it “Verified”.'));
  const unchecked = [];
  for (const area of overview.areas) {
    if (area.skills.every((sk) => sk.status === 'not-checked')) { unchecked.push(area.name); continue; }
    card.append(h('h3', 'my-skills-area', area.name));
    const ul = h('ul', 'my-skills-list');
    for (const sk of area.skills) {
      const li = h('li', `my-skill st-${sk.status}`);
      li.append(h('span', 'my-skill-name', sk.name), pill(...SKILL_LOOK[sk.status]));
      ul.append(li);
    }
    card.append(ul);
  }
  if (unchecked.length) card.append(h('p', 'path-note', `Not checked yet: ${unchecked.join(', ')}. Your next diagnostics ask about these.`));
  return card;
}

function memoryCard({ primary = true } = {}) {
  const items = memoryStates().filter((m) => m.status === 'due' || m.status === 'slipping');
  if (!items.length) return null;
  const card = h('div', 'done-block catch-up memory-card');
  card.append(h('h2', 'block-title', 'Keep it fresh'));
  card.append(h('p', 'path-note', 'Things you mastered a while ago. A memory check is 3 problems, one try each, no hints. It checks the skill stuck.'));
  const ol = h('ol', 'path');
  for (const m of items) {
    const li = h('li', 'path-item');
    const text = h('div', 'path-text');
    if (m.status === 'due') {
      const id = `memory:${m.lesson.skill}`;
      text.append(h('span', 'path-title', `Memory check: ${m.lesson.title}`));
      text.append(h('span', 'path-note', `You mastered this ${weeksAgo(m.lastAt)}.`));
      li.append(text, btn(primary ? 'button button-primary' : 'button', loadProgress(id) ? 'Continue' : 'Start', () => goToMemoryCheck(m.lesson.skill)));
    } else {
      text.append(h('span', 'path-title', `Refresher: ${m.lesson.title}`));
      text.append(h('span', 'path-note', 'Slipped a little in the memory check. Whole problems until it’s back.'));
      li.append(text, btn(primary ? 'button button-primary' : 'button', loadProgress(m.whole) ? 'Continue' : 'Start', () => goToSection(m.whole, { review: true })));
    }
    ol.append(li);
    primary = false;
  }
  card.append(ol);
  return card;
}

function weeksAgo(iso) {
  const days = Math.round((new Date(api.now()).getTime() - new Date(iso).getTime()) / 86400000);
  if (days < 7) return `${days} day${days === 1 ? '' : 's'} ago`;
  const weeks = Math.round(days / 7);
  return `${weeks} week${weeks === 1 ? '' : 's'} ago`;
}

function goToMemoryCheck(skill) {
  const lesson = lessons.find((l) => l.skill === skill);
  const id = `memory:${skill}`;
  openSection({
    app,
    lesson,
    sectionId: id,
    rules: masteryRules.default,
    curriculumVersion: graph.curriculumVersion,
    studentId: profile.id,
    nextAttempt: () => Math.max(profile.summary.memoryAttempts?.[skill] || 0, finishedRecords(id).length) + 1,
    onFinished: () => upload(),
    onExit: route,
    clock,
  });
}

// ---------- practice for a check (the student's choice) ----------

// Any skill, any time, to get ready for the teacher's paper test. Skills with
// platform mastery (waiting for the paper check) come first.
function practiceCard() {
  // Folded away (every skill is listed): open it to practise for the teacher's paper test.
  const card = pathPanel('Paper test practice', 'Any skill');
  card.append(h('p', 'path-note', `${masteryRules.default.practice.difficulties.length} problems like your teacher’s paper test, with hints. Practice never changes your progress.`));
  const resetAt = (skill) => profile.summary.resets?.[skill] || '';
  const mastered = (skill) => profile.summary.mastered?.includes(skill)
    || finishedRecords().some((r) => r.lesson === skill && r.provisionalMastery && String(r.finishedAt) > resetAt(skill));
  const ordered = [...lessons].sort((a, b) => Number(mastered(b.skill)) - Number(mastered(a.skill)));
  const ol = h('ol', 'path');
  for (const lesson of ordered) {
    const li = h('li', 'path-item');
    const text = h('div', 'path-text');
    text.append(h('span', 'path-title', lesson.title));
    if (mastered(lesson.skill)) text.append(pill('Ready for your teacher’s check', 'good'));
    const sets = finishedRecords(`practice:${lesson.skill}`).length;
    if (sets) text.append(h('span', 'path-note', `${sets} practice set${sets === 1 ? '' : 's'} done`));
    li.append(text, btn('button', loadProgress(`practice:${lesson.skill}`) ? 'Continue' : 'Practice', () => goToPractice(lesson.skill)));
    ol.append(li);
  }
  card.append(ol);
  return card;
}

function goToPractice(skill) {
  const lesson = lessons.find((l) => l.skill === skill);
  const id = `practice:${skill}`;
  openSection({
    app,
    lesson,
    sectionId: id,
    rules: masteryRules.default,
    curriculumVersion: graph.curriculumVersion,
    studentId: profile.id,
    nextAttempt: () => Math.max(profile.summary.practiceAttempts?.[skill] || 0, finishedRecords(id).length) + 1,
    onFinished: () => upload(),
    onExit: route,
    clock,
    openFull: () => goToPractice(skill), // "Practice again"
  });
}

function goToSection(sectionId, { review = false } = {}) {
  const lesson = lessons.find((l) => l.sections.some((s) => s.id === sectionId));
  openSection({
    app,
    lesson,
    sectionId,
    rules: masteryRules.default,
    curriculumVersion: graph.curriculumVersion,
    studentId: profile.id,
    // The server counts attempts; this device may have finished some it hasn't uploaded yet.
    nextAttempt: (id) => Math.max(profile.summary.sectionAttempts?.[id] || 0, finishedRecords(id).length) + 1,
    onFinished: () => upload(),
    onExit: route,
    clock,
    review,
    getNextStep,
    openFull: () => goToSection(sectionId, { review: false }),
  });
}

// ---------- preview only ----------

function previewSections() {
  const details = h('details', 'teacher');
  details.append(h('summary', 'teacher-summary', 'Teacher preview: open any lesson section'));
  details.open = previewOpen;
  details.addEventListener('toggle', () => { previewOpen = details.open; });
  const ol = h('ol', 'path');
  for (const lesson of lessons) {
    ol.append(h('li', 'path-group', lesson.title));
    for (const s of lesson.sections) {
      const li = h('li', 'path-item');
      const text = h('div', 'path-text');
      const [label, tone, action] = sectionState(s.id);
      text.append(h('span', 'path-title', s.title), pill(label, tone));
      li.append(text, btn('button', action, () => goToSection(s.id)));
      ol.append(li);
    }
  }
  details.append(ol);
  return details;
}

function teacherView(result) {
  const details = h('details', 'teacher');
  details.append(h('summary', 'teacher-summary', 'Teacher view of this result (preview)'));
  details.append(diagnosticReport(result, { graph, misconceptions, times: session.times }));
  return details;
}

// ---------- helpers ----------

function swap(screen) {
  swapInto(app, screen);
}

// ---------- start ----------

// If anything goes wrong and the page is left empty, show a way out instead of a blank page.
window.addEventListener('error', (e) => crashed(e.error || e.message));
window.addEventListener('unhandledrejection', (e) => crashed(e.reason));

try {
  profile = loadLocal(PROFILE_KEY);
  if (!profile) {
    showLogin();
  } else {
    setStudent(profile.id);
    loadDiagnostic();
    route();
    const owner = profile;
    upload().then(() => {
      if (profile === owner && !outbox().length) return refreshFromServerQuietly();
    });
  }
} catch (e) {
  crashed(e);
}

function crashed(error) {
  console.error(error);
  if (app.querySelector('.screen')) return; // the student still has a working screen
  const detail = String(error?.stack || error?.message || error || 'unknown').split('\n').slice(0, 3).join(' | ');
  const screen = section('screen screen-start');
  screen.append(h('p', 'eyebrow', 'MathPath'), h('h1', 'title', 'Something went wrong'));
  screen.append(h('p', 'lede', api.preview
    ? 'This page couldn’t open the progress saved on this device. Starting fresh clears the pretend progress and opens the preview again.'
    : 'This page couldn’t open what was saved on this device. Try again first. If it still doesn’t work, start fresh: anything not uploaded yet is kept, and the rest comes back from your teacher’s records.'));
  const actions = h('div', 'actions');
  actions.append(
    btn('button button-primary', 'Try again', () => window.location.reload()),
    btn('button', 'Start fresh on this device', () => { startFresh(); window.location.reload(); }),
  );
  screen.append(actions, h('p', 'fine', `For your teacher: ${detail}`));
  swap(screen);
}

// Clear what this page saved in the browser. The real app keeps work waiting to upload.
function startFresh() {
  try {
    const keys = Object.keys(window.localStorage).filter((k) => k.startsWith('mathpath.'));
    for (const k of keys) if (api.preview || !k.endsWith('.outbox.v1')) window.localStorage.removeItem(k);
  } catch {
    // storage blocked: nothing saved to clear
  }
}

// On load: pick up anything the teacher changed, without moving the student off their screen.
async function refreshFromServerQuietly() {
  const owner = profile;
  const summary = owner.summary;
  const res = await api.student('login', profile.code);
  if (owner !== profile || owner.summary !== summary) return;
  if (res.error === 'unknown-code') return signOut('Your code has changed. Ask your teacher for your new one.');
  if (!res.summary) return;
  const changed = JSON.stringify(res.summary) !== JSON.stringify(profile.summary) || res.student.nickname !== profile.nickname;
  profile.summary = res.summary;
  profile.nickname = res.student.nickname;
  saveLocal(PROFILE_KEY, profile);
  if (changed && document.querySelector('.screen-done, .screen-start')) {
    loadDiagnostic();
    route();
  }
}
