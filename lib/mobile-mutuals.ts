import type { Schedule, ShiftKind } from "./types";

export type MutualShifts = { dates: string[]; shiftKinds: ShiftKind[] };
export type MutualOffer = MutualShifts & { id: string; name: string; team: string };
export type MutualPost = MutualShifts & {
  id: string;
  status: "open";
  team: string;
  name: string;
  own: boolean;
  canApply: boolean;
  count: number;
  // Only the owner gets all offers. Applicants see only their own.
  offers: MutualOffer[];
};

export type ApprovalSide = "owner" | "applicant";
export type MutualSwap = {
  id: string;
  status: "pending_leader_approval" | "accepted" | "completed";
  coverage: (MutualShifts & { worker: string; team: string })[];
  approvals: { side: ApprovalSide; team: string; approved: boolean; canApprove: boolean }[];
  canReject: boolean;
};

export type MobileMutuals = {
  year: string;
  today: string;
  limit: string;
  maximum: number | null;
  requiresApproval: boolean;
  rotation: Pick<Schedule, "name" | "startDate" | "dayShiftDays" | "nightShiftDays" | "offDays"> | null;
  posts: MutualPost[];
  swaps: MutualSwap[];
};

export type MutualAction =
  | { action: "create"; dates: string[] }
  | { action: "apply"; id: string; dates: string[] }
  | { action: "accept" | "withdraw"; id: string; offerId: string }
  | { action: "cancel"; id: string }
  | { action: "reject"; id: string }
  | { action: "approve"; id: string; side: ApprovalSide };

export type MobileMutualChange = MutualAction & { year: string };
