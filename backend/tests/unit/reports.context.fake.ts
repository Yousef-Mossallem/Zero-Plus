// backend/tests/unit/reports.context.fake.ts
// In-memory fake for the Prisma slice used by reports.context.ts.
// Implements enough of Prisma's where / orderBy / take / groupBy /
// aggregate semantics to verify organization scoping, period filters,
// grouping, sorting and limits without a database.

export type Row = Record<string, any>;

export interface FakeReportContextData {
  organizations?: Row[];
  policies?: Row[];
  servers?: Row[];
  securityEvents?: Row[];
  reputationEntries?: Row[];
  behaviorDailyStats?: Row[];
  behaviorPageStats?: Row[];
  behaviorTransitionStats?: Row[];
  behaviorClickStats?: Row[];
}

interface FakeDb {
  organizations: Row[];
  policies: Row[];
  servers: Row[];
  securityEvents: Row[];
  reputationEntries: Row[];
  behaviorDailyStats: Row[];
  behaviorPageStats: Row[];
  behaviorTransitionStats: Row[];
  behaviorClickStats: Row[];
}

export interface RecordedCall {
  model: string;
  method: string;
  args: any;
}

function toComparable(value: any): any {
  return value instanceof Date ? value.getTime() : value;
}

function compareValues(a: any, b: any): number {
  if (a === b) return 0;
  if (a === null || a === undefined) return -1;
  if (b === null || b === undefined) return 1;
  const av = toComparable(a);
  const bv = toComparable(b);
  if (typeof av === "number" && typeof bv === "number") return av - bv;
  if (av < bv) return -1;
  if (av > bv) return 1;
  return 0;
}

function matchScalar(value: any, cond: any): boolean {
  if (cond === null) return value === null || value === undefined;
  if (cond instanceof Date) {
    return toComparable(value) === cond.getTime();
  }
  if (typeof cond !== "object") return value === cond;
  if (Array.isArray(cond)) return false;

  if ("not" in cond) {
    const inner = cond.not;
    if (inner === null) return value !== null && value !== undefined;
    if (inner && typeof inner === "object" && "in" in inner) {
      return !(inner.in as any[]).includes(value);
    }
    return value !== inner;
  }
  if ("in" in cond) {
    return Array.isArray(cond.in) && cond.in.includes(value);
  }
  if ("gte" in cond || "gt" in cond || "lte" in cond || "lt" in cond) {
    if (value === null || value === undefined) return false;
    const v = toComparable(value);
    if ("gte" in cond && v < toComparable(cond.gte)) return false;
    if ("gt" in cond && v <= toComparable(cond.gt)) return false;
    if ("lte" in cond && v > toComparable(cond.lte)) return false;
    if ("lt" in cond && v >= toComparable(cond.lt)) return false;
    return true;
  }
  return false;
}

function matchWhere(db: FakeDb, model: string, row: Row, where: any): boolean {
  if (!where) return true;
  for (const [key, rawCond] of Object.entries(where)) {
    if (rawCond === undefined) continue;
    if (key === "OR") {
      const arr = rawCond as any[];
      if (!arr.some((w) => matchWhere(db, model, row, w))) return false;
      continue;
    }
    if (key === "AND") {
      const arr = Array.isArray(rawCond) ? rawCond : [rawCond];
      if (!arr.every((w) => matchWhere(db, model, row, w))) return false;
      continue;
    }
    if (key === "server" && model.startsWith("behavior")) {
      const server = db.servers.find((s) => s.id === row.serverId);
      if (!server || !matchWhere(db, "server", server, rawCond)) return false;
      continue;
    }
    if (!matchScalar(row[key], rawCond)) return false;
  }
  return true;
}

function orderValue(
  row: Row,
  spec: Record<string, any>,
): { value: any; dir: "asc" | "desc" } {
  const key = Object.keys(spec)[0]!;
  const inner = spec[key];
  if (key === "_count") {
    const dir =
      typeof inner === "string" ? inner : (Object.values(inner)[0] as string);
    return { value: row._count?._all ?? 0, dir: dir === "desc" ? "desc" : "asc" };
  }
  if (key === "_sum" || key === "_max" || key === "_min" || key === "_avg") {
    const field = Object.keys(inner)[0]!;
    return {
      value: row[key]?.[field] ?? 0,
      dir: inner[field] === "desc" ? "desc" : "asc",
    };
  }
  return { value: row[key], dir: inner === "desc" ? "desc" : "asc" };
}

function sortRows(rows: Row[], orderBy: any): Row[] {
  const specs = Array.isArray(orderBy) ? orderBy : [orderBy];
  return rows
    .map((row, index) => ({ row, index }))
    .sort((a, b) => {
      for (const spec of specs) {
        const av = orderValue(a.row, spec);
        const bv = orderValue(b.row, spec);
        const c = compareValues(av.value, bv.value);
        if (c !== 0) return av.dir === "desc" ? -c : c;
      }
      return a.index - b.index;
    })
    .map((entry) => entry.row);
}

function aggregateRows(rows: Row[], args: any): Row {
  const out: Row = {};
  for (const op of ["_avg", "_sum", "_max", "_min"] as const) {
    const spec = args[op];
    if (!spec) continue;
    out[op] = {};
    for (const field of Object.keys(spec)) {
      const values = rows
        .map((row) => row[field])
        .filter((value) => value !== null && value !== undefined);
      if (values.length === 0) {
        out[op][field] =
          op === "_avg" || op === "_max" || op === "_min" ? null : 0;
        continue;
      }
      if (op === "_avg") {
        out[op][field] =
          values.reduce((sum, value) => sum + Number(value), 0) / values.length;
      } else if (op === "_sum") {
        out[op][field] = values.reduce(
          (sum, value) => sum + Number(value),
          0,
        );
      } else if (op === "_max") {
        out[op][field] = Math.max(...values.map(Number));
      } else {
        out[op][field] = Math.min(...values.map(Number));
      }
    }
  }
  return out;
}

