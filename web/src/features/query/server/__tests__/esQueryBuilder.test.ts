import { describe, it, expect, vi, beforeEach } from "vitest";

// ---------------------------------------------------------------------------
// Mocks
// ---------------------------------------------------------------------------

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

vi.mock("@langfuse/shared/src/server/elasticsearch/repository-base", () => ({
  aggregateES: vi.fn(),
}));

vi.mock("@langfuse/shared", () => ({
  InvalidRequestError: class extends Error {
    constructor(msg: string) {
      super(msg);
      this.name = "InvalidRequestError";
    }
  },
  singleFilter: {
    // Minimal schema stub for segment filter
    parse: (v: unknown) => v,
    safeParse: (v: unknown) => ({ success: true, data: v }),
  },
}));

// Mock EsFilter classes that the builder uses internally
vi.mock("@langfuse/shared/src/server/queries/es-dsl/es-filter", () => ({
  EsStringFilter: vi.fn().mockImplementation((opts: Record<string, unknown>) => ({
    index: opts.index,
    field: opts.field,
    operator: opts.operator,
    value: opts.value,
    apply: () => ({ query: { term: { [opts.field as string]: opts.value } } }),
  })),
  EsDateTimeFilter: vi.fn().mockImplementation((opts: Record<string, unknown>) => ({
    index: opts.index,
    field: opts.field,
    operator: opts.operator,
    value: opts.value,
    apply: () => {
      const opMap: Record<string, string> = { ">": "gt", "<": "lt", ">=": "gte", "<=": "lte" };
      const esOp = opMap[opts.operator as string] ?? "gte";
      return {
        query: {
          range: {
            [opts.field as string]: { [esOp]: (opts.value as Date).toISOString() },
          },
        },
      };
    },
  })),
}));

vi.mock("@langfuse/shared/src/server/queries/es-dsl", () => {
  const EsFilterListImpl = vi.fn().mockImplementation(function (
    this: { filters: unknown[]; push: (...f: unknown[]) => void; apply: () => unknown },
    filters: unknown[] = [],
  ) {
    this.filters = [...filters];
    this.push = (...f: unknown[]) => { this.filters.push(...f); };
    this.apply = () => {
      if (this.filters.length === 0) return { query: { match_all: {} } };
      const clauses = this.filters.map((f: any) => f.apply().query);
      if (clauses.length === 1) return { query: clauses[0] };
      return { query: { bool: { filter: clauses } } };
    };
  });

  return {
    createEsFilterFromFilterState: vi.fn().mockReturnValue([]),
    EsFilterList: EsFilterListImpl,
    EsStringFilter: vi.fn(),
    EsDateTimeFilter: vi.fn(),
  };
});

