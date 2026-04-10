import { describe, it, expect, vi, beforeEach } from "vitest";

// ---------------------------------------------------------------------------
// Mock helpers
// ---------------------------------------------------------------------------

const searchMock = vi.fn();
const scrollMock = vi.fn();
const clearScrollMock = vi.fn();
const msearchMock = vi.fn();
const countMock = vi.fn();

vi.mock("../client", () => ({
  esClient: () => ({
    search: searchMock,
    scroll: scrollMock,
    clearScroll: clearScrollMock,
    msearch: msearchMock,
    count: countMock,
  }),
}));

vi.mock("../../logger", () => ({
  logger: {
    info: vi.fn(),
    error: vi.fn(),
    warn: vi.fn(),
    debug: vi.fn(),
  },
}));

vi.mock("../../../env", () => ({
  env: { NODE_ENV: "test" },
}));

// Stub out OTel instrumentation — just call the callback immediately.
vi.mock("../../instrumentation", () => ({
  instrumentAsync: async (
    _ctx: unknown,
    cb: (span: unknown) => Promise<unknown>,
  ) => {
    const fakeSpan = {
      setAttribute: vi.fn(),
      end: vi.fn(),
    };
    return cb(fakeSpan);
  },
  getTracer: () => ({
    startSpan: () => ({
      setAttribute: vi.fn(),
      end: vi.fn(),
    }),
  }),
}));

// ---------------------------------------------------------------------------
// Module under test
// ---------------------------------------------------------------------------

import {
  searchES,
  scrollES,
  multiSearchES,
  aggregateES,
  countES,
} from "../repository-base";

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("searchES", () => {
  beforeEach(() => vi.clearAllMocks());

  it("should return mapped _source from hits", async () => {
    searchMock.mockResolvedValue({
      hits: {
        hits: [
          { _source: { id: "1", name: "trace-a" } },
          { _source: { id: "2", name: "trace-b" } },
        ],
      },
    });

    const result = await searchES<{ id: string; name: string }>({
      index: "langfuse_traces",
      body: { query: { match_all: {} } },
    });

    expect(result).toEqual([
      { id: "1", name: "trace-a" },
      { id: "2", name: "trace-b" },
    ]);
  });

  it("should inject is_deleted filter by default", async () => {
    searchMock.mockResolvedValue({ hits: { hits: [] } });

    await searchES({ index: "langfuse_traces", body: {} });

    const calledBody = searchMock.mock.calls[0][0].body;
    expect(calledBody.query.bool.must_not).toEqual(
      expect.arrayContaining([{ term: { is_deleted: 1 } }]),
    );
  });

  it("should NOT inject is_deleted filter when includeDeleted=true", async () => {
    searchMock.mockResolvedValue({ hits: { hits: [] } });

    await searchES({
      index: "langfuse_traces",
      body: { query: { match_all: {} } },
      includeDeleted: true,
    });

    const calledBody = searchMock.mock.calls[0][0].body;
    // The original body should be passed through without modification
    expect(calledBody).toEqual({ query: { match_all: {} } });
  });

  it("should merge is_deleted into existing bool query", async () => {
    searchMock.mockResolvedValue({ hits: { hits: [] } });

    await searchES({
      index: "langfuse_traces",
      body: {
        query: {
          bool: {
            must: [{ term: { project_id: "proj-1" } }],
          },
        },
      },
    });

    const calledBody = searchMock.mock.calls[0][0].body;
    expect(calledBody.query.bool.must).toEqual([
      { term: { project_id: "proj-1" } },
    ]);
    expect(calledBody.query.bool.must_not).toEqual(
      expect.arrayContaining([{ term: { is_deleted: 1 } }]),
    );
  });

  it("should wrap non-bool query into bool.must and add must_not", async () => {
    searchMock.mockResolvedValue({ hits: { hits: [] } });

    await searchES({
      index: "langfuse_traces",
      body: {
        query: { match: { name: "test" } },
      },
    });

    const calledBody = searchMock.mock.calls[0][0].body;
    expect(calledBody.query.bool.must).toEqual([{ match: { name: "test" } }]);
    expect(calledBody.query.bool.must_not).toEqual(
      expect.arrayContaining([{ term: { is_deleted: 1 } }]),
    );
  });

  it("should propagate size and from parameters", async () => {
    searchMock.mockResolvedValue({ hits: { hits: [] } });

    await searchES({
      index: "langfuse_traces",
      body: {},
      size: 50,
      from: 10,
    });

    expect(searchMock).toHaveBeenCalledWith(
      expect.objectContaining({ size: 50, from: 10 }),
    );
  });

  it("should throw on ES error", async () => {
    searchMock.mockRejectedValue(new Error("ES connection refused"));

    await expect(
      searchES({ index: "langfuse_traces", body: {} }),
    ).rejects.toThrow("ES connection refused");
  });
});

