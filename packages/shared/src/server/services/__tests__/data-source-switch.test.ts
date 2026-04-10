import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

// ---------------------------------------------------------------------------
// Control the env mock to toggle data source
// ---------------------------------------------------------------------------

let mockDataSource: string | undefined = undefined;

vi.mock("../../../env", () => ({
  env: new Proxy(
    {},
    {
      get(_target, prop: string) {
        if (prop === "LANGFUSE_READ_DATA_SOURCE") return mockDataSource;
        if (prop === "NODE_ENV") return "test";
        return undefined;
      },
    },
  ),
}));

// ---------------------------------------------------------------------------
// Mock the CH path (queryClickhouse etc.)
// ---------------------------------------------------------------------------

const queryClickhouseMock = vi.fn();

vi.mock("../../repositories", () => ({
  queryClickhouse: (...args: unknown[]) => queryClickhouseMock(...args),
  parseClickhouseUTCDateTimeFormat: (val: string | Date) =>
    typeof val === "string" ? new Date(val) : val,
  OBSERVATIONS_TO_TRACE_INTERVAL: "INTERVAL 5 MINUTE",
  SCORE_TO_TRACE_OBSERVATIONS_INTERVAL: "INTERVAL 1 HOUR",
  reduceUsageOrCostDetails: (details: Record<string, number>) => details,
}));

vi.mock("../../clickhouse/measureAndReturn", () => ({
  measureAndReturn: async (opts: { fn: (input: unknown) => Promise<unknown>; input: unknown }) =>
    opts.fn(opts.input),
}));

// ---------------------------------------------------------------------------
// Mock the ES path
// ---------------------------------------------------------------------------

const searchESMock = vi.fn();
const countESMock = vi.fn();

