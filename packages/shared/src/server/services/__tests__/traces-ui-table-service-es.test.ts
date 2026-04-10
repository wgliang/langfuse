import { describe, it, expect, vi, beforeEach } from "vitest";

// ---------------------------------------------------------------------------
// Mock helpers
// ---------------------------------------------------------------------------

const searchESMock = vi.fn();
const countESMock = vi.fn();

vi.mock("../../elasticsearch/repository-base", () => ({
  searchES: (...args: unknown[]) => searchESMock(...args),
  countES: (...args: unknown[]) => countESMock(...args),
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
    orderByToEsSort: vi.fn().mockReturnValue([{ timestamp: "desc" }]),
  };
});

vi.mock("../../repositories", () => ({
  parseClickhouseUTCDateTimeFormat: (val: string | Date) =>
    typeof val === "string" ? new Date(val) : val,
}));

// Mock the parent module to provide types and converter functions
vi.mock("../traces-ui-table-service", () => ({
  convertToUiTableRows: (row: Record<string, unknown>) => ({
    id: row.id,
    projectId: row.project_id,
    timestamp: new Date(row.timestamp as string),
    tags: row.tags ?? [],
    bookmarked: row.bookmarked ?? false,
    name: row.name ?? null,
    release: row.release ?? null,
    version: row.version ?? null,
    userId: row.user_id ?? null,
    environment: row.environment ?? null,
    sessionId: row.session_id ?? null,
    public: row.public ?? false,
  }),
  convertToUITableMetrics: (row: Record<string, unknown>) => ({
    id: row.id,
    projectId: row.project_id,
    latency: Number(row.latency ?? 0),
    promptTokens: BigInt(0),
    completionTokens: BigInt(0),
    totalTokens: BigInt(0),
    usageDetails: row.usage_details ?? {},
    costDetails: row.cost_details ?? {},
    observationCount: BigInt(row.observation_count ?? 0),
    calculatedTotalCost: null,
    calculatedInputCost: null,
    calculatedOutputCost: null,
    level: row.level ?? "DEFAULT",
    debugCount: BigInt(0),
    warningCount: BigInt(0),
    errorCount: BigInt(0),
    defaultCount: BigInt(0),
  }),
}));

// ---------------------------------------------------------------------------
// Module under test
// ---------------------------------------------------------------------------

