import { offsetDate } from "../lib/mobile-calendar";
import type { MobileOvertimeCard } from "../lib/mobile-overtime";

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

const monthDay = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", timeZone: "UTC" });

// Dates are sorted by the server. Only collapse runs of consecutive calendar days.
export function cardDates(dates: string[]) {
  const runs: string[] = [];
  const format = (date: string) => monthDay.format(new Date(date + "T00:00:00Z"));
  for (let i = 0; i < dates.length; i++) {
    const start = dates[i];
    while (i + 1 < dates.length && dates[i + 1] === offsetDate(dates[i], 1)) i++;
    const end = dates[i];
    if (start === end) runs.push(format(start));
    else if (start.slice(0, 7) === end.slice(0, 7)) runs.push(format(start) + " – " + Number(end.slice(-2)));
    else runs.push(format(start) + " – " + format(end));
  }
  return runs.join(", ");
}

export function shiftCount({ dates, shiftKind }: MobileOvertimeCard) {
  const unit = shiftKind === "DAY" ? "day" : shiftKind === "NIGHT" ? "night" : "shift";
  return dates.length + " " + unit + (dates.length === 1 ? "" : "s");
}

export function postName(code: string) {
  return /^\d+$/.test(code) ? "Post " + code : code;
}