function groupRows(rows: Row[], args: any): Row[] {
  const by = (args.by ?? []) as string[];
  const groups = new Map<string, { keyVals: Row; rows: Row[] }>();

  for (const row of rows) {
    const keyVals: Row = {};
    for (const field of by) keyVals[field] = row[field] ?? null;
    const key = JSON.stringify(
      by.map((field) => {
        const value = keyVals[field];
        return value instanceof Date ? value.toISOString() : value;
      }),
    );
    const existing = groups.get(key);
    if (existing) existing.rows.push(row);
    else groups.set(key, { keyVals, rows: [row] });
  }

  let out: Row[] = [];
  for (const group of groups.values()) {
    const entry: Row = { ...group.keyVals };
    if (args._count) entry._count = { _all: group.rows.length };
    if (args._sum) {
      entry._sum = {};
      for (const field of Object.keys(args._sum)) {
        entry._sum[field] = group.rows.reduce(
          (sum, row) => sum + Number(row[field] ?? 0),
          0,
        );
      }
    }
    if (args._max) {
      entry._max = {};
      for (const field of Object.keys(args._max)) {
        const values = group.rows
          .map((row) => row[field])
          .filter((value) => value !== null && value !== undefined)
          .map(Number);
        entry._max[field] = values.length > 0 ? Math.max(...values) : null;
      }
    }
    out.push(entry);
  }

  if (args.orderBy) out = sortRows(out, args.orderBy);
  if (typeof args.take === "number") out = out.slice(0, args.take);
  return out;
}

export interface FakeReportContextPrisma {
  prisma: Record<string, Record<string, (args?: any) => Promise<any>>>;
  calls: RecordedCall[];
  db: FakeDb;
  countCalls: (model: string, method?: string) => number;
  callsFor: (model: string, method?: string) => RecordedCall[];
}

export function createFakeReportContextPrisma(
  data: FakeReportContextData = {},
): FakeReportContextPrisma {
  const db: FakeDb = {
    organizations: data.organizations ?? [],
    policies: data.policies ?? [],
    servers: data.servers ?? [],
    securityEvents: data.securityEvents ?? [],
    reputationEntries: data.reputationEntries ?? [],
    behaviorDailyStats: data.behaviorDailyStats ?? [],
    behaviorPageStats: data.behaviorPageStats ?? [],
    behaviorTransitionStats: data.behaviorTransitionStats ?? [],
    behaviorClickStats: data.behaviorClickStats ?? [],
  };
  const calls: RecordedCall[] = [];

  const makeModel = (model: string, tableKey: keyof FakeDb) => {
    const table = () => db[tableKey];
    return {
      findMany: async (args: any = {}) => {
        calls.push({ model, method: "findMany", args });
        let rows = table().filter((row) =>
          matchWhere(db, model, row, args.where),
        );
        if (args.orderBy) rows = sortRows(rows, args.orderBy);
        if (typeof args.skip === "number") rows = rows.slice(args.skip);
        if (typeof args.take === "number") rows = rows.slice(0, args.take);
        return rows.map((row) => ({ ...row }));
      },
      findUnique: async (args: any = {}) => {
        calls.push({ model, method: "findUnique", args });
        const where = args.where ?? {};
        const found = table().find((row) => {
          for (const [key, value] of Object.entries(where)) {
            if (row[key] !== value) return false;
          }
          return true;
        });
        return found ? { ...found } : null;
      },
      findFirst: async (args: any = {}) => {
        calls.push({ model, method: "findFirst", args });
        const found = table().find((row) =>
          matchWhere(db, model, row, args.where),
        );
        return found ? { ...found } : null;
      },
      count: async (args: any = {}) => {
        calls.push({ model, method: "count", args });
        return table().filter((row) => matchWhere(db, model, row, args.where))
          .length;
      },
      aggregate: async (args: any = {}) => {
        calls.push({ model, method: "aggregate", args });
        const rows = table().filter((row) =>
          matchWhere(db, model, row, args.where),
        );
        return aggregateRows(rows, args);
      },
      groupBy: async (args: any = {}) => {
        calls.push({ model, method: "groupBy", args });
        const rows = table().filter((row) =>
          matchWhere(db, model, row, args.where),
        );
        return groupRows(rows, args);
      },
    };
  };

  const prisma = {
    organization: makeModel("organization", "organizations"),
    policy: makeModel("policy", "policies"),
    server: makeModel("server", "servers"),
    securityEvent: makeModel("securityEvent", "securityEvents"),
    reputationEntry: makeModel("reputationEntry", "reputationEntries"),
    behaviorDailyStat: makeModel("behaviorDailyStat", "behaviorDailyStats"),
    behaviorPageStat: makeModel("behaviorPageStat", "behaviorPageStats"),
    behaviorTransitionStat: makeModel(
      "behaviorTransitionStat",
      "behaviorTransitionStats",
    ),
    behaviorClickStat: makeModel("behaviorClickStat", "behaviorClickStats"),
  };

  const callsFor = (model: string, method?: string) =>
    calls.filter(
      (call) =>
        call.model === model && (method === undefined || call.method === method),
    );

  return {
    prisma,
    calls,
    db,
    countCalls: (model: string, method?: string) => callsFor(model, method).length,
    callsFor,
  };
}