import {
  getTracesTableCountES,
  getTracesTableES,
  getTracesTableMetricsES,
  getTraceIdentifiersES,
} from "../traces-ui-table-service-es";

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("traces-ui-table-service-es", () => {
  beforeEach(() => vi.clearAllMocks());

  // =========================================================================
  // getTracesTableCountES
  // =========================================================================
  describe("getTracesTableCountES", () => {
    it("should call countES with traces index and project_id filter", async () => {
      countESMock.mockResolvedValue(42);

      const result = await getTracesTableCountES({
        projectId: "proj-1",
        filter: [],
        searchQuery: undefined,
        searchType: [],
      });

      expect(countESMock).toHaveBeenCalledTimes(1);
      const opts = countESMock.mock.calls[0][0];

      expect(opts.index).toBe("langfuse_traces");
      expect(result).toBe(42);
    });

    it("should return 0 when countES returns 0", async () => {
      countESMock.mockResolvedValue(0);

      const result = await getTracesTableCountES({
        projectId: "proj-1",
        filter: [],
        searchQuery: undefined,
        searchType: [],
      });

      expect(result).toBe(0);
    });

    it("should pass through filter state", async () => {
      countESMock.mockResolvedValue(10);

      await getTracesTableCountES({
        projectId: "proj-1",
        filter: [
          {
            column: "name",
            type: "string" as const,
            operator: "=" as const,
            value: "my-trace",
          },
        ],
        searchQuery: undefined,
        searchType: [],
      });

      expect(countESMock).toHaveBeenCalledTimes(1);
    });
  });

  // =========================================================================
  // getTracesTableES
  // =========================================================================
  describe("getTracesTableES", () => {
    it("should call searchES with traces index and _source restricted to row fields", async () => {
      searchESMock.mockResolvedValue([
        {
          id: "trace-1",
          project_id: "proj-1",
          timestamp: "2024-01-01T00:00:00Z",
          name: "test-trace",
          tags: [],
          bookmarked: false,
          release: null,
          version: null,
          user_id: null,
          session_id: null,
          environment: "default",
          public: false,
        },
      ]);

      const result = await getTracesTableES({
        projectId: "proj-1",
        filter: [],
        orderBy: { column: "timestamp", order: "DESC" },
        limit: 50,
        page: 0,
      });

      expect(searchESMock).toHaveBeenCalledTimes(1);
      const opts = searchESMock.mock.calls[0][0];

      expect(opts.index).toBe("langfuse_traces");

      // _source should contain row-level fields
      const source = opts.body._source;
      expect(source).toEqual(
        expect.arrayContaining([
          "id",
          "project_id",
          "timestamp",
          "tags",
          "bookmarked",
          "name",
          "release",
          "version",
          "user_id",
          "environment",
          "session_id",
          "public",
        ]),
      );

      // Result should be converted via convertToUiTableRows
      expect(result).toHaveLength(1);
      expect(result[0]).toHaveProperty("id", "trace-1");
      expect(result[0]).toHaveProperty("projectId", "proj-1");
    });

    it("should include sort and pagination parameters", async () => {
      searchESMock.mockResolvedValue([]);

      await getTracesTableES({
        projectId: "proj-1",
        filter: [],
        orderBy: { column: "timestamp", order: "DESC" },
        limit: 50,
        page: 2,
      });

      const opts = searchESMock.mock.calls[0][0];

      // Sort passed via opts.sort (not body.sort for searchES)
      expect(opts.sort).toBeDefined();
      // from = page * limit = 2 * 50 = 100
      expect(opts.from).toBe(100);
      expect(opts.size).toBe(50);
    });

    it("should handle empty results", async () => {
      searchESMock.mockResolvedValue([]);

      const result = await getTracesTableES({
        projectId: "proj-1",
        filter: [],
        limit: 10,
        page: 0,
      });

      expect(result).toEqual([]);
    });
  });

  // =========================================================================
  // getTracesTableMetricsES
  // =========================================================================
  describe("getTracesTableMetricsES", () => {
    it("should call searchES with _source including denormalized _obs_* fields", async () => {
      searchESMock.mockResolvedValue([
        {
          id: "trace-1",
          project_id: "proj-1",
          timestamp: "2024-01-01T00:00:00Z",
          _obs_count: 3,
          _obs_latency_ms: 1500,
          _obs_usage_details: { input: 100, output: 200, total: 300 },
          _obs_cost_details: { input: 0.01, output: 0.02, total: 0.03 },
          _obs_level: "DEFAULT",
          _obs_error_count: 0,
          _obs_warning_count: 0,
          _obs_default_count: 3,
          _obs_debug_count: 0,
          _scores_avg: [],
          _score_categories: [],
          public: false,
        },
      ]);

      const result = await getTracesTableMetricsES({
        projectId: "proj-1",
        filter: [],
        orderBy: { column: "timestamp", order: "DESC" },
        limit: 10,
        page: 0,
      });

      expect(searchESMock).toHaveBeenCalledTimes(1);
      const opts = searchESMock.mock.calls[0][0];

      expect(opts.index).toBe("langfuse_traces");

      // _source should include denormalized metrics fields
      const source = opts.body._source;
      expect(source).toEqual(
        expect.arrayContaining([
          "_obs_count",
          "_obs_latency_ms",
          "_obs_usage_details",
          "_obs_cost_details",
          "_obs_level",
          "_scores_avg",
        ]),
      );

      expect(result).toHaveLength(1);
      expect(result[0]).toHaveProperty("id", "trace-1");
    });

    it("should convert ES denormalized shape via convertEsMetricsToClickhouseShape", async () => {
      searchESMock.mockResolvedValue([
        {
          id: "trace-1",
          project_id: "proj-1",
          timestamp: "2024-01-01T00:00:00Z",
          _obs_count: 5,
          _obs_latency_ms: 2500,
          _obs_usage_details: { input: 500, output: 1000, total: 1500 },
          _obs_cost_details: { input: 0.05, output: 0.1, total: 0.15 },
          _obs_level: "ERROR",
          _obs_error_count: 1,
          _obs_warning_count: 2,
          _obs_default_count: 2,
          _obs_debug_count: 0,
          _scores_avg: [{ name: "accuracy", value: 0.95 }],
          _score_categories: ["cat:value"],
          public: true,
        },
      ]);

      const result = await getTracesTableMetricsES({
        projectId: "proj-1",
        filter: [],
        limit: 10,
        page: 0,
      });

      // The internal converter maps _obs_latency_ms/1000 to latency string
      // Then convertToUITableMetrics processes it
      expect(result).toHaveLength(1);
    });

    it("should handle empty result set", async () => {
      searchESMock.mockResolvedValue([]);

      const result = await getTracesTableMetricsES({
        projectId: "proj-1",
        filter: [],
        limit: 10,
        page: 0,
      });

      expect(result).toEqual([]);
    });
  });

  // =========================================================================
  // getTraceIdentifiersES
  // =========================================================================
  describe("getTraceIdentifiersES", () => {
    it("should call searchES with _source restricted to id/project_id/timestamp", async () => {
      searchESMock.mockResolvedValue([
        { id: "trace-1", project_id: "proj-1", timestamp: "2024-01-01T00:00:00Z" },
        { id: "trace-2", project_id: "proj-1", timestamp: "2024-01-02T00:00:00Z" },
      ]);

      const result = await getTraceIdentifiersES({
        projectId: "proj-1",
        filter: [],
        orderBy: { column: "timestamp", order: "DESC" },
        limit: 100,
        page: 0,
      });

      expect(searchESMock).toHaveBeenCalledTimes(1);
      const opts = searchESMock.mock.calls[0][0];

      expect(opts.index).toBe("langfuse_traces");

      // _source should be exactly ["id", "project_id", "timestamp"]
      expect(opts.body._source).toEqual(["id", "project_id", "timestamp"]);

      expect(result).toHaveLength(2);
    });

    it("should return objects with id, projectId, timestamp", async () => {
      searchESMock.mockResolvedValue([
        { id: "trace-1", project_id: "proj-1", timestamp: "2024-06-15T12:00:00Z" },
      ]);

      const result = await getTraceIdentifiersES({
        projectId: "proj-1",
        filter: [],
        limit: 10,
        page: 0,
      });

      const item = result[0];
      expect(item).toHaveProperty("id", "trace-1");
      expect(item).toHaveProperty("projectId", "proj-1");
      expect(item).toHaveProperty("timestamp");
      expect(item.timestamp).toBeInstanceOf(Date);
    });

    it("should handle empty results", async () => {
      searchESMock.mockResolvedValue([]);

      const result = await getTraceIdentifiersES({
        projectId: "proj-1",
        filter: [],
        limit: 10,
        page: 0,
      });

      expect(result).toEqual([]);
    });
  });

  // =========================================================================
  // Search query integration
  // =========================================================================
  describe("search query handling", () => {
    it("should build query_string with analyze_wildcard when searchQuery provided", async () => {
      countESMock.mockResolvedValue(5);

      await getTracesTableCountES({
        projectId: "proj-1",
        filter: [],
        searchQuery: "hello",
        searchType: [],
      });

      const opts = countESMock.mock.calls[0][0];
      const queryStr = JSON.stringify(opts.body.query);

      // Should contain query_string with the search term
      expect(queryStr).toContain("hello");
      expect(queryStr).toContain("query_string");
    });
  });
});
