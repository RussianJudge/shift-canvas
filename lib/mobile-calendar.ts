import { buildUpcomingAssignments, type PersonalDay } from "./personal-schedule";

export type MobileDay = Pick<PersonalDay, "date" | "shiftKind" | "shiftLabel" | "code" | "colorToken" | "isWorking"> & {
  detail: string | null;
  workTeam?: string;
};

export type MobileRosterRow = {
  name: string;
  role: string;
  borrowed: boolean;
  week: Pick<MobileDay, "code" | "colorToken">[];
};

export type MobileTeam = { id: string; name: string };

export type MobileSchedule = {
  weekStart: string;
  displayName: string;
  teamName: string | null;
  // Optional while older deployments still serve the home-only response.
  teamId?: string | null;
  homeTeamId?: string | null;
  teams?: MobileTeam[];
  hasPersonal?: boolean;
  // Older servers only send personal shifts, which can differ from the crew's rotation.
  teamWeek?: MobileDay["shiftKind"][];
  personal: MobileDay[] | null;
  roster: MobileRosterRow[];
};

const siteDate = new Intl.DateTimeFormat("en-CA", {
  year: "numeric", month: "2-digit", day: "2-digit", timeZone: "America/Edmonton",
});

export function siteToday(now = new Date()) {
  const parts = siteDate.formatToParts(now);
  return ["year", "month", "day"].map(type => parts.find(part => part.type === type)?.value).join("-");
}

export function offsetDate(date: string, delta: number) {
  const day = new Date(date + "T00:00:00Z");
  day.setUTCDate(day.getUTCDate() + delta);
  return day.toISOString().slice(0, 10);
}

export function startOfWeek(date: string) {
  return offsetDate(date, -((new Date(date + "T00:00:00Z").getUTCDay() + 6) % 7));
}

export function isWeekStart(value: string | null): value is string {
  if (!value || !/^20\d{2}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(value + "T00:00:00Z");
  return date.getUTCDay() === 1 && date.toISOString().slice(0, 10) === value;
}

export function selectMobileDay(data: MobileSchedule, date: string) {
  const week = data.personal?.slice(0, 7) ?? Array.from({ length: 7 }, (_, i): MobileDay => ({
    date: offsetDate(data.weekStart, i), shiftKind: "OFF", shiftLabel: "", code: "",
    detail: null, colorToken: "", isWorking: false,
  }));
  const index = week.findIndex(day => day.date === date);
  const team = data.roster.flatMap(row => {
    const cell = row.week[index];
    if (!cell || (row.borrowed && !cell.code)) return [];
    return [{ name: row.name, role: row.role, ...cell }];
  });
  const upcoming = buildUpcomingAssignments({
    days: (data.personal ?? []).slice(index + 1, index + 15).map(day => ({ ...day, isOutsideMonth: false })),
    fromDate: date, limit: 14,
  });
  return { week, day: week[index], team, teamShift: data.teamWeek?.[index], upcoming };
}
