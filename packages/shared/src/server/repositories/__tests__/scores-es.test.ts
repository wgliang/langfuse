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

vi.mock("../../logger", () => ({
  logger: {
    info: vi.fn(),
    error: vi.fn(),
    warn: vi.fn(),
    debug: vi.fn(),
  },
}));

vi.mock("../scores_converters", () => ({
  convertClickhouseScoreToDomain: (record: Record<string, unknown>, _includeMetadata?: boolean) => ({
    ...record,
    createdAt: new Date("2024-01-01"),
    updatedAt: new Date("2024-01-01"),
    timestamp: new Date("2024-01-01"),
  }),
}));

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
  getProjectIdEsFilter: vi.fn().mockReturnValue({
    scoresFilter: {
      push: vi.fn(),
      apply: () => ({
        query: {
          bool: {
            filter: [{ term: { project_id: "proj-1" } }],
          },
        },
      }),
    },
  }),
}));

// ---------------------------------------------------------------------------
// Module under test
// ---------------------------------------------------------------------------

import {
  getScoreByIdES,
  getScoresForTracesES,
  searchExistingAnnotationScoreES,
} from "../scores-es";

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("getScoreByIdES", () => {
  beforeEach(() => vi.clearAllMocks());

  it("should generate correct query structure with project_id and score id", async () => {
    searchESMock.mockResolvedValue([
      {
        id: "score-1",
        project_id: "proj-1",
        name: "accuracy",
        value: 0.95,
        source: "API",
        data_type: "NUMERIC",
        metadata: {},
      },
    ]);

    const result = await getScoreByIdES({
      projectId: "proj-1",
      scoreId: "score-1",
    });

    expect(searchESMock).toHaveBeenCalledTimes(1);
    const opts = searchESMock.mock.calls[0][0];

    expect(opts.index).toBe("langfuse_scores");

    // Verify bool filter
    const filter = opts.body.query.bool.filter;
    expect(filter).toEqual(
      expect.arrayContaining([
        { term: { project_id: "proj-1" } },
        { term: { id: "score-1" } },
      ]),
    );

    // Sort by event_ts desc
    expect(opts.body.sort).toEqual([{ event_ts: "desc" }]);
    expect(opts.size).toBe(1);

    expect(result).toBeDefined();
    expect(result!.id).toBe("score-1");
  });

  it("should include source filter when provided", async () => {
    searchESMock.mockResolvedValue([]);

    await getScoreByIdES({
      projectId: "proj-1",
      scoreId: "score-1",
      source: "ANNOTATION",
    });

    const filter = searchESMock.mock.calls[0][0].body.query.bool.filter;
    expect(filter).toEqual(
      expect.arrayContaining([{ term: { source: "ANNOTATION" } }]),
    );
  });

  it("should return undefined when no results", async () => {
    searchESMock.mockResolvedValue([]);

    const result = await getScoreByIdES({
      projectId: "proj-1",
      scoreId: "nonexistent",
    });

    expect(result).toBeUndefined();
  });
});

describe("getScoresForTracesES", () => {
  beforeEach(() => vi.clearAllMocks());

  it("should use terms query for trace_id list", async () => {
    searchESMock.mockResolvedValue([
      {
        id: "score-1",
        project_id: "proj-1",
        trace_id: "trace-1",
        name: "quality",
        value: 0.8,
        source: "API",
        data_type: "NUMERIC",
        metadata: {},
      },
    ]);

    await getScoresForTracesES({
      projectId: "proj-1",
      traceIds: ["trace-1", "trace-2"],
    });

    expect(searchESMock).toHaveBeenCalledTimes(1);
    const opts = searchESMock.mock.calls[0][0];

    expect(opts.index).toBe("langfuse_scores");

    const filter = opts.body.query.bool.filter;
    expect(filter).toEqual(
      expect.arrayContaining([
        { term: { project_id: "proj-1" } },
        { terms: { trace_id: ["trace-1", "trace-2"] } },
      ]),
    );
  });

  it("should return empty array when traceIds is empty", async () => {
    const result = await getScoresForTracesES({
      projectId: "proj-1",
      traceIds: [],
    });

    expect(result).toEqual([]);
    expect(searchESMock).not.toHaveBeenCalled();
  });

  it("should filter by level=trace (observation_id IS NULL)", async () => {
    searchESMock.mockResolvedValue([]);

    await getScoresForTracesES({
      projectId: "proj-1",
      traceIds: ["trace-1"],
      level: "trace",
    });

    const filter = searchESMock.mock.calls[0][0].body.query.bool.filter;
    const notExistsFilter = filter.find(
      (f: Record<string, unknown>) =>
        "bool" in f &&
        (f.bool as Record<string, unknown>).must_not !== undefined,
    );
    expect(notExistsFilter).toBeDefined();
  });

  it("should filter by level=observation (observation_id EXISTS)", async () => {
    searchESMock.mockResolvedValue([]);

    await getScoresForTracesES({
      projectId: "proj-1",
      traceIds: ["trace-1"],
      level: "observation",
    });

    const filter = searchESMock.mock.calls[0][0].body.query.bool.filter;
    const existsFilter = filter.find(
      (f: Record<string, unknown>) => "exists" in f,
    );
    expect(existsFilter).toEqual({ exists: { field: "observation_id" } });
  });

  it("should include timestamp range with 1h interval when timestamp provided", async () => {
    searchESMock.mockResolvedValue([]);

    const ts = new Date("2024-06-15T12:00:00Z");
    await getScoresForTracesES({
      projectId: "proj-1",
      traceIds: ["trace-1"],
      timestamp: ts,
    });

    const filter = searchESMock.mock.calls[0][0].body.query.bool.filter;
    const rangeFilter = filter.find(
      (f: Record<string, unknown>) => "range" in f,
    );
    expect(rangeFilter).toBeDefined();

    // The cutoff should be 1 hour before the provided timestamp
    const expectedCutoff = new Date(ts.getTime() - 60 * 60 * 1000);
    expect(rangeFilter.range.timestamp.gte).toBe(expectedCutoff.toISOString());
  });
});

