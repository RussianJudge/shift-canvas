import assert from "node:assert/strict";
import test from "node:test";
import { metricsFixture } from "./metrics-fixture";
import {
  getTeamMetrics, getOvertimeMetricEntries,
  getTeamTimeCodeMetrics, getTeamFatigueMetrics, getQualifications, getQualifiedPeople,
  overtimeSummary, overtimeTeams, timeCodeSummary,
} from "../lib/metrics-summary";
import { getMetricsAnchorDate, getWindowStart, metricsRange } from "../lib/metrics";
import { getTransferSuggestions } from "../lib/metrics-transfer";

for (const month of ["2024-01", "2024-02", "2024-12"]) {
  test("Metrics reference: " + month, () => {
    const snapshot = metricsFixture(month);
    const history = { assignments: snapshot.assignments, claims: snapshot.overtimeClaims };
    const cards = overtimeSummary(snapshot, history);
    const times = timeCodeSummary(snapshot, history);
    const filtered = { teams: ["home"], competencies: ["a", "c"] };
    const visible = overtimeSummary(snapshot, history, filtered);
    for (const team of getQualifications(snapshot)) {
      for (const post of team.competencyMetrics) {
        const list = getQualifiedPeople(snapshot, team.scheduleId, post.competencyId);
        assert.equal(post.qualifiedPeople, list.length);
      }
    }
    const end = getMetricsAnchorDate(month);
    assert.equal(end, month + (month === "2024-02" ? "-29" : "-31"));
    for (const window of ["30d", "90d", "1y", "ytd"] as const) {
      const from = getWindowStart(end, window);
      const cells = snapshot.assignments.filter(row => row.date >= from);
      const entries = getOvertimeMetricEntries(snapshot, snapshot.overtimeClaims, cells);
      const teams = getTeamMetrics(snapshot, entries, end);
      assert.deepEqual(cards[window], teams.map(({ allOvertimePeople, ...card }) => card));
      assert.deepEqual(cards[window].map(team => team.incurredShifts), [4, 3]);
      assert.deepEqual(times[window].off.map(team => team.entryCount), [1, 1]);
      assert.deepEqual(times[window].work.map(team => team.entryCount), [1, 0]);
      assert.equal(visible[window].length, 1);
      const [card] = visible[window];
      assert.equal(card.overtimeShifts, 3);
      assert.equal(card.overtimeWorkers, 2);
      assert.deepEqual(card.topOvertimeCompetencies.map(post => post.code), ["A", "C"]);
      const [modal] = overtimeTeams(snapshot, history, from, end, filtered);
      assert.deepEqual(modal.allOvertimePeople.map(person => person.employeeName), ["Bob", "Cam"]);
      assert.equal(modal.allOvertimePeople.reduce((n, person) => n + person.claimedShifts, 0), card.overtimeShifts);
      assert.deepEqual(entries.map(e => [e.employeeId, e.competencyId, e.date.slice(-2)].join(":")),
        ["Amy:d:07", "Cam:c:08", "Zed:a:09", "Amy:b:08", "Bob::08", "Dan:d:11", "Bob:a:12"]);
      assert.deepEqual(teams.map(t => [t.overtimeShifts, t.overtimeWorkers, t.topCompetencyCode]),
        [[6, 4, "C"], [1, 1, "D"]]);
      assert.deepEqual(teams.map(t => t.shiftFragilityMetrics.map(m => m.riskScore.toFixed(3))),
        month === "2024-02"
          ? [["2.852", "2.827", "0.953"], ["2.819", "2.268", "2.262"]]
          : [["2.836", "2.811", "0.948"], ["2.803", "2.255", "2.249"]]);
      assert.deepEqual(teams[0].allOvertimePeople.map(person => person.claimedShifts), [2, 2, 1, 1]);
      assert.deepEqual(teams[1].topOvertimeCompetencies.map(p => p.code), ["A", "B", "D"]);
    }
    const fatigue = getTeamFatigueMetrics({ snapshot, month, assignmentHistory: snapshot.assignments, overtimeHistory: snapshot.overtimeClaims });
    assert.deepEqual(fatigue.map(t => [t.highestStreak, t.averageConsecutiveShifts]), [[5, 3.5], [3, 3]]);
    assert.deepEqual(getTeamTimeCodeMetrics(snapshot, snapshot.assignments, "off").map(t => t.topPeople[0].employeeName),
      ["Amy", "unknown"]);
    assert.deepEqual(getTransferSuggestions({
      snapshot, sourceScheduleId: "home", targetScheduleId: "away", selectedCompetencyIds: ["a", "b"],
    }).map(s => s.employeeName), ["Amy"]);
  });
}

test("Jan 1 evidence cap, leap-year rolling cutoff and window-local transfer inference", () => {
  const january = metricsFixture("2024-01");
  assert.equal(metricsRange(january.month).recentStart, "2024-01-01");
  assert.equal(metricsRange("2024-03").recentStart, "2024-01-31");
  const claim = { ...january.overtimeClaims[0], date: "2023-12-31" };
  const jan = overtimeSummary(january, { assignments: [], claims: [claim] });
  assert.ok(Object.values(jan).every(teams => teams.every(team => team.overtimeShifts === 0)));
  const snapshot = metricsFixture();
  const dec = overtimeSummary(snapshot, { assignments: [], claims: [{ ...claim, date: "2024-01-01" }] });
  assert.equal(dec["1y"][0].overtimeShifts, 0);
  assert.equal(dec.ytd[0].overtimeShifts, 1);
  const away = snapshot.assignments[0];
  const home = { ...away, scheduleId: "home", date: "2024-11-01" };
  const teams = overtimeSummary(snapshot, { assignments: [home, away], claims: [] });
  assert.equal(teams["30d"][1].incurredShifts, 0);
  assert.equal(teams["90d"][1].incurredShifts, 1);
});

test("filter before ranking: fourth post enters the top three for both worked-team reports", () => {
  const snapshot = metricsFixture();
  const claims = ["a", "b", "c", "d"].flatMap((competencyId, i) =>
    Array.from({ length: 4 - i }, (_, j) => ({
      employeeId: "Amy", scheduleId: "away", competencyId, date: "2024-12-" + (10 + i * 4 + j),
    }))
  );
  const filtered = overtimeSummary(snapshot, { assignments: [], claims }, { teams: null, competencies: ["b", "c", "d"] });
  const [home, away] = filtered["30d"];
  assert.equal(home.overtimeShifts, 6);
  assert.equal(away.incurredShifts, 6);
  assert.deepEqual(away.topOvertimeCompetencies.map(p => p.code), ["B", "C", "D"]);
  assert.deepEqual(away.shiftFragilityMetrics.map(p => p.code), ["B", "C", "D"]);
  assert.equal(away.shiftFragilityMetrics[0].lastClaimDate, "2024-12-16");
  assert.equal(away.shiftFragilityMetrics[1].lastClaimDate, "2024-12-19");
});
