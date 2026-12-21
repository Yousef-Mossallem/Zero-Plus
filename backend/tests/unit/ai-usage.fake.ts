// backend/tests/unit/ai-usage.fake.ts
// In-memory Prisma-like fake for the shared AI usage accounting tables
// (AiMonthlyUsage ledger + AiUsageRecord). Conditional updateMany calls
// mutate synchronously inside a single async method to mirror one atomic
// SQL statement.

import { Prisma } from "@prisma/client";

import { toDecimal } from "../../src/lib/ai-usage.js";

export type FakeRow = Record<string, any>;

function matchCondition(value: unknown, cond: unknown): boolean {
  if (cond === null) return value === null || value === undefined;
  if (cond === undefined) return true;
  if (value instanceof Prisma.Decimal || typeof value === "number") {
    if (
      cond &&
      typeof cond === "object" &&
      !(cond instanceof Prisma.Decimal) &&
      ("lte" in cond || "gte" in cond || "lt" in cond || "gt" in cond)
    ) {
      const v = toDecimal(value);
      const c = cond as Record<string, unknown>;
      if ("lte" in c && !v.lessThanOrEqualTo(toDecimal(c.lte))) return false;
      if ("gte" in c && !v.greaterThanOrEqualTo(toDecimal(c.gte))) return false;
      if ("lt" in c && !v.lessThan(toDecimal(c.lt))) return false;
      if ("gt" in c && !v.greaterThan(toDecimal(c.gt))) return false;
      return true;
    }
    if (typeof cond === "number" || cond instanceof Prisma.Decimal) {
      return toDecimal(value).equals(toDecimal(cond));
    }
  }
  if (
    cond &&
    typeof cond === "object" &&
    !(cond instanceof Prisma.Decimal) &&
    ("lt" in cond || "gt" in cond)
  ) {
    const c = cond as Record<string, unknown>;
    const num = value as number;
    if ("lt" in c && !(num < (c.lt as number))) return false;
    if ("gt" in c && !(num > (c.gt as number))) return false;
    return true;
  }
  return value === cond;
}

function matchWhere(row: FakeRow, where: any): boolean {
  if (!where) return true;
  for (const [key, cond] of Object.entries(where)) {
    if (cond === undefined) continue;
    if (key === "organizationId_period") {
      const k = cond as { organizationId: string; period: string };
      if (row.organizationId !== k.organizationId || row.period !== k.period) {
        return false;
      }
      continue;
    }
    if (!matchCondition(row[key], cond)) return false;
  }
  return true;
}

function applyUpdate(row: FakeRow, data: FakeRow): void {
  for (const [key, val] of Object.entries(data)) {
    if (val && typeof val === "object" && !(val instanceof Prisma.Decimal)) {
      if ("increment" in val) {
        if (row[key] instanceof Prisma.Decimal) {
          row[key] = row[key].plus(toDecimal(val.increment));
        } else {
          row[key] = (row[key] ?? 0) + Number(val.increment);
        }
        continue;
      }
      if ("decrement" in val) {
        if (row[key] instanceof Prisma.Decimal) {
          row[key] = row[key].minus(toDecimal(val.decrement));
        } else {
          row[key] = (row[key] ?? 0) - Number(val.decrement);
        }
        continue;
      }
    }
    row[key] = val;
  }
}

export interface FakeAiUsageModels {
  aiMonthlyUsage: {
    upsert: (args: any) => Promise<any>;
    findUnique: (args: any) => Promise<any>;
    updateMany: (args: any) => Promise<{ count: number }>;
  };
  aiUsageRecord: {
    create: (args: any) => Promise<any>;
    findUnique: (args: any) => Promise<any>;
    updateMany: (args: any) => Promise<{ count: number }>;
  };
  ledgers: FakeRow[];
  records: FakeRow[];
}

export function createFakeAiUsageModels(initial?: {
  ledgers?: FakeRow[];
  records?: FakeRow[];
}): FakeAiUsageModels {
  const ledgers: FakeRow[] = initial?.ledgers ?? [];
  const records: FakeRow[] = initial?.records ?? [];
  let seq = 0;

  return {
    ledgers,
    records,
    aiMonthlyUsage: {
      upsert: async (args: any) => {
        const key = args.where.organizationId_period;
        let row = ledgers.find(
          (l) =>
            l.organizationId === key.organizationId && l.period === key.period,
        );
        if (!row) {
          row = {
            id: `ai-ledger-${++seq}`,
            organizationId: key.organizationId,
            period: key.period,
            usedUsd: new Prisma.Decimal(0),
            freeManualReportsUsed: 0,
            ...(args.create ?? {}),
          };
          ledgers.push(row);
        }
        return { ...row };
      },
      findUnique: async (args: any) => {
        const key = args.where.organizationId_period;
        const row = ledgers.find(
          (l) =>
            l.organizationId === key.organizationId && l.period === key.period,
        );
        return row ? { ...row } : null;
      },
      updateMany: async (args: any) => {
        let count = 0;
        for (const row of ledgers) {
          if (!matchWhere(row, args.where)) continue;
          applyUpdate(row, args.data ?? {});
          count += 1;
        }
        return { count };
      },
    },
    aiUsageRecord: {
      create: async (args: any) => {
        const data = args.data ?? {};
        const row: FakeRow = {
          id: `ai-usage-${++seq}`,
          organizationId: data.organizationId,
          userId: data.userId ?? null,
          sourceModule: data.sourceModule,
          operation: data.operation,
          status: data.status,
          period: data.period,
          customerBillable: data.customerBillable ?? false,
          costUnknown: data.costUnknown ?? false,
          reservedUsd: data.reservedUsd ?? new Prisma.Decimal(0),
          providerCostUsd: data.providerCostUsd ?? null,
          customerChargeUsd: data.customerChargeUsd ?? new Prisma.Decimal(0),
          model: data.model ?? null,
          promptTokens: data.promptTokens ?? null,
          candidatesTokens: data.candidatesTokens ?? null,
          totalTokens: data.totalTokens ?? null,
          cachedContentTokens: data.cachedContentTokens ?? null,
          thoughtsTokens: data.thoughtsTokens ?? null,
          finishReason: data.finishReason ?? null,
          sourceRecordId: data.sourceRecordId ?? null,
          errorCode: data.errorCode ?? null,
          settledAt: data.settledAt ?? null,
        };
        records.push(row);
        return args.select ? { id: row.id } : { ...row };
      },
      findUnique: async (args: any) => {
        const row = records.find((r) => r.id === args.where.id);
        return row ? { ...row } : null;
      },
      updateMany: async (args: any) => {
        let count = 0;
        for (const row of records) {
          if (!matchWhere(row, args.where)) continue;
          applyUpdate(row, args.data ?? {});
          count += 1;
        }
        return { count };
      },
    },
  };
}