vi.mock("../../elasticsearch/repository-base", () => ({
  searchES: (...args: unknown[]) => searchESMock(...args),
  countES: (...args: unknown[]) => countESMock(...args),
  aggregateES: vi.fn().mockResolvedValue({}),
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

// ---------------------------------------------------------------------------
// Common mocks for both paths
// ---------------------------------------------------------------------------

vi.mock("../../queries/es-dsl", () => {
  class MockEsFilterList {
    _filters: unknown[];
    push = vi.fn();
    constructor(filters: unknown[] = []) {
      this._filters = filters;
    }
    apply() {
      return {
        query: {
          bool: {
            filter: [{ term: { project_id: "proj-1" } }],
          },
        },
      };
    }
  }

  class MockEsStringFilter {
    index: unknown;
    field: unknown;
    operator: unknown;
    value: unknown;
    constructor(opts: Record<string, unknown>) {
      this.index = opts.index;
      this.field = opts.field;
      this.operator = opts.operator;
      this.value = opts.value;
    }
  }

  return {
    createEsFilterFromFilterState: vi.fn().mockReturnValue([]),
    EsFilterList: MockEsFilterList,
    EsStringFilter: MockEsStringFilter,
    orderByToEsSort: vi.fn().mockReturnValue([]),
  };
});

vi.mock("../../queries/clickhouse-sql/clickhouse-filter", () => ({
  StringFilter: vi.fn(),
  StringOptionsFilter: vi.fn(),
  DateTimeFilter: vi.fn(),
}));

vi.mock("../../queries/clickhouse-sql/factory", () => ({
  getProjectIdDefaultFilter: vi.fn().mockReturnValue({
    tracesFilter: {
      push: vi.fn(),
      find: vi.fn().mockReturnValue(undefined),
      apply: () => ({ query: "1=1", params: {} }),
      filter: vi.fn().mockReturnValue({
        apply: () => ({ query: "1=1", params: {} }),
      }),
    },
    scoresFilter: {
      push: vi.fn(),
      apply: () => ({ query: "1=1", params: {} }),
    },
    observationsFilter: {
      push: vi.fn(),
      apply: () => ({ query: "1=1", params: {} }),
    },
  }),
  createFilterFromFilterState: vi.fn().mockReturnValue([]),
}));

vi.mock("../../queries/clickhouse-sql/orderby-factory", () => ({
  orderByToClickhouseSql: vi.fn().mockReturnValue("ORDER BY t.timestamp DESC"),
}));

vi.mock("../../queries/clickhouse-sql/search", () => ({
  clickhouseSearchCondition: vi.fn().mockReturnValue({ query: "", params: {} }),
}));

vi.mock("../../queries/clickhouse-sql/query-options", () => ({
  shouldSkipObservationsFinal: vi.fn().mockResolvedValue(false),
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

vi.mock("../../../db", () => ({
  prisma: {
    project: {
      findUnique: vi.fn().mockResolvedValue(null),
      updateMany: vi.fn().mockResolvedValue({ count: 0 }),
    },
  },
}));

// ---------------------------------------------------------------------------
// Module under test — the unified entry points
// ---------------------------------------------------------------------------

import { useElasticsearch, getReadDataSource } from "../../repositories/data-source";

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("data-source switch integration", () => {
  beforeEach(() => {
    mockDataSource = undefined;
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe("getReadDataSource", () => {
    it("should return 'clickhouse' when env is not set", () => {
      expect(getReadDataSource()).toBe("clickhouse");
    });

    it("should return 'elasticsearch' when env is set to 'elasticsearch'", () => {
      mockDataSource = "elasticsearch";
      expect(getReadDataSource()).toBe("elasticsearch");
    });

    it("should return 'clickhouse' when env is set to 'clickhouse'", () => {
      mockDataSource = "clickhouse";
      expect(getReadDataSource()).toBe("clickhouse");
    });
  });

  describe("useElasticsearch", () => {
    it("should return false by default", () => {
      expect(useElasticsearch()).toBe(false);
    });

    it("should return true when data source is elasticsearch", () => {
      mockDataSource = "elasticsearch";
      expect(useElasticsearch()).toBe(true);
    });

    it("should return false when data source is clickhouse", () => {
      mockDataSource = "clickhouse";
      expect(useElasticsearch()).toBe(false);
    });
  });

  describe("traces-ui-table-service routing", () => {
    it("should call ES path when LANGFUSE_READ_DATA_SOURCE=elasticsearch", async () => {
      mockDataSource = "elasticsearch";

      countESMock.mockResolvedValue(42);

      // Import the unified entry point dynamically to pick up the mock
      const { getTracesTableCount } = await import(
        "../traces-ui-table-service"
      );

      const result = await getTracesTableCount({
        projectId: "proj-1",
        filter: [],
        searchQuery: undefined,
        searchType: [],
      });

      // ES path should have been called
      expect(countESMock).toHaveBeenCalled();
      // CH path should NOT have been called
      expect(queryClickhouseMock).not.toHaveBeenCalled();

      expect(result).toBe(42);
    });

    it("should call CH path when LANGFUSE_READ_DATA_SOURCE=clickhouse", async () => {
      mockDataSource = "clickhouse";

      queryClickhouseMock.mockResolvedValue([{ count: "100" }]);

      const { getTracesTableCount } = await import(
        "../traces-ui-table-service"
      );

      const result = await getTracesTableCount({
        projectId: "proj-1",
        filter: [],
        searchQuery: undefined,
        searchType: [],
      });

      // CH path should have been called
      expect(queryClickhouseMock).toHaveBeenCalled();
      // ES path should NOT have been called
      expect(countESMock).not.toHaveBeenCalled();

      expect(result).toBe(100);
    });

    it("should default to CH path when env is not set", async () => {
      mockDataSource = undefined;

      queryClickhouseMock.mockResolvedValue([{ count: "50" }]);

      const { getTracesTableCount } = await import(
        "../traces-ui-table-service"
      );

      await getTracesTableCount({
        projectId: "proj-1",
        filter: [],
        searchQuery: undefined,
        searchType: [],
      });

      expect(queryClickhouseMock).toHaveBeenCalled();
      expect(countESMock).not.toHaveBeenCalled();
    });
  });
});
