import assert from "node:assert/strict";
import test from "node:test";
import type { MobileInbox, MobileNotification } from "../lib/mobile-notifications";
import { inboxSections, updateInbox } from "../mobile/notification-view";

const now = "2026-12-22T19:00:00Z";
const today = "2026-12-22";
const item: MobileNotification = {
  id: "a", type: "schedule_loan", title: "Loan", body: "Schedule change",
  readAt: null, createdAt: now, destination: null,
};
const inbox: MobileInbox = {
  linked: true, unread: 2,
  items: [
    item,
    { ...item, id: "b", createdAt: "2026-12-22T05:00:00Z" },
    { ...item, id: "c", createdAt: "2026-12-07T22:00:00Z", readAt: now },
  ],
};

test("inbox groups late-night notices by business date, not the UTC day", () => {
  const groups = inboxSections(inbox, false, today);
  assert.deepEqual(groups.map(section => [section.title, section.data[0].id]),
    [["Today", "a"], ["Earlier this week", "b"], ["Older", "c"]]);
  assert.equal(inboxSections(inbox, true, today).length, 2);
});

test("opening twice or clearing a read notification never double-counts", () => {
  const read = { action: "read", id: "a" } as const;
  const first = updateInbox(inbox, read, now);
  assert.equal(first.unread, 1);
  assert.equal(inbox.items[0].readAt, null);
  assert.deepEqual(updateInbox(first, read, now), first);
  const cleared = updateInbox(first, { action: "dismiss", id: "a" }, now);
  assert.equal(cleared.unread, 1);
  assert.deepEqual(cleared.items.map(row => row.id), ["b", "c"]);
  assert.equal(updateInbox(cleared, { action: "dismiss", id: "b" }, now).unread, 0);
});

test("mark all clears even an unread count larger than the loaded list", () => {
  const updated = updateInbox({ ...inbox, unread: 130 }, { action: "readAll" }, now);
  assert.equal(updated.unread, 0);
  assert.equal(updated.items.length, 3);
  assert.deepEqual(inboxSections(updated, true, today), []);
});
