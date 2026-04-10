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

vi.mock("@langfuse/shared/src/server", () => ({
  convertClickhouseScoreToDomain: (
    record: Record<string, unknown>,
    _includeMetadata?: boolean,
  ) => ({
    ...record,
    createdAt: new Date("2024-01-01"),
    updatedAt: new Date("2024-01-01"),
    timestamp: new Date("2024-01-01"),
    dataType: record.data_type ?? "NUMERIC",
    traceId: record.trace_id,
    observationId: record.observation_id,
    projectId: record.project_id,
  }),
}));

vi.mock("@langfuse/shared", () => ({
  removeObjectKeys: (obj: Record<string, unknown>, keys: string[]) => {
    const result = { ...obj };
    for (const key of keys) {
      delete result[key];
    }
    return result;
  },
  ScoreDataTypeEnum: {
    CORRECTION: "CORRECTION",
    TEXT: "TEXT",
    NUMERIC: "NUMERIC",
    BOOLEAN: "BOOLEAN",
    CATEGORICAL: "CATEGORICAL",
  },
}));

// Mock the scores module to get convertScoreToPublicApi and ScoreQueryType
vi.mock("../scores", () => ({
  convertScoreToPublicApi: (score: Record<string, unknown>) => ({
    ...score,
    stringValue: score.string_value ?? null,
  }),
}));

// ---------------------------------------------------------------------------
// Module under test
// ---------------------------------------------------------------------------

