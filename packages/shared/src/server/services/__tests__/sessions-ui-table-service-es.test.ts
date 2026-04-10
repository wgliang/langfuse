import { describe, it, expect, vi, beforeEach } from "vitest";

// ---------------------------------------------------------------------------
// Mock helpers
// ---------------------------------------------------------------------------

const aggregateESMock = vi.fn();

vi.mock("../../elasticsearch/repository-base", () => ({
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

vi.mock("../../queries/es-dsl", () => ({
  createEsFilterFromFilterState: vi.fn().mockReturnValue([]),
  EsFilterList: vi.fn().mockImplementation(() => ({
    apply: () => ({ query: { match_all: {} } }),
    push: vi.fn(),
  })),
  orderByToEsSort: vi.fn().mockReturnValue([]),
}));

// Mock the parent sessions service for type re-exports
vi.mock("../sessions-ui-table-service", () => ({}));

// ---------------------------------------------------------------------------
// Module under test
// ---------------------------------------------------------------------------

import {
  getSessionsTableCountES,
  getSessionsTableES,
  getSessionsWithMetricsES,
} from "../sessions-ui-table-service-es";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeSessionBucket(
  sessionId: string,
  opts?: {
    docCount?: number;
    maxTs?: string;
    minTs?: string;
    traceIds?: string[];
    userIds?: string[];
    tags?: string[];
    env?: string;
    totalObs?: number;
    durationMs?: number;
  },
) {
  const o = opts ?? {};
  return {
    key: { session_id: sessionId },
    doc_count: o.docCount ?? 1,
    max_timestamp: {
      value: new Date(o.maxTs ?? "2024-06-15T12:00:00Z").getTime(),
      value_as_string: o.maxTs ?? "2024-06-15T12:00:00Z",
    },
    min_timestamp: {
      value: new Date(o.minTs ?? "2024-06-15T10:00:00Z").getTime(),
      value_as_string: o.minTs ?? "2024-06-15T10:00:00Z",
    },
    trace_ids: {
      buckets: (o.traceIds ?? ["trace-1"]).map((k) => ({ key: k })),
    },
    user_ids: {
      buckets: (o.userIds ?? ["user-1"]).map((k) => ({ key: k })),
    },
    trace_tags: {
      buckets: (o.tags ?? []).map((k) => ({ key: k })),
    },
    trace_environment: {
      buckets: (o.env ? [o.env] : ["default"]).map((k) => ({ key: k })),
    },
    // Metrics sub-aggs
    total_observations: { value: o.totalObs ?? 0 },
    duration_ms: { value: o.durationMs ?? 0 },
    scores_avg_nested: { score_names: { buckets: [] } },
    score_categories_agg: { buckets: [] },
  };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("sessions-ui-table-service-es", () => {
  beforeEach(() => vi.clearAllMocks());

  // =========================================================================
  // getSessionsTableCountES
  // =========================================================================
  describe("getSessionsTableCountES", () => {
    it("should use cardinality aggregation on session_id", async () => {
      aggregateESMock.mockResolvedValue({
        unique_sessions: { value: 25 },
      });

      const result = await getSessionsTableCountES({
        projectId: "proj-1",
        filter: [],
      });

      expect(aggregateESMock).toHaveBeenCalledTimes(1);
      const opts = aggregateESMock.mock.calls[0][0];

      expect(opts.index).toBe("langfuse_traces");

      // Verify cardinality aggregation on session_id
      const aggs = opts.body.aggs;
      expect(aggs.unique_sessions).toBeDefined();
      expect(aggs.unique_sessions.cardinality.field).toBe("session_id");

      expect(result).toBe(25);
    });

    it("should include project_id and exists(session_id) filters", async () => {
      aggregateESMock.mockResolvedValue({
        unique_sessions: { value: 5 },
      });

      await getSessionsTableCountES({
        projectId: "proj-1",
        filter: [],
      });

      const opts = aggregateESMock.mock.calls[0][0];
      const filterClauses = opts.body.query.bool.filter;

      expect(filterClauses).toEqual(
        expect.arrayContaining([
          { term: { project_id: "proj-1" } },
          { exists: { field: "session_id" } },
        ]),
      );
    });

    it("should return 0 when no sessions exist", async () => {
      aggregateESMock.mockResolvedValue({
        unique_sessions: { value: 0 },
      });

      const result = await getSessionsTableCountES({
        projectId: "proj-1",
        filter: [],
      });

      expect(result).toBe(0);
    });
  });

  // =========================================================================
  // getSessionsTableES
  // =========================================================================
  describe("getSessionsTableES", () => {
    it("should use composite aggregation grouped by session_id", async () => {
      aggregateESMock.mockResolvedValue({
        sessions: {
          buckets: [
            makeSessionBucket("sess-1", {
              docCount: 3,
              traceIds: ["t-1", "t-2", "t-3"],
              userIds: ["user-1"],
              tags: ["tag1"],
            }),
          ],
          after_key: undefined,
        },
      });

      const result = await getSessionsTableES({
        projectId: "proj-1",
        filter: [],
        limit: 50,
        page: 0,
      });

      expect(aggregateESMock).toHaveBeenCalledTimes(1);
      const opts = aggregateESMock.mock.calls[0][0];

      expect(opts.index).toBe("langfuse_traces");

      // Should have composite aggregation in sessions
      const sessionsAgg = opts.body.aggs.sessions;
      expect(sessionsAgg.composite).toBeDefined();
      expect(sessionsAgg.composite.sources).toBeDefined();

      expect(result).toHaveLength(1);
      expect(result[0]).toHaveProperty("session_id", "sess-1");
      expect(result[0]).toHaveProperty("trace_count", 3);
    });

    it("should include base sub-aggregations (max/min timestamp, trace_ids, user_ids, tags)", async () => {
      aggregateESMock.mockResolvedValue({
        sessions: {
          buckets: [makeSessionBucket("sess-1")],
        },
      });

      await getSessionsTableES({
        projectId: "proj-1",
        filter: [],
        limit: 50,
        page: 0,
      });

      const opts = aggregateESMock.mock.calls[0][0];
      const subAggs = opts.body.aggs.sessions.aggs;

      expect(subAggs.max_timestamp).toBeDefined();
      expect(subAggs.min_timestamp).toBeDefined();
      expect(subAggs.trace_ids).toBeDefined();
      expect(subAggs.user_ids).toBeDefined();
      expect(subAggs.trace_tags).toBeDefined();
    });

    it("should return empty array for no buckets", async () => {
      aggregateESMock.mockResolvedValue({
        sessions: { buckets: [] },
      });

      const result = await getSessionsTableES({
        projectId: "proj-1",
        filter: [],
        limit: 50,
        page: 0,
      });

      expect(result).toEqual([]);
    });

    it("should map bucket data to SessionDataReturnType", async () => {
      aggregateESMock.mockResolvedValue({
        sessions: {
          buckets: [
            makeSessionBucket("sess-1", {
              docCount: 2,
              maxTs: "2024-06-15T12:00:00Z",
              minTs: "2024-06-15T10:00:00Z",
              traceIds: ["t-1", "t-2"],
              userIds: ["user-1", "user-2"],
              tags: ["tag-a", "tag-b"],
              env: "production",
            }),
          ],
        },
      });

      const result = await getSessionsTableES({
        projectId: "proj-1",
        filter: [],
        limit: 50,
        page: 0,
      });

      const session = result[0];
      expect(session.session_id).toBe("sess-1");
      expect(session.max_timestamp).toBe("2024-06-15T12:00:00Z");
      expect(session.min_timestamp).toBe("2024-06-15T10:00:00Z");
      expect(session.trace_ids).toEqual(["t-1", "t-2"]);
      expect(session.user_ids).toEqual(["user-1", "user-2"]);
      expect(session.trace_count).toBe(2);
      expect(session.trace_tags).toEqual(["tag-a", "tag-b"]);
    });
  });

  // =========================================================================
  // getSessionsWithMetricsES
  // =========================================================================
  describe("getSessionsWithMetricsES", () => {
    it("should include metrics sub-aggregations (total_observations, duration, scores)", async () => {
      aggregateESMock.mockResolvedValue({
        sessions: {
          buckets: [
            makeSessionBucket("sess-1", {
              docCount: 2,
              totalObs: 10,
              durationMs: 7200000,
            }),
          ],
        },
      });

      const result = await getSessionsWithMetricsES({
        projectId: "proj-1",
        filter: [],
        limit: 50,
        page: 0,
      });

      expect(aggregateESMock).toHaveBeenCalledTimes(1);
      const opts = aggregateESMock.mock.calls[0][0];

      // Should have metrics sub-aggs
      const subAggs = opts.body.aggs.sessions.aggs;
      expect(subAggs.total_observations).toBeDefined();

      expect(result).toHaveLength(1);
      const session = result[0];
      expect(session.session_id).toBe("sess-1");
      expect(session.total_observations).toBe(10);
    });

    it("should include scores_avg_nested aggregation", async () => {
      aggregateESMock.mockResolvedValue({
        sessions: {
          buckets: [makeSessionBucket("sess-1")],
        },
      });

      await getSessionsWithMetricsES({
        projectId: "proj-1",
        filter: [],
        limit: 10,
        page: 0,
      });

      const opts = aggregateESMock.mock.calls[0][0];
      const subAggs = opts.body.aggs.sessions.aggs;

      expect(subAggs.scores_avg_nested).toBeDefined();
      expect(subAggs.score_categories_agg).toBeDefined();
    });

    it("should handle empty metrics result", async () => {
      aggregateESMock.mockResolvedValue({
        sessions: { buckets: [] },
      });

      const result = await getSessionsWithMetricsES({
        projectId: "proj-1",
        filter: [],
        limit: 10,
        page: 0,
      });

      expect(result).toEqual([]);
    });
  });
});
