/**
 * ES Performance Benchmark — measures write throughput, query latency,
 * aggregation cost, and resource footprint against a real ES instance.
 *
 * Data volumes tested:
 *   - 10K traces + 30K observations + 20K scores  (small)
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { Client } from "@elastic/elasticsearch";

const ES_URL = "http://localhost:9200";
const PREFIX = "bench_";
const PROJECT_ID = "proj-bench-001";
const INDEX = {
  traces: `${PREFIX}traces`,
  observations: `${PREFIX}observations`,
  scores: `${PREFIX}scores`,
};

let client: Client;

// Timing helper
function timer() {
  const start = performance.now();
  return () => Math.round(performance.now() - start);
}

// --- Data Generation ---
const TRACE_COUNT = 10_000;
const OBS_PER_TRACE = 3;
const SCORES_PER_TRACE = 2;
const OBS_COUNT = TRACE_COUNT * OBS_PER_TRACE;
const SCORE_COUNT = TRACE_COUNT * SCORES_PER_TRACE;

const NAMES = ["chat-completion", "embedding", "retrieval", "summarization", "translation"];
const USERS = Array.from({ length: 200 }, (_, i) => `user-${i}`);
const SESSIONS = Array.from({ length: 2000 }, (_, i) => `sess-${i}`);
const ENVS = ["production", "staging", "development"];
const MODELS = ["gpt-4", "gpt-3.5-turbo", "claude-3-opus", "text-embedding-ada-002", "llama-3"];
const SCORE_NAMES = ["accuracy", "relevance", "fluency", "helpfulness"];

function randomItem<T>(arr: T[]): T {
  return arr[Math.floor(Math.random() * arr.length)];
}

function generateTrace(i: number) {
  const ts = new Date(Date.now() - Math.random() * 30 * 86400_000); // last 30 days
  return {
    id: `trace-${i}`,
    project_id: PROJECT_ID,
    name: randomItem(NAMES),
    user_id: randomItem(USERS),
    session_id: randomItem(SESSIONS),
    release: `v1.${Math.floor(Math.random() * 10)}`,
    version: String(Math.floor(Math.random() * 5)),
    environment: randomItem(ENVS),
    public: Math.random() > 0.9,
    bookmarked: Math.random() > 0.95,
    tags: [randomItem(NAMES), randomItem(ENVS)],
    metadata: { model: randomItem(MODELS), temperature: String(Math.random().toFixed(1)) },
    is_deleted: 0,
    timestamp: ts.toISOString(),
    created_at: ts.toISOString(),
    updated_at: ts.toISOString(),
    event_ts: ts.toISOString(),
    _obs_count: OBS_PER_TRACE,
    _obs_latency_ms: Math.floor(Math.random() * 5000),
    _obs_usage_details: { total: Math.floor(Math.random() * 5000), prompt: Math.floor(Math.random() * 3000), completion: Math.floor(Math.random() * 2000) },
    _obs_cost_details: { total: Math.random() * 0.01 },
    _obs_level: Math.random() > 0.9 ? "WARNING" : "DEFAULT",
    _obs_error_count: Math.random() > 0.95 ? 1 : 0,
    _obs_warning_count: Math.random() > 0.9 ? 1 : 0,
    _obs_default_count: OBS_PER_TRACE,
    _obs_debug_count: 0,
    _scores_avg: SCORE_NAMES.slice(0, 2).map(n => ({ name: n, value: Math.random() })),
    _score_categories: SCORE_NAMES.slice(0, 2),
  };
}

function generateObservation(traceIdx: number, obsIdx: number) {
  const ts = new Date(Date.now() - Math.random() * 30 * 86400_000);
  return {
    id: `obs-${traceIdx}-${obsIdx}`,
    trace_id: `trace-${traceIdx}`,
    project_id: PROJECT_ID,
    type: obsIdx === 0 ? "GENERATION" : "SPAN",
    name: randomItem(NAMES),
    level: "DEFAULT",
    environment: randomItem(ENVS),
    provided_model_name: obsIdx === 0 ? randomItem(MODELS) : undefined,
    total_cost: Math.random() * 0.01,
    usage_details: { total: Math.floor(Math.random() * 2000) },
    cost_details: { total: Math.random() * 0.005 },
    metadata: {},
    is_deleted: 0,
    start_time: ts.toISOString(),
    end_time: new Date(ts.getTime() + Math.random() * 5000).toISOString(),
    created_at: ts.toISOString(),
    updated_at: ts.toISOString(),
    event_ts: ts.toISOString(),
  };
}

function generateScore(traceIdx: number, scoreIdx: number) {
  const ts = new Date(Date.now() - Math.random() * 30 * 86400_000);
  return {
    id: `score-${traceIdx}-${scoreIdx}`,
    project_id: PROJECT_ID,
    trace_id: `trace-${traceIdx}`,
    name: SCORE_NAMES[scoreIdx % SCORE_NAMES.length],
    value: Math.random(),
    source: scoreIdx === 0 ? "API" : "EVAL",
    data_type: "NUMERIC",
    environment: randomItem(ENVS),
    is_deleted: 0,
    timestamp: ts.toISOString(),
    created_at: ts.toISOString(),
    updated_at: ts.toISOString(),
    event_ts: ts.toISOString(),
  };
}

// Simplified mappings (non-strict for benchmark convenience)
const MAPPING_SETTINGS = { number_of_shards: 1, number_of_replicas: 0, refresh_interval: "-1" };

const TRACES_MAPPING = {
  settings: MAPPING_SETTINGS,
  mappings: {
    dynamic: false as any,
    properties: {
      id: { type: "keyword" }, project_id: { type: "keyword" }, name: { type: "keyword" },
      user_id: { type: "keyword" }, session_id: { type: "keyword" }, release: { type: "keyword" },
      version: { type: "keyword" }, environment: { type: "keyword" },
      public: { type: "boolean" }, bookmarked: { type: "boolean" },
      tags: { type: "keyword" }, metadata: { type: "flattened" }, is_deleted: { type: "integer" },
      timestamp: { type: "date" }, created_at: { type: "date" }, updated_at: { type: "date" }, event_ts: { type: "date" },
      _obs_count: { type: "integer" }, _obs_latency_ms: { type: "long" },
      _obs_usage_details: { type: "object", dynamic: true as any },
      _obs_cost_details: { type: "object", dynamic: true as any },
      _obs_level: { type: "keyword" }, _obs_error_count: { type: "integer" },
      _obs_warning_count: { type: "integer" }, _obs_default_count: { type: "integer" }, _obs_debug_count: { type: "integer" },
      _scores_avg: { type: "nested", properties: { name: { type: "keyword" }, value: { type: "double" } } },
      _score_categories: { type: "keyword" },
    },
  },
};

const OBS_MAPPING = {
  settings: MAPPING_SETTINGS,
  mappings: {
    dynamic: false as any,
    properties: {
      id: { type: "keyword" }, trace_id: { type: "keyword" }, project_id: { type: "keyword" },
      type: { type: "keyword" }, name: { type: "keyword" }, level: { type: "keyword" },
      environment: { type: "keyword" }, provided_model_name: { type: "keyword" },
      total_cost: { type: "double" }, usage_details: { type: "object", dynamic: true as any },
      cost_details: { type: "object", dynamic: true as any },
      metadata: { type: "flattened" }, is_deleted: { type: "integer" },
      start_time: { type: "date" }, end_time: { type: "date" },
      created_at: { type: "date" }, updated_at: { type: "date" }, event_ts: { type: "date" },
    },
  },
};

const SCORES_MAPPING = {
  settings: MAPPING_SETTINGS,
  mappings: {
    dynamic: false as any,
    properties: {
      id: { type: "keyword" }, project_id: { type: "keyword" }, trace_id: { type: "keyword" },
      name: { type: "keyword" }, value: { type: "double" }, source: { type: "keyword" },
      data_type: { type: "keyword" }, environment: { type: "keyword" }, is_deleted: { type: "integer" },
      timestamp: { type: "date" }, created_at: { type: "date" }, updated_at: { type: "date" }, event_ts: { type: "date" },
    },
  },
};

// ---------------------------------------------------------------------------
// Setup / Teardown
// ---------------------------------------------------------------------------
beforeAll(async () => {
  client = new Client({ node: ES_URL });
  await client.cluster.health({ wait_for_status: "yellow", timeout: "30s" });

  for (const idx of Object.values(INDEX)) {
    try { await client.indices.delete({ index: idx }); } catch { /* noop */ }
  }

  await client.indices.create({ index: INDEX.traces, ...TRACES_MAPPING } as any);
  await client.indices.create({ index: INDEX.observations, ...OBS_MAPPING } as any);
  await client.indices.create({ index: INDEX.scores, ...SCORES_MAPPING } as any);

  // -- Bulk write in batches of 5000 --
  const BATCH = 5000;

  // Traces (10K)
  const tWrite = timer();
  for (let b = 0; b < TRACE_COUNT; b += BATCH) {
    const ops: unknown[] = [];
    for (let i = b; i < Math.min(b + BATCH, TRACE_COUNT); i++) {
      ops.push({ index: { _index: INDEX.traces, _id: `${PROJECT_ID}_trace-${i}` } });
      ops.push(generateTrace(i));
    }
    const resp = await client.bulk({ operations: ops as any[], refresh: false });
    if (resp.errors) throw new Error("Trace bulk error");
  }
  const tWriteMs = tWrite();

  // Observations (30K)
  const oWrite = timer();
  for (let b = 0; b < TRACE_COUNT; b += BATCH) {
    const ops: unknown[] = [];
    for (let i = b; i < Math.min(b + BATCH, TRACE_COUNT); i++) {
      for (let j = 0; j < OBS_PER_TRACE; j++) {
        ops.push({ index: { _index: INDEX.observations, _id: `${PROJECT_ID}_obs-${i}-${j}` } });
        ops.push(generateObservation(i, j));
      }
    }
    const resp = await client.bulk({ operations: ops as any[], refresh: false });
    if (resp.errors) throw new Error("Obs bulk error");
  }
  const oWriteMs = oWrite();

  // Scores (20K)
  const sWrite = timer();
  for (let b = 0; b < TRACE_COUNT; b += BATCH) {
    const ops: unknown[] = [];
    for (let i = b; i < Math.min(b + BATCH, TRACE_COUNT); i++) {
      for (let j = 0; j < SCORES_PER_TRACE; j++) {
        ops.push({ index: { _index: INDEX.scores, _id: `${PROJECT_ID}_score-${i}-${j}` } });
        ops.push(generateScore(i, j));
      }
    }
    const resp = await client.bulk({ operations: ops as any[], refresh: false });
    if (resp.errors) throw new Error("Score bulk error");
  }
  const sWriteMs = sWrite();

  // Force refresh for search visibility
  const refreshTimer = timer();
  await client.indices.refresh({ index: Object.values(INDEX).join(",") });
  const refreshMs = refreshTimer();

  console.log("\n=== DATA INGESTION ===");
  console.log(`Traces  : ${TRACE_COUNT.toLocaleString()} docs in ${tWriteMs}ms (${Math.round(TRACE_COUNT / tWriteMs * 1000)} docs/s)`);
  console.log(`Obs     : ${OBS_COUNT.toLocaleString()} docs in ${oWriteMs}ms (${Math.round(OBS_COUNT / oWriteMs * 1000)} docs/s)`);
  console.log(`Scores  : ${SCORE_COUNT.toLocaleString()} docs in ${sWriteMs}ms (${Math.round(SCORE_COUNT / sWriteMs * 1000)} docs/s)`);
  console.log(`Refresh : ${refreshMs}ms`);
  console.log(`Total   : ${(TRACE_COUNT + OBS_COUNT + SCORE_COUNT).toLocaleString()} docs\n`);
}, 120_000);

