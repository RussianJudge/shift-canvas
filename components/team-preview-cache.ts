"use client";

import { createTeamPreviewCache } from "@/lib/team-schedule-preview";

// Used only by client effects and event handlers, never during a server render.
export const teamPreviewCache = createTeamPreviewCache();
