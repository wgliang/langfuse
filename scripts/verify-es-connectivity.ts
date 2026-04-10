#!/usr/bin/env npx tsx
/**
 * Langfuse Web → Elasticsearch 连通性验证脚本
 *
 * 用法:
 *   # 1. 确保 ES 正在运行
 *   # 2. 设置环境变量
 *   export ELASTICSEARCH_URL=http://localhost:9200
 *   export LANGFUSE_READ_DATA_SOURCE=elasticsearch
 *   export ELASTICSEARCH_INDEX_PREFIX=langfuse_
 *
 *   # 3. 运行验证
 *   npx tsx scripts/verify-es-connectivity.ts
 *
 * 验证项目:
 *   ✓ ES 集群连通性（ping + cluster health）
 *   ✓ Index 存在性检查
 *   ✓ 数据源切换标志读取
 *   ✓ 基础查询能力（search / count / aggregate）
 *   ✓ 各 Index 文档统计
 */

import { Client } from "@elastic/elasticsearch";

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------
const ES_URL = process.env.ELASTICSEARCH_URL ?? "http://localhost:9200";
const ES_USERNAME = process.env.ELASTICSEARCH_USERNAME;
const ES_PASSWORD = process.env.ELASTICSEARCH_PASSWORD;
const INDEX_PREFIX = process.env.ELASTICSEARCH_INDEX_PREFIX ?? "langfuse_";
const DATA_SOURCE = process.env.LANGFUSE_READ_DATA_SOURCE ?? "clickhouse";

