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
  env: {
    NODE_ENV: "test",
    LANGFUSE_API_TRACE_OBSERVATIONS_SIZE_LIMIT_BYTES: 50_000_000,
  },
}));

vi.mock("../../instrumentation", () => ({
  recordDistribution: vi.fn(),
}));

vi.mock("../../logger", () => ({
  logger: {
    info: vi.fn(),
    error: vi.fn(),
    warn: vi.fn(),
    debug: vi.fn(),
  },
}));

vi.mock("../observations_converters", () => ({
  convertObservation: (record: Record<string, unknown>) => ({
    ...record,
    startTime: new Date(record.start_time as string || "2024-01-01"),
  }),
  enrichObservationWithModelData: (model: unknown) =>
    model ? { modelName: "test-model" } : {},
}));

vi.mock("../../../db", () => ({
  prisma: {
    model: {
      findFirst: vi.fn().mockResolvedValue(null),
    },
    prompt: {
      findMany: vi.fn().mockResolvedValue([]),
    },
  },
}));

vi.mock("../../queries/es-dsl", () => ({
  createEsFilterFromFilterState: vi.fn().mockReturnValue([]),
  EsFilterList: vi.fn().mockImplementation((filters: unknown[]) => ({
    apply: () => ({
      query: {
        bool: {
          filter: [{ term: { project_id: "proj-1" } }],
        },
      },
    }),
    push: vi.fn().mockImplementation(function (this: { _filters: unknown[] }, ...f: unknown[]) {
      this._filters = [...(this._filters ?? []), ...f];
    }),
    _filters: filters,
  })),
  EsStringFilter: vi.fn().mockImplementation((opts: Record<string, unknown>) => ({
    index: opts.index,
    field: opts.field,
    operator: opts.operator,
    value: opts.value,
  })),
  getProjectIdEsFilter: vi.fn(),
}));

vi.mock("../../errors", () => ({
  LangfuseNotFoundError: class extends Error {
    constructor(msg: string) {
      super(msg);
      this.name = "LangfuseNotFoundError";
    }
  },
  InternalServerError: class extends Error {
    constructor(msg: string) {
      super(msg);
      this.name = "InternalServerError";
    }
  },
}));

// ---------------------------------------------------------------------------
// Module under test
// ---------------------------------------------------------------------------

import {
  getObservationByIdES,
  getObservationsForTraceES,
  getCostForTracesES,
} from "../observations-es";

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("getObservationByIdES", () => {
  beforeEach(() => vi.clearAllMocks());

  it("should generate correct query structure with id and project_id", async () => {
    searchESMock.mockResolvedValue([
      {
        id: "obs-1",
        project_id: "proj-1",
        start_time: "2024-01-01T00:00:00Z",
      },
    ]);

    await getObservationByIdES({
      id: "obs-1",
      projectId: "proj-1",
    });

    expect(searchESMock).toHaveBeenCalledTimes(1);
    const opts = searchESMock.mock.calls[0][0];

    expect(opts.index).toBe("langfuse_observations");

    // Verify bool filter structure
    const filter = opts.body.query.bool.filter;
    expect(filter).toEqual(
      expect.arrayContaining([
        { term: { id: "obs-1" } },
        { term: { project_id: "proj-1" } },
      ]),
    );

    // Sort by event_ts desc
    expect(opts.body.sort).toEqual([{ event_ts: "desc" }]);
    expect(opts.size).toBe(1);
  });

  it("should exclude input/output when fetchWithInputOutput=false", async () => {
    searchESMock.mockResolvedValue([
      {
        id: "obs-1",
        project_id: "proj-1",
        start_time: "2024-01-01T00:00:00Z",
      },
    ]);

    await getObservationByIdES({
      id: "obs-1",
      projectId: "proj-1",
      fetchWithInputOutput: false,
    });

    const body = searchESMock.mock.calls[0][0].body;
    expect(body._source.excludes).toContain("input");
    expect(body._source.excludes).toContain("output");
  });

  it("should NOT exclude input/output when fetchWithInputOutput=true", async () => {
    searchESMock.mockResolvedValue([
      {
        id: "obs-1",
        project_id: "proj-1",
        start_time: "2024-01-01T00:00:00Z",
      },
    ]);

    await getObservationByIdES({
      id: "obs-1",
      projectId: "proj-1",
      fetchWithInputOutput: true,
    });

    const body = searchESMock.mock.calls[0][0].body;
    expect(body._source).toBeUndefined();
  });

  it("should throw LangfuseNotFoundError when no results", async () => {
    searchESMock.mockResolvedValue([]);

    await expect(
      getObservationByIdES({
        id: "nonexistent",
        projectId: "proj-1",
      }),
    ).rejects.toThrow("not found");
  });
});

