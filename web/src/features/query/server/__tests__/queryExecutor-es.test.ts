import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

// ---------------------------------------------------------------------------
// Mock helpers
// ---------------------------------------------------------------------------

const aggregateESMock = vi.fn();

vi.mock("@langfuse/shared/src/server/elasticsearch/repository-base", () => ({
  aggregateES: (...args: unknown[]) => aggregateESMock(...args),
}));

vi.mock("@langfuse/shared/src/server/elasticsearch/index-names", () => ({
  getEsIndexName: (name: string) => `langfuse_${name}`,
  ElasticsearchIndexNames: new Proxy(
    {},
    {
      get(_target, prop: string) {
        return `langfuse_${prop}`;
      },
    },
  ),
}));

// Mutable data source for env switching tests
let mockDataSource: string | undefined = "clickhouse";

vi.mock("@langfuse/shared/src/server/repositories/data-source", () => ({
  useElasticsearch: () => mockDataSource === "elasticsearch",
  getReadDataSource: () => mockDataSource ?? "clickhouse",
}));

vi.mock("@/src/env.mjs", () => ({
  env: new Proxy(
    {},
    {
      get(_target, prop: string) {
        if (prop === "LANGFUSE_READ_DATA_SOURCE") return mockDataSource;
        if (prop === "LANGFUSE_ENABLE_SINGLE_LEVEL_QUERY_OPTIMIZATION") return "false";
        if (prop === "NODE_ENV") return "test";
        if (prop === "CLICKHOUSE_USE_QUERY_CONDITION_CACHE") return "false";
        if (prop === "CLICKHOUSE_MAX_BYTES_BEFORE_EXTERNAL_GROUP_BY") return "0";
        return undefined;
      },
    },
  ),
}));

vi.mock("@langfuse/shared/src/server", () => ({
  queryClickhouse: vi.fn().mockResolvedValue([]),
  measureAndReturn: vi.fn().mockImplementation(async (opts) => opts.fn(opts.input)),
  InvalidRequestError: class extends Error {
    constructor(msg: string) { super(msg); this.name = "InvalidRequestError"; }
  },
}));

vi.mock("@langfuse/shared", () => ({
  InvalidRequestError: class extends Error {
    constructor(msg: string) { super(msg); this.name = "InvalidRequestError"; }
  },
  singleFilter: { parse: (v: unknown) => v, safeParse: (v: unknown) => ({ success: true, data: v }) },
}));

// Mock the CH QueryBuilder (used in non-ES path)
vi.mock("@/src/features/query/server/queryBuilder", () => ({
  QueryBuilder: vi.fn().mockImplementation(() => ({
    build: vi.fn().mockResolvedValue({
      query: "SELECT count(*) FROM traces",
      parameters: { projectId: "proj-1" },
    }),
  })),
}));

// Mock the ESQueryBuilder (our build method returns index + body)
const esBuilderBuildMock = vi.fn().mockResolvedValue({
  index: "langfuse_traces",
  body: {
    size: 0,
    query: { bool: { filter: [{ term: { project_id: "proj-1" } }] } },
    aggs: { count_count: { value_count: { field: "_id" } } },
  },
});

vi.mock("@/src/features/query/server/esQueryBuilder", () => ({
  EsQueryBuilder: vi.fn().mockImplementation(() => ({
    build: esBuilderBuildMock,
  })),
}));

vi.mock("@/src/features/query/dataModel", () => ({
  getViewDeclaration: vi.fn().mockReturnValue({
    name: "traces",
    baseCte: "traces FINAL",
    timeDimension: "timestamp",
    dimensions: {
      name: { sql: "traces.name", alias: "name", type: "string" },
    },
    measures: {
      count: { sql: "count(*)", alias: "count", type: "integer" },
      totalCost: { sql: "sum(observations.total_cost)", alias: "totalCost", type: "decimal" },
    },
    tableRelations: {},
    segments: [],
  }),
}));

vi.mock("@/src/features/query/types", async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  return {
    ...actual,
    query: { safeParse: () => ({ success: true }) },
  };
});

vi.mock("@langfuse/shared/src/server/queries/es-dsl", () => ({
  createEsFilterFromFilterState: vi.fn().mockReturnValue([]),
  EsFilterList: vi.fn().mockImplementation(function (
    this: any, filters: any[] = [],
  ) {
    this.filters = [...filters];
    this.push = (...f: any[]) => { this.filters.push(...f); };
    this.apply = () => {
      const clauses = this.filters.map((f: any) => f.apply().query);
      return { query: clauses.length <= 1 ? (clauses[0] ?? { match_all: {} }) : { bool: { filter: clauses } } };
    };
  }),
  EsStringFilter: vi.fn(),
  EsDateTimeFilter: vi.fn(),
}));

vi.mock("@langfuse/shared/src/server/queries/es-dsl/es-filter", () => ({
  EsStringFilter: vi.fn(),
  EsDateTimeFilter: vi.fn(),
}));

vi.mock("./nullIfEmptyFilter", () => ({
  NULL_IF_EMPTY_RE: /^nullIf\((.+),\s*''\)$/,
}));

// ---------------------------------------------------------------------------
// Module under test
// ---------------------------------------------------------------------------

import type { QueryType } from "@/src/features/query/types";

