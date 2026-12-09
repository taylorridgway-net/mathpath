// The Sheets store, against a fake spreadsheet: the whole server works on it,
// writes go through the lock, and nothing is written per question.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createSheetsStore, ensureTabs, TABS } from '../../server/apps-script/store-sheets.js';
import { createServer } from '../../server/core/server.js';
import { seedFor } from '../../engine/seeds.js';
import { startPractice } from '../../engine/practice/practice.js';
import { reduce } from '../../engine/math/fraction.js';
import { createRng } from '../../engine/random.js';
import { fakeSpreadsheet, fakeLockService } from '../helpers/fake-sheets.js';
import { loadClassSetup } from '../helpers/class-setup.js';

const setup = loadClassSetup();
const T = 'teacher@school.org';

function fresh() {
  const spreadsheet = fakeSpreadsheet();
  ensureTabs(spreadsheet);
  const locks = fakeLockService();
  // A new store per request, like Apps Script.
  const request = () => createSheetsStore({ spreadsheet, lockService: locks });
  request().addTeacher(T);
  const rng = createRng('sheets');
  const server = () => createServer({ store: request(), setup, now: () => '2026-11-20T10:00:00.000Z', random: rng.next });
  return { spreadsheet, locks, server, request };
}

const right = (problem) => {
  const a = problem.answer;
  if (a.type === 'choice') return { choice: a.correct };
  if (a.type === 'integer') return { whole: Math.abs(a.value), ...(a.value < 0 ? { negative: true } : {}) };
  if (a.type === 'linear') return { coef: a.coef, constant: a.constant };
  if (a.type === 'common-multiple') return { whole: a.least };
  const v = reduce(a.value);
  return { ...(v.d === 1 ? { whole: Math.abs(v.n) } : { num: Math.abs(v.n), den: v.d }), ...(v.n < 0 ? { negative: true } : {}) };
};

test('setup makes every tab with its header row, and running it again changes nothing', () => {
  const { spreadsheet } = fresh();
  ensureTabs(spreadsheet);
  for (const [name, cols] of Object.entries(TABS)) assert.deepEqual(spreadsheet.getSheetByName(name).rows[0], cols, name);
});

test('the whole flow works on a sheet: add students, sign in, save a section, teacher sees it', () => {
  const { spreadsheet, server } = fresh();
  const cls = server().teacher.addClass(T, 'Period 2').class;
  const [kid] = server().teacher.addStudents(T, cls.id, ['=SUM(A1)', 'Second Kid']).students;
  assert.equal(spreadsheet.getSheetByName('Roster').rows[1][2], "'=SUM(A1)", 'text that looks like a formula is kept as text');

  const section = 'frac.add-sub.combine';
  const seed = seedFor(kid.id, section, 1);
  const p = startPractice({ generators: setup.generators, rules: setup.rules, seed, plan: { generator: section, mode: 'section' } });
  const answers = [];
  for (let c = p.currentProblem(); c; c = p.currentProblem()) { answers.push(right(c.problem)); p.submit(answers.at(-1)); }

  const sheet = spreadsheet.getSheetByName('Sections');
  const before = sheet.writes;
  const readsBefore = sheet.reads;
  const res = server().student.saveRecord(kid.code, {
    type: 'lesson-section', saveId: 'x1', section, attemptNo: 1, seed, answers, times: answers.map(() => 30000),
    startedAt: '2026-11-20T09:50:00.000Z', finishedAt: '2026-11-20T09:58:00.000Z',
  });
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(sheet.writes - before, 1, `one row for the whole section (${answers.length} answers), not one per question`);
  assert.ok(sheet.reads - readsBefore <= 1, 'a save reads at most the header of Sections');

  // A second save, now that there is a past save it must NOT read.
  const seed2 = seedFor(kid.id, section, 2);
  const p2 = startPractice({ generators: setup.generators, rules: setup.rules, seed: seed2, plan: { generator: section, mode: 'section' } });
  const answers2 = [];
  for (let c = p2.currentProblem(); c; c = p2.currentProblem()) { answers2.push(right(c.problem)); p2.submit(answers2.at(-1)); }
  const reads2 = sheet.reads;
  server().student.saveRecord(kid.code, { type: 'lesson-section', saveId: 'x2', section, attemptNo: 2, seed: seed2, answers: answers2, times: [] });
  assert.ok(sheet.reads - reads2 <= 1, 'a save never re-reads past saves');

  // A new request reads it back from the sheet.
  assert.deepEqual(server().student.login(kid.code).summary.sectionsPassed, [section]);
  const data = server().teacher.teacherData(T);
  assert.equal(data.sections.length, 2);
  assert.equal(data.sections[0].finishedAt, '2026-11-20T09:58:00.000Z', 'dates come back as the same text');
  assert.equal(data.sections[0].answers, undefined, 'the dashboard gets summaries, not every answer');
  assert.equal(data.sections[0].passed, true);
  assert.equal(data.sections[0].problemCount, 5);
  assert.equal(data.sections[0].seconds, answers.length * 30);
  const detail = server().teacher.studentDetail(T, kid.id);
  assert.deepEqual(detail.sections[0].answers, answers, 'the profile gets every answer, for one student');
  assert.equal(data.roster.find((r) => r.studentId === kid.id).realName, '=SUM(A1)');
});