afterAll(async () => {
  // Print index sizes
  const stats = await client.indices.stats({ index: Object.values(INDEX).join(",") });
  console.log("\n=== INDEX SIZES ===");
  for (const [name, idx] of Object.entries(INDEX)) {
    const s = (stats.indices as any)?.[idx]?.primaries?.store;
    console.log(`${name.padEnd(15)} : ${(s?.size_in_bytes / 1024 / 1024).toFixed(1)} MB`);
  }

  // Container resource usage
  const { execSync } = await import("child_process");
  try {
    const dockerStats = execSync('docker stats langfuse-es --no-stream --format "CPU: {{.CPUPerc}} | MEM: {{.MemUsage}} ({{.MemPerc}})"').toString().trim();
    console.log(`\n=== CONTAINER RESOURCES ===\n${dockerStats}\n`);
  } catch { /* not critical */ }

  for (const idx of Object.values(INDEX)) {
    try { await client.indices.delete({ index: idx }); } catch { /* noop */ }
  }
  await client.close();
});

// ---------------------------------------------------------------------------
// Helper: run query N times and report p50/p95/avg
// ---------------------------------------------------------------------------
async function benchmark(
  label: string,
  fn: () => Promise<unknown>,
  iterations = 20,
): Promise<{ p50: number; p95: number; avg: number; min: number; max: number }> {
  // Warm up
  await fn();
  await fn();

  const times: number[] = [];
  for (let i = 0; i < iterations; i++) {
    const t = timer();
    await fn();
    times.push(t());
  }
  times.sort((a, b) => a - b);
  const p50 = times[Math.floor(times.length * 0.5)];
  const p95 = times[Math.floor(times.length * 0.95)];
  const avg = Math.round(times.reduce((a, b) => a + b, 0) / times.length);
  const min = times[0];
  const max = times[times.length - 1];

  console.log(`  ${label.padEnd(50)} p50=${p50}ms  p95=${p95}ms  avg=${avg}ms  min=${min}ms  max=${max}ms`);
  return { p50, p95, avg, min, max };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------
describe("Performance: Point Queries", () => {
  it("getTraceById — single doc by keyword", async () => {
    const result = await benchmark("getTraceById (term on id)", () =>
      client.search({
        index: INDEX.traces,
        body: {
          query: { bool: { filter: [{ term: { id: "trace-5000" } }, { term: { project_id: PROJECT_ID } }, { term: { is_deleted: 0 } }] } },
          sort: [{ event_ts: "desc" }], size: 1,
        },
      }),
    );
    expect(result.p95).toBeLessThan(50);
  }, 30_000);

  it("getObservationById — single doc by keyword", async () => {
    const result = await benchmark("getObservationById (term on id)", () =>
      client.search({
        index: INDEX.observations,
        body: {
          query: { bool: { filter: [{ term: { id: "obs-5000-0" } }, { term: { project_id: PROJECT_ID } }, { term: { is_deleted: 0 } }] } },
          size: 1,
        },
      }),
    );
    expect(result.p95).toBeLessThan(50);
  }, 30_000);

  it("getScoreById — single doc by keyword", async () => {
    const result = await benchmark("getScoreById (term on id)", () =>
      client.search({
        index: INDEX.scores,
        body: {
          query: { bool: { filter: [{ term: { id: "score-5000-0" } }, { term: { project_id: PROJECT_ID } }, { term: { is_deleted: 0 } }] } },
          size: 1,
        },
      }),
    );
    expect(result.p95).toBeLessThan(50);
  }, 30_000);
});

describe("Performance: Batch Queries", () => {
  it("getTracesByIds — 50 docs by terms", async () => {
    const ids = Array.from({ length: 50 }, (_, i) => `trace-${i * 200}`);
    const result = await benchmark("getTracesByIds (50 ids)", () =>
      client.search({
        index: INDEX.traces,
        body: {
          query: { bool: { filter: [{ terms: { id: ids } }, { term: { project_id: PROJECT_ID } }, { term: { is_deleted: 0 } }] } },
          size: 50,
        },
      }),
    );
    expect(result.p95).toBeLessThan(100);
  }, 30_000);

  it("getObservationsForTrace — ~3 docs per trace", async () => {
    const result = await benchmark("getObservationsForTrace (by trace_id)", () =>
      client.search({
        index: INDEX.observations,
        body: {
          query: { bool: { filter: [{ term: { trace_id: "trace-3000" } }, { term: { project_id: PROJECT_ID } }, { term: { is_deleted: 0 } }] } },
          sort: [{ start_time: "asc" }],
        },
      }),
    );
    expect(result.p95).toBeLessThan(50);
  }, 30_000);

  it("getScoresForTraces — scores for 20 traces", async () => {
    const traceIds = Array.from({ length: 20 }, (_, i) => `trace-${i * 500}`);
    const result = await benchmark("getScoresForTraces (20 trace_ids)", () =>
      client.search({
        index: INDEX.scores,
        body: {
          query: { bool: { filter: [{ terms: { trace_id: traceIds } }, { term: { project_id: PROJECT_ID } }, { term: { is_deleted: 0 } }] } },
          size: 100,
        },
      }),
    );
    expect(result.p95).toBeLessThan(100);
  }, 30_000);
});

describe("Performance: List/Table Queries (with filter + sort + pagination)", () => {
  it("tracesTable — page 1, 50 rows, sorted by timestamp desc", async () => {
    const result = await benchmark("tracesTable (page1, 50 rows, ts desc)", () =>
      client.search({
        index: INDEX.traces,
        body: {
          query: { bool: { filter: [{ term: { project_id: PROJECT_ID } }, { term: { is_deleted: 0 } }] } },
          sort: [{ timestamp: "desc" }],
          size: 50, from: 0,
        },
      }),
    );
    expect(result.p95).toBeLessThan(100);
  }, 30_000);

  it("tracesTable — with environment + name filter", async () => {
    const result = await benchmark("tracesTable (env=production, name=chat*)", () =>
      client.search({
        index: INDEX.traces,
        body: {
          query: {
            bool: {
              filter: [
                { term: { project_id: PROJECT_ID } }, { term: { is_deleted: 0 } },
                { term: { environment: "production" } },
                { wildcard: { name: "chat*" } },
              ],
            },
          },
          sort: [{ timestamp: "desc" }], size: 50, from: 0,
        },
      }),
    );
    expect(result.p95).toBeLessThan(100);
  }, 30_000);

  it("tracesTable — deep pagination (page 100)", async () => {
    const result = await benchmark("tracesTable (page 100, from=4950)", () =>
      client.search({
        index: INDEX.traces,
        body: {
          query: { bool: { filter: [{ term: { project_id: PROJECT_ID } }, { term: { is_deleted: 0 } }] } },
          sort: [{ timestamp: "desc" }],
          size: 50, from: 4950,
        },
      }),
    );
    expect(result.p95).toBeLessThan(200);
  }, 30_000);

  it("tracesTableCount — total count with filter", async () => {
    const result = await benchmark("tracesTableCount (count API)", () =>
      client.count({
        index: INDEX.traces,
        body: {
          query: { bool: { filter: [{ term: { project_id: PROJECT_ID } }, { term: { is_deleted: 0 } }] } },
        },
      }),
    );
    expect(result.p95).toBeLessThan(50);
  }, 30_000);
});

describe("Performance: Aggregations", () => {
  it("groupByName — terms agg on name", async () => {
    const result = await benchmark("groupByName (terms agg)", () =>
      client.search({
        index: INDEX.traces,
        body: {
          size: 0,
          query: { bool: { filter: [{ term: { project_id: PROJECT_ID } }, { term: { is_deleted: 0 } }] } },
          aggs: { names: { terms: { field: "name", size: 100 } } },
        },
      }),
    );
    expect(result.p95).toBeLessThan(100);
  }, 30_000);

  it("groupByTags — terms agg on tags (multi-value)", async () => {
    const result = await benchmark("groupByTags (terms agg, multi-value)", () =>
      client.search({
        index: INDEX.traces,
        body: {
          size: 0,
          query: { bool: { filter: [{ term: { project_id: PROJECT_ID } }, { term: { is_deleted: 0 } }] } },
          aggs: { tags: { terms: { field: "tags", size: 100 } } },
        },
      }),
    );
    expect(result.p95).toBeLessThan(100);
  }, 30_000);

  it("costByTraces — terms agg on trace_id + sum total_cost (1000 traces)", async () => {
    const traceIds = Array.from({ length: 1000 }, (_, i) => `trace-${i}`);
    const result = await benchmark("costByTraces (1000 traces, sum cost)", () =>
      client.search({
        index: INDEX.observations,
        body: {
          size: 0,
          query: { bool: { filter: [{ terms: { trace_id: traceIds } }, { term: { project_id: PROJECT_ID } }, { term: { is_deleted: 0 } }] } },
          aggs: { by_trace: { terms: { field: "trace_id", size: 1000 }, aggs: { cost: { sum: { field: "total_cost" } } } } },
        },
      }),
    );
    expect(result.p95).toBeLessThan(500);
  }, 30_000);

  it("sessionsComposite — composite agg by session_id", async () => {
    const result = await benchmark("sessionsComposite (composite session_id)", () =>
      client.search({
        index: INDEX.traces,
        body: {
          size: 0,
          query: { bool: { filter: [{ term: { project_id: PROJECT_ID } }, { term: { is_deleted: 0 } }] } },
          aggs: {
            sessions: {
              composite: {
                size: 50,
                sources: [{ session_id: { terms: { field: "session_id" } } }],
              },
              aggs: {
                trace_count: { value_count: { field: "id" } },
                total_cost: { sum: { field: "_obs_cost_details.total" } },
              },
            },
          },
        },
      }),
    );
    expect(result.p95).toBeLessThan(200);
  }, 30_000);

  it("dashboard date_histogram — hourly cost over 30 days", async () => {
    const result = await benchmark("dashboard date_histogram (hourly, 30d)", () =>
      client.search({
        index: INDEX.observations,
        body: {
          size: 0,
          query: { bool: { filter: [{ term: { project_id: PROJECT_ID } }, { term: { is_deleted: 0 } }] } },
          aggs: {
            by_time: {
              date_histogram: { field: "start_time", fixed_interval: "1h", min_doc_count: 0 },
              aggs: {
                cost: { sum: { field: "total_cost" } },
                usage: { sum: { field: "usage_details.total" } },
              },
            },
          },
        },
      }),
    );
    expect(result.p95).toBeLessThan(300);
  }, 30_000);

  it("scoreAggregate — composite name+source+data_type", async () => {
    const result = await benchmark("scoreAggregate (composite 3-dim)", () =>
      client.search({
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
              aggs: { avg_value: { avg: { field: "value" } } },
            },
          },
        },
      }),
    );
    expect(result.p95).toBeLessThan(100);
  }, 30_000);
});

