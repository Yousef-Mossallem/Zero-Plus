// backend/tests/unit/assistant.context.fake.ts
// In-memory Prisma slice for assistant.context tests.
// Reuses the Reports context fake (organization / policy / server /
// securityEvent / behavior*) and adds a minimal `report` model.
// No database, no network.

import {
  createFakeReportContextPrisma,
  type FakeReportContextData,
  type RecordedCall,
  type Row,
} from "./reports.context.fake.js";

export interface FakeAssistantContextData extends FakeReportContextData {
  reports?: Row[];
}

export interface FakeAssistantPrisma {
  prisma: Record<string, Record<string, (args?: any) => Promise<any>>>;
  calls: RecordedCall[];
  db: Record<string, Row[]>;
  callsFor: (model: string, method?: string) => RecordedCall[];
  countCalls: (model: string, method?: string) => number;
}

function matchesWhere(row: Row, where: Record<string, unknown> | undefined): boolean {
  if (!where) return true;
  for (const [key, value] of Object.entries(where)) {
    if (value === undefined) continue;
    if (value instanceof Date) {
      if (row[key] instanceof Date) {
        if ((row[key] as Date).getTime() !== value.getTime()) return false;
      } else if (row[key] !== value) {
        return false;
      }
      continue;
    }
    if (row[key] !== value) return false;
  }
  return true;
}

export function createFakeAssistantPrisma(
  data: FakeAssistantContextData = {},
): FakeAssistantPrisma {
  const base = createFakeReportContextPrisma(data);
  const reports: Row[] = data.reports ?? [];

  const reportModel = {
    findFirst: async (args: any = {}) => {
      base.calls.push({ model: "report", method: "findFirst", args });
      const found = reports.find((row) => matchesWhere(row, args.where));
      return found ? { ...found } : null;
    },
    findMany: async (args: any = {}) => {
      base.calls.push({ model: "report", method: "findMany", args });
      let rows = reports.filter((row) => matchesWhere(row, args.where));
      if (args.orderBy) {
        const specs = Array.isArray(args.orderBy) ? args.orderBy : [args.orderBy];
        rows = [...rows].sort((a, b) => {
          for (const spec of specs) {
            const key = Object.keys(spec)[0]!;
            const dir = spec[key] === "asc" ? 1 : -1;
            const av = a[key];
            const bv = b[key];
            const aNum = av instanceof Date ? av.getTime() : av;
            const bNum = bv instanceof Date ? bv.getTime() : bv;
            if (aNum === bNum) continue;
            if (aNum === null || aNum === undefined) return -1 * dir;
            if (bNum === null || bNum === undefined) return 1 * dir;
            return aNum < bNum ? -1 * dir : 1 * dir;
          }
          return 0;
        });
      }
      if (typeof args.skip === "number") rows = rows.slice(args.skip);
      if (typeof args.take === "number") rows = rows.slice(0, args.take);
      return rows.map((row) => ({ ...row }));
    },
    groupBy: async (args: any = {}) => {
      base.calls.push({ model: "report", method: "groupBy", args });
      const field = (args.by ?? ["status"])[0] as string;
      const rows = reports.filter((row) => matchesWhere(row, args.where));
      const groups = new Map<string, number>();
      for (const row of rows) {
        const key = String(row[field]);
        groups.set(key, (groups.get(key) ?? 0) + 1);
      }
      return [...groups.entries()].map(([key, count]) => ({
        [field]: key,
        _count: { _all: count },
      }));
    },
    count: async (args: any = {}) => {
      base.calls.push({ model: "report", method: "count", args });
      return reports.filter((row) => matchesWhere(row, args.where)).length;
    },
  };

  const prisma = {
    ...base.prisma,
    report: reportModel,
  };

  return {
    prisma,
    calls: base.calls,
    db: base.db as unknown as Record<string, Row[]>,
    callsFor: base.callsFor,
    countCalls: base.countCalls,
  };
}