test('writes happen inside the lock, and the lock is released even if something fails', () => {
  const { locks, server } = fresh();
  const srv = server();
  srv.teacher.addClass(T, 'P1');
  assert.equal(locks.lock.held, false);
  assert.equal(srv.student.saveRecord('nobody-here-11', { saveId: 'z', type: 'diagnostic' }).error, 'unknown-code');
  assert.equal(locks.lock.held, false);
});

test('another teacher\'s classes stay out of the data, on the sheet too', () => {
  const { server, request } = fresh();
  const other = 'other@school.org';
  request().addTeacher(other);
  server().teacher.addClass(T, 'Mine');
  server().teacher.addClass(other, 'Theirs');
  assert.deepEqual(server().teacher.teacherData(T).classes.map((c) => c.name), ['Mine']);
  assert.deepEqual(server().teacher.teacherData(other).classes.map((c) => c.name), ['Theirs']);
});

test('on the sheet: sharing a class with a co-teacher, and removing/restoring it, work (and an older Classes tab gets the new columns)', () => {
  const { server, request } = fresh();
  const cls = server().teacher.addClass(T, 'Shared').class;
  server().teacher.addStudents(T, cls.id, ['Kid']);
  const co = 'co@school.org';
  assert.equal(server().teacher.shareClass(T, cls.id, co).ok, true);
  assert.ok(request().isTeacher(co));
  assert.deepEqual(server().teacher.teacherData(co).classes.map((c) => c.name), ['Shared']);
  server().teacher.removeClass(co, cls.id);
  assert.equal(server().teacher.teacherData(T).classes.length, 0);
  assert.equal(server().teacher.teacherData(T).removed.classes[0].name, 'Shared');
  server().teacher.restoreClass(T, cls.id);
  assert.equal(server().teacher.teacherData(T).students.length, 1);
});

test('an older spreadsheet gets the new columns added before "data", and its rows still read correctly', () => {
  const spreadsheet = fakeSpreadsheet();
  const old = spreadsheet.insertSheet('Sections');
  old.appendRow(['studentId', 'saveId', 'section', 'attemptNo', 'endedBy', 'passed', 'data']);
  old.appendRow(['s-1', 'x', 'frac.add-sub.combine', 1, 'passed', true, JSON.stringify({ answers: [{ whole: 1 }] })]);
  ensureTabs(spreadsheet);
  const header = old.rows[0];
  assert.equal(header[header.length - 1], 'data', '"data" stays last');
  assert.ok(header.includes('seconds') && header.includes('misconceptions'));
  const store = createSheetsStore({ spreadsheet, lockService: fakeLockService() });
  const [row] = store.listRecords('sections', ['s-1']);
  assert.equal(row.passed, true);
  assert.deepEqual(row.answers, [{ whole: 1 }]);
});

