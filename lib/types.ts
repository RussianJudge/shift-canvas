export type ShiftKind = "DAY" | "NIGHT" | "OFF";
export type AppRole = "admin" | "leader" | "worker";

export const ROLE_LABELS: Record<AppRole, string> = {
  admin: "Admin",
  leader: "Leader",
  worker: "Worker",
};
export type MutualStatus =
  | "open"
  | "pending_leader_approval"
  | "accepted"
  | "withdrawn"
  | "cancelled"
  | "rejected";
export type TimeCodeUsageMode = "manual" | "projected_only" | "both";
export type TimeCodeWorkStatus = "working" | "off";

export type ScheduleCode = "601" | "602" | "603" | "604";

export const REQUIRED_SHIFT_CODES: ScheduleCode[] = ["601", "602", "603", "604"];

export interface OrganizationScope {
  companyId?: string;
  siteId?: string;
  businessAreaId?: string;
}

export interface OrganizationContext extends OrganizationScope {
  companyName: string;
  siteName: string;
  businessAreaName: string;
}

export interface AdminViewScope {
  activeSiteId?: string | null;
  activeBusinessAreaId?: string | null;
}

export interface ProductionUnit extends OrganizationScope {
  id: string;
  name: string;
  description: string;
}

export interface Competency extends OrganizationScope {
  id: string;
  code: string;
  label: string;
  colorToken: string;
  requiredStaff: number;
}

export interface TimeCode extends OrganizationScope {
  id: string;
  code: string;
  label: string;
  colorToken: string;
  usageMode: TimeCodeUsageMode;
  workStatus: TimeCodeWorkStatus;
}

/** An application account linked to an employee record. */
export interface EmployeeAccount {
  profileId: string;
  employeeId: string;
  email: string;
  role: AppRole;
}

export interface Employee extends OrganizationScope {
  id: string;
  firstName: string;
  lastName: string;
  email: string | null;
  name: string;
  role: string;
  scheduleId: string;
  competencyIds: string[];
}

export interface Schedule extends OrganizationScope {
  id: string;
  name: string;
  startDate: string;
  dayShiftDays: number;
  nightShiftDays: number;
  offDays: number;
  isActive: boolean;
  employees: Employee[];
  competencyIds: string[];
}

export interface StoredAssignment extends OrganizationScope {
  employeeId: string;
  scheduleId: string;
  date: string;
  competencyId: string | null;
  timeCodeId: string | null;
  notes?: string | null;
  shiftKind: ShiftKind;
  sourceType?: "schedule" | "sub-schedule" | "away-overtime";
  subScheduleId?: string | null;
  subScheduleName?: string | null;
  projectedCompetencyId?: string | null;
  projectedTimeCodeId?: string | null;
  awayScheduleId?: string | null;
  awayScheduleName?: string | null;
}

export interface SubSchedule extends OrganizationScope {
  id: string;
  name: string;
  summaryTimeCodeId: string;
  isArchived: boolean;
  competencyIds: string[];
  carryWorkersAcrossMonths: boolean;
}

export interface SubScheduleAssignment extends OrganizationScope {
  id: string;
  subScheduleId: string;
  employeeId: string;
  date: string;
  competencyId: string | null;
  timeCodeId: string | null;
  notes?: string | null;
}

export interface SubScheduleMember extends OrganizationScope {
  subScheduleId: string;
  employeeId: string;
}

export interface OvertimeClaim extends OrganizationScope {
  id: string;
  scheduleId: string | null;
  subScheduleId?: string | null;
  employeeId: string;
  competencyId: string | null;
  timeCodeId?: string | null;
  date: string;
  manualPostingId?: string | null;
}

export interface ManualOvertimePosting extends OrganizationScope {
  id: string;
  scheduleId: string | null;
  subScheduleId?: string | null;
  competencyId: string | null;
  timeCodeId?: string | null;
  slotCount: number;
  month: string;
  shiftKind: Exclude<ShiftKind, "OFF">;
  dates: string[];
  createdAt: string;
}

export interface MutualShiftApplication extends OrganizationScope {
  id: string;
  postingId: string;
  applicantEmployeeId: string;
  applicantEmployeeName: string;
  applicantScheduleId: string;
  applicantScheduleName: string;
  status: MutualStatus;
  dates: string[];
  shiftKinds: ShiftKind[];
  createdAt: string;
}

