import assert from "node:assert/strict";
import { test } from "node:test";
import {
  addDays,
  computeCycle,
  getDayInfo,
  getFertileWindow,
  groupPeriods,
} from "../lib/cycle-stats.ts";

const days = (start, n) =>
  Object.fromEntries(
    Array.from({ length: n }, (_, i) => [addDays(start, i), true]),
  );

test("date arithmetic crosses months, leap years and DST", () => {
  assert.equal(addDays("2028-02-28", 1), "2028-02-29");
  assert.equal(addDays("2026-12-31", 1), "2027-01-01");
  assert.equal(addDays("2026-03-07", 2), "2026-03-09");
});

test("one missed day stays in the same period, two split it", () => {
  assert.deepEqual(groupPeriods(["2026-01-03", "2026-01-01"]), [
    { start: "2026-01-01", end: "2026-01-03", length: 3 },
  ]);
  assert.equal(groupPeriods(["2026-01-01", "2026-01-04"]).length, 2);
});

test("averages cycle and period length from history", () => {
  const logged = {
    ...days("2026-01-01", 4),
    ...days("2026-01-31", 6),
    ...days("2026-03-04", 5),
  };
  const s = computeCycle(logged, { today: "2026-03-20" });
  assert.equal(s.cycleLength, 31);
  assert.equal(s.periodLength, 5);
  assert.equal(s.predictedStarts[0], "2026-04-04");
  assert.equal(s.daysLate, 0);
});

test("a missed month does not distort the cycle length", () => {
  const logged = { ...days("2026-01-01", 5), ...days("2026-03-01", 5) };
  const s = computeCycle(logged, { today: "2026-03-10", baseCycleLength: 30 });
  assert.equal(s.cycleLength, 30);
});

test("an ongoing period predicts its remaining days", () => {
  const s = computeCycle(days("2026-05-01", 2), { today: "2026-05-02" });
  assert.equal(s.periodLength, 5);
  assert.ok(s.predictedDates["2026-05-05"]);
  assert.ok(!s.predictedDates["2026-05-06"]);
});

test("late period is reported and not painted in the past", () => {
  const logged = days("2026-01-01", 5);
  const s = computeCycle(logged, { today: "2026-02-01" });
  assert.equal(s.daysLate, 3);
  assert.equal(s.predictedStarts[0], "2026-02-26");
  assert.ok(!s.predictedDates["2026-01-29"]);
  const info = getDayInfo("2026-02-01", logged, s);
  assert.equal(info.cycleDay, 32);
  assert.equal(info.phase, "luteal");
});

test("due today is not late", () => {
  const s = computeCycle(days("2026-01-01", 5), { today: "2026-01-29" });
  assert.equal(s.daysLate, 0);
  assert.equal(s.predictedStarts[0], "2026-01-29");
});

test("phases follow ovulation 14 days before the next period", () => {
  const logged = days("2026-01-01", 5);
  const s = computeCycle(logged, { today: "2026-01-06" });
  const phase = (d) => getDayInfo(d, logged, s).phase;
  assert.equal(phase("2026-01-03"), "menstrual");
  assert.equal(phase("2026-01-10"), "follicular");
  assert.equal(phase("2026-01-15"), "ovulation");
  assert.equal(phase("2026-01-20"), "luteal");
  assert.equal(phase("2026-01-30"), "menstrual");
  assert.equal(getDayInfo("2026-01-06", logged, s).daysUntilPeriod, 23);
  assert.deepEqual(getFertileWindow(s), {
    start: "2026-01-10",
    ovulation: "2026-01-15",
    end: "2026-01-16",
  });
});

test("future and empty data are ignored", () => {
  const s = computeCycle(days("2026-06-01", 3), { today: "2026-01-01" });
  assert.equal(s.periods.length, 0);
  assert.deepEqual(s.predictedStarts, []);
  assert.equal(getFertileWindow(s), null);
  assert.equal(getDayInfo("2026-01-01", {}, s).cycleDay, null);
});