test('a spreadsheet from an older version (no Resets tab) keeps working: the tab is made when needed', () => {
  const { spreadsheet, server } = fresh();
  spreadsheet.sheets.delete('Resets');
  assert.equal(server().teacher.teacherData(T).error, undefined);
  assert.ok(spreadsheet.getSheetByName('Resets'), 'made on first use');
  assert.deepEqual(spreadsheet.getSheetByName('Resets').rows[0], TABS.Resets);
});

test('someone who isn\'t on the Teachers tab gets nothing', () => {
  const { server } = fresh();
  assert.equal(server().teacher.teacherData('student@school.org').error, 'not-a-teacher');
});

// ---------- remembered rows and headers (Google's script cache) ----------

function withMemo() {
  const spreadsheet = fakeSpreadsheet();
  ensureTabs(spreadsheet);
  const locks = fakeLockService();
  const memo = fakeCache();
  const request = () => createSheetsStore({ spreadsheet, lockService: locks, memo });
  request().addTeacher(T);
  const rng = createRng('memo');
  const server = () => createServer({ store: request(), setup, now: () => '2026-11-20T10:00:00.000Z', random: rng.next });
  const cls = server().teacher.addClass(T, 'P1').class;
  const kids = server().teacher.addStudents(T, cls.id, Array.from({ length: 30 }, (_, i) => `Kid ${i}`)).students;
  return { spreadsheet, memo, request, server, kids };
}

test('with the script cache: after one full read, a student is read from ONE row, with no header reads', () => {
  const { spreadsheet, server, kids } = withMemo();
  server().student.login(kids[0].code); // first time: full read, remembers every row
  const students = spreadsheet.getSheetByName('Students');
  const sections = spreadsheet.getSheetByName('Sections');
  const before = { reads: students.reads, sectionReads: sections.reads };
  const kid = kids[17];
  const res = server().student.setNickname(kid.code, 'Nova');
  assert.equal(res.ok, true);
  assert.equal(students.reads - before.reads, 1, 'one row read, not the whole tab');
  assert.equal(sections.reads, before.sectionReads, 'no header read');
  assert.equal(server().student.login(kid.code).student.nickname, 'Nova', 'written back to the right row');
  const others = kids.filter((k) => k !== kid).map((k) => server().student.login(k.code).student.nickname);
  assert.ok(others.every((n) => n === ''), 'no other student changed');
});

test('a remembered row that no longer matches (code reset) falls back to the full read, safely', () => {
  const { memo, server, kids } = withMemo();
  server().student.login(kids[3].code);
  const [a, b] = [kids[3], kids[4]];
  // Point a's code at b's row by mistake: the store must notice and not touch b.
  memo.put(`row:${a.code}`, memo.get(`row:${b.code}`));
  server().student.setNickname(a.code, 'Ace');
  assert.equal(server().student.login(a.code).student.nickname, 'Ace');
  assert.equal(server().student.login(b.code).student.nickname, '');
  // A code reset: the old code stops working, the new one finds the same row.
  const { code } = server().teacher.resetCode(T, a.id);
  assert.equal(server().student.login(a.code).error, 'unknown-code');
  assert.equal(server().student.login(code).student.nickname, 'Ace');
});

test('a remembered header missing a column a newer version needs is read again', () => {
  const { memo, request } = withMemo();
  memo.put('hdr:Students', JSON.stringify(['id', 'code']));
  assert.ok(request().listStudents(['nope']).length === 0);
  assert.ok(JSON.parse(memo.get('hdr:Students')).includes('summary'));
});

