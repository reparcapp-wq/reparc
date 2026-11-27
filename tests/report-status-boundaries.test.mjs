import assert from "node:assert/strict";
import test, { after } from "node:test";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";
const root = fileURLToPath(new URL("..", import.meta.url));
const vite = await createServer({ configFile: false, appType: "custom", root, resolve: { alias: { "@": root } }, server: { middlewareMode: true, hmr: false } });
after(() => vite.close());
const t = await vite.ssrLoadModule("/lib/training.ts");
const reports = await vite.ssrLoadModule("/lib/daily-report.ts");
function fixture() {
  const data = t.emptyData();
  data.profile = { displayName: "Test", bodyweight: 75, unit: "kg", level: "experienced", gender: "man", programTrack: "current", goal: "balanced", equipment: "full", weightGoal: "maintain", weightTrackingEnabled: false };
  data.program.preferredWeekdays = [1, 2, 4, 5, 6];
  return data;
}
test("a scheduled day becomes missed only after its local date ends", () => {
  const data = fixture(), before = JSON.stringify(data);
  for (const [date, expected] of [["2026-11-26", "missed"], ["2026-11-27", "planned"], ["2026-11-28", "upcoming"], ["2026-11-29", "recovery"]]) {
    const report = reports.buildDailyReport(data, date, "2026-11-27");
    assert.equal(report.status, expected);
    assert.equal(report.sessions, 0);
    assert.equal(report.completedSets, 0);
  }
  assert.equal(reports.buildDailyReport(data, "2026-11-27", "2026-11-28").status, "missed");
  assert.equal(JSON.stringify(data), before);
});
test("daily report and adherence default to the local date across UTC midnight", context => {
  const data = fixture();
  data.setupCompletedAt = "2026-11-26T00:00:00Z";
  data.planHistory = [{ id: "setup", effectiveAt: data.setupCompletedAt, kind: "setup", programId: "phase1", week: 1, frequency: 5, preferredWeekdays: data.program.preferredWeekdays, track: "current", goal: "balanced", equipment: "full", status: "active" }];
  context.mock.timers.enable({ apis: ["Date"], now: new Date(2026, 10, 27, 0, 5) });
  try {
    assert.equal(reports.buildDailyReport(data, "2026-11-27").status, "planned");
    assert.equal(reports.buildScheduleAdherence(data, "2026-11-26", "2026-11-28").expectedSessions, 2);
  } finally { context.mock.timers.reset(); }
});
function session(data, id, date, scheduledDate, complete = false) {
  const day = t.programDays("phase1", 5)[0];
  const snapshot = t.buildSessionPlanSnapshot(data, day);
  const entries = Object.fromEntries(snapshot.exercises.map(e => [e.key, Array.from({ length: e.sets }, () => ({ w: "", r: "", rir: "" }))]));
  if (complete) for (const e of snapshot.exercises) entries[e.key] = entries[e.key].map(() => ({ w: "20", r: String(e.repLow), rir: "3" }));
  else entries[snapshot.exercises[0].key][0] = { w: "20", r: "10", rir: "3" };
  return { id, date, scheduledDate, dayId: day.id, programId: "phase1", unit: "kg", planSnapshot: snapshot, entries, completionStatus: complete ? "completed" : "partial", revision: 1, createdAt: `${date}T04:00:00Z`, updatedAt: `${date}T04:00:00Z` };
}
test("a partial make-up record is not labeled completed, but a finished one still is", () => {
  const data = fixture();
  data.sessions = [session(data, "makeup", "2026-11-27", "2026-11-26")];
  const before = JSON.stringify(data);
  const report = reports.buildDailyReport(data, "2026-11-26", "2026-11-27");
  assert.equal(report.status, "partial");
  assert.match(report.label, /Partially recorded on/);
  assert.equal(report.completedSets, 1);
  assert.equal(reports.buildDailyReport(data, "2026-11-27").sessions, 0, "Do not duplicate partial work on the performed date");
  assert.equal(t.sessionCalendarDates(data).get("makeup"), "2026-11-26", "Resume and reporting use the explicit make-up date");
  assert.equal(t.resolvedSessionScheduleDates(data).has("makeup"), false, "Filing an unfinished record does not fulfill the schedule");
  assert.equal(JSON.stringify(data), before);
  data.sessions = [session(data, "makeup", "2026-11-27", "2026-11-26", true)];
  assert.match(reports.buildDailyReport(data, "2026-11-26").label, /^Completed on/);
});
test("multiple saved sessions do not imply multiple completed workouts", () => {
  const data = fixture();
  data.sessions = [session(data, "one", "2026-11-27", "2026-11-27"), session(data, "two", "2026-11-27", "2026-11-27")];
  data.sessions[1].dayId = "LB";
  const report = reports.buildDailyReport(data, "2026-11-27");
  assert.equal(report.sessions, 2);
  assert.match(report.headline, /2 separate workouts were recorded/);
  assert.match(report.headline, /still unrecorded/);
  assert.doesNotMatch(report.headline, /were completed/);
});
