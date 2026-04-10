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

// ---------------------------------------------------------------------------
// Module under test
// ---------------------------------------------------------------------------

import { getEnvironmentsForProjectES } from "../environments-es";

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("getEnvironmentsForProjectES", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("should query all three indices in parallel via aggregateES", async () => {
    const makeBuckets = (envs: string[]) => ({
      environments: {
        buckets: envs.map((key) => ({ key })),
      },
    });

    aggregateESMock
      .mockResolvedValueOnce(makeBuckets(["production", "staging"]))
      .mockResolvedValueOnce(makeBuckets(["production"]))
      .mockResolvedValueOnce(makeBuckets(["staging", "development"]));

    const result = await getEnvironmentsForProjectES({
      projectId: "proj-1",
    });

    // Should have been called 3 times (traces, observations, scores)
    expect(aggregateESMock).toHaveBeenCalledTimes(3);

    // Verify each call targets the correct index
    const indices = aggregateESMock.mock.calls.map(
      (call: unknown[]) => (call[0] as { index: string }).index,
    );
    expect(indices).toEqual([
      "langfuse_traces",
      "langfuse_observations",
      "langfuse_scores",
    ]);

    // Verify deduplication — should contain unique environments + "default"
    const envNames = result.map((r) => r.environment).sort();
    expect(envNames).toEqual(
      ["default", "development", "production", "staging"].sort(),
    );
  });

  it("should always include 'default' environment", async () => {
    aggregateESMock.mockResolvedValue({
      environments: { buckets: [] },
    });

    const result = await getEnvironmentsForProjectES({
      projectId: "proj-1",
    });

    expect(result).toEqual([{ environment: "default" }]);
  });

  it("should include fromTimestamp range filter when provided", async () => {
    aggregateESMock.mockResolvedValue({
      environments: { buckets: [] },
    });

    const fromTimestamp = new Date("2024-01-01T00:00:00Z");
    await getEnvironmentsForProjectES({
      projectId: "proj-1",
      fromTimestamp,
    });

    // Check the traces call (first call) includes a range filter on "timestamp"
    const tracesBody = (
      aggregateESMock.mock.calls[0][0] as { body: Record<string, unknown> }
    ).body;
    const tracesQuery = tracesBody.query as {
      bool: { must: Array<Record<string, unknown>> };
    };

    const rangeFilter = tracesQuery.bool.must.find(
      (clause) => "range" in clause,
    );
    expect(rangeFilter).toBeDefined();
    expect(rangeFilter).toEqual({
      range: { timestamp: { gte: fromTimestamp.getTime() } },
    });

    // Check observations call uses "start_time"
    const obsBody = (
      aggregateESMock.mock.calls[1][0] as { body: Record<string, unknown> }
    ).body;
    const obsQuery = obsBody.query as {
      bool: { must: Array<Record<string, unknown>> };
    };
    const obsRange = obsQuery.bool.must.find((clause) => "range" in clause);
    expect(obsRange).toEqual({
      range: { start_time: { gte: fromTimestamp.getTime() } },
    });

    // Check scores call uses "timestamp"
    const scoresBody = (
      aggregateESMock.mock.calls[2][0] as { body: Record<string, unknown> }
    ).body;
    const scoresQuery = scoresBody.query as {
      bool: { must: Array<Record<string, unknown>> };
    };
    const scoresRange = scoresQuery.bool.must.find(
      (clause) => "range" in clause,
    );
    expect(scoresRange).toEqual({
      range: { timestamp: { gte: fromTimestamp.getTime() } },
    });
  });

  it("should filter scores by LISTABLE_SCORE_TYPES", async () => {
    aggregateESMock.mockResolvedValue({
      environments: { buckets: [] },
    });

    await getEnvironmentsForProjectES({ projectId: "proj-1" });

    // The third call is for scores — check it includes a data_type filter
    const scoresBody = (
      aggregateESMock.mock.calls[2][0] as { body: Record<string, unknown> }
    ).body;
    const scoresQuery = scoresBody.query as {
      bool: { must: Array<Record<string, unknown>> };
    };

    const termsFilter = scoresQuery.bool.must.find(
      (clause) => "terms" in clause,
    );
    expect(termsFilter).toBeDefined();

    const termsValue = (termsFilter as { terms: { data_type: string[] } })
      .terms.data_type;
    expect(termsValue).toEqual(
      expect.arrayContaining(["NUMERIC", "BOOLEAN", "CATEGORICAL", "TEXT"]),
    );
  });

  it("should not include range filter when fromTimestamp is undefined", async () => {
    aggregateESMock.mockResolvedValue({
      environments: { buckets: [] },
    });

    await getEnvironmentsForProjectES({ projectId: "proj-1" });

    // Check traces call (first) does NOT include range filter
    const tracesBody = (
      aggregateESMock.mock.calls[0][0] as { body: Record<string, unknown> }
    ).body;
    const tracesQuery = tracesBody.query as {
      bool: { must: Array<Record<string, unknown>> };
    };

    const rangeFilter = tracesQuery.bool.must.find(
      (clause) => "range" in clause,
    );
    expect(rangeFilter).toBeUndefined();
  });

  it("should deduplicate environments across indices", async () => {
    const makeBuckets = (envs: string[]) => ({
      environments: {
        buckets: envs.map((key) => ({ key })),
      },
    });

    // All three indices return "production"
    aggregateESMock
      .mockResolvedValueOnce(makeBuckets(["production"]))
      .mockResolvedValueOnce(makeBuckets(["production"]))
      .mockResolvedValueOnce(makeBuckets(["production"]));

    const result = await getEnvironmentsForProjectES({
      projectId: "proj-1",
    });

    // Should only have "production" once + "default"
    const envNames = result.map((r) => r.environment).sort();
    expect(envNames).toEqual(["default", "production"]);
  });

  it("should handle null aggregation results gracefully", async () => {
    // Simulate case where aggregation returns no environments key
    aggregateESMock
      .mockResolvedValueOnce({ environments: undefined })
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ environments: { buckets: [] } });

    const result = await getEnvironmentsForProjectES({
      projectId: "proj-1",
    });

    // Should still return "default"
    expect(result).toEqual([{ environment: "default" }]);
  });
});