vi.mock("@/src/features/query/dataModel", async () => {
  // Import real data model for accurate view declarations
  return {
    getViewDeclaration: vi.fn().mockImplementation((viewName: string) => {
      const viewMap: Record<string, any> = {
        traces: {
          name: "traces",
          baseCte: "traces FINAL",
          timeDimension: "timestamp",
          dimensions: {
            id: { sql: "traces.id", alias: "id", type: "string" },
            name: { sql: "traces.name", alias: "name", type: "string" },
            environment: { sql: "traces.environment", alias: "environment", type: "string" },
            userId: { sql: "traces.user_id", alias: "userId", type: "string" },
            tags: { sql: "traces.tags", alias: "tags", type: "string[]" },
            timestampMonth: {
              sql: "formatDateTime(traces.timestamp, '%Y-%m')",
              alias: "timestampMonth",
              type: "string",
            },
          },
          measures: {
            count: { sql: "count(*)", alias: "count", type: "integer" },
            totalCost: { sql: "sum(observations.total_cost)", alias: "totalCost", type: "decimal" },
            uniqueUserIds: { sql: "uniq(traces.user_id)", alias: "uniqueUserIds", type: "integer" },
            latency: {
              sql: "date_diff('millisecond', min(observations.start_time), max(observations.end_time))",
              alias: "latency",
              type: "integer",
            },
          },
          tableRelations: {},
          segments: [],
        },
        observations: {
          name: "observations",
          baseCte: "observations FINAL",
          timeDimension: "start_time",
          dimensions: {
            id: { sql: "observations.id", alias: "id", type: "string" },
            name: { sql: "observations.name", alias: "name", type: "string" },
            type: { sql: "observations.type", alias: "type", type: "string" },
            environment: { sql: "observations.environment", alias: "environment", type: "string" },
          },
          measures: {
            count: { sql: "@@AGG@@(1)", aggs: { agg: "count" }, alias: "count", type: "integer" },
            totalCost: { sql: "@@AGG1@@(total_cost)", aggs: { agg1: "sum" }, alias: "totalCost", type: "decimal" },
          },
          tableRelations: {},
          segments: [],
        },
        scores_numeric: {
          name: "scores_numeric",
          baseCte: "scores scores_numeric FINAL",
          timeDimension: "timestamp",
          dimensions: {
            id: { sql: "scores_numeric.id", alias: "id", type: "string" },
            name: { sql: "scores_numeric.name", alias: "name", type: "string" },
            value: { sql: "scores_numeric.value", alias: "value", type: "number" },
          },
          measures: {
            count: { sql: "count(*)", alias: "count", type: "integer" },
            value: { sql: "any(value)", alias: "value", type: "number" },
          },
          tableRelations: {},
          segments: [
            { column: "data_type", operator: "does not contain", value: "CATEGORICAL", type: "string" },
          ],
        },
        scores_categorical: {
          name: "scores_categorical",
          baseCte: "scores scores_categorical FINAL",
          timeDimension: "timestamp",
          dimensions: {
            id: { sql: "scores_categorical.id", alias: "id", type: "string" },
            name: { sql: "scores_categorical.name", alias: "name", type: "string" },
          },
          measures: {
            count: { sql: "count(*)", alias: "count", type: "integer" },
          },
          tableRelations: {},
          segments: [
            { column: "data_type", operator: "=", value: "CATEGORICAL", type: "string" },
          ],
        },
      };
      // Handle view name aliases
      const key = viewName === "scores-numeric" ? "scores_numeric"
        : viewName === "scores-categorical" ? "scores_categorical"
        : viewName;
      return viewMap[key] ?? viewMap["traces"];
    }),
  };
});

vi.mock("@/src/features/query/types", async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  return {
    ...actual,
    query: {
      safeParse: () => ({ success: true }),
    },
  };
});

vi.mock("./nullIfEmptyFilter", () => ({
  NULL_IF_EMPTY_RE: /^nullIf\((.+),\s*''\)$/,
}));

// ---------------------------------------------------------------------------
// Module under test
// ---------------------------------------------------------------------------

import { EsQueryBuilder } from "../esQueryBuilder";
import type { QueryType } from "@/src/features/query/types";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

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

