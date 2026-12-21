// backend/scripts/reports-e2e-verify.ts
// Phase 4 — fixture quality + isolation verification (read-only).
// Builds REAL ReportContext objects through buildReportContext() against the
// live Neon test database and verifies org scoping, permissions, behavior
// states and cross-org isolation. MUST pass before any live Gemini request.
//
// Run: node --import tsx scripts/reports-e2e-verify.ts

import "dotenv/config";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PrismaClient } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";

import { PERMISSION_CATALOG } from "../src/lib/permissions.js";
import { loadUserAuthState } from "../src/lib/authState.js";
import {
  buildReportContext,
  ReportContextError,
  type ReportContext,
  type ReportContextActor,
  type ReportContextPrisma,
  type BuildReportContextOptions,
} from "../src/modules/reports/reports.context.js";
import {
  E2E_ORG_A,
  E2E_ORG_B,
  E2E_ORG_C,
  loadE2EState,
  type E2EState,
} from "./reports-e2e-shared.js";

const prisma = new PrismaClient({
  adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL }),
});

interface Check {
  section: string;
  name: string;
  pass: boolean;
  detail?: string;
}

const checks: Check[] = [];
function check(
  section: string,
  name: string,
  pass: boolean,
  detail?: unknown,
): void {
  let rendered: string | undefined;
  if (detail !== undefined) {
    rendered = typeof detail === "string" ? detail : JSON.stringify(detail);
  }
  checks.push({ section, name, pass: !!pass, detail: rendered });
}

function sorted(values: readonly string[]): string[] {
  return [...values].sort();
}

function countBy<T>(
  rows: readonly T[],
  pick: (row: T) => string,
): Record<string, number> {
  const out: Record<string, number> = {};
  for (const row of rows) {
    const key = pick(row);
    out[key] = (out[key] ?? 0) + 1;
  }
  return out;
}

function sameCounts(
  actual: Record<string, number>,
  expected: Record<string, number>,
): boolean {
  const keys = new Set([...Object.keys(actual), ...Object.keys(expected)]);
  for (const key of keys) {
    if ((actual[key] ?? 0) !== (expected[key] ?? 0)) return false;
  }
  return true;
}

function sameSet(a: readonly string[], b: readonly string[]): boolean {
  return JSON.stringify(sorted(a)) === JSON.stringify(sorted(b));
}

const OWNER_ACTOR_KEYS = [
  "reports:view",
  "reports:create",
  "reports:delete",
  "behavior:view",
  "behavior:snippet",
  "behavior:manage",
] as const;

const FIXTURE_RAW_IPS = [
  "203.0.113.10",
  "203.0.113.11",
  "203.0.113.12",
  "203.0.113.13",
  "203.0.113.20",
  "198.51.100.23",
  "198.51.100.50",
  "198.51.100.51",
  "198.51.100.20",
  "192.0.2.44",
] as const;

const SENSITIVE_KEYS = [
  "originIp",
  "agentToken",
  "agentTokenHash",
  "verificationToken",
  "trackingId",
  "passwordHash",
  "tunnelPublicKey",
  "tunnelPeerIp",
] as const;

const EMAILS = [
  E2E_ORG_A.ownerEmail,
  E2E_ORG_B.ownerEmail,
  E2E_ORG_C.ownerEmail,
] as const;

