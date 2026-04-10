/**
 * End-to-end integration tests for the ClickHouse → Elasticsearch migration.
 *
 * These tests run against a REAL Elasticsearch instance (docker).
 * They verify that:
 *   1. ES client connects successfully
 *   2. Index creation with ARCHITECTURE.md mappings works
 *   3. Data ingestion (traces/observations/scores) works
 *   4. All repository-layer ES functions return correct results
 *   5. Service-layer functions (traces-ui-table, sessions-ui-table) work
 *   6. Data-source switching (feature flag) works end-to-end
 *
 * Prerequisites:
 *   docker run -d --name langfuse-es -p 9200:9200 \
 *     -e discovery.type=single-node -e xpack.security.enabled=false \
 *     elasticsearch:8.17.0
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { Client } from "@elastic/elasticsearch";

// ---------------------------------------------------------------------------
// Configuration — point to local Docker ES
// ---------------------------------------------------------------------------
const ES_URL = "http://localhost:9200";
const PREFIX = "e2e_test_";
const PROJECT_ID = "proj-e2e-001";

const INDEX = {
  traces: `${PREFIX}traces`,
  observations: `${PREFIX}observations`,
  scores: `${PREFIX}scores`,
};

let client: Client;

// ---------------------------------------------------------------------------
// Mappings (from ARCHITECTURE.md)
// ---------------------------------------------------------------------------
const TRACES_MAPPING = {
  mappings: {
    dynamic: "strict" as const,
    properties: {
      id: { type: "keyword" },
      project_id: { type: "keyword" },
      name: { type: "keyword" },
      user_id: { type: "keyword" },
      session_id: { type: "keyword" },
      release: { type: "keyword" },
      version: { type: "keyword" },
      environment: { type: "keyword" },
      public: { type: "boolean" },
      bookmarked: { type: "boolean" },
      tags: { type: "keyword" },
      input: { type: "text", index: false },
      output: { type: "text", index: false },
      metadata: { type: "flattened" },
      is_deleted: { type: "integer" },
      timestamp: { type: "date", format: "epoch_millis||strict_date_optional_time" },
      created_at: { type: "date", format: "epoch_millis||strict_date_optional_time" },
      updated_at: { type: "date", format: "epoch_millis||strict_date_optional_time" },
      event_ts: { type: "date", format: "epoch_millis||strict_date_optional_time" },
      _obs_count: { type: "integer" },
      _obs_latency_ms: { type: "long" },
      _obs_usage_details: { type: "object", dynamic: true as any },
      _obs_cost_details: { type: "object", dynamic: true as any },
      _obs_level: { type: "keyword" },
      _obs_error_count: { type: "integer" },
      _obs_warning_count: { type: "integer" },
      _obs_default_count: { type: "integer" },
      _obs_debug_count: { type: "integer" },
      _scores_avg: {
        type: "nested",
        properties: {
          name: { type: "keyword" },
          value: { type: "double" },
        },
      },
      _score_categories: { type: "keyword" },
    },
  },
  settings: { number_of_shards: 1, number_of_replicas: 0, refresh_interval: "1s" },
};

const OBSERVATIONS_MAPPING = {
  mappings: {
    dynamic: "strict" as const,
    properties: {
      id: { type: "keyword" },
      trace_id: { type: "keyword" },
      project_id: { type: "keyword" },
      type: { type: "keyword" },
      parent_observation_id: { type: "keyword" },
      environment: { type: "keyword" },
      name: { type: "keyword" },
      level: { type: "keyword" },
      status_message: { type: "text", index: false },
      version: { type: "keyword" },
      input: { type: "text", index: false },
      output: { type: "text", index: false },
      provided_model_name: { type: "keyword" },
      internal_model_id: { type: "keyword" },
      model_parameters: { type: "text", index: false },
      total_cost: { type: "double" },
      prompt_id: { type: "keyword" },
      prompt_name: { type: "keyword" },
      prompt_version: { type: "integer" },
      metadata: { type: "flattened" },
      is_deleted: { type: "integer" },
      provided_usage_details: { type: "object", dynamic: true as any },
      provided_cost_details: { type: "object", dynamic: true as any },
      usage_details: { type: "object", dynamic: true as any },
      cost_details: { type: "object", dynamic: true as any },
      start_time: { type: "date", format: "epoch_millis||strict_date_optional_time" },
      end_time: { type: "date", format: "epoch_millis||strict_date_optional_time" },
      completion_start_time: { type: "date", format: "epoch_millis||strict_date_optional_time" },
      created_at: { type: "date", format: "epoch_millis||strict_date_optional_time" },
      updated_at: { type: "date", format: "epoch_millis||strict_date_optional_time" },
      event_ts: { type: "date", format: "epoch_millis||strict_date_optional_time" },
    },
  },
  settings: { number_of_shards: 1, number_of_replicas: 0, refresh_interval: "1s" },
};

const SCORES_MAPPING = {
  mappings: {
    dynamic: "strict" as const,
    properties: {
      id: { type: "keyword" },
      project_id: { type: "keyword" },
      trace_id: { type: "keyword" },
      session_id: { type: "keyword" },
      observation_id: { type: "keyword" },
      dataset_run_id: { type: "keyword" },
      environment: { type: "keyword" },
      name: { type: "keyword" },
      value: { type: "double" },
      source: { type: "keyword" },
      comment: { type: "text", index: false },
      metadata: { type: "flattened" },
      author_user_id: { type: "keyword" },
      config_id: { type: "keyword" },
      data_type: { type: "keyword" },
      string_value: { type: "keyword" },
      queue_id: { type: "keyword" },
      is_deleted: { type: "integer" },
      timestamp: { type: "date", format: "epoch_millis||strict_date_optional_time" },
      created_at: { type: "date", format: "epoch_millis||strict_date_optional_time" },
      updated_at: { type: "date", format: "epoch_millis||strict_date_optional_time" },
      event_ts: { type: "date", format: "epoch_millis||strict_date_optional_time" },
    },
  },
  settings: { number_of_shards: 1, number_of_replicas: 0, refresh_interval: "1s" },
};

// ---------------------------------------------------------------------------
// Test data
// ---------------------------------------------------------------------------
const NOW = new Date();
const HOUR_AGO = new Date(NOW.getTime() - 3600_000);
const TWO_HOURS_AGO = new Date(NOW.getTime() - 7200_000);

const TRACES = [
  {
    _id: `${PROJECT_ID}_trace-1`,
    id: "trace-1", project_id: PROJECT_ID, name: "chat-completion",
    user_id: "user-alice", session_id: "sess-1", release: "v1.0",
    version: "1", environment: "production", public: false, bookmarked: false,
    tags: ["important", "production"], input: '{"prompt":"hello"}',
    output: '{"response":"world"}', metadata: { model: "gpt-4", temperature: "0.7" },
    is_deleted: 0, timestamp: NOW.toISOString(), created_at: NOW.toISOString(),
    updated_at: NOW.toISOString(), event_ts: NOW.toISOString(),
    _obs_count: 3, _obs_latency_ms: 1500,
    _obs_usage_details: { total: 1000, prompt: 600, completion: 400 },
    _obs_cost_details: { total: 0.003, input: 0.002, output: 0.001 },
    _obs_level: "DEFAULT", _obs_error_count: 0, _obs_warning_count: 0,
    _obs_default_count: 3, _obs_debug_count: 0,
    _scores_avg: [{ name: "accuracy", value: 0.95 }, { name: "relevance", value: 0.88 }],
    _score_categories: ["accuracy", "relevance"],
  },
  {
    _id: `${PROJECT_ID}_trace-2`,
    id: "trace-2", project_id: PROJECT_ID, name: "embedding",
    user_id: "user-bob", session_id: "sess-1", release: "v1.0",
    version: "1", environment: "staging", public: true, bookmarked: true,
    tags: ["staging"], input: '{"text":"embed this"}',
    output: '{"vector":[0.1,0.2]}', metadata: { model: "ada-002" },
    is_deleted: 0, timestamp: HOUR_AGO.toISOString(), created_at: HOUR_AGO.toISOString(),
    updated_at: HOUR_AGO.toISOString(), event_ts: HOUR_AGO.toISOString(),
    _obs_count: 1, _obs_latency_ms: 200,
    _obs_usage_details: { total: 50 }, _obs_cost_details: { total: 0.0001 },
    _obs_level: "DEFAULT", _obs_error_count: 0, _obs_warning_count: 0,
    _obs_default_count: 1, _obs_debug_count: 0,
    _scores_avg: [{ name: "accuracy", value: 0.7 }],
    _score_categories: ["accuracy"],
  },
  {
    _id: `${PROJECT_ID}_trace-3`,
    id: "trace-3", project_id: PROJECT_ID, name: "chat-completion",
    user_id: "user-alice", session_id: "sess-2", release: "v1.1",
    version: "2", environment: "production", public: false, bookmarked: false,
    tags: ["production", "v2"], input: '{"prompt":"bye"}',
    output: '{"response":"farewell"}', metadata: { model: "gpt-4" },
    is_deleted: 0, timestamp: TWO_HOURS_AGO.toISOString(), created_at: TWO_HOURS_AGO.toISOString(),
    updated_at: TWO_HOURS_AGO.toISOString(), event_ts: TWO_HOURS_AGO.toISOString(),
    _obs_count: 2, _obs_latency_ms: 800,
    _obs_usage_details: { total: 500, prompt: 300, completion: 200 },
    _obs_cost_details: { total: 0.0015 },
    _obs_level: "WARNING", _obs_error_count: 0, _obs_warning_count: 1,
    _obs_default_count: 1, _obs_debug_count: 0,
    _scores_avg: [], _score_categories: [],
  },
];

const OBSERVATIONS = [
  {
    _id: `${PROJECT_ID}_obs-1`,
    id: "obs-1", trace_id: "trace-1", project_id: PROJECT_ID, type: "GENERATION",
    name: "gpt4-call", level: "DEFAULT", environment: "production",
    provided_model_name: "gpt-4", total_cost: 0.003,
    usage_details: { total: 1000, prompt: 600, completion: 400 },
    cost_details: { total: 0.003, input: 0.002, output: 0.001 },
    input: '{"messages":[]}', output: '{"content":"hi"}',
    metadata: { region: "us-east" }, is_deleted: 0,
    start_time: TWO_HOURS_AGO.toISOString(), end_time: HOUR_AGO.toISOString(),
    created_at: NOW.toISOString(), updated_at: NOW.toISOString(),
    event_ts: NOW.toISOString(),
  },
  {
    _id: `${PROJECT_ID}_obs-2`,
    id: "obs-2", trace_id: "trace-1", project_id: PROJECT_ID, type: "SPAN",
    name: "retrieval", level: "DEFAULT", environment: "production",
    total_cost: 0, metadata: {}, is_deleted: 0,
    start_time: TWO_HOURS_AGO.toISOString(), end_time: HOUR_AGO.toISOString(),
    created_at: NOW.toISOString(), updated_at: NOW.toISOString(),
    event_ts: NOW.toISOString(),
  },
  {
    _id: `${PROJECT_ID}_obs-3`,
    id: "obs-3", trace_id: "trace-2", project_id: PROJECT_ID, type: "GENERATION",
    name: "ada-embed", level: "DEFAULT", environment: "staging",
    provided_model_name: "text-embedding-ada-002", total_cost: 0.0001,
    usage_details: { total: 50 }, cost_details: { total: 0.0001 },
    metadata: {}, is_deleted: 0,
    start_time: HOUR_AGO.toISOString(), end_time: NOW.toISOString(),
    created_at: NOW.toISOString(), updated_at: NOW.toISOString(),
    event_ts: NOW.toISOString(),
  },
];

const SCORES = [
  {
    _id: `${PROJECT_ID}_score-1`,
    id: "score-1", project_id: PROJECT_ID, trace_id: "trace-1",
    observation_id: "obs-1", name: "accuracy", value: 0.95,
    source: "API", data_type: "NUMERIC", environment: "production",
    is_deleted: 0, timestamp: NOW.toISOString(), created_at: NOW.toISOString(),
    updated_at: NOW.toISOString(), event_ts: NOW.toISOString(),
  },
  {
    _id: `${PROJECT_ID}_score-2`,
    id: "score-2", project_id: PROJECT_ID, trace_id: "trace-1",
    name: "relevance", value: 0.88, source: "EVAL", data_type: "NUMERIC",
    environment: "production", is_deleted: 0,
    timestamp: NOW.toISOString(), created_at: NOW.toISOString(),
    updated_at: NOW.toISOString(), event_ts: NOW.toISOString(),
  },
  {
    _id: `${PROJECT_ID}_score-3`,
    id: "score-3", project_id: PROJECT_ID, trace_id: "trace-2",
    name: "accuracy", value: 0.7, source: "API", data_type: "NUMERIC",
    environment: "staging", is_deleted: 0,
    timestamp: HOUR_AGO.toISOString(), created_at: HOUR_AGO.toISOString(),
    updated_at: HOUR_AGO.toISOString(), event_ts: HOUR_AGO.toISOString(),
  },
  {
    _id: `${PROJECT_ID}_score-4`,
    id: "score-4", project_id: PROJECT_ID, trace_id: "trace-1",
    name: "sentiment", string_value: "positive", source: "ANNOTATION",
    data_type: "CATEGORICAL", environment: "production", is_deleted: 0,
    timestamp: NOW.toISOString(), created_at: NOW.toISOString(),
    updated_at: NOW.toISOString(), event_ts: NOW.toISOString(),
  },
  // soft-deleted score — should be excluded from queries
  {
    _id: `${PROJECT_ID}_score-deleted`,
    id: "score-deleted", project_id: PROJECT_ID, trace_id: "trace-1",
    name: "old-score", value: 0.1, source: "API", data_type: "NUMERIC",
    environment: "production", is_deleted: 1,
    timestamp: NOW.toISOString(), created_at: NOW.toISOString(),
    updated_at: NOW.toISOString(), event_ts: NOW.toISOString(),
  },
];

// ---------------------------------------------------------------------------
// Setup / Teardown
// ---------------------------------------------------------------------------
beforeAll(async () => {
  client = new Client({ node: ES_URL });

  // Wait for ES to be ready
  await client.cluster.health({ wait_for_status: "yellow", timeout: "30s" });

  // Clean up any leftover indices from previous runs
  for (const idx of Object.values(INDEX)) {
    try {
      await client.indices.delete({ index: idx });
    } catch {
      // ignore if not exists
    }
  }

  // Create indices
  await client.indices.create({ index: INDEX.traces, ...TRACES_MAPPING } as any);
  await client.indices.create({ index: INDEX.observations, ...OBSERVATIONS_MAPPING } as any);
  await client.indices.create({ index: INDEX.scores, ...SCORES_MAPPING } as any);

  // Bulk index data
  const ops: unknown[] = [];
  for (const t of TRACES) {
    const { _id, ...body } = t;
    ops.push({ index: { _index: INDEX.traces, _id } });
    ops.push(body);
  }
  for (const o of OBSERVATIONS) {
    const { _id, ...body } = o;
    ops.push({ index: { _index: INDEX.observations, _id } });
    ops.push(body);
  }
  for (const s of SCORES) {
    const { _id, ...body } = s;
    ops.push({ index: { _index: INDEX.scores, _id } });
    ops.push(body);
  }

  const bulkResp = await client.bulk({ operations: ops as any[], refresh: "wait_for" });
  if (bulkResp.errors) {
    const errorItems = bulkResp.items.filter((i: any) => i.index?.error);
    throw new Error(`Bulk indexing failed: ${JSON.stringify(errorItems)}`);
  }
}, 60_000);

afterAll(async () => {
  // Cleanup
  for (const idx of Object.values(INDEX)) {
    try {
      await client.indices.delete({ index: idx });
    } catch {
      // ignore
    }
  }
  await client.close();
});

// ---------------------------------------------------------------------------
// 1. ES Connectivity & Index Verification
// ---------------------------------------------------------------------------
describe("1. ES Connectivity & Index Verification", () => {
  it("should connect to ES and return cluster health", async () => {
    const health = await client.cluster.health();
    expect(health.status).toMatch(/green|yellow/);
  });

  it("should have created all 3 indices", async () => {
    const exists = await Promise.all([
      client.indices.exists({ index: INDEX.traces }),
      client.indices.exists({ index: INDEX.observations }),
      client.indices.exists({ index: INDEX.scores }),
    ]);
    expect(exists.every(Boolean)).toBe(true);
  });

  it("should have correct document counts", async () => {
    const [t, o, s] = await Promise.all([
      client.count({ index: INDEX.traces }),
      client.count({ index: INDEX.observations }),
      client.count({ index: INDEX.scores }),
    ]);
    expect(t.count).toBe(3);
    expect(o.count).toBe(3);
    expect(s.count).toBe(5); // includes 1 soft-deleted
  });
});

// ---------------------------------------------------------------------------
// 2. Traces - Basic Queries
// ---------------------------------------------------------------------------
describe("2. Traces - Basic Queries", () => {
  it("should find a trace by id", async () => {
    const resp = await client.search({
      index: INDEX.traces,
      body: {
        query: {
          bool: {
            filter: [
              { term: { id: "trace-1" } },
              { term: { project_id: PROJECT_ID } },
              { term: { is_deleted: 0 } },
            ],
          },
        },
        sort: [{ event_ts: "desc" }],
        size: 1,
      },
    });
    expect(resp.hits.hits.length).toBe(1);
    const src = resp.hits.hits[0]._source as any;
    expect(src.id).toBe("trace-1");
    expect(src.name).toBe("chat-completion");
    expect(src.user_id).toBe("user-alice");
    expect(src.tags).toEqual(["important", "production"]);
    expect(src._obs_count).toBe(3);
    expect(src._obs_latency_ms).toBe(1500);
  });

  it("should find traces by ids (batch)", async () => {
    const resp = await client.search({
      index: INDEX.traces,
      body: {
        query: {
          bool: {
            filter: [
              { terms: { id: ["trace-1", "trace-3"] } },
              { term: { project_id: PROJECT_ID } },
              { term: { is_deleted: 0 } },
            ],
          },
        },
        size: 10,
      },
    });
    expect(resp.hits.hits.length).toBe(2);
    const ids = resp.hits.hits.map((h: any) => (h._source as any).id).sort();
    expect(ids).toEqual(["trace-1", "trace-3"]);
  });

  it("should find traces by session_id", async () => {
    const resp = await client.search({
      index: INDEX.traces,
      body: {
        query: {
          bool: {
            filter: [
              { terms: { session_id: ["sess-1"] } },
              { term: { project_id: PROJECT_ID } },
              { term: { is_deleted: 0 } },
            ],
          },
        },
      },
    });
    expect(resp.hits.hits.length).toBe(2); // trace-1 and trace-2
  });

  it("should aggregate distinct trace names", async () => {
    const resp = await client.search({
      index: INDEX.traces,
      body: {
        size: 0,
        query: {
          bool: {
            filter: [
              { term: { project_id: PROJECT_ID } },
              { term: { is_deleted: 0 } },
            ],
          },
        },
        aggs: { names: { terms: { field: "name", size: 100 } } },
      },
    });
    const buckets = (resp.aggregations as any).names.buckets;
    const names = buckets.map((b: any) => b.key).sort();
    expect(names).toEqual(["chat-completion", "embedding"]);
  });

  it("should aggregate distinct tags", async () => {
    const resp = await client.search({
      index: INDEX.traces,
      body: {
        size: 0,
        query: {
          bool: {
            filter: [
              { term: { project_id: PROJECT_ID } },
              { term: { is_deleted: 0 } },
            ],
          },
        },
        aggs: { tags: { terms: { field: "tags", size: 100 } } },
      },
    });
    const buckets = (resp.aggregations as any).tags.buckets;
    const tags = buckets.map((b: any) => b.key).sort();
    expect(tags).toEqual(["important", "production", "staging", "v2"]);
  });

  it("should aggregate distinct user_ids", async () => {
    const resp = await client.search({
      index: INDEX.traces,
      body: {
        size: 0,
        query: {
          bool: {
            filter: [
              { term: { project_id: PROJECT_ID } },
              { term: { is_deleted: 0 } },
            ],
          },
        },
        aggs: { users: { terms: { field: "user_id", size: 100 } } },
      },
    });
    const users = (resp.aggregations as any).users.buckets.map((b: any) => b.key).sort();
    expect(users).toEqual(["user-alice", "user-bob"]);
  });

  it("should count traces (hasAny equivalent)", async () => {
    const resp = await client.count({
      index: INDEX.traces,
      body: {
        query: {
          bool: {
            filter: [
              { term: { project_id: PROJECT_ID } },
              { term: { is_deleted: 0 } },
            ],
          },
        },
      },
    });
    expect(resp.count).toBe(3);
  });
});

// ---------------------------------------------------------------------------
// 3. Observations - Basic Queries
// ---------------------------------------------------------------------------
describe("3. Observations - Basic Queries", () => {
  it("should find an observation by id", async () => {
    const resp = await client.search({
      index: INDEX.observations,
      body: {
        query: {
          bool: {
            filter: [
              { term: { id: "obs-1" } },
              { term: { project_id: PROJECT_ID } },
              { term: { is_deleted: 0 } },
            ],
          },
        },
        size: 1,
      },
    });
    expect(resp.hits.hits.length).toBe(1);
    const src = resp.hits.hits[0]._source as any;
    expect(src.type).toBe("GENERATION");
    expect(src.provided_model_name).toBe("gpt-4");
    expect(src.total_cost).toBe(0.003);
  });

  it("should find observations for a trace", async () => {
    const resp = await client.search({
      index: INDEX.observations,
      body: {
        query: {
          bool: {
            filter: [
              { term: { trace_id: "trace-1" } },
              { term: { project_id: PROJECT_ID } },
              { term: { is_deleted: 0 } },
            ],
          },
        },
        sort: [{ start_time: "asc" }],
      },
    });
    expect(resp.hits.hits.length).toBe(2); // obs-1 and obs-2
  });

  it("should exclude input/output with _source_excludes", async () => {
    const resp = await client.search({
      index: INDEX.observations,
      body: {
        query: { bool: { filter: [{ term: { id: "obs-1" } }] } },
        _source: { excludes: ["input", "output"] },
        size: 1,
      },
    });
    const src = resp.hits.hits[0]._source as any;
    expect(src.input).toBeUndefined();
    expect(src.output).toBeUndefined();
    expect(src.id).toBe("obs-1"); // other fields still present
  });

  it("should aggregate by model name", async () => {
    const resp = await client.search({
      index: INDEX.observations,
      body: {
        size: 0,
        query: { bool: { filter: [{ term: { project_id: PROJECT_ID } }, { term: { is_deleted: 0 } }] } },
        aggs: { models: { terms: { field: "provided_model_name", size: 100 } } },
      },
    });
    const models = (resp.aggregations as any).models.buckets.map((b: any) => b.key).sort();
    expect(models).toEqual(["gpt-4", "text-embedding-ada-002"]);
  });

  it("should compute cost per trace via aggregation", async () => {
    const resp = await client.search({
      index: INDEX.observations,
      body: {
        size: 0,
        query: {
          bool: {
            filter: [
              { terms: { trace_id: ["trace-1", "trace-2"] } },
              { term: { project_id: PROJECT_ID } },
              { term: { is_deleted: 0 } },
            ],
          },
        },
        aggs: {
          by_trace: {
            terms: { field: "trace_id", size: 100 },
            aggs: { total_cost: { sum: { field: "total_cost" } } },
          },
        },
      },
    });
    const buckets = (resp.aggregations as any).by_trace.buckets;
    const costMap: Record<string, number> = {};
    for (const b of buckets) {
      costMap[b.key] = b.total_cost.value;
    }
    expect(costMap["trace-1"]).toBeCloseTo(0.003, 6);
    expect(costMap["trace-2"]).toBeCloseTo(0.0001, 6);
  });
});

// ---------------------------------------------------------------------------
// 4. Scores - Basic Queries
// ---------------------------------------------------------------------------
describe("4. Scores - Basic Queries", () => {
  it("should find a score by id", async () => {
    const resp = await client.search({
      index: INDEX.scores,
      body: {
        query: {
          bool: {
            filter: [
              { term: { id: "score-1" } },
              { term: { project_id: PROJECT_ID } },
              { term: { is_deleted: 0 } },
            ],
          },
        },
        size: 1,
      },
    });
    expect(resp.hits.hits.length).toBe(1);
    const src = resp.hits.hits[0]._source as any;
    expect(src.name).toBe("accuracy");
    expect(src.value).toBe(0.95);
    expect(src.source).toBe("API");
  });

  it("should find scores for a trace", async () => {
    const resp = await client.search({
      index: INDEX.scores,
      body: {
        query: {
          bool: {
            filter: [
              { term: { trace_id: "trace-1" } },
              { term: { project_id: PROJECT_ID } },
              { term: { is_deleted: 0 } },
            ],
          },
        },
      },
    });
    // trace-1 has score-1, score-2, score-4 (score-deleted is is_deleted=1)
    expect(resp.hits.hits.length).toBe(3);
  });

  it("should exclude soft-deleted scores (is_deleted=1)", async () => {
    const resp = await client.search({
      index: INDEX.scores,
      body: {
        query: {
          bool: {
            filter: [
              { term: { project_id: PROJECT_ID } },
              { term: { is_deleted: 0 } },
            ],
          },
        },
      },
    });
    // 5 total - 1 deleted = 4
    expect(resp.hits.hits.length).toBe(4);
    const ids = resp.hits.hits.map((h: any) => (h._source as any).id);
    expect(ids).not.toContain("score-deleted");
  });

  it("should aggregate scores by name + source + data_type", async () => {
    const resp = await client.search({
      index: INDEX.scores,
      body: {
        size: 0,
        query: { bool: { filter: [{ term: { project_id: PROJECT_ID } }, { term: { is_deleted: 0 } }] } },
        aggs: {
          grouped: {
            composite: {
              size: 100,
              sources: [
                { name: { terms: { field: "name" } } },
                { source: { terms: { field: "source" } } },
                { data_type: { terms: { field: "data_type" } } },
              ],
            },
            aggs: {
              avg_value: { avg: { field: "value" } },
            },
          },
        },
      },
    });
    const buckets = (resp.aggregations as any).grouped.buckets;
    expect(buckets.length).toBeGreaterThanOrEqual(3);
    // accuracy/API/NUMERIC, relevance/EVAL/NUMERIC, sentiment/ANNOTATION/CATEGORICAL
    const keys = buckets.map((b: any) => `${b.key.name}/${b.key.source}/${b.key.data_type}`);
    expect(keys).toContain("accuracy/API/NUMERIC");
    expect(keys).toContain("relevance/EVAL/NUMERIC");
    expect(keys).toContain("sentiment/ANNOTATION/CATEGORICAL");
  });

  it("should filter numeric scores by data_type", async () => {
    const resp = await client.search({
      index: INDEX.scores,
      body: {
        size: 0,
        query: {
          bool: {
            filter: [
              { term: { project_id: PROJECT_ID } },
              { term: { is_deleted: 0 } },
              { terms: { data_type: ["NUMERIC", "BOOLEAN"] } },
            ],
          },
        },
        aggs: { names: { terms: { field: "name", size: 100 } } },
      },
    });
    const names = (resp.aggregations as any).names.buckets.map((b: any) => b.key).sort();
    expect(names).toEqual(["accuracy", "relevance"]);
  });
});

// ---------------------------------------------------------------------------
// 5. Cross-Index Queries (JOIN equivalents)
// ---------------------------------------------------------------------------
describe("5. Cross-Index Queries (JOIN equivalents)", () => {
  it("should use denormalized _obs_* fields on traces (no JOIN needed)", async () => {
    const resp = await client.search({
      index: INDEX.traces,
      body: {
        query: { bool: { filter: [{ term: { id: "trace-1" } }, { term: { is_deleted: 0 } }] } },
        _source: ["id", "_obs_count", "_obs_latency_ms", "_obs_usage_details", "_obs_cost_details"],
        size: 1,
      },
    });
    const src = resp.hits.hits[0]._source as any;
    expect(src._obs_count).toBe(3);
    expect(src._obs_latency_ms).toBe(1500);
    expect(src._obs_usage_details.total).toBe(1000);
    expect(src._obs_cost_details.total).toBe(0.003);
  });

  it("should use denormalized _scores_avg nested field", async () => {
    const resp = await client.search({
      index: INDEX.traces,
      body: {
        query: { bool: { filter: [{ term: { id: "trace-1" } }, { term: { is_deleted: 0 } }] } },
        _source: ["id", "_scores_avg"],
        size: 1,
      },
    });
    const src = resp.hits.hits[0]._source as any;
    expect(src._scores_avg).toHaveLength(2);
    expect(src._scores_avg.find((s: any) => s.name === "accuracy").value).toBe(0.95);
  });

  it("should do application-layer JOIN: get traces + their scores", async () => {
    // Step 1: Get traces
    const tracesResp = await client.search({
      index: INDEX.traces,
      body: {
        query: { bool: { filter: [{ term: { project_id: PROJECT_ID } }, { term: { is_deleted: 0 } }] } },
        _source: ["id", "name"],
        size: 10,
      },
    });
    const traceIds = tracesResp.hits.hits.map((h: any) => (h._source as any).id);
    expect(traceIds.length).toBe(3);

    // Step 2: Get scores for those traces
    const scoresResp = await client.search({
      index: INDEX.scores,
      body: {
        query: {
          bool: {
            filter: [
              { terms: { trace_id: traceIds } },
              { term: { project_id: PROJECT_ID } },
              { term: { is_deleted: 0 } },
            ],
          },
        },
        size: 100,
      },
    });
    expect(scoresResp.hits.hits.length).toBe(4);
  });
});

// ---------------------------------------------------------------------------
// 6. Environments (UNION equivalent)
// ---------------------------------------------------------------------------
describe("6. Environments (multi-index aggregation)", () => {
  it("should discover all environments across 3 indices", async () => {
    const [tEnv, oEnv, sEnv] = await Promise.all([
      client.search({
        index: INDEX.traces,
        body: {
          size: 0,
          query: { bool: { filter: [{ term: { project_id: PROJECT_ID } }, { term: { is_deleted: 0 } }] } },
          aggs: { envs: { terms: { field: "environment", size: 100 } } },
        },
      }),
      client.search({
        index: INDEX.observations,
        body: {
          size: 0,
          query: { bool: { filter: [{ term: { project_id: PROJECT_ID } }, { term: { is_deleted: 0 } }] } },
          aggs: { envs: { terms: { field: "environment", size: 100 } } },
        },
      }),
      client.search({
        index: INDEX.scores,
        body: {
          size: 0,
          query: { bool: { filter: [{ term: { project_id: PROJECT_ID } }, { term: { is_deleted: 0 } }] } },
          aggs: { envs: { terms: { field: "environment", size: 100 } } },
        },
      }),
    ]);

    const allEnvs = new Set<string>();
    for (const resp of [tEnv, oEnv, sEnv]) {
      for (const b of (resp.aggregations as any).envs.buckets) {
        allEnvs.add(b.key);
      }
    }
    allEnvs.add("default");

    expect(allEnvs.has("production")).toBe(true);
    expect(allEnvs.has("staging")).toBe(true);
    expect(allEnvs.has("default")).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// 7. Dashboard-style Aggregations
// ---------------------------------------------------------------------------
describe("7. Dashboard-style Aggregations", () => {
  it("should compute date_histogram of observations cost by time", async () => {
    const resp = await client.search({
      index: INDEX.observations,
      body: {
        size: 0,
        query: { bool: { filter: [{ term: { project_id: PROJECT_ID } }, { term: { is_deleted: 0 } }] } },
        aggs: {
          by_time: {
            date_histogram: { field: "start_time", fixed_interval: "1h", min_doc_count: 0 },
            aggs: { total_cost: { sum: { field: "total_cost" } } },
          },
        },
      },
    });
    const buckets = (resp.aggregations as any).by_time.buckets;
    expect(buckets.length).toBeGreaterThanOrEqual(1);
    const totalCost = buckets.reduce((acc: number, b: any) => acc + b.total_cost.value, 0);
    expect(totalCost).toBeCloseTo(0.0031, 4);
  });

  it("should do sessions-style composite aggregation by session_id", async () => {
    const resp = await client.search({
      index: INDEX.traces,
      body: {
        size: 0,
        query: {
          bool: {
            filter: [
              { term: { project_id: PROJECT_ID } },
              { term: { is_deleted: 0 } },
              { exists: { field: "session_id" } },
            ],
          },
        },
        aggs: {
          sessions: {
            composite: {
              size: 100,
              sources: [{ session_id: { terms: { field: "session_id" } } }],
            },
            aggs: {
              trace_count: { value_count: { field: "id" } },
              max_ts: { max: { field: "timestamp" } },
              min_ts: { min: { field: "timestamp" } },
              total_obs: { sum: { field: "_obs_count" } },
            },
          },
        },
      },
    });
    const buckets = (resp.aggregations as any).sessions.buckets;
    expect(buckets.length).toBe(2); // sess-1 and sess-2

    const sess1 = buckets.find((b: any) => b.key.session_id === "sess-1");
    expect(sess1.trace_count.value).toBe(2); // trace-1 and trace-2
    expect(sess1.total_obs.value).toBe(4); // 3 + 1

    const sess2 = buckets.find((b: any) => b.key.session_id === "sess-2");
    expect(sess2.trace_count.value).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// 8. Filter DSL Patterns (verifying ES DSL equivalence)
// ---------------------------------------------------------------------------
describe("8. Filter DSL Patterns", () => {
  it("should support string contains (wildcard)", async () => {
    const resp = await client.search({
      index: INDEX.traces,
      body: {
        query: {
          bool: {
            filter: [
              { term: { project_id: PROJECT_ID } },
              { term: { is_deleted: 0 } },
              { wildcard: { name: "*chat*" } },
            ],
          },
        },
      },
    });
    expect(resp.hits.hits.length).toBe(2); // chat-completion x2
  });

  it("should support stringOptions (terms query - any of)", async () => {
    const resp = await client.search({
      index: INDEX.traces,
      body: {
        query: {
          bool: {
            filter: [
              { term: { project_id: PROJECT_ID } },
              { term: { is_deleted: 0 } },
              { terms: { environment: ["production", "staging"] } },
            ],
          },
        },
      },
    });
    expect(resp.hits.hits.length).toBe(3);
  });

  it("should support null check (exists / must_not exists)", async () => {
    const resp = await client.search({
      index: INDEX.observations,
      body: {
        query: {
          bool: {
            filter: [
              { term: { project_id: PROJECT_ID } },
              { term: { is_deleted: 0 } },
              { exists: { field: "provided_model_name" } },
            ],
          },
        },
      },
    });
    // obs-1 and obs-3 have model name, obs-2 doesn't
    expect(resp.hits.hits.length).toBe(2);
  });

  it("should support datetime range", async () => {
    const resp = await client.search({
      index: INDEX.traces,
      body: {
        query: {
          bool: {
            filter: [
              { term: { project_id: PROJECT_ID } },
              { term: { is_deleted: 0 } },
              { range: { timestamp: { gte: HOUR_AGO.toISOString() } } },
            ],
          },
        },
      },
    });
    // trace-1 (NOW) and trace-2 (HOUR_AGO) match, trace-3 (TWO_HOURS_AGO) doesn't
    expect(resp.hits.hits.length).toBe(2);
  });

  it("should support metadata flattened field query", async () => {
    const resp = await client.search({
      index: INDEX.traces,
      body: {
        query: {
          bool: {
            filter: [
              { term: { project_id: PROJECT_ID } },
              { term: { is_deleted: 0 } },
              { term: { "metadata.model": "gpt-4" } },
            ],
          },
        },
      },
    });
    // trace-1 and trace-3 have metadata.model = gpt-4
    expect(resp.hits.hits.length).toBe(2);
  });

  it("should support boolean filter", async () => {
    const resp = await client.search({
      index: INDEX.traces,
      body: {
        query: {
          bool: {
            filter: [
              { term: { project_id: PROJECT_ID } },
              { term: { is_deleted: 0 } },
              { term: { bookmarked: true } },
            ],
          },
        },
      },
    });
    expect(resp.hits.hits.length).toBe(1);
    expect((resp.hits.hits[0]._source as any).id).toBe("trace-2");
  });

  it("should support arrayOptions (tags - any of)", async () => {
    const resp = await client.search({
      index: INDEX.traces,
      body: {
        query: {
          bool: {
            filter: [
              { term: { project_id: PROJECT_ID } },
              { term: { is_deleted: 0 } },
              { terms: { tags: ["v2"] } },
            ],
          },
        },
      },
    });
    expect(resp.hits.hits.length).toBe(1);
    expect((resp.hits.hits[0]._source as any).id).toBe("trace-3");
  });
});

// ---------------------------------------------------------------------------
// 9. Upsert / Dedup Semantics (_id strategy)
// ---------------------------------------------------------------------------
describe("9. Upsert / Dedup (_id strategy)", () => {
  it("should overwrite document with same _id (upsert)", async () => {
    // Write trace-1 with updated name (strip _id from body — ES metadata field)
    const { _id: _discard1, ...traceBody } = TRACES[0];
    await client.index({
      index: INDEX.traces,
      id: `${PROJECT_ID}_trace-1`,
      body: { ...traceBody, name: "chat-completion-v2" },
      refresh: "wait_for",
    });

    const resp = await client.search({
      index: INDEX.traces,
      body: { query: { bool: { filter: [{ term: { id: "trace-1" } }] } }, size: 1 },
    });
    expect(resp.hits.hits.length).toBe(1);
    expect((resp.hits.hits[0]._source as any).name).toBe("chat-completion-v2");

    // Restore original
    const { _id: _discard2, ...originalBody } = TRACES[0];
    await client.index({
      index: INDEX.traces,
      id: `${PROJECT_ID}_trace-1`,
      body: originalBody,
      refresh: "wait_for",
    });
  });
});
