import { describe, it, expect, vi, beforeEach } from "vitest";

// ---------------------------------------------------------------------------
// Mock helpers
// ---------------------------------------------------------------------------

const searchESMock = vi.fn();
const countESMock = vi.fn();
const aggregateESMock = vi.fn();

vi.mock("../../elasticsearch/repository-base", () => ({
  searchES: (...args: unknown[]) => searchESMock(...args),
  countES: (...args: unknown[]) => countESMock(...args),
  aggregateES: (...args: unknown[]) => aggregateESMock(...args),
}));

vi.mock("../../elasticsearch/index-names", () => ({
  ElasticsearchIndexNames: new Proxy(
    {},
    {
      get(_target, prop: string) {
        return `langfuse_${prop}`;
      },
    },
  ),
}));

vi.mock("../../../env", () => ({
  env: { NODE_ENV: "test" },
}));

vi.mock("../../instrumentation", () => ({
  instrumentAsync: async (
    _ctx: unknown,
    cb: (span: unknown) => Promise<unknown>,
  ) => {
    const fakeSpan = { setAttribute: vi.fn(), end: vi.fn() };
    return cb(fakeSpan);
  },
  recordDistribution: vi.fn(),
  traceException: vi.fn(),
}));

vi.mock("../../logger", () => ({
  logger: {
    info: vi.fn(),
    error: vi.fn(),
    warn: vi.fn(),
    debug: vi.fn(),
  },
}));

vi.mock("../traces_converters", () => ({
  convertClickhouseToDomain: (record: unknown) => record,
}));

vi.mock("../../../db", () => ({
  prisma: {
    project: {
      findUnique: vi.fn().mockResolvedValue(null),
      updateMany: vi.fn().mockResolvedValue({ count: 0 }),
    },
  },
}));

vi.mock("../../queries/es-dsl", () => ({
  createEsFilterFromFilterState: vi.fn().mockReturnValue([]),
  EsFilterList: vi.fn().mockImplementation(() => ({
    apply: () => ({ query: { match_all: {} } }),
    push: vi.fn(),
  })),
}));

// ---------------------------------------------------------------------------
// Module under test
// ---------------------------------------------------------------------------

import {
  getTraceByIdES,
  getTracesByIdsES,
  hasAnyTraceES,
  getTracesGroupedByNameES,
} from "../traces-es";

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("getTraceByIdES", () => {
  beforeEach(() => vi.clearAllMocks());

  it("should generate correct ES query body with term filters", async () => {
    searchESMock.mockResolvedValue([
      {
        id: "trace-1",
        project_id: "proj-1",
        timestamp: new Date("2024-01-01"),
      },
    ]);

    await getTraceByIdES({
      traceId: "trace-1",
      projectId: "proj-1",
    });

    expect(searchESMock).toHaveBeenCalledTimes(1);
    const opts = searchESMock.mock.calls[0][0];

    expect(opts.index).toBe("langfuse_traces");

    // Check query structure
    const query = opts.body.query;
    expect(query.bool.filter).toEqual(
      expect.arrayContaining([
        { term: { id: "trace-1" } },
        { term: { project_id: "proj-1" } },
      ]),
    );

    // Should sort by event_ts desc
    expect(opts.body.sort).toEqual([{ event_ts: "desc" }]);
    expect(opts.body.size).toBe(1);
  });

  it("should include timestamp range filter when timestamp provided", async () => {
    searchESMock.mockResolvedValue([
      {
        id: "trace-1",
        project_id: "proj-1",
        timestamp: new Date("2024-06-15"),
      },
    ]);

    const ts = new Date("2024-06-15T12:00:00Z");
    await getTraceByIdES({
      traceId: "trace-1",
      projectId: "proj-1",
      timestamp: ts,
    });

    const filter = searchESMock.mock.calls[0][0].body.query.bool.filter;
    const rangeFilter = filter.find(
      (f: Record<string, unknown>) => "range" in f,
    );
    expect(rangeFilter).toBeDefined();
    expect(rangeFilter.range.timestamp.gte).toBeDefined();
    expect(rangeFilter.range.timestamp.lte).toBeDefined();
  });

  it("should exclude input/output when excludeInputOutput=true", async () => {
    searchESMock.mockResolvedValue([
      {
        id: "trace-1",
        project_id: "proj-1",
        timestamp: new Date("2024-01-01"),
      },
    ]);

    await getTraceByIdES({
      traceId: "trace-1",
      projectId: "proj-1",
      excludeInputOutput: true,
    });

    const body = searchESMock.mock.calls[0][0].body;
    expect(body._source.excludes).toContain("input");
    expect(body._source.excludes).toContain("output");
  });

  it("should return undefined when no results", async () => {
    searchESMock.mockResolvedValue([]);

    const result = await getTraceByIdES({
      traceId: "nonexistent",
      projectId: "proj-1",
    });

    expect(result).toBeUndefined();
  });
});

