import { offsetDate } from "../lib/mobile-calendar";
import type { MobileOvertimeCard } from "../lib/mobile-overtime";
import { dateRange, shiftCountText } from "./board-view";
export { postName } from "./board-view";

export type Filters = {
  team?: string;
  code?: string;
  shiftKind?: MobileOvertimeCard["shiftKind"];
};

export function filterCards(cards: MobileOvertimeCard[], filters: Filters) {
  return cards.filter(card =>
    (!filters.team || card.team === filters.team) &&
    (!filters.code || card.code === filters.code) &&
    (!filters.shiftKind || card.shiftKind === filters.shiftKind),
  );
}

// Dates are sorted by the server. Only collapse runs of consecutive calendar days.
export function cardDates(dates: string[]) {
  const runs: string[] = [];
  for (let i = 0; i < dates.length; i++) {
    const start = dates[i];
    while (i + 1 < dates.length && dates[i + 1] === offsetDate(dates[i], 1)) i++;
    runs.push(dateRange(start, dates[i]));
  }
  return runs.join(", ");
}

export function shiftCount({ dates, shiftKind }: MobileOvertimeCard) {
  return shiftCountText(dates.length, shiftKind);
}