describe("EsQueryBuilder", () => {
  beforeEach(() => vi.clearAllMocks());

  // =========================================================================
  // 1. Basic query — no dimensions, no filters, only metrics → global agg
  // =========================================================================
  describe("basic query (global aggregation)", () => {
    it("should produce global aggregation with metrics only", async () => {
      const builder = new EsQueryBuilder();
      const query = makeQuery();
      const result = await builder.build(query, "proj-1");

      expect(result.index).toBe("langfuse_traces");
      expect(result.body.size).toBe(0);
      expect(result.body.query).toBeDefined();
      expect(result.body.aggs).toBeDefined();

      // No composite or bucket-level aggregations
      const aggsStr = JSON.stringify(result.body.aggs);
      expect(aggsStr).not.toContain("composite");
      expect(aggsStr).not.toContain("date_histogram");
    });

    it("should include project_id and time range in filter", async () => {
      const builder = new EsQueryBuilder();
      const result = await builder.build(makeQuery(), "proj-1");

      const filterStr = JSON.stringify(result.body.query);
      expect(filterStr).toContain("project_id");
      expect(filterStr).toContain("proj-1");
      // Time range
      expect(filterStr).toContain("2024-01-01");
      expect(filterStr).toContain("2024-01-31");
    });
  });

  // =========================================================================
  // 2. Single dimension + time → date_histogram + metric sub-aggs
  // =========================================================================
  describe("single dimension with time", () => {
    it("should produce date_histogram for time dimension only", async () => {
      const builder = new EsQueryBuilder();
      const query = makeQuery({
        timeDimension: { granularity: "day" },
        metrics: [{ measure: "totalCost", aggregation: "sum" }],
      });

      const result = await builder.build(query, "proj-1");
      const aggs = result.body.aggs as Record<string, any>;

      // Should have a time_dimension key with date_histogram
      expect(aggs.time_dimension).toBeDefined();
      expect(aggs.time_dimension.date_histogram).toBeDefined();
      expect(aggs.time_dimension.date_histogram.field).toBe("timestamp");

      // Day granularity → calendar_interval "1d"
      expect(aggs.time_dimension.date_histogram.calendar_interval).toBe("1d");

      // min_doc_count: 0 for gap filling
      expect(aggs.time_dimension.date_histogram.min_doc_count).toBe(0);

      // extended_bounds
      expect(aggs.time_dimension.date_histogram.extended_bounds).toBeDefined();

      // Sub-aggs for metrics
      expect(aggs.time_dimension.aggs).toBeDefined();
      expect(aggs.time_dimension.aggs.sum_totalCost).toBeDefined();
      expect(aggs.time_dimension.aggs.sum_totalCost.sum).toBeDefined();
    });

    it("should use correct intervals for different granularities", async () => {
      const cases: Array<{ granularity: string; expectedKey: string; expected: string }> = [
        { granularity: "minute", expectedKey: "fixedInterval", expected: "1m" },
        { granularity: "hour", expectedKey: "fixedInterval", expected: "1h" },
        { granularity: "day", expectedKey: "calendarInterval", expected: "1d" },
        { granularity: "week", expectedKey: "calendarInterval", expected: "1w" },
        { granularity: "month", expectedKey: "calendarInterval", expected: "1M" },
      ];

      for (const { granularity, expectedKey, expected } of cases) {
        const builder = new EsQueryBuilder();
        const query = makeQuery({
          timeDimension: { granularity: granularity as any },
          metrics: [{ measure: "count", aggregation: "count" }],
        });

        const result = await builder.build(query, "proj-1");
        const dateHist = (result.body.aggs as any).time_dimension.date_histogram;

        const snakeKey = expectedKey === "fixedInterval"
          ? "fixed_interval"
          : "calendar_interval";
        expect(dateHist[snakeKey]).toBe(expected);
      }
    });

    it("should use terms + sub-aggs for regular dimension (no time)", async () => {
      const builder = new EsQueryBuilder();
      const query = makeQuery({
        dimensions: [{ field: "name" }],
        metrics: [{ measure: "count", aggregation: "count" }],
      });

      const result = await builder.build(query, "proj-1");
      const aggs = result.body.aggs as Record<string, any>;

      // Single dimension → single-level terms
      expect(aggs.name).toBeDefined();
      expect(aggs.name.terms).toBeDefined();
      expect(aggs.name.terms.field).toBe("name");
    });
  });

  // =========================================================================
  // 3. Multiple dimensions → composite aggregation
  // =========================================================================
  describe("multiple dimensions", () => {
    it("should produce composite aggregation for 2+ dimensions", async () => {
      const builder = new EsQueryBuilder();
      const query = makeQuery({
        dimensions: [{ field: "name" }, { field: "environment" }],
        metrics: [{ measure: "count", aggregation: "count" }],
      });

      const result = await builder.build(query, "proj-1");
      const aggs = result.body.aggs as Record<string, any>;

      expect(aggs.composite_buckets).toBeDefined();
      expect(aggs.composite_buckets.composite).toBeDefined();
      expect(aggs.composite_buckets.composite.sources).toHaveLength(2);

      // Verify source names
      const sourceNames = aggs.composite_buckets.composite.sources.map(
        (s: any) => Object.keys(s)[0],
      );
      expect(sourceNames).toContain("name");
      expect(sourceNames).toContain("environment");
    });

    it("should use composite for dimension + time dimension", async () => {
      const builder = new EsQueryBuilder();
      const query = makeQuery({
        dimensions: [{ field: "name" }],
        timeDimension: { granularity: "day" },
        metrics: [{ measure: "count", aggregation: "count" }],
      });

      const result = await builder.build(query, "proj-1");
      const aggs = result.body.aggs as Record<string, any>;

      // name + time_dimension = 2 sources → composite
      expect(aggs.composite_buckets).toBeDefined();
      expect(aggs.composite_buckets.composite.sources).toHaveLength(2);

      const sourceNames = aggs.composite_buckets.composite.sources.map(
        (s: any) => Object.keys(s)[0],
      );
      expect(sourceNames).toContain("time_dimension");
      expect(sourceNames).toContain("name");
    });
  });

  // =========================================================================
  // 4. All aggregation functions → correct ES DSL mapping
  // =========================================================================
  describe("aggregation function mapping", () => {
    it("should map sum to ES sum aggregation", async () => {
      const builder = new EsQueryBuilder();
      const query = makeQuery({
        metrics: [{ measure: "totalCost", aggregation: "sum" }],
      });
      const result = await builder.build(query, "proj-1");
      const aggsStr = JSON.stringify(result.body.aggs);
      expect(aggsStr).toContain('"sum"');
    });

    it("should map avg to ES avg aggregation", async () => {
      const builder = new EsQueryBuilder();
      const query = makeQuery({
        metrics: [{ measure: "totalCost", aggregation: "avg" }],
      });
      const result = await builder.build(query, "proj-1");
      const aggsStr = JSON.stringify(result.body.aggs);
      expect(aggsStr).toContain('"avg"');
    });

    it("should map count to value_count on _id", async () => {
      const builder = new EsQueryBuilder();
      const query = makeQuery({
        metrics: [{ measure: "count", aggregation: "count" }],
      });
      const result = await builder.build(query, "proj-1");
      const aggsStr = JSON.stringify(result.body.aggs);
      expect(aggsStr).toContain("value_count");
    });

    it("should map max/min to ES max/min", async () => {
      const builder = new EsQueryBuilder();
      for (const agg of ["max", "min"] as const) {
        const query = makeQuery({
          metrics: [{ measure: "totalCost", aggregation: agg }],
        });
        const result = await builder.build(query, "proj-1");
        expect(JSON.stringify(result.body.aggs)).toContain(`"${agg}"`);
      }
    });

    it("should map p50 to percentiles with percents: [50]", async () => {
      const builder = new EsQueryBuilder();
      const query = makeQuery({
        metrics: [{ measure: "totalCost", aggregation: "p50" }],
      });
      const result = await builder.build(query, "proj-1");
      const aggs = result.body.aggs as any;
      const p50Agg = aggs.p50_totalCost;
      expect(p50Agg).toBeDefined();
      expect(p50Agg.percentiles).toBeDefined();
      expect(p50Agg.percentiles.percents).toEqual([50]);
    });

    it("should map p95 to percentiles with percents: [95]", async () => {
      const builder = new EsQueryBuilder();
      const query = makeQuery({
        metrics: [{ measure: "totalCost", aggregation: "p95" }],
      });
      const result = await builder.build(query, "proj-1");
      const aggs = result.body.aggs as any;
      expect(aggs.p95_totalCost.percentiles.percents).toEqual([95]);
    });

    it("should map uniq to cardinality aggregation", async () => {
      const builder = new EsQueryBuilder();
      const query = makeQuery({
        metrics: [{ measure: "uniqueUserIds", aggregation: "uniq" }],
      });
      const result = await builder.build(query, "proj-1");
      const aggs = result.body.aggs as any;
      expect(aggs.uniq_uniqueUserIds).toBeDefined();
      expect(aggs.uniq_uniqueUserIds.cardinality).toBeDefined();
    });

    it("should map histogram to ES histogram aggregation", async () => {
      const builder = new EsQueryBuilder({ bins: 20 });
      const query = makeQuery({
        metrics: [{ measure: "totalCost", aggregation: "histogram" }],
      });
      const result = await builder.build(query, "proj-1");
      const aggsStr = JSON.stringify(result.body.aggs);
      expect(aggsStr).toContain("histogram");
    });
  });

  // =========================================================================
  // 5. View mapping — correct ES index for each view
  // =========================================================================
  describe("view mapping", () => {
    const viewIndexCases: Array<{ view: string; expectedIndex: string }> = [
      { view: "traces", expectedIndex: "langfuse_traces" },
      { view: "observations", expectedIndex: "langfuse_observations" },
      { view: "scores-numeric", expectedIndex: "langfuse_scores" },
      { view: "scores-categorical", expectedIndex: "langfuse_scores" },
    ];

    for (const { view, expectedIndex } of viewIndexCases) {
      it(`should map view '${view}' to index '${expectedIndex}'`, async () => {
        const builder = new EsQueryBuilder();
        const query = makeQuery({
          view: view as any,
          metrics: [{ measure: "count", aggregation: "count" }],
        });
        const result = await builder.build(query, "proj-1");
        expect(result.index).toBe(expectedIndex);
      });
    }
  });

  // =========================================================================
  // 6. Segments — scores views inject data_type filter
  // =========================================================================
  describe("segments", () => {
    it("should inject segment filter for scores-numeric view", async () => {
      const { createEsFilterFromFilterState } = await import(
        "@langfuse/shared/src/server/queries/es-dsl"
      );
      (createEsFilterFromFilterState as any).mockReturnValue([
        {
          index: "scores_numeric",
          field: "data_type",
          operator: "does not contain",
          apply: () => ({
            query: {
              bool: { must_not: { wildcard: { data_type: "*CATEGORICAL*" } } },
            },
          }),
        },
      ]);

      const builder = new EsQueryBuilder();
      const query = makeQuery({
        view: "scores-numeric" as any,
        metrics: [{ measure: "count", aggregation: "count" }],
      });
      const result = await builder.build(query, "proj-1");

      // createEsFilterFromFilterState should have been called with the segment
      expect(createEsFilterFromFilterState).toHaveBeenCalled();
      const segmentCallArgs = (createEsFilterFromFilterState as any).mock.calls;
      const hasDataTypeSegment = segmentCallArgs.some(
        (args: any) =>
          Array.isArray(args[0]) &&
          args[0].some((f: any) => f.column === "data_type"),
      );
      expect(hasDataTypeSegment).toBe(true);
    });
  });
});