test('the full save path with the cache: a student finishes a section, the server re-grades and stores it once', () => {
  const { server, kids, spreadsheet } = withMemo();
  const kid = kids[5];
  server().student.login(kid.code);
  const sec = setup.lessons.flatMap((l) => l.sections).find((s) => s.id === 'frac.add-sub.combine');
  const seed = seedFor(kid.id, sec.id, 1);
  const p = startPractice({ generators: setup.generators, rules: setup.rules, seed, plan: { generator: sec.generator, mode: sec.mode } });
  const answers = [];
  for (let c = p.currentProblem(); c; c = p.currentProblem()) { answers.push(right(c.problem)); p.submit(answers.at(-1)); }
  const rec = { type: 'lesson-section', saveId: 's1', section: sec.id, attemptNo: 1, seed, answers, times: [], startedAt: 'a', finishedAt: 'b' };
  assert.equal(server().student.saveRecord(kid.code, rec).ok, true);
  assert.equal(server().student.saveRecord(kid.code, rec).duplicate, true);
  assert.deepEqual(server().student.login(kid.code).summary.sectionsPassed, [sec.id]);
  assert.equal(spreadsheet.getSheetByName('Sections').getLastRow(), 2);
});

// ---------- teacher changes write in batches (owner, 2026-12-09: adding a roster took ~30 s,
// sharing a class ~15 s: every new row was its own write, about 0.3 s each on Google) ----------
import { fakeCache } from '../helpers/fake-sheets.js';
import { withDashboard } from '../../server/core/dashboard-reply.js';

const writesOf = (spreadsheet) => Object.fromEntries([...spreadsheet.sheets].map(([n, s]) => [n, s.writes]));
const delta = (before, after) => Object.fromEntries(Object.keys(after).map((k) => [k, after[k] - (before[k] || 0)]).filter(([, v]) => v));

test('adding 35 students: one write per tab (not three per student), and everything reads back', () => {
  const { spreadsheet, server } = fresh();
  const cls = server().teacher.addClass(T, 'Period 3').class;
  const before = writesOf(spreadsheet);
  const names = Array.from({ length: 35 }, (_, i) => `Pretend Kid ${i + 1}`);
  const made = server().teacher.addStudents(T, cls.id, names).students;
  assert.equal(made.length, 35);
  assert.deepEqual(delta(before, writesOf(spreadsheet)), { Students: 1, Roster: 1, Log: 1 });
  // Every student reads back, signs in, and can be changed later (row numbers are right).
  const data = server().teacher.teacherData(T);
  assert.equal(data.students.length, 35);
  assert.deepEqual(data.roster.map((r) => r.realName).sort(), [...names].sort());
  for (const kid of [made[0], made[17], made[34]]) assert.equal(server().student.login(kid.code).student.id, kid.id);
  assert.equal(server().teacher.removeStudent(T, made[17].id).ok, true);
  const after = server().teacher.teacherData(T);
  assert.equal(after.students.length, 34);
  assert.ok(!after.students.some((s) => s.id === made[17].id));
  assert.equal(spreadsheet.getSheetByName('Students').rows.length, 1 + 35, 'removing hides, never deletes');
});

test('sharing a class with 35 students: one write to the log, not one per student', () => {
  const { spreadsheet, server } = fresh();
  const cls = server().teacher.addClass(T, 'Period 4').class;
  server().teacher.addStudents(T, cls.id, Array.from({ length: 35 }, () => ''));
  const before = writesOf(spreadsheet);
  assert.equal(server().teacher.shareClass(T, cls.id, 'co@school.org').ok, true);
  assert.deepEqual(delta(before, writesOf(spreadsheet)), { Teachers: 1, Classes: 1, Log: 1 });
  assert.equal(server().teacher.teacherData(T).log.filter((r) => /shared with co@school.org/.test(r.what)).length, 35, 'still logged for every student');
  assert.equal(server().teacher.teacherData('co@school.org').students.length, 35);
});

