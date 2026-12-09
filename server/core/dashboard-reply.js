// After a teacher's change, send the updated dashboard back in the same reply, so the page
// doesn't have to call the server again (on Google each call costs a second or more before any
// work starts). srv: createServer() output plus its store. Reads are left alone.

export const READ_CALLS = ['teacherData', 'studentDetail'];

export function withDashboard(srv, name, email, res) {
  if (READ_CALLS.includes(name) || !res || !res.ok) return res;
  srv.store.forget(); // read the data as it is after the change
  const dashboard = srv.teacher.teacherData(email);
  return dashboard && !dashboard.error ? { ...res, dashboard } : res;
}