export interface MutualShiftPosting extends OrganizationScope {
  id: string;
  ownerEmployeeId: string;
  ownerEmployeeName: string;
  ownerScheduleId: string;
  ownerScheduleName: string;
  status: MutualStatus;
  dates: string[];
  shiftKinds: ShiftKind[];
  month: string;
  createdAt: string;
  acceptedApplicationId: string | null;
  ownerLeaderApprovedAt: string | null;
  ownerLeaderApprovedByName: string | null;
  applicantLeaderApprovedAt: string | null;
  applicantLeaderApprovedByName: string | null;
  applications: MutualShiftApplication[];
}

export interface CompletedSet extends OrganizationScope {
  scheduleId: string;
  month: string;
  startDate: string;
  endDate: string;
}

export interface AppNotification extends OrganizationScope {
  id: string;
  recipientEmployeeId: string;
  type: string;
  title: string;
  body: string;
  href: string | null;
  readAt: string | null;
  createdAt: string;
}

export interface AppSession extends OrganizationContext, AdminViewScope {
  profileId?: string;
  email: string;
  role: AppRole;
  displayName: string;
  scheduleId: string | null;
  employeeId: string | null;
  scheduleName: string | null;
}

export interface SchedulerSnapshot {
  month: string;
  schedules: Schedule[];
  unassignedEmployees: Employee[];
  productionUnits: ProductionUnit[];
  competencies: Competency[];
  timeCodes: TimeCode[];
  assignments: StoredAssignment[];
  projectedAssignments: StoredAssignment[];
  overtimeClaims: OvertimeClaim[];
  manualOvertimePostings: ManualOvertimePosting[];
  completedSets: CompletedSet[];
  subSchedules: SubSchedule[];
  subScheduleAssignments: SubScheduleAssignment[];
  subScheduleMembers: SubScheduleMember[];
}

export type GridEmployee = Pick<Employee, "id" | "firstName" | "lastName" | "name" | "role" | "scheduleId" | "competencyIds">;
export type GridSchedule = Pick<Schedule, "id" | "name" | "startDate" | "dayShiftDays" | "nightShiftDays" | "offDays" | "competencyIds"> & {
  employees: GridEmployee[];
};

export interface SchedulePageSnapshot extends Pick<SchedulerSnapshot, "month" | "competencies" | "timeCodes" | "completedSets"> {
  schedules: GridSchedule[];
  subSchedules: Pick<SubSchedule, "id" | "name" | "isArchived">[];
  scheduleEmployeeOrderBySchedule: Record<string, string[]>;
  visitorKeys: string[];
  claimsByScheduleDateCompetency: Record<string, OvertimeClaim[]>;
  selectedScheduleId: string | null;
  assignmentIndex: Record<string, { competencyId: string | null; timeCodeId: string | null; notes: string | null }>;
  projectedAssignmentIndex: Record<string, StoredAssignment>;
  completedSetDateKeys: string[];
}

export interface MutualSettings {
  maxShiftsPerPosting: number | null;
  postingHorizonMonths: number;
  requireLeaderApproval: boolean;
}

export interface SaveMutualSettingsInput {
  maxShiftsPerPosting: number | null;
  postingHorizonMonths: number;
  requireLeaderApproval: boolean;
}

export interface MutualsSnapshot {
  month: string;
  schedules: Schedule[];
  postings: MutualShiftPosting[];
  settings: MutualSettings;
}

export interface ProfileSnapshot {
  employee: Pick<Employee, "id" | "name"> | null;
  schedule: Pick<Schedule, "id" | "name" | "dayShiftDays" | "nightShiftDays" | "offDays"> | null;
  competencies: Pick<Competency, "id" | "code" | "colorToken">[];
}

export interface SaveAssignmentsInput {
  scheduleId: string;
  updates: StoredAssignment[];
}

export interface SaveScheduleEmployeeOrderInput {
  scheduleId: string;
  employeeIds: string[];
}

export interface CreateTemporaryLoanInput {
  employeeId: string;
  targetScheduleId: string;
  competencyId: string;
  dates: string[];
}