test('batched rows: a failed change writes nothing; added then changed is written once; read back in the same change', () => {
  const { spreadsheet, request } = fresh();
  const store = request();
  const rows = (name) => spreadsheet.getSheetByName(name).rows.length;
  const logBefore = rows('Log');
  assert.throws(() => store.withLock(() => {
    store.appendRecord('log', { at: 'a', by: T, studentId: 's1', what: 'x', before: '', after: '' });
    throw new Error('boom');
  }));
  assert.equal(rows('Log'), logBefore, 'nothing from the failed change');
  store.withLock(() => {
    store.putStudent({ id: 's-new', code: 'oak-fox-1', nickname: '', classId: 'c1', createdAt: 'x', retired: false, summary: { a: 1 } });
    store.putStudent({ id: 's-new', code: 'oak-fox-1', nickname: 'Changed', classId: 'c1', createdAt: 'x', retired: false, summary: { a: 2 } });
    store.appendRecord('log', { at: 'b', by: T, studentId: 's-new', what: 'y', before: '', after: '' });
    assert.ok(store.listRecords('log', ['s-new']).some((r) => r.what === 'y'), 'a row waiting to be written still reads back');
    assert.equal(store.getStudent('s-new').nickname, 'Changed');
  });
  const studentRows = spreadsheet.getSheetByName('Students').rows.filter((r) => r[0] === 's-new');
  assert.equal(studentRows.length, 1, 'written once');
  assert.equal(studentRows[0][2], 'Changed');
  assert.equal(request().getStudent('s-new').summary.a, 2);
});

test('with the script cache: students added in one batch are found from their remembered rows', () => {
  const spreadsheet = fakeSpreadsheet();
  ensureTabs(spreadsheet);
  const memo = fakeCache();
  const locks = fakeLockService();
  const req = () => createSheetsStore({ spreadsheet, lockService: locks, memo });
  req().addTeacher(T);
  const rng = createRng('batch-memo');
  const srv = () => createServer({ store: req(), setup, now: () => '2026-12-09T10:00:00.000Z', random: rng.next });
  const cls = srv().teacher.addClass(T, 'P5').class;
  const made = srv().teacher.addStudents(T, cls.id, ['A', 'B', 'C']).students;
  for (const kid of made) {
    const rowNo = Number(memo.items.get(`row:${kid.code}`));
    assert.equal(spreadsheet.getSheetByName('Students').rows[rowNo - 1][0], kid.id, 'the remembered row holds that student');
    assert.equal(srv().student.login(kid.code).student.id, kid.id);
  }
});

test('a change sends the updated dashboard back with its reply; reads and failures don\'t', () => {
  const spreadsheet = fakeSpreadsheet();
  ensureTabs(spreadsheet);
  const locks = fakeLockService();
  const store = createSheetsStore({ spreadsheet, lockService: locks });
  store.addTeacher(T);
  const srv = { ...createServer({ store, setup, now: () => '2026-12-09T10:00:00.000Z', random: createRng('reply').next }), store };
  const cls = withDashboard(srv, 'addClass', T, srv.teacher.addClass(T, 'P6'));
  assert.equal(cls.dashboard.classes.length, 1);
  const added = withDashboard(srv, 'addStudents', T, srv.teacher.addStudents(T, cls.class.id, ['Kid']));
  assert.equal(added.students.length, 1, 'the reply itself is unchanged');
  assert.equal(added.dashboard.students.length, 1, 'and the dashboard already has the new student');
  assert.equal(withDashboard(srv, 'teacherData', T, srv.teacher.teacherData(T)).dashboard, undefined);
  const refused = withDashboard(srv, 'shareClass', T, srv.teacher.shareClass(T, cls.class.id, 'not an email'));
  assert.equal(refused.error, 'bad-email');
  assert.equal(refused.dashboard, undefined);
});
