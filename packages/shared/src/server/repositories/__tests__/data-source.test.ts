import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

// ---------------------------------------------------------------------------
// Mock the env module
// ---------------------------------------------------------------------------

let mockDataSource: string | undefined = undefined;

vi.mock("../../../env", () => ({
  env: new Proxy(
    {},
    {
      get(_target, prop: string) {
        if (prop === "LANGFUSE_READ_DATA_SOURCE") return mockDataSource;
        return undefined;
      },
    },
  ),
}));

// ---------------------------------------------------------------------------
// Module under test
// ---------------------------------------------------------------------------

import { getReadDataSource, useElasticsearch } from "../data-source";

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("data-source", () => {
  beforeEach(() => {
    mockDataSource = undefined;
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe("getReadDataSource", () => {
    it("should return 'clickhouse' by default when env is not set", () => {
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

    it("should return true when data source is 'elasticsearch'", () => {
      mockDataSource = "elasticsearch";
      expect(useElasticsearch()).toBe(true);
    });

    it("should return false when data source is 'clickhouse'", () => {
      mockDataSource = "clickhouse";
      expect(useElasticsearch()).toBe(false);
    });
  });
});