describe("scrollES", () => {
  beforeEach(() => vi.clearAllMocks());

  it("should yield all documents across scroll pages", async () => {
    // Initial search
    searchMock.mockResolvedValue({
      _scroll_id: "scroll_1",
      hits: {
        hits: [
          { _source: { id: "1" } },
          { _source: { id: "2" } },
        ],
      },
    });

    // First scroll — more results
    scrollMock
      .mockResolvedValueOnce({
        _scroll_id: "scroll_2",
        hits: {
          hits: [{ _source: { id: "3" } }],
        },
      })
      // Second scroll — empty, ends iteration
      .mockResolvedValueOnce({
        _scroll_id: "scroll_3",
        hits: { hits: [] },
      });

    clearScrollMock.mockResolvedValue({});

    const results: Array<{ id: string }> = [];
    for await (const doc of scrollES<{ id: string }>({
      index: "langfuse_traces",
      body: {},
    })) {
      results.push(doc);
    }

    expect(results).toEqual([{ id: "1" }, { id: "2" }, { id: "3" }]);
    expect(clearScrollMock).toHaveBeenCalledWith({ scroll_id: "scroll_3" });
  });

  it("should handle empty initial result", async () => {
    searchMock.mockResolvedValue({
      _scroll_id: "scroll_empty",
      hits: { hits: [] },
    });

    scrollMock.mockResolvedValue({
      _scroll_id: "scroll_empty_2",
      hits: { hits: [] },
    });

    clearScrollMock.mockResolvedValue({});

    const results: unknown[] = [];
    for await (const doc of scrollES({ index: "langfuse_traces", body: {} })) {
      results.push(doc);
    }

    expect(results).toHaveLength(0);
  });

  it("should clean up scroll context on error", async () => {
    searchMock.mockResolvedValue({
      _scroll_id: "scroll_err",
      hits: { hits: [{ _source: { id: "1" } }] },
    });

    scrollMock.mockRejectedValue(new Error("scroll failed"));
    clearScrollMock.mockResolvedValue({});

    const results: unknown[] = [];
    await expect(async () => {
      for await (const doc of scrollES({
        index: "langfuse_traces",
        body: {},
      })) {
        results.push(doc);
      }
    }).rejects.toThrow("scroll failed");

    expect(clearScrollMock).toHaveBeenCalledWith({ scroll_id: "scroll_err" });
  });
});

describe("multiSearchES", () => {
  beforeEach(() => vi.clearAllMocks());

  it("should combine results from multiple searches", async () => {
    msearchMock.mockResolvedValue({
      responses: [
        { hits: { hits: [{ _source: { id: "a" } }] } },
        { hits: { hits: [{ _source: { id: "b" } }, { _source: { id: "c" } }] } },
      ],
    });

    const result = await multiSearchES<{ id: string }>({
      searches: [
        { index: "langfuse_traces", body: {} },
        { index: "langfuse_observations", body: {} },
      ],
    });

    expect(result).toEqual([{ id: "a" }, { id: "b" }, { id: "c" }]);
  });

  it("should skip partial errors and continue", async () => {
    msearchMock.mockResolvedValue({
      responses: [
        { error: { type: "index_not_found" }, status: 404 },
        { hits: { hits: [{ _source: { id: "ok" } }] } },
      ],
    });

    const result = await multiSearchES<{ id: string }>({
      searches: [
        { index: "bad_index", body: {} },
        { index: "langfuse_traces", body: {} },
      ],
    });

    expect(result).toEqual([{ id: "ok" }]);
  });
});

describe("aggregateES", () => {
  beforeEach(() => vi.clearAllMocks());

  it("should return aggregation result", async () => {
    const mockAgg = {
      total_cost: { value: 42.5 },
    };
    searchMock.mockResolvedValue({ aggregations: mockAgg });

    const result = await aggregateES<typeof mockAgg>({
      index: "langfuse_traces",
      body: {
        aggs: { total_cost: { sum: { field: "total_cost" } } },
      },
    });

    expect(result).toEqual(mockAgg);
    // Size should be 0 for aggregation-only queries
    expect(searchMock).toHaveBeenCalledWith(
      expect.objectContaining({ size: 0 }),
    );
  });
});

describe("countES", () => {
  beforeEach(() => vi.clearAllMocks());

  it("should return the count number", async () => {
    countMock.mockResolvedValue({ count: 1234 });

    const result = await countES({
      index: "langfuse_traces",
      body: { query: { match_all: {} } },
    });

    expect(result).toBe(1234);
  });

  it("should return 0 when count is not a number", async () => {
    countMock.mockResolvedValue({ count: undefined });

    const result = await countES({
      index: "langfuse_traces",
      body: {},
    });

    expect(result).toBe(0);
  });

  it("should inject is_deleted filter by default", async () => {
    countMock.mockResolvedValue({ count: 0 });

    await countES({ index: "langfuse_traces", body: {} });

    const calledBody = countMock.mock.calls[0][0].body;
    expect(calledBody.query.bool.must_not).toEqual(
      expect.arrayContaining([{ term: { is_deleted: 1 } }]),
    );
  });

  it("should throw on ES error", async () => {
    countMock.mockRejectedValue(new Error("timeout"));

    await expect(
      countES({ index: "langfuse_traces", body: {} }),
    ).rejects.toThrow("timeout");
  });
});
