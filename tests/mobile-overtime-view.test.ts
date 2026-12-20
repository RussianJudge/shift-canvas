import assert from "node:assert/strict";
import test from "node:test";
import type { MobileOvertimeCard } from "../lib/mobile-overtime";
import { cardDates, filterCards, postName, shiftCount } from "../mobile/overtime-view";

const day: MobileOvertimeCard = {
  id: "first", team: "Shift 2", code: "13", label: "Post 13", shiftKind: "DAY",
  dates: ["2026-12-21", "2026-12-22", "2026-12-23"], openSlots: 1,
  blockedReason: null, coverageCode: null, needsConfirmation: false,
};
const night: MobileOvertimeCard = {
  ...day, id: "night", shiftKind: "NIGHT", dates: ["2026-12-24"], code: "07", coverageCode: "13",
};
const conflict = { ...day, id: "blocked", team: "Shift 4", blockedReason: "Conflicting assignment" };

test("overtime dates compress only consecutive shifts, even across calendar boundaries", () => {
  assert.equal(cardDates(day.dates), "Dec 21 – 23");
  assert.equal(cardDates(night.dates), "Dec 24");
  assert.equal(cardDates(["2026-12-21", "2026-12-23", "2026-12-24"]), "Dec 21, Dec 23 – 24");
  assert.equal(cardDates(["2026-12-31", "2027-01-01"]), "Dec 31 – Jan 1");
  assert.equal(cardDates(["2028-02-28", "2028-03-01"]), "Feb 28, Mar 1");
});

test("shift badges preserve counts and distinguish time codes and unknown shift kinds", () => {
  assert.equal(shiftCount(day), "3 days");
  assert.equal(shiftCount(night), "1 night");
  assert.equal(shiftCount({ ...night, shiftKind: null }), "1 shift");
  assert.equal(postName("07"), "Post 07");
  assert.equal(postName("TR"), "TR");
  assert.equal(postName("Post 07"), "Post 07");
});

test("filters combine without changing date order, eligibility, or transfer roles", () => {
  const cards = [day, conflict, night];
  assert.deepEqual(filterCards(cards, { code: "13" }), [day, conflict]);
  assert.deepEqual(filterCards(cards, { team: "Shift 2", code: "07", shiftKind: "NIGHT" }), [night]);
  assert.deepEqual(filterCards(cards, { team: "Shift 4", shiftKind: "NIGHT" }), []);
  assert.deepEqual(filterCards(cards, {}), [day, conflict, night]);
});
