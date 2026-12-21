// backend/scripts/reports-e2e-shared.ts
// Shared constants and helpers for the Reports E2E fixture / verify / live scripts.
// Test-data setup only; not part of the application runtime.

import "dotenv/config";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const DAY_MS = 24 * 60 * 60 * 1000;
export const HOUR_MS = 60 * 60 * 1000;

export const E2E_ORG_A = {
  id: "e2e-org-a",
  name: "Zero Plus E2E — Behavior Enabled",
  slug: "zero-plus-e2e-behavior-enabled",
  ownerId: "e2e-user-a-owner",
  ownerEmail: "owner.behavior-enabled@e2e.zero-plus.test",
  policyId: "e2e-policy-a",
  groupId: "e2e-group-a-full",
  membershipId: "e2e-membership-a",
  serverIds: ["e2e-srv-a-alpha", "e2e-srv-a-beta"] as const,
  domains: ["alpha.e2e.zero-plus.test", "beta.e2e.zero-plus.test"] as const,
} as const;

export const E2E_ORG_B = {
  id: "e2e-org-b",
  name: "Zero Plus E2E — Behavior Disabled",
  slug: "zero-plus-e2e-behavior-disabled",
  ownerId: "e2e-user-b-owner",
  ownerEmail: "owner.behavior-disabled@e2e.zero-plus.test",
  policyId: "e2e-policy-b",
  groupId: "e2e-group-b-full",
  membershipId: "e2e-membership-b",
  serverIds: ["e2e-srv-b-gamma"] as const,
  domains: ["gamma.e2e.zero-plus.test"] as const,
} as const;

export const E2E_ORG_C = {
  id: "e2e-org-c",
  name: "Zero Plus E2E — Insufficient Data",
  slug: "zero-plus-e2e-insufficient-data",
  ownerId: "e2e-user-c-owner",
  ownerEmail: "owner.insufficient-data@e2e.zero-plus.test",
  policyId: "e2e-policy-c",
  groupId: "e2e-group-c-full",
  membershipId: "e2e-membership-c",
  serverIds: ["e2e-srv-c-delta"] as const,
  domains: ["delta.e2e.zero-plus.test"] as const,
} as const;

export const ALL_E2E_ORGS = [E2E_ORG_A, E2E_ORG_B, E2E_ORG_C] as const;

export interface E2EPeriod {
  nowIso: string;
  /** 14 calendar days ending yesterday (UTC), inclusive. */
  periodStart: string;
  periodEnd: string;
  prevPeriodStart: string;
  prevPeriodEnd: string;
  /** 10 UTC day starts (ISO) ending yesterday, used for behavior aggregates. */
  behaviorDays: string[];
}

export interface E2EState {
  createdAt: string;
  period: E2EPeriod;
  organizations: {
    A: { id: string; name: string; slug: string; ownerId: string; ownerEmail: string };
    B: { id: string; name: string; slug: string; ownerId: string; ownerEmail: string };
    C: { id: string; name: string; slug: string; ownerId: string; ownerEmail: string };
  };
  expected: {
    orgACurrentEvents: number;
    orgAPreviousEvents: number;
    orgBCurrentEvents: number;
    orgBPreviousEvents: number;
    orgATotalVisits: number;
    orgBTotalVisits: number;
  };
}

const STATE_FILE = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  ".reports-e2e-state.json",
);

export function computeE2EPeriod(now: Date = new Date()): E2EPeriod {
  const todayStartUtc = Date.UTC(
    now.getUTCFullYear(),
    now.getUTCMonth(),
    now.getUTCDate(),
  );
  const yesterdayStart = todayStartUtc - DAY_MS;
  const periodEnd = new Date(yesterdayStart + DAY_MS - 1000); // yesterday 23:59:59Z
  const periodStart = new Date(yesterdayStart - 13 * DAY_MS); // 14 days inclusive
  const durationMs = periodEnd.getTime() - periodStart.getTime();
  const prevPeriodEnd = new Date(periodStart.getTime());
  const prevPeriodStart = new Date(periodStart.getTime() - durationMs);
  const behaviorDays = Array.from({ length: 10 }, (_, i) =>
    new Date(yesterdayStart - (9 - i) * DAY_MS).toISOString(),
  );
  return {
    nowIso: now.toISOString(),
    periodStart: periodStart.toISOString(),
    periodEnd: periodEnd.toISOString(),
    prevPeriodStart: prevPeriodStart.toISOString(),
    prevPeriodEnd: prevPeriodEnd.toISOString(),
    behaviorDays,
  };
}

export function saveE2EState(state: E2EState): void {
  fs.writeFileSync(STATE_FILE, `${JSON.stringify(state, null, 2)}\n`, "utf8");
}

export function loadE2EState(): E2EState {
  if (!fs.existsSync(STATE_FILE)) {
    throw new Error(
      "E2E state file not found. Run reports-e2e-fixtures.ts first.",
    );
  }
  return JSON.parse(fs.readFileSync(STATE_FILE, "utf8")) as E2EState;
}

/** UTC midnight of the day containing `date`. */
export function utcDayStart(date: Date): Date {
  return new Date(
    Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()),
  );
}
