import type { MobileMutuals, MutualShifts } from "../lib/mobile-mutuals";
import { offsetDate } from "../lib/mobile-calendar";
import { dateRange, shiftCountText } from "./board-view";

export function mutualCards(board: MobileMutuals, mine: boolean, reviewId?: string) {
  if (!mine) return board.posts.filter(post => !post.own);
  const cards = [
    ...board.posts.filter(post => post.own),
    ...board.swaps.filter(swap => swap.status === "pending_leader_approval"),
    ...board.swaps.filter(swap => swap.status === "accepted"),
    ...board.posts.filter(post => !post.own && post.offers.length > 0),
    ...board.swaps.filter(swap => swap.status === "completed"),
  ];
  const review = cards.findIndex(card => card.id === reviewId && card.status === "pending_leader_approval");
  if (review > 0) cards.unshift(...cards.splice(review, 1));
  return cards;
}

// Collapse consecutive dates only when every day in the run is the same kind.
export function mutualHeadings({ dates, shiftKinds }: MutualShifts) {
  const headings = [];
  for (let i = 0; i < dates.length; i++) {
    const start = dates[i];
    const shiftKind = shiftKinds[i];
    const first = i;
    while (i + 1 < dates.length && dates[i + 1] === offsetDate(dates[i], 1) &&
      shiftKinds[i + 1] === shiftKind && dates[i + 1].slice(0, 4) === start.slice(0, 4)) i++;
    headings.push({
      dates: dateRange(start, dates[i]) + ", " + start.slice(0, 4),
      shiftKind, badge: shiftCountText(i - first + 1, shiftKind),
    });
  }
  return headings;
}

export function shiftDescription(shifts: MutualShifts) {
  return mutualHeadings(shifts).map(item => item.dates + " · " + item.badge).join("\n");
}

export function initialOfferMonth(board: MobileMutuals, date?: string) {
  const preferred = date?.slice(0, 7) ?? (board.year === board.today.slice(0, 4)
    ? board.today.slice(0, 7) : board.year + "-01");
  if (preferred < board.today.slice(0, 4) + "-01") return board.today.slice(0, 7);
  return preferred > board.limit.slice(0, 7) ? board.limit.slice(0, 7) : preferred;
}