async function main(): Promise<void> {
  const state: E2EState = loadE2EState();
  const periodStart = new Date(state.period.periodStart);
  const periodEnd = new Date(state.period.periodEnd);
  const prevStart = new Date(state.period.prevPeriodStart);
  const prevEnd = new Date(state.period.prevPeriodEnd);

  const orgIds = [E2E_ORG_A.id, E2E_ORG_B.id, E2E_ORG_C.id];
  const ownerIds = [
    E2E_ORG_A.ownerId,
    E2E_ORG_B.ownerId,
    E2E_ORG_C.ownerId,
  ];

  // ================================================================
  // 1) Read back created records
  // ================================================================
  const [
    orgs,
    users,
    groups,
    memberships,
    policies,
    servers,
    events,
    reputations,
    challengeLogs,
    daily,
    pages,
    transitions,
    clicks,
    reports,
  ] = await Promise.all([
    prisma.organization.findMany({ where: { id: { in: orgIds } } }),
    prisma.user.findMany({ where: { id: { in: ownerIds } } }),
    prisma.permissionGroup.findMany({
      where: { organizationId: { in: orgIds } },
    }),
    prisma.groupMembership.findMany({
      where: { userId: { in: ownerIds } },
      include: { group: true, user: true },
    }),
    prisma.policy.findMany({ where: { organizationId: { in: orgIds } } }),
    prisma.server.findMany({ where: { organizationId: { in: orgIds } } }),
    prisma.securityEvent.findMany({
      where: { organizationId: { in: orgIds } },
      orderBy: { createdAt: "asc" },
    }),
    prisma.reputationEntry.findMany({
      where: { organizationId: { in: orgIds } },
      orderBy: { id: "asc" },
    }),
    prisma.challengeLog.findMany({
      where: { organizationId: { in: orgIds } },
      orderBy: { id: "asc" },
    }),
    prisma.behaviorDailyStat.findMany({
      where: { serverId: { in: [...E2E_ORG_A.serverIds, ...E2E_ORG_B.serverIds, ...E2E_ORG_C.serverIds] } },
    }),
    prisma.behaviorPageStat.findMany({
      where: { serverId: { in: [...E2E_ORG_A.serverIds, ...E2E_ORG_B.serverIds, ...E2E_ORG_C.serverIds] } },
    }),
    prisma.behaviorTransitionStat.findMany({
      where: { serverId: { in: [...E2E_ORG_A.serverIds, ...E2E_ORG_B.serverIds, ...E2E_ORG_C.serverIds] } },
    }),
    prisma.behaviorClickStat.findMany({
      where: { serverId: { in: [...E2E_ORG_A.serverIds, ...E2E_ORG_B.serverIds, ...E2E_ORG_C.serverIds] } },
    }),
    prisma.report.findMany({
      where: { organizationId: { in: orgIds } },
      select: { id: true, organizationId: true, status: true, title: true },
    }),
  ]);

  // ---- Organizations
  check("readback", "3 E2E organizations exist with expected names/slugs", orgs.length === 3 && [E2E_ORG_A, E2E_ORG_B, E2E_ORG_C].every((o) => {
    const row = orgs.find((x) => x.id === o.id);
    return !!row && row.name === o.name && row.slug === o.slug && row.isActive;
  }), orgs.map((o) => ({ id: o.id, name: o.name, slug: o.slug, plan: o.plan, isActive: o.isActive })));

  // ---- Users
  check("readback", "3 OWNER users exist, one per org, active, passkey-only (no passwordHash)", users.length === 3 && [E2E_ORG_A, E2E_ORG_B, E2E_ORG_C].every((o) => {
    const row = users.find((u) => u.id === o.ownerId);
    return !!row && row.role === "OWNER" && row.isActive && row.organizationId === o.id && row.passwordHash === null;
  }), users.map((u) => ({ id: u.id, role: u.role, organizationId: u.organizationId, isActive: u.isActive, hasPasswordHash: u.passwordHash !== null })));

  // ---- Permission groups
  const catalog = [...PERMISSION_CATALOG] as string[];
  check("readback", "3 permission groups contain the full PERMISSION_CATALOG", groups.length === 3 && [E2E_ORG_A, E2E_ORG_B, E2E_ORG_C].every((o) => {
    const row = groups.find((g) => g.id === o.groupId);
    return !!row && row.organizationId === o.id && sameSet(row.permissions, catalog);
  }), groups.map((g) => ({ id: g.id, organizationId: g.organizationId, permissionCount: g.permissions.length, catalogCount: catalog.length })));

  // ---- Group memberships
  check("readback", "3 group memberships link each owner to their own org group", memberships.length === 3 && [E2E_ORG_A, E2E_ORG_B, E2E_ORG_C].every((o) => {
    const row = memberships.find((m) => m.userId === o.ownerId);
    return !!row && row.groupId === o.groupId && row.group.organizationId === o.id && row.user.organizationId === o.id;
  }), memberships.map((m) => ({ id: m.id, userId: m.userId, groupId: m.groupId, groupOrg: m.group.organizationId, userOrg: m.user.organizationId })));

  // ---- Policies
  const policyA = policies.find((p) => p.organizationId === E2E_ORG_A.id);
  const policyB = policies.find((p) => p.organizationId === E2E_ORG_B.id);
  const policyC = policies.find((p) => p.organizationId === E2E_ORG_C.id);
  check("readback", "3 policies exist, one per org, tracking flags correct (A=true, B=false, C=true)", policies.length === 3 && policyA?.enableBehaviorTracking === true && policyB?.enableBehaviorTracking === false && policyC?.enableBehaviorTracking === true, {
    A: policyA ? { id: policyA.id, tracking: policyA.enableBehaviorTracking, allowMaxScore: policyA.allowMaxScore, rateLimitMaxScore: policyA.rateLimitMaxScore, challengeMaxScore: policyA.challengeMaxScore } : null,
    B: policyB ? { id: policyB.id, tracking: policyB.enableBehaviorTracking } : null,
    C: policyC ? { id: policyC.id, tracking: policyC.enableBehaviorTracking } : null,
  });

  // ---- Servers
  const serversA = servers.filter((s) => s.organizationId === E2E_ORG_A.id);
  const serversB = servers.filter((s) => s.organizationId === E2E_ORG_B.id);
  const serversC = servers.filter((s) => s.organizationId === E2E_ORG_C.id);
  const alpha = servers.find((s) => s.id === "e2e-srv-a-alpha");
  const beta = servers.find((s) => s.id === "e2e-srv-a-beta");
  check("readback", "4 servers: A has 2 (alpha ORIGIN/ONLINE/PROTECT, beta GUARD/DEGRADED/MONITOR_ONLY), B 1, C 1", servers.length === 4 && serversA.length === 2 && serversB.length === 1 && serversC.length === 1 && alpha?.setupMode === "ORIGIN" && alpha.status === "ONLINE" && alpha.mode === "PROTECT" && beta?.setupMode === "GUARD" && beta.status === "DEGRADED" && beta.mode === "MONITOR_ONLY" && beta.originIp === null, servers.map((s) => ({ id: s.id, org: s.organizationId, domain: s.domain, setupMode: s.setupMode, status: s.status, mode: s.mode })));

  // ---- Security events
  const eventsA = events.filter((e) => e.organizationId === E2E_ORG_A.id);
  const eventsB = events.filter((e) => e.organizationId === E2E_ORG_B.id);
  const eventsC = events.filter((e) => e.organizationId === E2E_ORG_C.id);
  const inRange = (d: Date, from: Date, to: Date, inclusiveEnd: boolean) => d >= from && (inclusiveEnd ? d <= to : d < to);
  const curA = eventsA.filter((e) => inRange(e.createdAt, periodStart, periodEnd, true));
  const prevA = eventsA.filter((e) => inRange(e.createdAt, prevStart, prevEnd, false));
  const curB = eventsB.filter((e) => inRange(e.createdAt, periodStart, periodEnd, true));
  const prevB = eventsB.filter((e) => inRange(e.createdAt, prevStart, prevEnd, false));
  check("readback", "Security event counts: A 25 current + 8 previous, B 10 current + 3 previous, C 0", events.length === 46 && curA.length === 25 && prevA.length === 8 && curB.length === 10 && prevB.length === 3 && eventsC.length === 0, { total: events.length, A: { current: curA.length, previous: prevA.length }, B: { current: curB.length, previous: prevB.length }, C: eventsC.length });

  const distA = countBy(curA, (e) => e.decision);
  const distAPrev = countBy(prevA, (e) => e.decision);
  const distB = countBy(curB, (e) => e.decision);
  const distBPrev = countBy(prevB, (e) => e.decision);
  check("readback", "Decision distribution covers ALLOW/MONITOR/RATE_LIMIT/CHALLENGE/BLOCK for Org A current", sameCounts(distA, { ALLOW: 5, MONITOR: 4, RATE_LIMIT: 4, CHALLENGE: 5, BLOCK: 7 }), distA);
  check("readback", "Decision distribution Org A previous matches fixture", sameCounts(distAPrev, { ALLOW: 3, MONITOR: 1, RATE_LIMIT: 1, CHALLENGE: 1, BLOCK: 2 }), distAPrev);
  check("readback", "Decision distribution Org B current matches fixture", sameCounts(distB, { ALLOW: 2, MONITOR: 2, RATE_LIMIT: 1, CHALLENGE: 2, BLOCK: 3 }), distB);
  check("readback", "Decision distribution Org B previous matches fixture", sameCounts(distBPrev, { ALLOW: 2, BLOCK: 1 }), distBPrev);

  // ---- Reputation
  const repsA = reputations.filter((r) => r.organizationId === E2E_ORG_A.id);
  const repsB = reputations.filter((r) => r.organizationId === E2E_ORG_B.id);
  check("readback", "Reputation entries: A 6 (PERMANENT 2, TEMPORARY 2, NONE 2), B 2 (PERMANENT 1, TEMPORARY 1)", repsA.length === 6 && repsB.length === 2 && sameCounts(countBy(repsA, (r) => r.banStatus), { PERMANENT: 2, TEMPORARY: 2, NONE: 2 }) && sameCounts(countBy(repsB, (r) => r.banStatus), { PERMANENT: 1, TEMPORARY: 1 }), { A: countBy(repsA, (r) => r.banStatus), B: countBy(repsB, (r) => r.banStatus) });

  // ---- Challenge logs
  check("readback", "Challenge logs: 3 for Org A only (2 JS_SILENT + 1 CAPTCHA_FALLBACK; 1 passed, 2 failed)", challengeLogs.length === 3 && challengeLogs.every((c) => c.organizationId === E2E_ORG_A.id) && sameCounts(countBy(challengeLogs, (c) => c.challengeType), { JS_SILENT: 2, CAPTCHA_FALLBACK: 1 }) && challengeLogs.filter((c) => c.passed).length === 1, challengeLogs.map((c) => ({ id: c.id, type: c.challengeType, passed: c.passed, serverId: c.serverId })));

  // ---- Behavior aggregates
  const dailyA = daily.filter((d) => d.serverId === "e2e-srv-a-alpha");
  const dailyB = daily.filter((d) => d.serverId === "e2e-srv-b-gamma");
  const sum = <T>(rows: readonly T[], pick: (r: T) => number | bigint | null | undefined): number => rows.reduce((acc, r) => acc + Number(pick(r) ?? 0), 0);
  const visitsA = sum(dailyA, (d) => d.visitCount);
  const visitsB = sum(dailyB, (d) => d.visitCount);
  const pvA = sum(dailyA, (d) => d.pageViewCount);
  const pvB = sum(dailyB, (d) => d.pageViewCount);
  check("readback", "Behavior daily rows: A 10 days / 475 visits / 1425 pageViews; B 10 days / 530 visits / 1590 pageViews", daily.length === 20 && dailyA.length === 10 && dailyB.length === 10 && visitsA === 475 && visitsB === 530 && pvA === 1425 && pvB === 1590, { A: { days: dailyA.length, visits: visitsA, pageViews: pvA }, B: { days: dailyB.length, visits: visitsB, pageViews: pvB } });
  check("readback", "Behavior child rows: pages 70 (40 A + 30 B), transitions 50 (30 + 20), clicks 50 (30 + 20), none for Org C", pages.length === 70 && transitions.length === 50 && clicks.length === 50 && pages.filter((p) => p.serverId === "e2e-srv-a-alpha").length === 40 && pages.filter((p) => p.serverId === "e2e-srv-b-gamma").length === 30 && transitions.filter((t) => t.serverId === "e2e-srv-a-alpha").length === 30 && transitions.filter((t) => t.serverId === "e2e-srv-b-gamma").length === 20 && clicks.filter((c) => c.serverId === "e2e-srv-a-alpha").length === 30 && clicks.filter((c) => c.serverId === "e2e-srv-b-gamma").length === 20, { daily: daily.length, pages: pages.length, transitions: transitions.length, clicks: clicks.length });

  const behaviorDaySet = new Set(state.period.behaviorDays);
  check("readback", "Behavior rows cover the 10 expected UTC days inside the report period", dailyA.every((d) => behaviorDaySet.has(new Date(d.day).toISOString())) && dailyB.every((d) => behaviorDaySet.has(new Date(d.day).toISOString())), state.period.behaviorDays);

  check("readback", "Reports currently in DB for E2E orgs (before live run)", true, { count: reports.length, reports });

  // ================================================================
  // 2) Ownership / FK integrity
  // ================================================================
  const serverById = new Map(servers.map((s) => [s.id, s]));
  const repById = new Map(reputations.map((r) => [r.id, r]));
  const orgDomainMap: Record<string, string[]> = {
    [E2E_ORG_A.id]: [...E2E_ORG_A.domains],
    [E2E_ORG_B.id]: [...E2E_ORG_B.domains],
    [E2E_ORG_C.id]: [...E2E_ORG_C.domains],
  };

  check("integrity", "Every security event's server belongs to the same organization", events.every((e) => serverById.get(e.serverId)?.organizationId === e.organizationId), events.filter((e) => serverById.get(e.serverId)?.organizationId !== e.organizationId).map((e) => e.id));
  check("integrity", "Every security event's reputation entry (when set) belongs to the same organization", events.every((e) => e.reputationEntryId === null || repById.get(e.reputationEntryId)?.organizationId === e.organizationId), events.filter((e) => e.reputationEntryId !== null && repById.get(e.reputationEntryId)?.organizationId !== e.organizationId).map((e) => e.id));
  check("integrity", "Every challenge log links same-org reputation entry and server", challengeLogs.every((c) => repById.get(c.reputationEntryId)?.organizationId === c.organizationId && (c.serverId === null || serverById.get(c.serverId)?.organizationId === c.organizationId)), challengeLogs.map((c) => ({ id: c.id, org: c.organizationId, repOrg: repById.get(c.reputationEntryId)?.organizationId, serverOrg: c.serverId ? serverById.get(c.serverId)?.organizationId : null })));
  check("integrity", "Behavior rows only exist on Org A alpha and Org B gamma servers", [...daily, ...pages, ...transitions, ...clicks].every((r) => r.serverId === "e2e-srv-a-alpha" || r.serverId === "e2e-srv-b-gamma"), countBy([...daily, ...pages, ...transitions, ...clicks], (r) => r.serverId));
  check("integrity", "Server domains are unique and owned by the expected organization", servers.every((s) => (orgDomainMap[s.organizationId] ?? []).includes(s.domain)) && new Set(servers.map((s) => s.domain)).size === servers.length, servers.map((s) => ({ org: s.organizationId, domain: s.domain })));
  check("integrity", "All events fall inside the current or previous report period (no stragglers)", events.every((e) => (e.createdAt >= periodStart && e.createdAt <= periodEnd) || (e.createdAt >= prevStart && e.createdAt < periodStart)), { periodStart: periodStart.toISOString(), periodEnd: periodEnd.toISOString(), prevStart: prevStart.toISOString() });

  // ================================================================
  // 3) Permissions via loadUserAuthState
  // ================================================================
  const fastifyStub = { prisma } as unknown as Parameters<typeof loadUserAuthState>[0];
  const authByOrg = new Map<string, Awaited<ReturnType<typeof loadUserAuthState>>>();
  for (const org of [E2E_ORG_A, E2E_ORG_B, E2E_ORG_C]) {
    const auth = await loadUserAuthState(fastifyStub, org.ownerId);
    authByOrg.set(org.id, auth);
    check("auth", `Owner auth state for ${org.id} is active OWNER with reports + behavior permissions`, !!auth && auth.isActive && auth.organizationActive && auth.role === "OWNER" && auth.organizationId === org.id && OWNER_ACTOR_KEYS.every((p) => auth.permissions.includes(p as never)), auth ? { role: auth.role, organizationId: auth.organizationId, isActive: auth.isActive, organizationActive: auth.organizationActive, permissionCount: auth.permissions.length, hasRequired: OWNER_ACTOR_KEYS.map((p) => ({ permission: p, granted: auth.permissions.includes(p as never) })) } : null);
  }

  function actorFor(orgId: string): ReportContextActor {
    const auth = authByOrg.get(orgId);
    if (!auth) throw new Error(`Missing auth state for ${orgId}`);
    const ownerId = orgId === E2E_ORG_A.id ? E2E_ORG_A.ownerId : orgId === E2E_ORG_B.id ? E2E_ORG_B.ownerId : E2E_ORG_C.ownerId;
    return { userId: ownerId, role: auth.role, permissions: auth.permissions };
  }

  // ================================================================
  // 4) Real ReportContext builds
  // ================================================================
  async function buildCtx(
    orgId: string,
    actor: ReportContextActor,
    includeBehavior: boolean,
    extra: Partial<BuildReportContextOptions> = {},
  ): Promise<ReportContext> {
    return buildReportContext(prisma as unknown as ReportContextPrisma, {
      organizationId: orgId,
      actor,
      reportType: "PERIODIC",
      language: "ar",
      periodStart,
      periodEnd,
      includeBehavior,
      generatedAt: new Date(),
      env: process.env,
      ...extra,
    });
  }

  const ctxA = await buildCtx(E2E_ORG_A.id, actorFor(E2E_ORG_A.id), true);
  const ctxB = await buildCtx(E2E_ORG_B.id, actorFor(E2E_ORG_B.id), true);
  const ctxC = await buildCtx(E2E_ORG_C.id, actorFor(E2E_ORG_C.id), true);

  // ---- Org A context
  check("context", "Org A context: organization name/servers/events/comparison", ctxA.organization.name === E2E_ORG_A.name && ctxA.servers.total === 2 && sameSet(ctxA.servers.items.map((s) => s.domain), E2E_ORG_A.domains) && ctxA.securityEvents.totalEvents === 25 && sameCounts(ctxA.securityEvents.byDecision, { ALLOW: 5, MONITOR: 4, RATE_LIMIT: 4, CHALLENGE: 5, BLOCK: 7 }) && ctxA.securityEvents.comparison.comparable === true && ctxA.securityEvents.comparison.totalEvents.current === 25 && ctxA.securityEvents.comparison.totalEvents.previous === 8 && ctxA.securityEvents.comparison.totalEvents.absoluteChange === 17 && ctxA.securityEvents.comparison.totalEvents.percentChange === 212.5, {
    org: ctxA.organization.name,
    servers: { total: ctxA.servers.total, domains: ctxA.servers.items.map((s) => s.domain) },
    totalEvents: ctxA.securityEvents.totalEvents,
    byDecision: ctxA.securityEvents.byDecision,
    comparison: ctxA.securityEvents.comparison.totalEvents,
    report: ctxA.report,
  });
  check("context", "Org A context: policy + behavior state AVAILABLE with real metrics", ctxA.policy.configured === true && ctxA.policy.values?.enableBehaviorTracking === true && ctxA.behavior.state === "AVAILABLE" && ctxA.behavior.requested === true && ctxA.behavior.trackingEnabled === true && ctxA.behavior.permissionGranted === true && ctxA.behavior.minimumVisitsRequired === 20 && ctxA.behavior.metrics !== null && ctxA.behavior.metrics.totalVisits === 475 && ctxA.behavior.metrics.totalPageViews === 1425 && ctxA.behavior.metrics.topPages.length === 4 && ctxA.behavior.metrics.navigationPaths.length === 3 && ctxA.behavior.metrics.clickTargets.length === 3 && ctxA.behavior.metrics.returningVisitorPercent === null && ctxA.behavior.metrics.returningVisitorPercentSupported === false, {
    policy: { configured: ctxA.policy.configured, tracking: ctxA.policy.values?.enableBehaviorTracking },
    behaviorState: ctxA.behavior.state,
    minimumVisitsRequired: ctxA.behavior.minimumVisitsRequired,
    metrics: ctxA.behavior.metrics ? { totalVisits: ctxA.behavior.metrics.totalVisits, totalPageViews: ctxA.behavior.metrics.totalPageViews, avgSessionDurationMs: ctxA.behavior.metrics.avgSessionDurationMs, bounceRatePercent: ctxA.behavior.metrics.bounceRatePercent, returningVisitPercent: ctxA.behavior.metrics.returningVisitPercent, topPages: ctxA.behavior.metrics.topPages, navigationPaths: ctxA.behavior.metrics.navigationPaths, clickTargets: ctxA.behavior.metrics.clickTargets, totalClicks: ctxA.behavior.metrics.totalClicks, totalRageClicks: ctxA.behavior.metrics.totalRageClicks } : null,
  });
  check("context", "Org A context: data quality + budget OK", ctxA.dataQuality.partial === false && ctxA.dataQuality.truncatedSections.length === 0 && ctxA.budget.withinBudget === true && ctxA.dataQuality.sections.find((s) => s.section === "behavior")?.status === "OK" && ctxA.dataQuality.sections.find((s) => s.section === "securityEvents")?.status === "OK" && ctxA.dataQuality.sections.find((s) => s.section === "periodComparison")?.status === "OK", { sections: ctxA.dataQuality.sections.map((s) => ({ section: s.section, status: s.status })), budget: ctxA.budget });

  // ---- Org B context
  check("context", "Org B context: organization name/server/events/comparison", ctxB.organization.name === E2E_ORG_B.name && ctxB.servers.total === 1 && sameSet(ctxB.servers.items.map((s) => s.domain), E2E_ORG_B.domains) && ctxB.securityEvents.totalEvents === 10 && sameCounts(ctxB.securityEvents.byDecision, { ALLOW: 2, MONITOR: 2, RATE_LIMIT: 1, CHALLENGE: 2, BLOCK: 3 }) && ctxB.securityEvents.comparison.comparable === true && ctxB.securityEvents.comparison.totalEvents.current === 10 && ctxB.securityEvents.comparison.totalEvents.previous === 3 && ctxB.securityEvents.comparison.totalEvents.absoluteChange === 7 && ctxB.securityEvents.comparison.totalEvents.percentChange === 233.33, {
    org: ctxB.organization.name,
    servers: { total: ctxB.servers.total, domains: ctxB.servers.items.map((s) => s.domain) },
    totalEvents: ctxB.securityEvents.totalEvents,
    byDecision: ctxB.securityEvents.byDecision,
    comparison: ctxB.securityEvents.comparison.totalEvents,
  });
  check("context", "Org B context: policy disables tracking -> behavior DISABLED, metrics null (despite 530 visits in DB)", ctxB.policy.configured === true && ctxB.policy.values?.enableBehaviorTracking === false && ctxB.behavior.state === "DISABLED" && ctxB.behavior.requested === true && ctxB.behavior.trackingEnabled === false && ctxB.behavior.permissionGranted === true && ctxB.behavior.metrics === null && visitsB === 530, { policy: { configured: ctxB.policy.configured, tracking: ctxB.policy.values?.enableBehaviorTracking }, behavior: ctxB.behavior, behaviorRowsInDb: { daily: dailyB.length, visits: visitsB } });
  check("context", "Org B context: dataQuality marks behavior UNAVAILABLE and missing behaviorMetrics", ctxB.dataQuality.sections.find((s) => s.section === "behavior")?.status === "UNAVAILABLE" && ctxB.dataQuality.missingMetrics.some((m) => m.includes("behaviorMetrics: DISABLED")), { behaviorSection: ctxB.dataQuality.sections.find((s) => s.section === "behavior"), missingMetrics: ctxB.dataQuality.missingMetrics });

  // ---- Org C context
  check("context", "Org C context: 0 events, 0 servers events, comparison previous 0 -> percentChange null", ctxC.organization.name === E2E_ORG_C.name && ctxC.servers.total === 1 && sameSet(ctxC.servers.items.map((s) => s.domain), E2E_ORG_C.domains) && ctxC.securityEvents.totalEvents === 0 && Object.values(ctxC.securityEvents.byDecision).every((v) => v === 0) && ctxC.securityEvents.comparison.comparable === false && ctxC.securityEvents.comparison.totalEvents.current === 0 && ctxC.securityEvents.comparison.totalEvents.previous === 0 && ctxC.securityEvents.comparison.totalEvents.percentChange === null && ctxC.securityEvents.comparison.totalEvents.percentChangeUnavailableReason === "PREVIOUS_PERIOD_ZERO", { org: ctxC.organization.name, totalEvents: ctxC.securityEvents.totalEvents, comparison: ctxC.securityEvents.comparison.totalEvents, byDecision: ctxC.securityEvents.byDecision });
  check("context", "Org C context: tracking enabled but 0 visits -> behavior INSUFFICIENT_DATA, metrics null", ctxC.policy.configured === true && ctxC.policy.values?.enableBehaviorTracking === true && ctxC.behavior.state === "INSUFFICIENT_DATA" && ctxC.behavior.requested === true && ctxC.behavior.trackingEnabled === true && ctxC.behavior.permissionGranted === true && ctxC.behavior.metrics === null && ctxC.behavior.minimumVisitsRequired === 20 && ctxC.dataQuality.sections.find((s) => s.section === "securityEvents")?.status === "EMPTY" && ctxC.dataQuality.sections.find((s) => s.section === "periodComparison")?.status === "PARTIAL", { behavior: ctxC.behavior, sections: ctxC.dataQuality.sections.map((s) => ({ section: s.section, status: s.status })) });

  // ---- Isolation checks (mandatory)
  const jsonA = JSON.stringify(ctxA);
  const jsonB = JSON.stringify(ctxB);
  const jsonC = JSON.stringify(ctxC);
  const forbiddenInA = [E2E_ORG_B.name, E2E_ORG_C.name, ...E2E_ORG_B.domains, ...E2E_ORG_C.domains, "Request Demo", "Contact Sales", "e2e-org-b", "e2e-org-c"];
  // NOTE: "/products" is intentionally NOT forbidden in Org B — Org B's own
  // fixture event e2e-ev-b-010 legitimately targets "/products".
  const forbiddenInB = [E2E_ORG_A.name, E2E_ORG_C.name, ...E2E_ORG_A.domains, ...E2E_ORG_C.domains, "Start Free Trial", "Choose Pro Plan", "Complete Purchase", "e2e-org-a", "e2e-org-c"];
  const forbiddenInC = [E2E_ORG_A.name, E2E_ORG_B.name, ...E2E_ORG_A.domains, ...E2E_ORG_B.domains, "Start Free Trial", "Request Demo", "/products", "e2e-org-a", "e2e-org-b"];

  check("isolation", "Org A context contains NO Org B/C identifiers, domains or behavior labels", forbiddenInA.every((s) => !jsonA.includes(s)), forbiddenInA.filter((s) => jsonA.includes(s)));
  check("isolation", "Org B context contains NO Org A/C identifiers, domains or behavior labels", forbiddenInB.every((s) => !jsonB.includes(s)), forbiddenInB.filter((s) => jsonB.includes(s)));
  check("isolation", "Org C context contains NO Org A/B identifiers, domains or behavior labels", forbiddenInC.every((s) => !jsonC.includes(s)), forbiddenInC.filter((s) => jsonC.includes(s)));

  check("isolation", "Org A topRoutes are derived only from Org A events; Org B topRoutes only from Org B events", ctxA.securityEvents.topRoutes.every((r) => eventsA.some((e) => e.path === r.path)) && ctxB.securityEvents.topRoutes.every((r) => eventsB.some((e) => e.path === r.path)) && ctxC.securityEvents.topRoutes.length === 0, { A: ctxA.securityEvents.topRoutes, B: ctxB.securityEvents.topRoutes });

  const behaviorJsonB = JSON.stringify(ctxB.behavior);
  check("isolation", "Org B behavior block serializes with metrics null and no metric keys", ctxB.behavior.metrics === null && !behaviorJsonB.includes("totalVisits") && !behaviorJsonB.includes("topPages") && !behaviorJsonB.includes("totalPageViews") && !behaviorJsonB.includes("clickTargets"), behaviorJsonB);

  const rawIpHits = {
    A: FIXTURE_RAW_IPS.filter((ip) => jsonA.includes(ip)),
    B: FIXTURE_RAW_IPS.filter((ip) => jsonB.includes(ip)),
    C: FIXTURE_RAW_IPS.filter((ip) => jsonC.includes(ip)),
  };
  check("isolation", "No raw visitor IPs appear in any serialized context", rawIpHits.A.length === 0 && rawIpHits.B.length === 0 && rawIpHits.C.length === 0, rawIpHits);

  const sensitiveHits = {
    A: SENSITIVE_KEYS.filter((k) => jsonA.includes(`"${k}"`)),
    B: SENSITIVE_KEYS.filter((k) => jsonB.includes(`"${k}"`)),
    C: SENSITIVE_KEYS.filter((k) => jsonC.includes(`"${k}"`)),
  };
  check("isolation", "No secret/server-internal keys (originIp, agentToken, verificationToken, trackingId, passwordHash...) in context", sensitiveHits.A.length === 0 && sensitiveHits.B.length === 0 && sensitiveHits.C.length === 0, sensitiveHits);

  const emailHits = {
    A: EMAILS.filter((e) => jsonA.includes(e)),
    B: EMAILS.filter((e) => jsonB.includes(e)),
    C: EMAILS.filter((e) => jsonC.includes(e)),
  };
  check("isolation", "No user emails appear in any serialized context", emailHits.A.length === 0 && emailHits.B.length === 0 && emailHits.C.length === 0, emailHits);

  // ---- includeBehavior=false -> NOT_REQUESTED
  const ctxANoBehavior = await buildCtx(E2E_ORG_A.id, actorFor(E2E_ORG_A.id), false);
  check("context", "Org A includeBehavior=false -> NOT_REQUESTED, metrics null", ctxANoBehavior.behavior.state === "NOT_REQUESTED" && ctxANoBehavior.behavior.requested === false && ctxANoBehavior.behavior.metrics === null && ctxANoBehavior.behavior.trackingEnabled === true, ctxANoBehavior.behavior);

  // ---- Permission gating: actor without behavior:view
  const limitedActor: ReportContextActor = { userId: E2E_ORG_A.ownerId, role: "VIEWER", permissions: ["reports:view"] };
  const ctxALimited = await buildCtx(E2E_ORG_A.id, limitedActor, true);
  check("context", "Org A includeBehavior=true without behavior:view -> PERMISSION_DENIED, metrics null", ctxALimited.behavior.state === "PERMISSION_DENIED" && ctxALimited.behavior.requested === true && ctxALimited.behavior.trackingEnabled === true && ctxALimited.behavior.permissionGranted === false && ctxALimited.behavior.metrics === null, ctxALimited.behavior);

  // ---- Server scoping: Org A filtered to beta server
  const ctxABeta = await buildCtx(E2E_ORG_A.id, actorFor(E2E_ORG_A.id), true, { serverId: "e2e-srv-a-beta" });
  check("context", "Org A serverId=beta -> only beta server + 4 beta events; behavior INSUFFICIENT_DATA (no visits on beta)", ctxABeta.servers.total === 1 && ctxABeta.servers.included === 1 && ctxABeta.servers.items.length === 1 && ctxABeta.servers.items[0]?.domain === "beta.e2e.zero-plus.test" && ctxABeta.securityEvents.totalEvents === 4 && sameCounts(ctxABeta.securityEvents.byDecision, { BLOCK: 2, CHALLENGE: 1, RATE_LIMIT: 1, ALLOW: 0, MONITOR: 0 }) && ctxABeta.behavior.state === "INSUFFICIENT_DATA" && ctxABeta.behavior.metrics === null && ctxABeta.report.serverFilter?.serverId === "e2e-srv-a-beta" && !JSON.stringify(ctxABeta).includes("alpha.e2e.zero-plus.test"), { servers: ctxABeta.servers.items.map((s) => s.domain), totalEvents: ctxABeta.securityEvents.totalEvents, byDecision: ctxABeta.securityEvents.byDecision, behaviorState: ctxABeta.behavior.state, serverFilter: ctxABeta.report.serverFilter });

  // ---- Cross-org server filter must be rejected
  async function expectServerNotFound(orgId: string, actor: ReportContextActor, serverId: string): Promise<{ rejected: boolean; code: string | null; status: number | null }> {
    try {
      await buildCtx(orgId, actor, true, { serverId });
      return { rejected: false, code: null, status: null };
    } catch (err) {
      if (err instanceof ReportContextError) {
        return { rejected: err.code === "SERVER_NOT_FOUND" && err.statusCode === 404, code: err.code, status: err.statusCode };
      }
      return { rejected: false, code: err instanceof Error ? err.name : "UNKNOWN", status: null };
    }
  }
  const crossAB = await expectServerNotFound(E2E_ORG_A.id, actorFor(E2E_ORG_A.id), "e2e-srv-b-gamma");
  const crossBA = await expectServerNotFound(E2E_ORG_B.id, actorFor(E2E_ORG_B.id), "e2e-srv-a-alpha");
  const crossCA = await expectServerNotFound(E2E_ORG_C.id, actorFor(E2E_ORG_C.id), "e2e-srv-a-alpha");
  const missingServer = await expectServerNotFound(E2E_ORG_A.id, actorFor(E2E_ORG_A.id), "e2e-srv-does-not-exist");
  check("isolation", "Cross-org / unknown server filters rejected with SERVER_NOT_FOUND (404)", crossAB.rejected && crossBA.rejected && crossCA.rejected && missingServer.rejected, { orgA_using_orgB_server: crossAB, orgB_using_orgA_server: crossBA, orgC_using_orgA_server: crossCA, unknown_server: missingServer });

  // ================================================================
  // 5) Summary
  // ================================================================
  const failed = checks.filter((c) => !c.pass);
  const bySection: Record<string, { total: number; passed: number; failed: number }> = {};
  for (const c of checks) {
    const s = (bySection[c.section] ??= { total: 0, passed: 0, failed: 0 });
    s.total += 1;
    if (c.pass) s.passed += 1;
    else s.failed += 1;
  }

  const summary = {
    ok: failed.length === 0,
    checkedAt: new Date().toISOString(),
    period: state.period,
    totalChecks: checks.length,
    passed: checks.length - failed.length,
    failed: failed.length,
    bySection,
    failures: failed,
    checks,
  };

  const outFile = path.join(
    path.dirname(fileURLToPath(import.meta.url)),
    ".reports-e2e-verify.json",
  );
  fs.writeFileSync(outFile, `${JSON.stringify(summary, null, 2)}\n`, "utf8");

  console.log(JSON.stringify({ ok: summary.ok, totalChecks: summary.totalChecks, passed: summary.passed, failed: summary.failed, bySection, failures: failed }, null, 2));
  if (failed.length > 0) {
    process.exitCode = 1;
  }
}

main()
  .catch((err) => {
    console.error("VERIFY SCRIPT ERROR:", err instanceof Error ? `${err.name}: ${err.message}` : String(err));
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
