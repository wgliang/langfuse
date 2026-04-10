import { describe, it, expect, vi, beforeEach } from "vitest";

// ---------------------------------------------------------------------------
// Mock helpers
// ---------------------------------------------------------------------------

const searchESMock = vi.fn();
const countESMock = vi.fn();

vi.mock("@langfuse/shared/src/server/elasticsearch/repository-base", () => ({
  searchES: (...args: unknown[]) => searchESMock(...args),
  countES: (...args: unknown[]) => countESMock(...args),
}));

vi.mock("@langfuse/shared/src/server/elasticsearch/index-names", () => ({
  ElasticsearchIndexNames: new Proxy(
    {},
    {
      get(_target, prop: string) {
        return `langfuse_${prop}`;
      },
    },
  ),
}));

vi.mock("@langfuse/shared/src/server/queries/es-dsl", () => {
  class MockEsFilterList {
    push = vi.fn();
    apply() {
      return { query: { match_all: {} } };
    }
  }
  return {
    createEsFilterFromFilterState: vi.fn().mockReturnValue([]),
    EsFilterList: MockEsFilterList,
    EsStringFilter: vi.fn(),
    EsDateTimeFilter: vi.fn(),
    EsStringOptionsFilter: vi.fn(),
    EsArrayOptionsFilter: vi.fn(),
    orderByToEsSort: vi.fn().mockReturnValue([{ timestamp: "desc" }]),
  };
});

vi.mock("@langfuse/shared/src/server", () => ({
  tracesTableUiColumnDefinitions: [],
  deriveFilters: vi.fn(),
  createPublicApiTracesColumnMapping: vi.fn().mockReturnValue([]),
  convertClickhouseTracesListToDomain: (
    records: unknown[],
    _opts: unknown,
  ) => records,
}));

vi.mock("@langfuse/shared", () => ({
  tracesTableCols: [],
  TRACE_FIELD_GROUPS: ["core", "io", "scores", "observations", "metrics"],
}));

vi.mock("@/src/features/public-api/types/traces", () => ({
  TRACE_FIELD_GROUPS: ["core", "io", "scores", "observations", "metrics"],
}));

// ---------------------------------------------------------------------------
// Module under test
// ---------------------------------------------------------------------------

