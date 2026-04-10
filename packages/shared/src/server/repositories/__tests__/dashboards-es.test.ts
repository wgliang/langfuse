import { describe, it, expect, vi, beforeEach } from "vitest";

// ---------------------------------------------------------------------------
// Mock helpers
// ---------------------------------------------------------------------------

const searchESMock = vi.fn();
const aggregateESMock = vi.fn();
const esClientMock = {
  fieldCaps: vi.fn(),
};

vi.mock("../../elasticsearch/repository-base", () => ({
  searchES: (...args: unknown[]) => searchESMock(...args),
  aggregateES: (...args: unknown[]) => aggregateESMock(...args),
}));

vi.mock("../../elasticsearch/client", () => ({
  esClient: () => esClientMock,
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

vi.mock("../../logger", () => ({
  logger: {
    info: vi.fn(),
    error: vi.fn(),
    warn: vi.fn(),
    debug: vi.fn(),
  },
}));

// Mock the ES DSL filter factory — return proper filter objects that
// buildDashboardEsFilters can iterate over
vi.mock("../../queries/es-dsl", () => ({
  createEsFilterFromFilterState: vi.fn().mockReturnValue([]),
  EsFilterList: vi.fn().mockImplementation((filters: unknown[] = []) => ({
    apply: () => ({
      query: {
        bool: {
          filter: [{ term: { project_id: "proj-1" } }],
        },
      },
    }),
    push: vi.fn(),
    _filters: filters,
  })),
  EsStringFilter: vi.fn(),
  EsDateTimeFilter: vi.fn(),
}));

vi.mock("../../tableMappings", () => ({
  dashboardColumnDefinitions: [],
}));

// Mock extractFromAndToTimestampsFromFilter from dashboards.ts
vi.mock("../dashboards", () => ({
  extractFromAndToTimestampsFromFilter: vi.fn().mockReturnValue([
    {
      type: "datetime",
      operator: ">=",
      value: new Date("2024-01-01T00:00:00.000Z"),
    },
    {
      type: "datetime",
      operator: "<=",
      value: new Date("2024-01-31T23:59:59.999Z"),
    },
  ]),
}));

// ---------------------------------------------------------------------------
// Module under test
// ---------------------------------------------------------------------------

import {
  getScoreAggregateES,
  getObservationCostByTypeByTimeES,
  getObservationUsageByTypeByTimeES,
} from "../dashboards-es";

import type { FilterState } from "../../../types";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeFilter(overrides: FilterState = []): FilterState {
  return [
    {
      column: "timestamp",
      operator: ">=" as const,
      value: new Date("2024-01-01T00:00:00.000Z"),
      type: "datetime" as const,
    },
    {
      column: "timestamp",
      operator: "<=" as const,
      value: new Date("2024-01-31T23:59:59.999Z"),
      type: "datetime" as const,
    },
    ...overrides,
  ];
}

// ===========================================================================
// a) getScoreAggregateES
// ===========================================================================

describe("getScoreAggregateES", () => {
  beforeEach(() => vi.clearAllMocks());

  it("should use composite aggregation with name, source, data_type", async () => {
    aggregateESMock.mockResolvedValue({
      group_by: {
        buckets: [
          {
            key: { name: "accuracy", source: "API", data_type: "NUMERIC" },
            doc_count: 100,
            avg_value: { value: 0.95 },
          },
          {
            key: { name: "toxicity", source: "EVAL", data_type: "NUMERIC" },
            doc_count: 50,
            avg_value: { value: 0.1 },
          },
        ],
        // No after_key → single page
      },
    });

    const result = await getScoreAggregateES("proj-1", makeFilter());

    // Verify aggregateES was called once
    expect(aggregateESMock).toHaveBeenCalledTimes(1);

    const callOpts = aggregateESMock.mock.calls[0][0];

    // Should target scores index
    expect(callOpts.index).toBe("langfuse_scores");

    // Should have composite aggregation with three sources
    const composite = callOpts.body.aggs.group_by.composite;
    expect(composite).toBeDefined();
    expect(composite.sources).toHaveLength(3);
    expect(composite.sources[0]).toHaveProperty("name");
    expect(composite.sources[1]).toHaveProperty("source");
    expect(composite.sources[2]).toHaveProperty("data_type");

    // Sub-aggregation: avg on value
    const subAggs = callOpts.body.aggs.group_by.aggs;
    expect(subAggs.avg_value).toEqual({ avg: { field: "value" } });

    // Tags
    expect(callOpts.tags).toEqual({
      feature: "dashboard",
      type: "scoreAggregate",
      kind: "analytic",
      projectId: "proj-1",
    });

    // Verify result structure
    expect(result).toHaveLength(2);
    expect(result[0]).toEqual({
      name: "accuracy",
      count: "100",
      avg_value: "0.95",
      source: "API",
      data_type: "NUMERIC",
    });
    expect(result[1]).toEqual({
      name: "toxicity",
      count: "50",
      avg_value: "0.1",
      source: "EVAL",
      data_type: "NUMERIC",
    });
  });

  it("should sort results by count descending", async () => {
    aggregateESMock.mockResolvedValue({
      group_by: {
        buckets: [
          {
            key: { name: "low", source: "API", data_type: "NUMERIC" },
            doc_count: 10,
            avg_value: { value: 0.5 },
          },
          {
            key: { name: "high", source: "API", data_type: "NUMERIC" },
            doc_count: 1000,
            avg_value: { value: 0.9 },
          },
          {
            key: { name: "mid", source: "EVAL", data_type: "BOOLEAN" },
            doc_count: 100,
            avg_value: { value: 0.7 },
          },
        ],
      },
    });

    const result = await getScoreAggregateES("proj-1", makeFilter());

    expect(result[0].name).toBe("high");
    expect(result[0].count).toBe("1000");
    expect(result[1].name).toBe("mid");
    expect(result[1].count).toBe("100");
    expect(result[2].name).toBe("low");
    expect(result[2].count).toBe("10");
  });

  it("should include project_id filter", async () => {
    aggregateESMock.mockResolvedValue({
      group_by: { buckets: [] },
    });

    await getScoreAggregateES("my-project", makeFilter());

    const callOpts = aggregateESMock.mock.calls[0][0];
    const filterClauses = callOpts.body.query.bool.filter;

    expect(filterClauses).toEqual(
      expect.arrayContaining([{ term: { project_id: "my-project" } }]),
    );
  });

  it("should handle environment filter via trace ID lookup", async () => {
    // When environment filter is present, it triggers a traces lookup
    const { createEsFilterFromFilterState } = await import(
      "../../queries/es-dsl"
    );

    // Make createEsFilterFromFilterState return an environment filter on traces index
    (createEsFilterFromFilterState as any).mockReturnValueOnce([]).mockReturnValueOnce([
      {
        index: "traces",
        field: "environment",
        operator: "=",
        apply: () => ({
          query: { term: { environment: "production" } },
        }),
      },
    ]);

    // searchES returns trace IDs
    searchESMock.mockResolvedValue([
      { id: "trace-1" },
      { id: "trace-2" },
    ]);

    // aggregateES returns score data
    aggregateESMock.mockResolvedValue({
      group_by: {
        buckets: [
          {
            key: { name: "acc", source: "API", data_type: "NUMERIC" },
            doc_count: 5,
            avg_value: { value: 0.8 },
          },
        ],
      },
    });

    const filterWithEnv: FilterState = [
      ...makeFilter(),
      {
        column: "environment",
        operator: "=" as const,
        value: "production",
        type: "string" as const,
      },
    ];

    const result = await getScoreAggregateES("proj-1", filterWithEnv);

    // searchES should have been called for trace ID lookup
    expect(searchESMock).toHaveBeenCalledTimes(1);
    const searchOpts = searchESMock.mock.calls[0][0];
    expect(searchOpts.index).toBe("langfuse_traces");
    expect(searchOpts.body._source).toEqual(["id"]);

    // The scores query should include trace_id terms filter
    const aggsFilter = aggregateESMock.mock.calls[0][0].body.query.bool.filter;
    expect(aggsFilter).toEqual(
      expect.arrayContaining([
        { terms: { trace_id: ["trace-1", "trace-2"] } },
      ]),
    );

    expect(result).toHaveLength(1);
  });

  it("should return empty array when trace lookup yields no IDs", async () => {
    const { createEsFilterFromFilterState } = await import(
      "../../queries/es-dsl"
    );

    (createEsFilterFromFilterState as any).mockReturnValueOnce([]).mockReturnValueOnce([
      {
        index: "traces",
        field: "environment",
        operator: "=",
        apply: () => ({
          query: { term: { environment: "production" } },
        }),
      },
    ]);

    // No matching traces
    searchESMock.mockResolvedValue([]);

    const filterWithEnv: FilterState = [
      ...makeFilter(),
      {
        column: "environment",
        operator: "=" as const,
        value: "production",
        type: "string" as const,
      },
    ];

    const result = await getScoreAggregateES("proj-1", filterWithEnv);

    expect(result).toEqual([]);
    expect(aggregateESMock).not.toHaveBeenCalled();
  });

  it("should handle null avg_value", async () => {
    aggregateESMock.mockResolvedValue({
      group_by: {
        buckets: [
          {
            key: { name: "cat-score", source: "ANNOTATION", data_type: "CATEGORICAL" },
            doc_count: 20,
            avg_value: { value: null },
          },
        ],
      },
    });

    const result = await getScoreAggregateES("proj-1", makeFilter());

    expect(result[0].avg_value).toBe("0");
  });

  it("should paginate via composite after_key", async () => {
    // First page
    aggregateESMock.mockResolvedValueOnce({
      group_by: {
        buckets: [
          {
            key: { name: "s1", source: "API", data_type: "NUMERIC" },
            doc_count: 10,
            avg_value: { value: 0.5 },
          },
        ],
        after_key: { name: "s1", source: "API", data_type: "NUMERIC" },
      },
    });

    // Second (final) page
    aggregateESMock.mockResolvedValueOnce({
      group_by: {
        buckets: [
          {
            key: { name: "s2", source: "EVAL", data_type: "BOOLEAN" },
            doc_count: 5,
            avg_value: { value: 0.3 },
          },
        ],
        // No after_key → done
      },
    });

    const result = await getScoreAggregateES("proj-1", makeFilter());

    // Should have called aggregateES twice
    expect(aggregateESMock).toHaveBeenCalledTimes(2);

    // Second call should have after key
    const secondCall = aggregateESMock.mock.calls[1][0];
    const composite = secondCall.body.aggs.group_by.composite;
    expect(composite.after).toEqual({
      name: "s1",
      source: "API",
      data_type: "NUMERIC",
    });

    // Should merge both pages
    expect(result).toHaveLength(2);
  });
});

// ===========================================================================
// b) getObservationCostByTypeByTimeES
// ===========================================================================

describe("getObservationCostByTypeByTimeES", () => {
  beforeEach(() => vi.clearAllMocks());

  it("should use date_histogram with correct structure", async () => {
    esClientMock.fieldCaps.mockResolvedValue({
      fields: {
        "cost_details.input": { long: {} },
        "cost_details.output": { long: {} },
        "cost_details.total": { long: {} },
      },
    });

    aggregateESMock.mockResolvedValue({
      by_time: {
        buckets: [
          {
            key_as_string: "2024-01-01T00:00:00.000Z",
            key: 1704067200000,
            doc_count: 10,
            cost_input: { value: 5.0 },
            cost_output: { value: 3.0 },
            cost_total: { value: 8.0 },
          },
          {
            key_as_string: "2024-01-02T00:00:00.000Z",
            key: 1704153600000,
            doc_count: 20,
            cost_input: { value: 10.0 },
            cost_output: { value: 6.0 },
            cost_total: { value: 16.0 },
          },
        ],
      },
    });

    const result = await getObservationCostByTypeByTimeES(
      "proj-1",
      makeFilter(),
    );

    // Verify field_caps was called
    expect(esClientMock.fieldCaps).toHaveBeenCalledTimes(1);
    expect(esClientMock.fieldCaps).toHaveBeenCalledWith({
      index: "langfuse_observations",
      fields: ["cost_details.*"],
    });

    // Verify aggregateES was called
    expect(aggregateESMock).toHaveBeenCalledTimes(1);

    const callOpts = aggregateESMock.mock.calls[0][0];

    // Should target observations index
    expect(callOpts.index).toBe("langfuse_observations");

    // Should have date_histogram
    const dateHist = callOpts.body.aggs.by_time.date_histogram;
    expect(dateHist).toBeDefined();
    expect(dateHist.field).toBe("start_time");

    // Should have fixed_interval
    expect(dateHist.fixed_interval).toBeDefined();
    expect(dateHist.fixed_interval).toMatch(/^\d+s$/);

    // Should have extended_bounds for time bucket fill
    expect(dateHist.extended_bounds).toBeDefined();
    expect(dateHist.min_doc_count).toBe(0);

    // Should have sub-aggregations for each cost type
    const subAggs = callOpts.body.aggs.by_time.aggs;
    expect(subAggs.cost_input).toEqual({ sum: { field: "cost_details.input" } });
    expect(subAggs.cost_output).toEqual({ sum: { field: "cost_details.output" } });
    expect(subAggs.cost_total).toEqual({ sum: { field: "cost_details.total" } });

    // Tags
    expect(callOpts.tags.type).toBe("observationCostByTypeByTime");

    // Verify result structure: should produce 3 keys × 2 buckets = 6 rows
    expect(result).toHaveLength(6);

    // Check first bucket
    const firstBucketRows = result.filter(
      (r) => r.intervalStart.getTime() === 1704067200000,
    );
    expect(firstBucketRows).toHaveLength(3);

    const inputRow = firstBucketRows.find((r) => r.key === "input");
    expect(inputRow).toBeDefined();
    expect(inputRow!.sum).toBe(5.0);

    const outputRow = firstBucketRows.find((r) => r.key === "output");
    expect(outputRow).toBeDefined();
    expect(outputRow!.sum).toBe(3.0);
  });

  it("should handle extended_bounds for time bucket filling", async () => {
    esClientMock.fieldCaps.mockResolvedValue({
      fields: {
        "cost_details.total": { long: {} },
      },
    });

    aggregateESMock.mockResolvedValue({
      by_time: {
        buckets: [
          {
            key_as_string: "2024-01-01T00:00:00.000Z",
            key: 1704067200000,
            doc_count: 0,
            cost_total: { value: 0 },
          },
          {
            key_as_string: "2024-01-15T00:00:00.000Z",
            key: 1705276800000,
            doc_count: 5,
            cost_total: { value: 42 },
          },
        ],
      },
    });

    const result = await getObservationCostByTypeByTimeES(
      "proj-1",
      makeFilter(),
    );

    // Both buckets should be in the result even though the first has 0 docs
    expect(result.length).toBe(2);
    expect(result[0].sum).toBe(0);
    expect(result[1].sum).toBe(42);
  });

  it("should return empty array when no cost fields exist", async () => {
    esClientMock.fieldCaps.mockResolvedValue({
      fields: {},
    });

    const result = await getObservationCostByTypeByTimeES(
      "proj-1",
      makeFilter(),
    );

    expect(result).toEqual([]);
    expect(aggregateESMock).not.toHaveBeenCalled();
  });

  it("should handle null cost values as 0", async () => {
    esClientMock.fieldCaps.mockResolvedValue({
      fields: { "cost_details.total": { long: {} } },
    });

    aggregateESMock.mockResolvedValue({
      by_time: {
        buckets: [
          {
            key_as_string: "2024-01-01T00:00:00.000Z",
            key: 1704067200000,
            doc_count: 5,
            cost_total: { value: null },
          },
        ],
      },
    });

    const result = await getObservationCostByTypeByTimeES(
      "proj-1",
      makeFilter(),
    );

    expect(result[0].sum).toBe(0);
  });

  it("should apply cross-index trace filter when traces filter is present", async () => {
    const { createEsFilterFromFilterState } = await import(
      "../../queries/es-dsl"
    );

    (createEsFilterFromFilterState as any).mockReturnValueOnce([]).mockReturnValueOnce([
      {
        index: "traces",
        field: "environment",
        operator: "=",
        apply: () => ({
          query: { term: { environment: "production" } },
        }),
      },
    ]);

    searchESMock.mockResolvedValue([{ id: "t-1" }, { id: "t-2" }]);

    esClientMock.fieldCaps.mockResolvedValue({
      fields: { "cost_details.total": { long: {} } },
    });

    aggregateESMock.mockResolvedValue({
      by_time: {
        buckets: [
          {
            key_as_string: "2024-01-01T00:00:00.000Z",
            key: 1704067200000,
            doc_count: 3,
            cost_total: { value: 10 },
          },
        ],
      },
    });

    const filterWithEnv: FilterState = [
      ...makeFilter(),
      {
        column: "environment",
        operator: "=" as const,
        value: "production",
        type: "string" as const,
      },
    ];

    await getObservationCostByTypeByTimeES("proj-1", filterWithEnv);

    // searchES should be called for trace lookup
    expect(searchESMock).toHaveBeenCalledTimes(1);

    // observations query should include trace_id terms
    const obsFilter =
      aggregateESMock.mock.calls[0][0].body.query.bool.filter;
    expect(obsFilter).toEqual(
      expect.arrayContaining([
        { terms: { trace_id: ["t-1", "t-2"] } },
      ]),
    );
  });
});

// ===========================================================================
// c) getObservationUsageByTypeByTimeES
// ===========================================================================

describe("getObservationUsageByTypeByTimeES", () => {
  beforeEach(() => vi.clearAllMocks());

  it("should use date_histogram with usage_details sub-fields", async () => {
    esClientMock.fieldCaps.mockResolvedValue({
      fields: {
        "usage_details.input": { long: {} },
        "usage_details.output": { long: {} },
        "usage_details.total": { long: {} },
      },
    });

    aggregateESMock.mockResolvedValue({
      by_time: {
        buckets: [
          {
            key_as_string: "2024-01-01T00:00:00.000Z",
            key: 1704067200000,
            doc_count: 15,
            usage_input: { value: 1000 },
            usage_output: { value: 500 },
            usage_total: { value: 1500 },
          },
        ],
      },
    });

    const result = await getObservationUsageByTypeByTimeES(
      "proj-1",
      makeFilter(),
    );

    // Verify field_caps was called for usage_details
    expect(esClientMock.fieldCaps).toHaveBeenCalledWith({
      index: "langfuse_observations",
      fields: ["usage_details.*"],
    });

    // Verify aggregateES call
    expect(aggregateESMock).toHaveBeenCalledTimes(1);

    const callOpts = aggregateESMock.mock.calls[0][0];

    // Should target observations index
    expect(callOpts.index).toBe("langfuse_observations");

    // Should have date_histogram on start_time
    const dateHist = callOpts.body.aggs.by_time.date_histogram;
    expect(dateHist.field).toBe("start_time");
    expect(dateHist.min_doc_count).toBe(0);
    expect(dateHist.extended_bounds).toBeDefined();

    // Sub-aggregations for each usage type
    const subAggs = callOpts.body.aggs.by_time.aggs;
    expect(subAggs.usage_input).toEqual({
      sum: { field: "usage_details.input" },
    });
    expect(subAggs.usage_output).toEqual({
      sum: { field: "usage_details.output" },
    });
    expect(subAggs.usage_total).toEqual({
      sum: { field: "usage_details.total" },
    });

    // Tags
    expect(callOpts.tags.type).toBe("observationUsageByTime");

    // Result: 3 keys × 1 bucket = 3 rows
    expect(result).toHaveLength(3);

    const inputRow = result.find((r) => r.key === "input");
    expect(inputRow).toBeDefined();
    expect(inputRow!.sum).toBe(1000);

    const outputRow = result.find((r) => r.key === "output");
    expect(outputRow).toBeDefined();
    expect(outputRow!.sum).toBe(500);

    const totalRow = result.find((r) => r.key === "total");
    expect(totalRow).toBeDefined();
    expect(totalRow!.sum).toBe(1500);
  });

  it("should return empty array when no usage fields exist", async () => {
    esClientMock.fieldCaps.mockResolvedValue({
      fields: {},
    });

    const result = await getObservationUsageByTypeByTimeES(
      "proj-1",
      makeFilter(),
    );

    expect(result).toEqual([]);
    expect(aggregateESMock).not.toHaveBeenCalled();
  });

  it("should handle multiple time buckets correctly", async () => {
    esClientMock.fieldCaps.mockResolvedValue({
      fields: {
        "usage_details.input": { long: {} },
        "usage_details.output": { long: {} },
      },
    });

    aggregateESMock.mockResolvedValue({
      by_time: {
        buckets: [
          {
            key_as_string: "2024-01-01T00:00:00.000Z",
            key: 1704067200000,
            doc_count: 10,
            usage_input: { value: 500 },
            usage_output: { value: 200 },
          },
          {
            key_as_string: "2024-01-02T00:00:00.000Z",
            key: 1704153600000,
            doc_count: 20,
            usage_input: { value: 1000 },
            usage_output: { value: 400 },
          },
          {
            key_as_string: "2024-01-03T00:00:00.000Z",
            key: 1704240000000,
            doc_count: 0,
            usage_input: { value: 0 },
            usage_output: { value: 0 },
          },
        ],
      },
    });

    const result = await getObservationUsageByTypeByTimeES(
      "proj-1",
      makeFilter(),
    );

    // 2 keys × 3 buckets = 6 rows
    expect(result).toHaveLength(6);

    // Verify zero-fill bucket
    const zeroBucket = result.filter(
      (r) => r.intervalStart.getTime() === 1704240000000,
    );
    expect(zeroBucket).toHaveLength(2);
    expect(zeroBucket.every((r) => r.sum === 0)).toBe(true);
  });

  it("should handle null usage values as 0", async () => {
    esClientMock.fieldCaps.mockResolvedValue({
      fields: { "usage_details.total": { long: {} } },
    });

    aggregateESMock.mockResolvedValue({
      by_time: {
        buckets: [
          {
            key_as_string: "2024-01-01T00:00:00.000Z",
            key: 1704067200000,
            doc_count: 5,
            usage_total: { value: null },
          },
        ],
      },
    });

    const result = await getObservationUsageByTypeByTimeES(
      "proj-1",
      makeFilter(),
    );

    expect(result[0].sum).toBe(0);
  });

  it("should apply cross-index trace filter", async () => {
    const { createEsFilterFromFilterState } = await import(
      "../../queries/es-dsl"
    );

    (createEsFilterFromFilterState as any).mockReturnValueOnce([]).mockReturnValueOnce([
      {
        index: "traces",
        field: "environment",
        operator: "=",
        apply: () => ({
          query: { term: { environment: "staging" } },
        }),
      },
    ]);

    searchESMock.mockResolvedValue([{ id: "t-a" }]);

    esClientMock.fieldCaps.mockResolvedValue({
      fields: { "usage_details.total": { long: {} } },
    });

    aggregateESMock.mockResolvedValue({
      by_time: {
        buckets: [
          {
            key_as_string: "2024-01-01T00:00:00.000Z",
            key: 1704067200000,
            doc_count: 2,
            usage_total: { value: 100 },
          },
        ],
      },
    });

    const filterWithEnv: FilterState = [
      ...makeFilter(),
      {
        column: "environment",
        operator: "=" as const,
        value: "staging",
        type: "string" as const,
      },
    ];

    await getObservationUsageByTypeByTimeES("proj-1", filterWithEnv);

    // Trace lookup
    expect(searchESMock).toHaveBeenCalledTimes(1);

    // Observations filter includes trace_id restriction
    const obsFilter =
      aggregateESMock.mock.calls[0][0].body.query.bool.filter;
    expect(obsFilter).toEqual(
      expect.arrayContaining([{ terms: { trace_id: ["t-a"] } }]),
    );
  });

  it("should return empty when trace lookup yields no IDs", async () => {
    const { createEsFilterFromFilterState } = await import(
      "../../queries/es-dsl"
    );

    (createEsFilterFromFilterState as any).mockReturnValueOnce([]).mockReturnValueOnce([
      {
        index: "traces",
        field: "environment",
        operator: "=",
        apply: () => ({
          query: { term: { environment: "nope" } },
        }),
      },
    ]);

    searchESMock.mockResolvedValue([]);

    const filterWithEnv: FilterState = [
      ...makeFilter(),
      {
        column: "environment",
        operator: "=" as const,
        value: "nope",
        type: "string" as const,
      },
    ];

    const result = await getObservationUsageByTypeByTimeES(
      "proj-1",
      filterWithEnv,
    );

    expect(result).toEqual([]);
    expect(aggregateESMock).not.toHaveBeenCalled();
  });
});