// ===========================================================================
// flattenAggregationResponse (from queryExecutor-es.ts)
// ===========================================================================

describe("flattenAggregationResponse", () => {
  let flattenAggregationResponse: any;

  beforeEach(async () => {
    vi.clearAllMocks();
    const mod = await import("../queryExecutor-es");
    flattenAggregationResponse = mod.flattenAggregationResponse;
  });

  it("should flatten global aggregation (no dimensions)", () => {
    const aggs = {
      count_count: { value: 42 },
      sum_totalCost: { value: 123.45 },
    };
    const query = makeQuery({
      metrics: [
        { measure: "count", aggregation: "count" },
        { measure: "totalCost", aggregation: "sum" },
      ],
    });

    const rows = flattenAggregationResponse(aggs, query);

    expect(rows).toHaveLength(1);
    expect(rows[0].count_count).toBe(42);
    expect(rows[0].sum_totalCost).toBe(123.45);
  });

  it("should flatten single-level bucket (date_histogram)", () => {
    const aggs = {
      time_dimension: {
        buckets: [
          {
            key_as_string: "2024-01-01T00:00:00.000Z",
            key: 1704067200000,
            doc_count: 10,
            sum_totalCost: { value: 50.0 },
          },
          {
            key_as_string: "2024-01-02T00:00:00.000Z",
            key: 1704153600000,
            doc_count: 20,
            sum_totalCost: { value: 100.0 },
          },
        ],
      },
    };
    const query = makeQuery({
      timeDimension: { granularity: "day" },
      metrics: [{ measure: "totalCost", aggregation: "sum" }],
    });

    const rows = flattenAggregationResponse(aggs, query);

    expect(rows).toHaveLength(2);
    expect(rows[0].time_dimension).toBe("2024-01-01T00:00:00.000Z");
    expect(rows[0].sum_totalCost).toBe(50.0);
    expect(rows[1].time_dimension).toBe("2024-01-02T00:00:00.000Z");
    expect(rows[1].sum_totalCost).toBe(100.0);
  });

  it("should flatten single-level terms bucket", () => {
    const aggs = {
      name: {
        buckets: [
          { key: "trace-a", doc_count: 5, sum_totalCost: { value: 25.0 } },
          { key: "trace-b", doc_count: 3, sum_totalCost: { value: 15.0 } },
        ],
      },
    };
    const query = makeQuery({
      dimensions: [{ field: "name" }],
      metrics: [{ measure: "totalCost", aggregation: "sum" }],
    });

    const rows = flattenAggregationResponse(aggs, query);

    expect(rows).toHaveLength(2);
    expect(rows[0].name).toBe("trace-a");
    expect(rows[0].sum_totalCost).toBe(25.0);
  });

  it("should flatten composite aggregation buckets", () => {
    const aggs = {
      composite_buckets: {
        buckets: [
          {
            key: { name: "trace-a", environment: "production" },
            doc_count: 5,
            sum_totalCost: { value: 25.0 },
          },
          {
            key: { name: "trace-b", environment: "staging" },
            doc_count: 3,
            sum_totalCost: { value: 15.0 },
          },
        ],
      },
    };
    const query = makeQuery({
      dimensions: [{ field: "name" }, { field: "environment" }],
      metrics: [{ measure: "totalCost", aggregation: "sum" }],
    });

    const rows = flattenAggregationResponse(aggs, query);

    expect(rows).toHaveLength(2);
    expect(rows[0].name).toBe("trace-a");
    expect(rows[0].environment).toBe("production");
    expect(rows[0].sum_totalCost).toBe(25.0);
  });

  it("should extract percentile values correctly", () => {
    const aggs = {
      p50_totalCost: {
        values: { "50.0": 42.5 },
      },
    };
    const query = makeQuery({
      metrics: [{ measure: "totalCost", aggregation: "p50" }],
    });

    const rows = flattenAggregationResponse(aggs, query);

    expect(rows).toHaveLength(1);
    expect(rows[0].p50_totalCost).toBe(42.5);
  });

  it("should handle empty buckets gracefully", () => {
    const aggs = {
      time_dimension: { buckets: [] },
    };
    const query = makeQuery({
      timeDimension: { granularity: "day" },
      metrics: [{ measure: "count", aggregation: "count" }],
    });

    const rows = flattenAggregationResponse(aggs, query);
    expect(rows).toEqual([]);
  });

  it("should handle null aggregation response", () => {
    const query = makeQuery();
    expect(flattenAggregationResponse(null, query)).toEqual([]);
    expect(flattenAggregationResponse(undefined, query)).toEqual([]);
    expect(flattenAggregationResponse({}, query)).toEqual([]);
  });

  it("should handle __null__ sentinel in terms keys", () => {
    const aggs = {
      name: {
        buckets: [
          { key: "__null__", doc_count: 2, count_count: { value: 2 } },
          { key: "trace-a", doc_count: 5, count_count: { value: 5 } },
        ],
      },
    };
    const query = makeQuery({
      dimensions: [{ field: "name" }],
      metrics: [{ measure: "count", aggregation: "count" }],
    });

    const rows = flattenAggregationResponse(aggs, query);
    expect(rows[0].name).toBeNull();
    expect(rows[1].name).toBe("trace-a");
  });
});