describe("searchExistingAnnotationScoreES", () => {
  beforeEach(() => vi.clearAllMocks());

  it("should build composite bool query with annotation source and data_type", async () => {
    searchESMock.mockResolvedValue([
      {
        id: "score-1",
        project_id: "proj-1",
        trace_id: "trace-1",
        name: "relevance",
        value: 1,
        source: "ANNOTATION",
        data_type: "NUMERIC",
        metadata: {},
      },
    ]);

    await searchExistingAnnotationScoreES(
      "proj-1",
      null,          // observationId
      "trace-1",     // traceId
      null,          // sessionId
      "relevance",   // name
      undefined,     // configId
      "NUMERIC",     // dataType
    );

    expect(searchESMock).toHaveBeenCalledTimes(1);
    const opts = searchESMock.mock.calls[0][0];

    expect(opts.index).toBe("langfuse_scores");

    const filter = opts.body.query.bool.filter;

    // Must include source=ANNOTATION and data_type
    expect(filter).toEqual(
      expect.arrayContaining([
        { term: { project_id: "proj-1" } },
        { term: { source: "ANNOTATION" } },
        { term: { data_type: "NUMERIC" } },
        { term: { trace_id: "trace-1" } },
      ]),
    );

    // observation_id is null — should have must_not exists
    const obsFilter = filter.find(
      (f: Record<string, unknown>) =>
        "bool" in f &&
        JSON.stringify(f).includes("observation_id"),
    );
    expect(obsFilter).toBeDefined();

    // Should have a should clause for name
    const shouldFilter = filter.find(
      (f: Record<string, unknown>) =>
        "bool" in f &&
        (f.bool as Record<string, unknown>).should !== undefined,
    );
    expect(shouldFilter).toBeDefined();
  });

  it("should throw when both name and configId are undefined", async () => {
    await expect(
      searchExistingAnnotationScoreES(
        "proj-1",
        null,
        "trace-1",
        null,
        undefined,  // name
        undefined,  // configId
        "NUMERIC",
      ),
    ).rejects.toThrow("Either name or configId");
  });

  it("should use exists filter for non-null observation_id", async () => {
    searchESMock.mockResolvedValue([]);

    await searchExistingAnnotationScoreES(
      "proj-1",
      "obs-1",     // observationId
      "trace-1",   // traceId
      null,        // sessionId
      "test",      // name
      undefined,   // configId
      "BOOLEAN",
    );

    const filter = searchESMock.mock.calls[0][0].body.query.bool.filter;

    // observation_id should be a term match, not must_not exists
    expect(filter).toEqual(
      expect.arrayContaining([
        { term: { observation_id: "obs-1" } },
      ]),
    );
  });

  it("should include both name and configId in should clause when both provided", async () => {
    searchESMock.mockResolvedValue([]);

    await searchExistingAnnotationScoreES(
      "proj-1",
      null,
      "trace-1",
      null,
      "my-name",
      "config-1",
      "CATEGORICAL",
    );

    const filter = searchESMock.mock.calls[0][0].body.query.bool.filter;

    const shouldFilter = filter.find(
      (f: Record<string, unknown>) =>
        "bool" in f &&
        (f.bool as Record<string, unknown>).should !== undefined,
    );

    expect(shouldFilter).toBeDefined();
    const shouldClauses = (shouldFilter.bool as { should: unknown[] }).should;
    expect(shouldClauses).toEqual(
      expect.arrayContaining([
        { term: { name: "my-name" } },
        { term: { config_id: "config-1" } },
      ]),
    );
  });
});