const INDICES = ["traces", "observations", "scores"];

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
function ok(msg: string) { console.log(`  ✅  ${msg}`); }
function fail(msg: string, detail?: string) {
  console.log(`  ❌  ${msg}`);
  if (detail) console.log(`      → ${detail}`);
}
function info(msg: string) { console.log(`  ℹ️  ${msg}`); }

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------
async function main() {
  console.log("\n╔══════════════════════════════════════════════════════════╗");
  console.log("║  Langfuse Web → Elasticsearch 连通性验证                ║");
  console.log("╚══════════════════════════════════════════════════════════╝\n");

  console.log("📋 配置:");
  console.log(`   ELASTICSEARCH_URL          = ${ES_URL}`);
  console.log(`   ELASTICSEARCH_USERNAME     = ${ES_USERNAME ?? "(未设置)"}`);
  console.log(`   ELASTICSEARCH_INDEX_PREFIX = ${INDEX_PREFIX}`);
  console.log(`   LANGFUSE_READ_DATA_SOURCE  = ${DATA_SOURCE}`);
  console.log("");

  // --- 1. Feature Flag ---
  console.log("── 1. 数据源切换标志 ──");
  if (DATA_SOURCE === "elasticsearch") {
    ok("LANGFUSE_READ_DATA_SOURCE=elasticsearch（ES 读取路径已启用）");
  } else {
    fail(`LANGFUSE_READ_DATA_SOURCE=${DATA_SOURCE}（当前未切换到 ES）`);
    info("设置 LANGFUSE_READ_DATA_SOURCE=elasticsearch 后 Web Server 才会走 ES 路径");
  }
  console.log("");

  // --- 2. ES Client ---
  console.log("── 2. ES 集群连通性 ──");
  const clientOpts: Record<string, unknown> = { node: ES_URL };
  if (ES_USERNAME && ES_PASSWORD) {
    clientOpts.auth = { username: ES_USERNAME, password: ES_PASSWORD };
  }
  const client = new Client(clientOpts as any);

  try {
    const ping = await client.ping();
    if (ping) {
      ok("ES ping 成功");
    } else {
      fail("ES ping 返回 false");
      await client.close();
      process.exit(1);
    }
  } catch (e: any) {
    fail("ES ping 失败", e.message);
    console.log("\n   可能原因:");
    console.log("   - ES 未启动: docker run -d --name langfuse-es -p 9200:9200 -e discovery.type=single-node -e xpack.security.enabled=false elasticsearch:8.17.0");
    console.log("   - URL 错误: 确认 ELASTICSEARCH_URL 指向正确地址");
    console.log("   - 认证失败: 检查 ELASTICSEARCH_USERNAME / ELASTICSEARCH_PASSWORD\n");
    await client.close();
    process.exit(1);
  }

  try {
    const health = await client.cluster.health();
    if (health.status === "green" || health.status === "yellow") {
      ok(`集群健康: ${health.status}（节点: ${health.number_of_nodes}，分片: ${health.active_shards}）`);
    } else {
      fail(`集群健康: ${health.status}`, "集群状态为 red，存在未分配分片");
    }
  } catch (e: any) {
    fail("集群健康检查失败", e.message);
  }

  // Version
  try {
    const info_resp = await client.info();
    ok(`ES 版本: ${(info_resp as any).version.number}`);
  } catch { /* noop */ }
  console.log("");

  // --- 3. Index 存在性 ---
  console.log("── 3. Index 存在性 ──");
  const indexStatus: Record<string, boolean> = {};
  for (const name of INDICES) {
    const fullName = `${INDEX_PREFIX}${name}`;
    try {
      const exists = await client.indices.exists({ index: fullName });
      indexStatus[name] = exists as boolean;
      if (exists) {
        ok(`${fullName} 存在`);
      } else {
        fail(`${fullName} 不存在`, "需要创建 Index 并设置 Mapping（参考 ARCHITECTURE.md）");
      }
    } catch (e: any) {
      indexStatus[name] = false;
      fail(`检查 ${fullName} 失败`, e.message);
    }
  }
  console.log("");

  // --- 4. 文档统计 ---
  console.log("── 4. 文档统计 ──");
  let hasData = false;
  for (const name of INDICES) {
    const fullName = `${INDEX_PREFIX}${name}`;
    if (!indexStatus[name]) {
      info(`${fullName} — 跳过（Index 不存在）`);
      continue;
    }
    try {
      const countResp = await client.count({
        index: fullName,
        body: { query: { bool: { filter: [{ term: { is_deleted: 0 } }] } } },
      });
      const total = countResp.count;
      if (total > 0) {
        ok(`${fullName} : ${total.toLocaleString()} 条有效文档`);
        hasData = true;
      } else {
        info(`${fullName} : 0 条文档（Index 为空，需写入数据）`);
      }
    } catch (e: any) {
      fail(`统计 ${fullName} 失败`, e.message);
    }
  }
  if (!hasData && Object.values(indexStatus).some(Boolean)) {
    info("所有 Index 为空。需要外部程序写入数据后 Langfuse Web 才能展示内容。");
  }
  console.log("");

  // --- 5. 查询能力验证 ---
  console.log("── 5. 查询能力验证 ──");
  const tracesIndex = `${INDEX_PREFIX}traces`;
  if (indexStatus.traces) {
    // search
    try {
      const t0 = performance.now();
      const resp = await client.search({
        index: tracesIndex,
        body: { query: { match_all: {} }, size: 1 },
      });
      const ms = Math.round(performance.now() - t0);
      ok(`search 查询成功（${ms}ms, took=${resp.took}ms）`);
    } catch (e: any) {
      fail("search 查询失败", e.message);
    }

    // count
    try {
      const t0 = performance.now();
      const resp = await client.count({ index: tracesIndex });
      const ms = Math.round(performance.now() - t0);
      ok(`count 查询成功（${ms}ms, count=${resp.count}）`);
    } catch (e: any) {
      fail("count 查询失败", e.message);
    }

    // aggregation
    try {
      const t0 = performance.now();
      const resp = await client.search({
        index: tracesIndex,
        body: {
          size: 0,
          aggs: { env_check: { terms: { field: "environment", size: 10 } } },
        },
      });
      const ms = Math.round(performance.now() - t0);
      const buckets = (resp.aggregations as any)?.env_check?.buckets ?? [];
      ok(`aggregation 查询成功（${ms}ms, ${buckets.length} 个环境）`);
    } catch (e: any) {
      fail("aggregation 查询失败", e.message);
    }
  } else {
    info("跳过查询验证（traces Index 不存在）");
  }
  console.log("");

  // --- 6. Mapping 验证 ---
  console.log("── 6. Mapping 字段验证 ──");
  if (indexStatus.traces) {
    try {
      const mapping = await client.indices.getMapping({ index: tracesIndex });
      const props = Object.values(mapping as any)[0]?.mappings?.properties ?? {};
      const requiredFields = ["id", "project_id", "name", "timestamp", "is_deleted", "environment", "tags", "metadata"];
      const denormFields = ["_obs_count", "_obs_latency_ms", "_obs_usage_details", "_obs_cost_details", "_scores_avg"];

      let allPresent = true;
      for (const f of requiredFields) {
        if (!props[f]) { fail(`缺少必需字段: ${f}`); allPresent = false; }
      }
      if (allPresent) ok(`基础字段完整（${requiredFields.join(", ")}）`);

      let denormPresent = true;
      for (const f of denormFields) {
        if (!props[f]) { fail(`缺少反范式化字段: ${f}`, "traces 列表页需要此字段展示 observation 指标"); denormPresent = false; }
      }
      if (denormPresent) ok(`反范式化字段完整（${denormFields.join(", ")}）`);
    } catch (e: any) {
      fail("获取 Mapping 失败", e.message);
    }
  }
  console.log("");

  // --- Summary ---
  console.log("══════════════════════════════════════════════════════════");
  const allGood = DATA_SOURCE === "elasticsearch" &&
    Object.values(indexStatus).every(Boolean) && hasData;
  if (allGood) {
    console.log("🎉 全部验证通过！Langfuse Web Server 可以正常访问 ES。");
  } else {
    console.log("📝 待完成项:");
    if (DATA_SOURCE !== "elasticsearch") {
      console.log("   • 设置 LANGFUSE_READ_DATA_SOURCE=elasticsearch");
    }
    if (!Object.values(indexStatus).every(Boolean)) {
      console.log("   • 创建缺失的 Index（参考 ARCHITECTURE.md 中的 Mapping 定义）");
    }
    if (!hasData) {
      console.log("   • 向 ES 写入数据（通过外部同步程序）");
    }
  }
  console.log("══════════════════════════════════════════════════════════\n");

  await client.close();
  process.exit(allGood ? 0 : 1);
}

main().catch((e) => {
  console.error("验证脚本异常:", e);
  process.exit(1);
});