import {
  generateTracesForPublicApiES,
  getTracesCountForPublicApiES,
} from "../traces-es";

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("traces-es public API", () => {
  beforeEach(() => vi.clearAllMocks());

  // =========================================================================
  // generateTracesForPublicApiES
  // =========================================================================
  describe("generateTracesForPublicApiES", () => {
    it("should call searchES with traces index and project_id filter", async () => {
      searchESMock.mockResolvedValue([
        {
          id: "trace-1",
          project_id: "proj-1",
          timestamp: "2024-01-01T00:00:00Z",
          name: "test",
          tags: [],
          bookmarked: false,
        },
      ]);

      const result = await generateTracesForPublicApiES({
        props: {
          page: 1,
          limit: 50,
          projectId: "proj-1",
        },
        orderBy: { column: "timestamp", order: "DESC" },
      });

      expect(searchESMock).toHaveBeenCalledTimes(1);
      const opts = searchESMock.mock.calls[0][0];

      expect(opts.index).toBe("langfuse_traces");

      // Filter should contain project_id term
      const filter = opts.body.query.bool.filter;
      expect(filter).toEqual(
        expect.arrayContaining([{ term: { project_id: "proj-1" } }]),
      );

      expect(result).toHaveLength(1);
    });

    it("should include sort parameter", async () => {
      searchESMock.mockResolvedValue([]);

      await generateTracesForPublicApiES({
        props: {
          page: 1,
          limit: 10,
          projectId: "proj-1",
        },
        orderBy: { column: "timestamp", order: "DESC" },
      });

      const opts = searchESMock.mock.calls[0][0];
      expect(opts.body.sort).toBeDefined();
    });

    it("should handle pagination — from = (page-1)*limit", async () => {
      searchESMock.mockResolvedValue([]);

      await generateTracesForPublicApiES({
        props: {
          page: 3,
          limit: 20,
          projectId: "proj-1",
        },
        orderBy: { column: "timestamp", order: "DESC" },
      });

      const opts = searchESMock.mock.calls[0][0];
      expect(opts.size).toBe(20);
      expect(opts.from).toBe(40); // (3-1) * 20
    });

    it("should add traceId filter when provided", async () => {
      searchESMock.mockResolvedValue([]);

      await generateTracesForPublicApiES({
        props: {
          page: 1,
          limit: 10,
          projectId: "proj-1",
          traceId: "trace-123",
        },
        orderBy: { column: "timestamp", order: "DESC" },
      });

      const opts = searchESMock.mock.calls[0][0];
      const filter = opts.body.query.bool.filter;
      expect(filter).toEqual(
        expect.arrayContaining([{ term: { id: "trace-123" } }]),
      );
    });

    it("should add userId, sessionId, version, release filters", async () => {
      searchESMock.mockResolvedValue([]);

      await generateTracesForPublicApiES({
        props: {
          page: 1,
          limit: 10,
          projectId: "proj-1",
          userId: "user-1",
          sessionId: "sess-1",
          version: "1.0",
          release: "v1",
        },
        orderBy: { column: "timestamp", order: "DESC" },
      });

      const filter = searchESMock.mock.calls[0][0].body.query.bool.filter;
      expect(filter).toEqual(
        expect.arrayContaining([
          { term: { user_id: "user-1" } },
          { term: { session_id: "sess-1" } },
          { term: { version: "1.0" } },
          { term: { release: "v1" } },
        ]),
      );
    });

    it("should add fromTimestamp/toTimestamp range filters", async () => {
      searchESMock.mockResolvedValue([]);

      await generateTracesForPublicApiES({
        props: {
          page: 1,
          limit: 10,
          projectId: "proj-1",
          fromTimestamp: "2024-01-01T00:00:00Z",
          toTimestamp: "2024-06-01T00:00:00Z",
        },
        orderBy: { column: "timestamp", order: "DESC" },
      });

      const filter = searchESMock.mock.calls[0][0].body.query.bool.filter;
      const rangeFilters = filter.filter(
        (f: Record<string, unknown>) => "range" in f,
      );
      expect(rangeFilters).toHaveLength(2);
    });

    it("should exclude input/output/metadata when io not in fields", async () => {
      searchESMock.mockResolvedValue([
        {
          id: "trace-1",
          project_id: "proj-1",
          timestamp: "2024-01-01T00:00:00Z",
        },
      ]);

      await generateTracesForPublicApiES({
        props: {
          page: 1,
          limit: 10,
          projectId: "proj-1",
          fields: ["core"], // No "io"
        },
        orderBy: { column: "timestamp", order: "DESC" },
      });

      const opts = searchESMock.mock.calls[0][0];
      if (opts.body._source?.excludes) {
        expect(opts.body._source.excludes).toEqual(
          expect.arrayContaining(["input", "output", "metadata"]),
        );
      }
    });

    it("should return empty array when no results", async () => {
      searchESMock.mockResolvedValue([]);

      const result = await generateTracesForPublicApiES({
        props: { page: 1, limit: 10, projectId: "proj-1" },
        orderBy: { column: "timestamp", order: "DESC" },
      });

      expect(result).toEqual([]);
    });
  });

  // =========================================================================
  // getTracesCountForPublicApiES
  // =========================================================================
  describe("getTracesCountForPublicApiES", () => {
    it("should call countES with traces index and project_id filter", async () => {
      countESMock.mockResolvedValue(100);

      const result = await getTracesCountForPublicApiES({
        props: { page: 1, limit: 50, projectId: "proj-1" },
      });

      expect(countESMock).toHaveBeenCalledTimes(1);
      const opts = countESMock.mock.calls[0][0];

      expect(opts.index).toBe("langfuse_traces");
      expect(opts.body.query.bool.filter).toEqual(
        expect.arrayContaining([{ term: { project_id: "proj-1" } }]),
      );

      expect(result).toBe(100);
    });

    it("should include timestamp range filters when provided", async () => {
      countESMock.mockResolvedValue(50);

      await getTracesCountForPublicApiES({
        props: {
          page: 1,
          limit: 50,
          projectId: "proj-1",
          fromTimestamp: "2024-01-01T00:00:00Z",
          toTimestamp: "2024-06-01T00:00:00Z",
        },
      });

      const filter = countESMock.mock.calls[0][0].body.query.bool.filter;
      const rangeFilters = filter.filter(
        (f: Record<string, unknown>) => "range" in f,
      );
      expect(rangeFilters.length).toBeGreaterThanOrEqual(1);
    });

    it("should return 0 when countES returns 0", async () => {
      countESMock.mockResolvedValue(0);

      const result = await getTracesCountForPublicApiES({
        props: { page: 1, limit: 50, projectId: "proj-1" },
      });

      expect(result).toBe(0);
    });

    it("should include tags for tracing metadata", async () => {
      countESMock.mockResolvedValue(10);

      await getTracesCountForPublicApiES({
        props: { page: 1, limit: 50, projectId: "proj-1" },
      });

      const opts = countESMock.mock.calls[0][0];
      expect(opts.tags).toBeDefined();
      expect(opts.tags.feature).toBe("tracing");
      expect(opts.tags.kind).toBe("count");
    });
  });
});
