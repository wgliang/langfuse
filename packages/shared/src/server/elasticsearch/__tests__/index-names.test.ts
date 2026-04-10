import { describe, it, expect, vi, beforeEach } from "vitest";

// ---------------------------------------------------------------------------
// Mocks
// ---------------------------------------------------------------------------

const envMock: Record<string, unknown> = {
  ELASTICSEARCH_INDEX_PREFIX: "langfuse_",
};

vi.mock("../../../env", () => ({
  get env() {
    return envMock;
  },
}));

// ---------------------------------------------------------------------------
// Module under test
// ---------------------------------------------------------------------------

import {
  getEsIndexName,
  ElasticsearchIndexNames,
  type ElasticsearchIndexName,
} from "../index-names";

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("getEsIndexName", () => {
  beforeEach(() => {
    envMock.ELASTICSEARCH_INDEX_PREFIX = "langfuse_";
  });

  it("should prepend default prefix to index name", () => {
    expect(getEsIndexName("traces")).toBe("langfuse_traces");
    expect(getEsIndexName("observations")).toBe("langfuse_observations");
    expect(getEsIndexName("scores")).toBe("langfuse_scores");
  });

  it("should use custom prefix from env", () => {
    envMock.ELASTICSEARCH_INDEX_PREFIX = "test_";
    expect(getEsIndexName("traces")).toBe("test_traces");
    expect(getEsIndexName("events_full")).toBe("test_events_full");
  });

  it("should handle all known index names", () => {
    const allNames: ElasticsearchIndexName[] = [
      "traces",
      "observations",
      "scores",
      "dataset_run_items",
      "blob_storage_file_log",
      "events_full",
      "events_core",
    ];

    for (const name of allNames) {
      expect(getEsIndexName(name)).toBe(`langfuse_${name}`);
    }
  });
});

describe("ElasticsearchIndexNames proxy", () => {
  beforeEach(() => {
    envMock.ELASTICSEARCH_INDEX_PREFIX = "langfuse_";
  });

  it("should return prefixed names via proxy access", () => {
    expect(ElasticsearchIndexNames.traces).toBe("langfuse_traces");
    expect(ElasticsearchIndexNames.observations).toBe(
      "langfuse_observations",
    );
    expect(ElasticsearchIndexNames.scores).toBe("langfuse_scores");
  });

  it("should return undefined for unknown properties", () => {
    expect(
      (ElasticsearchIndexNames as Record<string, unknown>).nonExistent,
    ).toBeUndefined();
  });

  it("should reflect env prefix changes at call time (lazy eval)", () => {
    expect(ElasticsearchIndexNames.traces).toBe("langfuse_traces");

    envMock.ELASTICSEARCH_INDEX_PREFIX = "staging_";
    expect(ElasticsearchIndexNames.traces).toBe("staging_traces");
  });
});
