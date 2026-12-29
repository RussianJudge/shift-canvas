import type { ScopedDatabaseRow } from "./action-scope";
import type { AppRole } from "./types";

export type SessionProfile = ScopedDatabaseRow & {
  email: string;
  display_name: string;
  role: AppRole;
  employee_id: string | null;
  employee: (ScopedDatabaseRow & {
    id: string;
    schedule_id: string | null;
    shift: (ScopedDatabaseRow & { id: string; name: string }) | null;
  }) | null;
  company?: { name: string } | null;
  site?: { name: string; company_id: string } | null;
  area?: { name: string; site_id: string } | null;
};

function sameScope(profile: SessionProfile, row: ScopedDatabaseRow) {
  return row.company_id === profile.company_id && row.site_id === profile.site_id &&
    row.business_area_id === profile.business_area_id;
}

/** A missing link or unassigned employee is valid. A broken or out-of-scope join is not. */
export function resolveSessionSchedule(profile: SessionProfile) {
  const employee = profile.employee;
  if (profile.employee_id === null) return { id: null, name: null };
  if (!employee || employee.id !== profile.employee_id || !sameScope(profile, employee)) return null;
  if (employee.schedule_id === null) return { id: null, name: null };
  const shift = employee.shift;
  if (!shift || shift.id !== employee.schedule_id || !sameScope(profile, shift)) return null;
  return { id: shift.id, name: shift.name };
}