function makeQuery(overrides: Partial<QueryType> = {}): QueryType {
  return {
    view: "traces",
    dimensions: [],
    metrics: [{ measure: "count", aggregation: "count" }],
    filters: [],
    timeDimension: null,
    fromTimestamp: "2024-01-01T00:00:00.000Z",
    toTimestamp: "2024-01-31T23:59:59.999Z",
    orderBy: null,
    ...overrides,
  } as QueryType;
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("executeQueryES", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockDataSource = "elasticsearch";
  });

  afterEach(() => {
    mockDataSource = "clickhouse";
  });

  it("should call aggregateES with index and body from ESQueryBuilder", async () => {
    const { executeQueryES } = await import("../queryExecutor-es");

    aggregateESMock.mockResolvedValue({
      count_count: { value: 42 },
    });

    const query = makeQuery();
    await executeQueryES("proj-1", query);

    // ESQueryBuilder.build should have been called
    expect(esBuilderBuildMock).toHaveBeenCalledWith(query, "proj-1");

    // aggregateES should have been called with the built index/body
    expect(aggregateESMock).toHaveBeenCalledTimes(1);
    const opts = aggregateESMock.mock.calls[0][0];
    expect(opts.index).toBe("langfuse_traces");
    expect(opts.body).toBeDefined();
    expect(opts.body.size).toBe(0);
  });

  it("should pass correct tags to aggregateES", async () => {
    const { executeQueryES } = await import("../queryExecutor-es");

    aggregateESMock.mockResolvedValue({ count_count: { value: 1 } });

    await executeQueryES("proj-1", makeQuery());

    const opts = aggregateESMock.mock.calls[0][0];
    expect(opts.tags).toEqual({
      feature: "custom-queries",
      type: "traces",
      kind: "analytic",
      projectId: "proj-1",
    });
  });

  it("should flatten aggregation response into rows", async () => {
    const { executeQueryES } = await import("../queryExecutor-es");

    aggregateESMock.mockResolvedValue({
      count_count: { value: 42 },
    });

    const result = await executeQueryES("proj-1", makeQuery());

    expect(Array.isArray(result)).toBe(true);
    expect(result.length).toBeGreaterThanOrEqual(1);
    expect(result[0].count_count).toBe(42);
  });

  it("should handle different view types", async () => {
    const { executeQueryES } = await import("../queryExecutor-es");

    for (const view of ["traces", "observations", "scores-numeric", "scores-categorical"]) {
      vi.clearAllMocks();

      esBuilderBuildMock.mockResolvedValue({
        index: `langfuse_${view === "scores-numeric" || view === "scores-categorical" ? "scores" : view}`,
        body: { size: 0, query: {}, aggs: { count_count: { value_count: { field: "_id" } } } },
      });
      aggregateESMock.mockResolvedValue({ count_count: { value: 5 } });

      const query = makeQuery({ view: view as any });
      await executeQueryES("proj-1", query);

      expect(aggregateESMock).toHaveBeenCalledTimes(1);
    }
  });
});

// ===========================================================================
// Data source switching (via executeQuery in queryExecutor.ts)
// ===========================================================================

describe("data source switching", () => {
  const { queryClickhouse } = await import("@langfuse/shared/src/server");

  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    mockDataSource = "clickhouse";
  });

  it("should use ES path when useElasticsearch() returns true", async () => {
    mockDataSource = "elasticsearch";
    const { executeQuery } = await import("../queryExecutor");

    aggregateESMock.mockResolvedValue({ count_count: { value: 42 } });

    const result = await executeQuery("proj-1", makeQuery());

    // aggregateES should have been called (ES path)
    expect(aggregateESMock).toHaveBeenCalled();
    // queryClickhouse should NOT have been called
    expect(queryClickhouse).not.toHaveBeenCalled();
  });

  it("should use ClickHouse path when useElasticsearch() returns false", async () => {
    mockDataSource = "clickhouse";
    const { executeQuery } = await import("../queryExecutor");

    const query = makeQuery();
    await executeQuery("proj-1", query);

    // queryClickhouse should be called (CH path)
    expect(queryClickhouse).toHaveBeenCalled();
    // aggregateES should NOT have been called
    expect(aggregateESMock).not.toHaveBeenCalled();
  });
});

// ===========================================================================
// SSE streaming — ES mode returns all results at once
// ===========================================================================

describe("ES mode SSE streaming behavior", () => {
  it("executeQueryES returns complete results (not streamed)", async () => {
    mockDataSource = "elasticsearch";
    const { executeQueryES } = await import("../queryExecutor-es");

    aggregateESMock.mockResolvedValue({
      time_dimension: {
        buckets: [
          {
            key_as_string: "2024-01-01T00:00:00.000Z",
            key: 1704067200000,
            doc_count: 10,
            sum_totalCost: { value: 50 },
          },
          {
            key_as_string: "2024-01-02T00:00:00.000Z",
            key: 1704153600000,
            doc_count: 20,
            sum_totalCost: { value: 100 },
          },
        ],
      },
    });

    esBuilderBuildMock.mockResolvedValue({
      index: "langfuse_traces",
      body: { size: 0, query: {}, aggs: {} },
    });

    const query = makeQuery({
      timeDimension: { granularity: "day" },
      metrics: [{ measure: "totalCost", aggregation: "sum" }],
    });

    const result = await executeQueryES("proj-1", query);

    // ES returns all rows at once (no streaming), suitable for SSE wrapping
    expect(Array.isArray(result)).toBe(true);
    expect(result.length).toBe(2);

    // The SSE endpoint will iterate over these rows and send them as events
    expect(result[0]).toHaveProperty("time_dimension");
    expect(result[0]).toHaveProperty("sum_totalCost");
  });
});
