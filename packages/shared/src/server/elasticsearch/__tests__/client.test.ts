import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

// ---------------------------------------------------------------------------
// Mocks — vi.mock factories are hoisted and cannot reference outer variables.
// Use inline definitions only.
// ---------------------------------------------------------------------------

vi.mock("@elastic/elasticsearch", () => {
  const closeSpy = vi.fn().mockResolvedValue(undefined);
  class MockClient {
    public opts: Record<string, unknown>;
    constructor(opts: Record<string, unknown>) {
      this.opts = opts;
    }
    close = closeSpy;
  }
  return { Client: MockClient, __closeSpy: closeSpy };
});

vi.mock("../../../env", () => ({
  env: {
    ELASTICSEARCH_URL: "http://es-test:9200",
    ELASTICSEARCH_USERNAME: "admin",
    ELASTICSEARCH_PASSWORD: "secret",
    NODE_ENV: "test",
  },
}));

vi.mock("../../logger", () => ({
  logger: {
    info: vi.fn(),
    error: vi.fn(),
    warn: vi.fn(),
    debug: vi.fn(),
  },
}));

// ---------------------------------------------------------------------------
// Module under test
// ---------------------------------------------------------------------------

import {
  ElasticsearchClientManager,
  esClient,
} from "../client";

// Import the closeSpy exposed by our mock
import { __closeSpy as closeSpy } from "@elastic/elasticsearch";

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("ElasticsearchClientManager", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // Reset the singleton so each test starts fresh.
    (ElasticsearchClientManager as any).instance = undefined;
  });

  afterEach(() => {
    (ElasticsearchClientManager as any).instance = undefined;
  });

  // -------------------------------------------------------------------------
  // Singleton
  // -------------------------------------------------------------------------
  it("should return the same instance (singleton)", () => {
    const a = ElasticsearchClientManager.getInstance();
    const b = ElasticsearchClientManager.getInstance();
    expect(a).toBe(b);
  });

  // -------------------------------------------------------------------------
  // Client reuse
  // -------------------------------------------------------------------------
  it("should reuse the same client for identical config", () => {
    const mgr = ElasticsearchClientManager.getInstance();
    const c1 = mgr.getClient();
    const c2 = mgr.getClient();
    expect(c1).toBe(c2);
  });

  it("should create different clients for different configs", () => {
    const mgr = ElasticsearchClientManager.getInstance();
    const c1 = mgr.getClient();
    const c2 = mgr.getClient({ node: "http://other-es:9200" });
    expect(c1).not.toBe(c2);
  });

  // -------------------------------------------------------------------------
  // Default env-based config
  // -------------------------------------------------------------------------
  it("should use env variables for default connection", () => {
    const mgr = ElasticsearchClientManager.getInstance();
    const client = mgr.getClient() as any;
    expect(client.opts).toMatchObject({
      node: "http://es-test:9200",
      auth: { username: "admin", password: "secret" },
    });
  });

  // -------------------------------------------------------------------------
  // closeAllConnections
  // -------------------------------------------------------------------------
  it("should close all clients and clear the map", async () => {
    const mgr = ElasticsearchClientManager.getInstance();
    mgr.getClient();
    mgr.getClient({ node: "http://other:9200" });

    await mgr.closeAllConnections();

    expect(closeSpy).toHaveBeenCalledTimes(2);

    // After close, next getClient should create a new instance
    const fresh = mgr.getClient();
    expect(fresh).toBeDefined();
  });

  // -------------------------------------------------------------------------
  // esClient convenience function
  // -------------------------------------------------------------------------
  it("esClient() should return the same client as the manager", () => {
    const fromHelper = esClient();
    const fromManager = ElasticsearchClientManager.getInstance().getClient();
    expect(fromHelper).toBe(fromManager);
  });

  it("esClient() should forward custom options", () => {
    const custom = esClient({ node: "http://custom:9200" });
    expect((custom as any).opts.node).toBe("http://custom:9200");
  });
});