describe("Performance: Metadata / Flattened Field Queries", () => {
  it("metadata filter — flattened field term query", async () => {
    const result = await benchmark("metadata filter (flattened term)", () =>
      client.search({
        index: INDEX.traces,
        body: {
          query: {
            bool: {
              filter: [
                { term: { project_id: PROJECT_ID } }, { term: { is_deleted: 0 } },
                { term: { "metadata.model": "gpt-4" } },
              ],
            },
          },
          size: 50,
        },
      }),
    );
    expect(result.p95).toBeLessThan(100);
  }, 30_000);
});

describe("Performance: Cardinality / Count Distinct", () => {
  it("cardinality on session_id — unique sessions count", async () => {
    const result = await benchmark("cardinality(session_id)", () =>
      client.search({
        index: INDEX.traces,
        body: {
          size: 0,
          query: { bool: { filter: [{ term: { project_id: PROJECT_ID } }, { term: { is_deleted: 0 } }] } },
          aggs: { unique_sessions: { cardinality: { field: "session_id", precision_threshold: 40000 } } },
        },
      }),
    );
    expect(result.p95).toBeLessThan(100);
  }, 30_000);

  it("cardinality on user_id — unique users count", async () => {
    const result = await benchmark("cardinality(user_id)", () =>
      client.search({
        index: INDEX.traces,
        body: {
          size: 0,
          query: { bool: { filter: [{ term: { project_id: PROJECT_ID } }, { term: { is_deleted: 0 } }] } },
          aggs: { unique_users: { cardinality: { field: "user_id", precision_threshold: 40000 } } },
        },
      }),
    );
    expect(result.p95).toBeLessThan(100);
  }, 30_000);
});