describe("getTracesByIdsES", () => {
  beforeEach(() => vi.clearAllMocks());

  it("should use terms query for multiple IDs", async () => {
    searchESMock.mockResolvedValue([
      {
        id: "trace-1",
        project_id: "proj-1",
        timestamp: new Date("2024-01-01"),
      },
      {
        id: "trace-2",
        project_id: "proj-1",
        timestamp: new Date("2024-01-02"),
      },
    ]);

    await getTracesByIdsES(["trace-1", "trace-2"], "proj-1");

    expect(searchESMock).toHaveBeenCalledTimes(1);
    const opts = searchESMock.mock.calls[0][0];

    expect(opts.index).toBe("langfuse_traces");

    const filter = opts.body.query.bool.filter;
    expect(filter).toEqual(
      expect.arrayContaining([
        { terms: { id: ["trace-1", "trace-2"] } },
        { term: { project_id: "proj-1" } },
      ]),
    );

    // Should use collapse to deduplicate by id
    expect(opts.body.collapse).toEqual({ field: "id" });
    expect(opts.body.size).toBe(2);
  });

  it("should include timestamp filter when provided", async () => {
    searchESMock.mockResolvedValue([]);

    const ts = new Date("2024-01-01T00:00:00Z");
    await getTracesByIdsES(["trace-1"], "proj-1", ts);

    const filter = searchESMock.mock.calls[0][0].body.query.bool.filter;
    const rangeFilter = filter.find(
      (f: Record<string, unknown>) => "range" in f,
    );
    expect(rangeFilter).toBeDefined();
    expect(rangeFilter.range.timestamp.gte).toBe(ts.toISOString());
  });
});

describe("hasAnyTraceES", () => {
  beforeEach(() => vi.clearAllMocks());

  it("should call countES with correct project_id filter", async () => {
    countESMock.mockResolvedValue(5);

    const result = await hasAnyTraceES("proj-1");

    expect(countESMock).toHaveBeenCalledTimes(1);
    const opts = countESMock.mock.calls[0][0];

    expect(opts.index).toBe("langfuse_traces");
    expect(opts.body.query.bool.filter).toEqual([
      { term: { project_id: "proj-1" } },
    ]);

    expect(result).toBe(true);
  });

  it("should return false when count is 0", async () => {
    countESMock.mockResolvedValue(0);

    const result = await hasAnyTraceES("proj-1");

    expect(result).toBe(false);
  });
});

describe("getTracesGroupedByNameES", () => {
  beforeEach(() => vi.clearAllMocks());

  it("should use terms aggregation on 'name' field", async () => {
    aggregateESMock.mockResolvedValue({
      group_by_name: {
        buckets: [
          { key: "my-trace", doc_count: 42 },
          { key: "other-trace", doc_count: 10 },
        ],
      },
    });

    const result = await getTracesGroupedByNameES("proj-1");

    expect(aggregateESMock).toHaveBeenCalledTimes(1);
    const opts = aggregateESMock.mock.calls[0][0];

    expect(opts.index).toBe("langfuse_traces");

    // Check the aggregation definition
    expect(opts.body.aggs.group_by_name).toEqual({
      terms: { field: "name", size: 1000, order: { _count: "desc" } },
    });

    // Check filter includes project_id and exists(name)
    const filterClauses = opts.body.query.bool.filter;
    expect(filterClauses).toEqual(
      expect.arrayContaining([
        { term: { project_id: "proj-1" } },
        { exists: { field: "name" } },
      ]),
    );

    // Result mapping
    expect(result).toEqual([
      { name: "my-trace", count: "42" },
      { name: "other-trace", count: "10" },
    ]);
  });

  it("should handle empty aggregation result", async () => {
    aggregateESMock.mockResolvedValue({
      group_by_name: { buckets: [] },
    });

    const result = await getTracesGroupedByNameES("proj-1");
    expect(result).toEqual([]);
  });
});