import {
  _handleGenerateScoresForPublicApiES,
  _handleGetScoresCountForPublicApiES,
} from "../scores-es";

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("scores-es public API", () => {
  beforeEach(() => vi.clearAllMocks());

  // =========================================================================
  // _handleGenerateScoresForPublicApiES
  // =========================================================================
  describe("_handleGenerateScoresForPublicApiES", () => {
    it("should query scores index with project_id filter", async () => {
      searchESMock.mockResolvedValue([
        {
          id: "score-1",
          project_id: "proj-1",
          trace_id: "trace-1",
          name: "accuracy",
          value: 0.95,
          source: "API",
          data_type: "NUMERIC",
        },
      ]);

      const result = await _handleGenerateScoresForPublicApiES({
        props: {
          page: 1,
          limit: 50,
          projectId: "proj-1",
        },
        scoreScope: "traces_only",
      });

      // First call is for scores, second (if trace join) is for traces
      expect(searchESMock).toHaveBeenCalled();
      const opts = searchESMock.mock.calls[0][0];

      expect(opts.index).toBe("langfuse_scores");

      const filter = opts.body.query.bool.filter;
      expect(filter).toEqual(
        expect.arrayContaining([{ term: { project_id: "proj-1" } }]),
      );

      expect(result).toHaveLength(1);
    });

    it("should sort by timestamp desc, event_ts desc", async () => {
      searchESMock.mockResolvedValue([]);

      await _handleGenerateScoresForPublicApiES({
        props: { page: 1, limit: 10, projectId: "proj-1" },
        scoreScope: "all",
      });

      const opts = searchESMock.mock.calls[0][0];
      expect(opts.body.sort).toEqual([
        { timestamp: "desc" },
        { event_ts: "desc" },
      ]);
    });

    it("should handle pagination — from = (page-1)*limit", async () => {
      searchESMock.mockResolvedValue([]);

      await _handleGenerateScoresForPublicApiES({
        props: { page: 3, limit: 20, projectId: "proj-1" },
        scoreScope: "all",
      });

      const opts = searchESMock.mock.calls[0][0];
      expect(opts.size).toBe(20);
      expect(opts.from).toBe(40);
    });

    it("should add traceId, name, source, configId filters", async () => {
      searchESMock.mockResolvedValue([]);

      await _handleGenerateScoresForPublicApiES({
        props: {
          page: 1,
          limit: 10,
          projectId: "proj-1",
          traceId: "trace-1",
          name: "quality",
          source: "ANNOTATION",
          configId: "config-1",
        },
        scoreScope: "all",
      });

      const filter = searchESMock.mock.calls[0][0].body.query.bool.filter;
      expect(filter).toEqual(
        expect.arrayContaining([
          { term: { trace_id: "trace-1" } },
          { term: { name: "quality" } },
          { term: { source: "ANNOTATION" } },
          { term: { config_id: "config-1" } },
        ]),
      );
    });

    it("should add scoreDataTypes filter when provided", async () => {
      searchESMock.mockResolvedValue([]);

      await _handleGenerateScoresForPublicApiES({
        props: { page: 1, limit: 10, projectId: "proj-1" },
        scoreScope: "all",
        scoreDataTypes: ["NUMERIC", "BOOLEAN"] as const,
      });

      const filter = searchESMock.mock.calls[0][0].body.query.bool.filter;
      expect(filter).toEqual(
        expect.arrayContaining([
          { terms: { data_type: ["NUMERIC", "BOOLEAN"] } },
        ]),
      );
    });

    it("should add must_not session_id/dataset_run_id for traces_only scope", async () => {
      searchESMock.mockResolvedValue([]);

      await _handleGenerateScoresForPublicApiES({
        props: { page: 1, limit: 10, projectId: "proj-1" },
        scoreScope: "traces_only",
      });

      const filter = searchESMock.mock.calls[0][0].body.query.bool.filter;
      const filterStr = JSON.stringify(filter);

      // Should have must_not exists for session_id and dataset_run_id
      expect(filterStr).toContain("session_id");
      expect(filterStr).toContain("dataset_run_id");
      expect(filterStr).toContain("must_not");
    });

    it("should do application-layer JOIN to fetch trace metadata when fields include 'trace'", async () => {
      // First call: scores
      searchESMock.mockResolvedValueOnce([
        {
          id: "score-1",
          project_id: "proj-1",
          trace_id: "trace-1",
          name: "quality",
          value: 0.8,
          source: "API",
          data_type: "NUMERIC",
        },
      ]);
      // Second call: traces lookup
      searchESMock.mockResolvedValueOnce([
        {
          id: "trace-1",
          user_id: "user-1",
          tags: ["tag1"],
          environment: "production",
          session_id: "sess-1",
        },
      ]);

      const result = await _handleGenerateScoresForPublicApiES({
        props: {
          page: 1,
          limit: 10,
          projectId: "proj-1",
          fields: ["score", "trace"], // Include trace
        },
        scoreScope: "all",
      });

      // Should have 2 searchES calls: scores + traces
      expect(searchESMock).toHaveBeenCalledTimes(2);

      // Second call should target traces index
      const traceOpts = searchESMock.mock.calls[1][0];
      expect(traceOpts.index).toBe("langfuse_traces");

      // Should use terms filter with trace IDs
      const traceFilter = traceOpts.body.query.bool.filter;
      expect(traceFilter).toEqual(
        expect.arrayContaining([
          { terms: { id: ["trace-1"] } },
        ]),
      );

      // Result should have trace metadata
      expect(result).toHaveLength(1);
      expect(result[0]).toHaveProperty("trace");
      expect(result[0].trace).toEqual({
        userId: "user-1",
        tags: ["tag1"],
        environment: "production",
        sessionId: "sess-1",
      });
    });

    it("should NOT do traces JOIN when fields exclude 'trace'", async () => {
      searchESMock.mockResolvedValue([
        {
          id: "score-1",
          project_id: "proj-1",
          trace_id: "trace-1",
          name: "quality",
          value: 0.8,
          source: "API",
          data_type: "NUMERIC",
        },
      ]);

      const result = await _handleGenerateScoresForPublicApiES({
        props: {
          page: 1,
          limit: 10,
          projectId: "proj-1",
          fields: ["score"], // No trace
        },
        scoreScope: "all",
      });

      // Should only have 1 searchES call (scores only)
      expect(searchESMock).toHaveBeenCalledTimes(1);
      expect(result[0]).toHaveProperty("trace", null);
    });
  });

  // =========================================================================
  // _handleGetScoresCountForPublicApiES
  // =========================================================================
  describe("_handleGetScoresCountForPublicApiES", () => {
    it("should call countES with scores index", async () => {
      countESMock.mockResolvedValue(42);

      const result = await _handleGetScoresCountForPublicApiES({
        props: { page: 1, limit: 50, projectId: "proj-1" },
        scoreScope: "all",
      });

      expect(countESMock).toHaveBeenCalledTimes(1);
      const opts = countESMock.mock.calls[0][0];

      expect(opts.index).toBe("langfuse_scores");
      expect(result).toBe(42);
    });

    it("should include project_id filter", async () => {
      countESMock.mockResolvedValue(10);

      await _handleGetScoresCountForPublicApiES({
        props: { page: 1, limit: 50, projectId: "proj-1" },
        scoreScope: "all",
      });

      const filter = countESMock.mock.calls[0][0].body.query.bool.filter;
      expect(filter).toEqual(
        expect.arrayContaining([{ term: { project_id: "proj-1" } }]),
      );
    });

    it("should add traceId filter when provided", async () => {
      countESMock.mockResolvedValue(5);

      await _handleGetScoresCountForPublicApiES({
        props: { page: 1, limit: 50, projectId: "proj-1", traceId: "trace-1" },
        scoreScope: "all",
      });

      const filter = countESMock.mock.calls[0][0].body.query.bool.filter;
      expect(filter).toEqual(
        expect.arrayContaining([{ term: { trace_id: "trace-1" } }]),
      );
    });

    it("should apply traces_only scope filters", async () => {
      countESMock.mockResolvedValue(3);

      await _handleGetScoresCountForPublicApiES({
        props: { page: 1, limit: 50, projectId: "proj-1" },
        scoreScope: "traces_only",
      });

      const filterStr = JSON.stringify(
        countESMock.mock.calls[0][0].body.query.bool.filter,
      );
      expect(filterStr).toContain("must_not");
      expect(filterStr).toContain("session_id");
    });

    it("should return 0 when no results", async () => {
      countESMock.mockResolvedValue(0);

      const result = await _handleGetScoresCountForPublicApiES({
        props: { page: 1, limit: 50, projectId: "proj-1" },
        scoreScope: "all",
      });

      expect(result).toBe(0);
    });
  });
});
