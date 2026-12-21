import assert from "node:assert/strict";
import test from "node:test";
import type { MobileMutuals, MutualPost } from "../lib/mobile-mutuals";
import { initialOfferMonth, mutualCards, mutualHeadings } from "../mobile/mutual-view";

const board: MobileMutuals = {
  year: "2027", today: "2026-12-15", limit: "2027-06-15",
  rotation: null, maximum: null, requiresApproval: true, posts: [], swaps: [],
};

test("mutual headings split at gaps, changes of shift kind and New Year", () => {
  const rows = mutualHeadings({
    dates: ["2026-12-30", "2026-12-31", "2027-01-01", "2027-01-02", "2027-01-04"],
    shiftKinds: ["DAY", "DAY", "DAY", "NIGHT", "NIGHT"],
  });
  assert.deepEqual(rows.map(row => [row.dates, row.badge]), [
    ["Dec 30 \u2013 31, 2026", "2 days"],
    ["Jan 1, 2027", "1 day"],
    ["Jan 2, 2027", "1 night"],
    ["Jan 4, 2027", "1 night"],
  ]);
});

test("shift picker starts within the site's posting window", () => {
  assert.equal(initialOfferMonth(board), "2027-01");
  assert.equal(initialOfferMonth(board, "2027-04-12"), "2027-04");
  assert.equal(initialOfferMonth(board, "2027-07-01"), "2027-06");
  assert.equal(initialOfferMonth({ ...board, year: "2025" }), "2026-12");
});

test("a mutual notification brings the selected approval to the top of My mutuals", () => {
  const data: MobileMutuals = {
    ...board,
    swaps: ["first", "second"].map(id => ({
      id, status: "pending_leader_approval", approvals: [], coverage: [], canReject: true,
    })),
  };
  assert.deepEqual(mutualCards(data, true, "second").map(row => row.id), ["second", "first"]);
  assert.deepEqual(mutualCards(data, true, "expired").map(row => row.id), ["first", "second"]);
  assert.deepEqual(mutualCards(data, false, "second"), []);
});

test("Open excludes my posts, while My mutuals includes my offers and swaps", () => {
  const post: MutualPost = {
    id: "other", team: "Shift 1", name: "Alex", dates: ["2027-01-05"], shiftKinds: ["DAY"],
    own: false, status: "open", canApply: true, offers: [], count: 0,
  };
  const data: MobileMutuals = {
    ...board,
    posts: [
      post,
      { ...post, own: true, id: "mine", canApply: false },
      { ...post, id: "applied", canApply: false, count: 1, offers: [
        { id: "offer", team: "Shift 2", name: "Sam", dates: ["2027-02-04"], shiftKinds: ["NIGHT"] },
      ] },
    ],
    swaps: [{ id: "swap", status: "accepted", coverage: [], approvals: [], canReject: false }],
  };
  assert.deepEqual(mutualCards(data, false).map(row => row.id), ["other", "applied"]);
  assert.deepEqual(mutualCards(data, true).map(row => row.id), ["mine", "swap", "applied"]);
});
