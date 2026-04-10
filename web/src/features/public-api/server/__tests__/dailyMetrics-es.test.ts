import { describe, it, expect, vi, beforeEach } from "vitest";

// ---------------------------------------------------------------------------
// Mock helpers
// ---------------------------------------------------------------------------

const aggregateESMock = vi.fn();
const countESMock = vi.fn();

vi.mock("@langfuse/shared/src/server/elasticsearch/repository-base", () => ({
  aggregateES: (...args: unknown[]) => aggregateESMock(...args),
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

// ---------------------------------------------------------------------------
// Module under test
// ---------------------------------------------------------------------------

import {
  generateDailyMetricsES,
  getDailyMetricsCountES,
} from "../dailyMetrics-es";

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("dailyMetrics-es public API", () => {
  beforeEach(() => vi.clearAllMocks());

  // =========================================================================
  // generateDailyMetricsES
  // =========================================================================
  describe("generateDailyMetricsES", () => {
    it("should query both observations and traces indices with date_histogram", async () => {
      // Observations aggregation (first call)
      aggregateESMock.mockResolvedValueOnce({
        by_date: {
          buckets: [
            {
              key_as_string: "2024-06-15",
              key: 1718409600000,
              doc_count: 100,
              by_model: {
                buckets: [
                  {
                    key: "gpt-4",
                    doc_count: 80,
                    input_usage: { value: 5000 },
                    output_usage: { value: 3000 },
                    total_usage: { value: 8000 },
                    total_cost: { value: 0.5 },
                    trace_count: { value: 10 },
                  },
                ],
              },
              total_cost: { value: 0.5 },
            },
          ],
        },
      });

      // Traces aggregation (second call)
      aggregateESMock.mockResolvedValueOnce({
        by_date: {
          buckets: [
            {
              key_as_string: "2024-06-15",
              key: 1718409600000,
              doc_count: 50,
            },
          ],
        },
      });

      const result = await generateDailyMetricsES({
        page: 1,
        limit: 10,
        projectId: "proj-1",
      });

      // Should call aggregateES twice: observations + traces
      expect(aggregateESMock).toHaveBeenCalledTimes(2);

      // First call: observations index
      const obsOpts = aggregateESMock.mock.calls[0][0];
      expect(obsOpts.index).toBe("langfuse_observations");

      // Should have date_histogram aggregation
      expect(obsOpts.body.aggs.by_date.date_histogram).toBeDefined();
      expect(obsOpts.body.aggs.by_date.date_histogram.field).toBe(
        "start_time",
      );
      expect(obsOpts.body.aggs.by_date.date_histogram.calendar_interval).toBe(
        "day",
      );

      // Should have terms sub-aggregation by model
      expect(obsOpts.body.aggs.by_date.aggs.by_model.terms).toBeDefined();
      expect(obsOpts.body.aggs.by_date.aggs.by_model.terms.field).toBe(
        "provided_model_name",
      );

      // Second call: traces index
      const tracesOpts = aggregateESMock.mock.calls[1][0];
      expect(tracesOpts.index).toBe("langfuse_traces");
      expect(tracesOpts.body.aggs.by_date.date_histogram.field).toBe(
        "timestamp",
      );

      // Result should merge data from both indices
      expect(result).toHaveLength(1);
      expect(result[0].date).toBe("2024-06-15");
      expect(result[0].countTraces).toBe(50);
      expect(result[0].countObservations).toBe(100);
      expect(result[0].totalCost).toBe(0.5);
    });

    it("should merge dates from both indices (FULL OUTER JOIN)", async () => {
      // Observations has data for June 15 and 16
      aggregateESMock.mockResolvedValueOnce({
        by_date: {
          buckets: [
            {
              key_as_string: "2024-06-15",
              key: 1718409600000,
              doc_count: 50,
              by_model: { buckets: [] },
              total_cost: { value: 0.1 },
            },
            {
              key_as_string: "2024-06-16",
              key: 1718496000000,
              doc_count: 30,
              by_model: { buckets: [] },
              total_cost: { value: 0.2 },
            },
          ],
        },
      });

      // Traces has data for June 15 and 17
      aggregateESMock.mockResolvedValueOnce({
        by_date: {
          buckets: [
            {
              key_as_string: "2024-06-15",
              key: 1718409600000,
              doc_count: 20,
            },
            {
              key_as_string: "2024-06-17",
              key: 1718582400000,
              doc_count: 10,
            },
          ],
        },
      });

      const result = await generateDailyMetricsES({
        page: 1,
        limit: 10,
        projectId: "proj-1",
      });

      // Should have 3 dates: June 15 (both), June 16 (obs only), June 17 (traces only)
      expect(result).toHaveLength(3);

      // Sorted desc
      expect(result[0].date).toBe("2024-06-17");
      expect(result[0].countTraces).toBe(10);
      expect(result[0].countObservations).toBe(0);

      expect(result[1].date).toBe("2024-06-16");
      expect(result[1].countTraces).toBe(0);
      expect(result[1].countObservations).toBe(30);

      expect(result[2].date).toBe("2024-06-15");
      expect(result[2].countTraces).toBe(20);
      expect(result[2].countObservations).toBe(50);
    });

    it("should map model usage from by_model sub-aggregation", async () => {
      aggregateESMock.mockResolvedValueOnce({
        by_date: {
          buckets: [
            {
              key_as_string: "2024-06-15",
              key: 1718409600000,
              doc_count: 100,
              by_model: {
                buckets: [
                  {
                    key: "gpt-4",
                    doc_count: 60,
                    input_usage: { value: 3000 },
                    output_usage: { value: 2000 },
                    total_usage: { value: 5000 },
                    total_cost: { value: 0.3 },
                    trace_count: { value: 8 },
                  },
                  {
                    key: "gpt-3.5-turbo",
                    doc_count: 40,
                    input_usage: { value: 1000 },
                    output_usage: { value: 500 },
                    total_usage: { value: 1500 },
                    total_cost: { value: 0.05 },
                    trace_count: { value: 5 },
                  },
                ],
              },
              total_cost: { value: 0.35 },
            },
          ],
        },
      });

      aggregateESMock.mockResolvedValueOnce({
        by_date: { buckets: [] },
      });

      const result = await generateDailyMetricsES({
        page: 1,
        limit: 10,
        projectId: "proj-1",
      });

      expect(result[0].usage).toHaveLength(2);
      expect(result[0].usage[0].model).toBe("gpt-4");
      expect(result[0].usage[0].inputUsage).toBe(3000);
      expect(result[0].usage[0].outputUsage).toBe(2000);
      expect(result[0].usage[0].totalCost).toBe(0.3);
      expect(result[0].usage[1].model).toBe("gpt-3.5-turbo");
    });

    it("should apply pagination to merged results", async () => {
      const buckets = Array.from({ length: 5 }, (_, i) => ({
        key_as_string: `2024-06-${String(15 + i).padStart(2, "0")}`,
        key: 1718409600000 + i * 86400000,
        doc_count: 10,
        by_model: { buckets: [] },
        total_cost: { value: 0.1 },
      }));

      aggregateESMock.mockResolvedValueOnce({
        by_date: { buckets },
      });
      aggregateESMock.mockResolvedValueOnce({
        by_date: { buckets: [] },
      });

      const result = await generateDailyMetricsES({
        page: 2,
        limit: 2,
        projectId: "proj-1",
      });

      // page 2, limit 2 → offset=2, take 2 from 5 results
      expect(result).toHaveLength(2);
    });

    it("should handle trace-level filters by first fetching matching trace IDs", async () => {
      // First call: trace IDs aggregation (because userId is a trace filter)
      aggregateESMock.mockResolvedValueOnce({
        trace_ids: {
          buckets: [{ key: "trace-1" }, { key: "trace-2" }],
        },
      });

      // Second call: observations aggregation with trace_id filter
      aggregateESMock.mockResolvedValueOnce({
        by_date: { buckets: [] },
      });

      // Third call: traces aggregation
      aggregateESMock.mockResolvedValueOnce({
        by_date: { buckets: [] },
      });

      await generateDailyMetricsES({
        page: 1,
        limit: 10,
        projectId: "proj-1",
        userId: "user-1",
      });

      // First call should be to traces index for matching trace IDs
      expect(aggregateESMock).toHaveBeenCalledTimes(3);
      const traceIdOpts = aggregateESMock.mock.calls[0][0];
      expect(traceIdOpts.index).toBe("langfuse_traces");

      // Observations filter should contain trace_id terms filter
      const obsOpts = aggregateESMock.mock.calls[1][0];
      const obsFilter = obsOpts.body.query.bool.filter;
      expect(obsFilter).toEqual(
        expect.arrayContaining([
          { terms: { trace_id: ["trace-1", "trace-2"] } },
        ]),
      );
    });

    it("should return empty array when trace filters match no traces", async () => {
      aggregateESMock.mockResolvedValueOnce({
        trace_ids: { buckets: [] },
      });

      const result = await generateDailyMetricsES({
        page: 1,
        limit: 10,
        projectId: "proj-1",
        userId: "nonexistent-user",
      });

      expect(result).toEqual([]);
      // Should only have 1 call (trace ID lookup), no further queries
      expect(aggregateESMock).toHaveBeenCalledTimes(1);
    });

    it("should include project_id filter", async () => {
      aggregateESMock.mockResolvedValueOnce({
        by_date: { buckets: [] },
      });
      aggregateESMock.mockResolvedValueOnce({
        by_date: { buckets: [] },
      });

      await generateDailyMetricsES({
        page: 1,
        limit: 10,
        projectId: "proj-1",
      });

      // Both calls should have project_id filter
      for (const call of aggregateESMock.mock.calls) {
        const filter = call[0].body.query.bool.filter;
        expect(filter).toEqual(
          expect.arrayContaining([{ term: { project_id: "proj-1" } }]),
        );
      }
    });
  });

  // =========================================================================
  // getDailyMetricsCountES
  // =========================================================================
  describe("getDailyMetricsCountES", () => {
    it("should use cardinality aggregation on date(timestamp)", async () => {
      aggregateESMock.mockResolvedValue({
        unique_dates: { value: 30 },
      });

      const result = await getDailyMetricsCountES({
        page: 1,
        limit: 10,
        projectId: "proj-1",
      });

      expect(aggregateESMock).toHaveBeenCalledTimes(1);
      const opts = aggregateESMock.mock.calls[0][0];

      expect(opts.index).toBe("langfuse_traces");

      // Should use cardinality aggregation with a date script
      expect(opts.body.aggs.unique_dates).toBeDefined();
      expect(opts.body.aggs.unique_dates.cardinality).toBeDefined();
      expect(opts.body.aggs.unique_dates.cardinality.script).toBeDefined();

      expect(result).toBe(30);
    });

    it("should include project_id filter", async () => {
      aggregateESMock.mockResolvedValue({
        unique_dates: { value: 5 },
      });

      await getDailyMetricsCountES({
        page: 1,
        limit: 10,
        projectId: "proj-1",
      });

      const filter = aggregateESMock.mock.calls[0][0].body.query.bool.filter;
      expect(filter).toEqual(
        expect.arrayContaining([{ term: { project_id: "proj-1" } }]),
      );
    });

    it("should include timestamp filters when provided", async () => {
      aggregateESMock.mockResolvedValue({
        unique_dates: { value: 10 },
      });

      await getDailyMetricsCountES({
        page: 1,
        limit: 10,
        projectId: "proj-1",
        fromTimestamp: "2024-01-01T00:00:00Z",
        toTimestamp: "2024-06-01T00:00:00Z",
      });

      const filter = aggregateESMock.mock.calls[0][0].body.query.bool.filter;
      const rangeFilters = filter.filter(
        (f: Record<string, unknown>) => "range" in f,
      );
      expect(rangeFilters.length).toBeGreaterThanOrEqual(1);
    });

    it("should return 0 when no dates exist", async () => {
      aggregateESMock.mockResolvedValue({
        unique_dates: { value: 0 },
      });

      const result = await getDailyMetricsCountES({
        page: 1,
        limit: 10,
        projectId: "proj-1",
      });

      expect(result).toBe(0);
    });

    it("should handle missing aggregation result gracefully", async () => {
      aggregateESMock.mockResolvedValue({
        unique_dates: undefined,
      });

      const result = await getDailyMetricsCountES({
        page: 1,
        limit: 10,
        projectId: "proj-1",
      });

      expect(result).toBe(0);
    });
  });
});