export interface CancelTemporaryLoanInput {
  loanId: string;
}

export interface ClaimOvertimePostingInput {
  scheduleId?: string | null;
  subScheduleId?: string | null;
  employeeId: string;
  competencyId?: string | null;
  timeCodeId?: string | null;
  coverageCompetencyId?: string | null;
  swapEmployeeId?: string | null;
  manualPostingId?: string | null;
  dates: string[];
  confirmedNightShiftTurnaround?: boolean;
}

export interface ReleaseOvertimePostingInput {
  scheduleId?: string | null;
  subScheduleId?: string | null;
  employeeId: string;
  competencyId?: string | null;
  timeCodeId?: string | null;
  dates: string[];
}

export interface CreateManualOvertimePostingInput {
  scheduleId?: string | null;
  subScheduleId?: string | null;
  competencyId?: string | null;
  timeCodeId?: string | null;
  slotCount: number;
  dates: string[];
}

export interface DeleteManualOvertimePostingInput {
  postingId: string;
}

export interface CreateMutualPostingInput {
  employeeId: string;
  dates: string[];
}

export interface ApplyToMutualPostingInput {
  postingId: string;
  employeeId: string;
  dates: string[];
}

export interface AcceptMutualApplicationInput {
  postingId: string;
  applicationId: string;
}

export interface ApproveMutualPostingInput {
  postingId: string;
  side: "owner" | "applicant";
}

export interface WithdrawMutualPostingInput {
  postingId: string;
}

export interface RejectMutualPostingInput {
  postingId: string;
}

export interface WithdrawMutualApplicationInput {
  postingId: string;
  applicationId: string;
}

export interface CancelAcceptedMutualInput {
  postingId: string;
}

export interface SetScheduleCompletionInput {
  scheduleId: string;
  month: string;
  startDate: string;
  endDate: string;
  isComplete: boolean;
}

export interface PersonnelUpdate {
  employeeId: string;
  firstName: string;
  lastName: string;
  email: string;
  role: string;
  scheduleId: string | null;
  competencyIds: string[];
}

export interface SavePersonnelInput {
  updates: PersonnelUpdate[];
  deletedEmployeeIds: string[];
}

export interface ScheduleUpdate {
  scheduleId: string;
  name: string;
  startDate: string;
  dayShiftDays: number;
  nightShiftDays: number;
  offDays: number;
  isActive: boolean;
}

export interface SaveSchedulesInput {
  updates: ScheduleUpdate[];
  deletedScheduleIds: string[];
}

export interface CompetencyUpdate {
  competencyId: string;
  code: string;
  label: string;
  colorToken: string;
  requiredStaff: number;
}

export interface SaveCompetenciesInput {
  updates: CompetencyUpdate[];
  deletedCompetencyIds: string[];
}

export interface SaveScheduleCompetenciesInput {
  scheduleId: string;
  competencyIds: string[];
}

export interface TimeCodeUpdate {
  timeCodeId: string;
  code: string;
  label: string;
  colorToken: string;
  usageMode: TimeCodeUsageMode;
  workStatus: TimeCodeWorkStatus;
}

export interface SaveTimeCodesInput {
  updates: TimeCodeUpdate[];
  deletedTimeCodeIds: string[];
}

export interface SubScheduleUpdate {
  subScheduleId: string;
  name: string;
  summaryTimeCodeId: string;
  isArchived: boolean;
  carryWorkersAcrossMonths: boolean;
}

export interface SaveSubSchedulesInput {
  updates: SubScheduleUpdate[];
}

export interface DeleteSubScheduleInput {
  subScheduleId: string;
}

export interface SaveSubScheduleCompetenciesInput {
  subScheduleId: string;
  competencyIds: string[];
}

export interface SaveSubScheduleMembersInput {
  subScheduleId: string;
  employeeIds: string[];
}

export interface SubScheduleAssignmentUpdate {
  subScheduleAssignmentId: string;
  employeeId: string;
  date: string;
  competencyId: string | null;
  timeCodeId: string | null;
  notes?: string | null;
}

export interface SaveSubScheduleAssignmentsInput {
  subScheduleId: string;
  updates: SubScheduleAssignmentUpdate[];
}
