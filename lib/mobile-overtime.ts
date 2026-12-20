// Wire contract only. The device never supplies employee, target, or assignment IDs.
export type MobileOvertimeCard = {
  id: string;
  team: string;
  dates: string[];
  shiftKind: "DAY" | "NIGHT" | null;
  code: string;
  label: string;
  coverageCode: string | null;
  openSlots: number;
  blockedReason: string | null;
  needsConfirmation: boolean;
};

export type MobileOvertime = {
  month: string;
  months: string[];
  linked: boolean;
  available: MobileOvertimeCard[];
  claims: MobileOvertimeCard[];
};

export type MobileOvertimeChange = {
  month: string;
  action: "claim" | "release";
  id: string;
  confirmedNightShiftTurnaround?: boolean;
};