describe("getObservationsForTraceES", () => {
  beforeEach(() => vi.clearAllMocks());

  it("should filter by trace_id and project_id, sorted by start_time asc", async () => {
    searchESMock.mockResolvedValue([
      {
        id: "obs-1",
        trace_id: "trace-1",
        project_id: "proj-1",
        start_time: "2024-01-01T00:00:00Z",
        metadata: {},
      },
      {
        id: "obs-2",
        trace_id: "trace-1",
        project_id: "proj-1",
        start_time: "2024-01-01T00:01:00Z",
        metadata: {},
      },
    ]);

    const result = await getObservationsForTraceES({
      traceId: "trace-1",
      projectId: "proj-1",
    });

    expect(searchESMock).toHaveBeenCalledTimes(1);
    const opts = searchESMock.mock.calls[0][0];

    expect(opts.index).toBe("langfuse_observations");

    const filter = opts.body.query.bool.filter;
    expect(filter).toEqual(
      expect.arrayContaining([
        { term: { trace_id: "trace-1" } },
        { term: { project_id: "proj-1" } },
      ]),
    );

    // Sorted by start_time ascending
    expect(opts.body.sort).toEqual([{ start_time: "asc" }]);

    // Default excludes input/output
    expect(opts.body._source.excludes).toContain("input");
    expect(opts.body._source.excludes).toContain("output");

    expect(result).toHaveLength(2);
  });

  it("should not exclude input/output when includeIO=true", async () => {
    searchESMock.mockResolvedValue([]);

    await getObservationsForTraceES({
      traceId: "trace-1",
      projectId: "proj-1",
      includeIO: true,
    });

    const body = searchESMock.mock.calls[0][0].body;
    expect(body._source).toBeUndefined();
  });
});

describe("getCostForTracesES", () => {
  beforeEach(() => vi.clearAllMocks());

  it("should use sum aggregation on total_cost field", async () => {
    aggregateESMock.mockResolvedValue({
      total_cost: { value: 42.5 },
    });

    const result = await getCostForTracesES(
      "proj-1",
      new Date("2024-01-01"),
      ["trace-1", "trace-2"],
    );

    expect(aggregateESMock).toHaveBeenCalledTimes(1);
    const opts = aggregateESMock.mock.calls[0][0];

    expect(opts.index).toBe("langfuse_observations");

    // Check filter includes project_id and trace_id terms
    const filter = opts.body.query.bool.filter;
    expect(filter).toEqual(
      expect.arrayContaining([
        { term: { project_id: "proj-1" } },
        { terms: { trace_id: ["trace-1", "trace-2"] } },
      ]),
    );

    // Check aggregation definition
    expect(opts.body.aggs.total_cost).toEqual({
      sum: { field: "total_cost" },
    });

    expect(result).toBe(42.5);
  });

  it("should return undefined when no trace IDs provided", async () => {
    const result = await getCostForTracesES(
      "proj-1",
      new Date("2024-01-01"),
      [],
    );

    expect(result).toBeUndefined();
    expect(aggregateESMock).not.toHaveBeenCalled();
  });

  it("should return undefined when aggregation value is null", async () => {
    aggregateESMock.mockResolvedValue({
      total_cost: { value: null },
    });

    const result = await getCostForTracesES(
      "proj-1",
      new Date("2024-01-01"),
      ["trace-1"],
    );

    expect(result).toBeUndefined();
  });
});
