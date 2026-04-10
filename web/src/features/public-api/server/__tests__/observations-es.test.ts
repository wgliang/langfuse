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
    filter = vi.fn().mockReturnValue([]);
    apply() {
      return { query: { match_all: {} } };
    }
  }
  return {
    createEsFilterFromFilterState: vi.fn().mockReturnValue([]),
    EsFilterList: MockEsFilterList,
  };
});

vi.mock("@langfuse/shared/src/server", () => ({
  observationsTableUiColumnDefinitions: [],
  convertObservation: (record: Record<string, unknown>) => ({
    ...record,
    startTime: new Date((record.start_time as string) || "2024-01-01"),
  }),
}));

vi.mock("@langfuse/shared", () => ({
  observationsTableCols: [],
}));

// ---------------------------------------------------------------------------
// Module under test
// ---------------------------------------------------------------------------

import {
  generateObservationsForPublicApiES,
  getObservationsCountForPublicApiES,
} from "../observations-es";

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("observations-es public API", () => {
  beforeEach(() => vi.clearAllMocks());

  // =========================================================================
  // generateObservationsForPublicApiES
  // =========================================================================
  describe("generateObservationsForPublicApiES", () => {
    it("should query observations index with project_id filter", async () => {
      searchESMock.mockResolvedValue([
        {
          id: "obs-1",
          project_id: "proj-1",
          trace_id: "trace-1",
          type: "GENERATION",
          start_time: "2024-01-01T00:00:00Z",
        },
      ]);

      const result = await generateObservationsForPublicApiES({
        page: 1,
        limit: 50,
        projectId: "proj-1",
      });

      expect(searchESMock).toHaveBeenCalledTimes(1);
      const opts = searchESMock.mock.calls[0][0];

      expect(opts.index).toBe("langfuse_observations");

      const filter = opts.body.query.bool.filter;
      expect(filter).toEqual(
        expect.arrayContaining([{ term: { project_id: "proj-1" } }]),
      );

      expect(result).toHaveLength(1);
    });

    it("should sort by start_time desc", async () => {
      searchESMock.mockResolvedValue([]);

      await generateObservationsForPublicApiES({
        page: 1,
        limit: 10,
        projectId: "proj-1",
      });

      const opts = searchESMock.mock.calls[0][0];
      expect(opts.body.sort).toEqual([{ start_time: "desc" }]);
    });

    it("should handle pagination — from = (page-1)*limit", async () => {
      searchESMock.mockResolvedValue([]);

      await generateObservationsForPublicApiES({
        page: 3,
        limit: 25,
        projectId: "proj-1",
      });

      const opts = searchESMock.mock.calls[0][0];
      expect(opts.size).toBe(25);
      expect(opts.from).toBe(50); // (3-1) * 25
    });

    it("should add traceId filter when provided", async () => {
      searchESMock.mockResolvedValue([]);

      await generateObservationsForPublicApiES({
        page: 1,
        limit: 10,
        projectId: "proj-1",
        traceId: "trace-1",
      });

      const filter = searchESMock.mock.calls[0][0].body.query.bool.filter;
      expect(filter).toEqual(
        expect.arrayContaining([{ term: { trace_id: "trace-1" } }]),
      );
    });

    it("should add name, type, version, parentObservationId filters", async () => {
      searchESMock.mockResolvedValue([]);

      await generateObservationsForPublicApiES({
        page: 1,
        limit: 10,
        projectId: "proj-1",
        name: "my-gen",
        type: "GENERATION",
        version: "2.0",
        parentObservationId: "parent-1",
      });

      const filter = searchESMock.mock.calls[0][0].body.query.bool.filter;
      expect(filter).toEqual(
        expect.arrayContaining([
          { term: { name: "my-gen" } },
          { term: { type: "GENERATION" } },
          { term: { version: "2.0" } },
          { term: { parent_observation_id: "parent-1" } },
        ]),
      );
    });

    it("should add fromStartTime/toStartTime range filters on start_time", async () => {
      searchESMock.mockResolvedValue([]);

      await generateObservationsForPublicApiES({
        page: 1,
        limit: 10,
        projectId: "proj-1",
        fromStartTime: "2024-01-01T00:00:00Z",
        toStartTime: "2024-06-01T00:00:00Z",
      });

      const filter = searchESMock.mock.calls[0][0].body.query.bool.filter;
      const rangeFilters = filter.filter(
        (f: Record<string, unknown>) => "range" in f,
      );
      expect(rangeFilters).toHaveLength(2);

      // Verify they filter on start_time
      const rangeStr = JSON.stringify(rangeFilters);
      expect(rangeStr).toContain("start_time");
    });

    it("should skip userId filter (application-layer join not supported)", async () => {
      searchESMock.mockResolvedValue([]);

      await generateObservationsForPublicApiES({
        page: 1,
        limit: 10,
        projectId: "proj-1",
        userId: "user-1", // This is a trace-level field, skipped in ES
      });

      const filter = searchESMock.mock.calls[0][0].body.query.bool.filter;
      // userId should NOT appear as a direct filter
      const userFilter = filter.find(
        (f: Record<string, unknown>) =>
          "term" in f && (f.term as Record<string, unknown>).user_id,
      );
      expect(userFilter).toBeUndefined();
    });

    it("should return empty array when no results", async () => {
      searchESMock.mockResolvedValue([]);

      const result = await generateObservationsForPublicApiES({
        page: 1,
        limit: 10,
        projectId: "proj-1",
      });

      expect(result).toEqual([]);
    });
  });

  // =========================================================================
  // getObservationsCountForPublicApiES
  // =========================================================================
  describe("getObservationsCountForPublicApiES", () => {
    it("should call countES with observations index", async () => {
      countESMock.mockResolvedValue(42);

      const result = await getObservationsCountForPublicApiES({
        page: 1,
        limit: 50,
        projectId: "proj-1",
      });

      expect(countESMock).toHaveBeenCalledTimes(1);
      const opts = countESMock.mock.calls[0][0];

      expect(opts.index).toBe("langfuse_observations");
      expect(result).toBe(42);
    });

    it("should include traceId filter when provided", async () => {
      countESMock.mockResolvedValue(5);

      await getObservationsCountForPublicApiES({
        page: 1,
        limit: 50,
        projectId: "proj-1",
        traceId: "trace-1",
      });

      const filter = countESMock.mock.calls[0][0].body.query.bool.filter;
      expect(filter).toEqual(
        expect.arrayContaining([{ term: { trace_id: "trace-1" } }]),
      );
    });

    it("should return 0 when no results", async () => {
      countESMock.mockResolvedValue(0);

      const result = await getObservationsCountForPublicApiES({
        page: 1,
        limit: 50,
        projectId: "proj-1",
      });

      expect(result).toBe(0);
    });
  });
});
