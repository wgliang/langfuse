# Langfuse ClickHouse → Elasticsearch 迁移架构设计

## 目录

1. [整体架构设计](#1-整体架构设计)
2. [ES Index Mapping 设计](#2-es-index-mapping-设计)
3. [JOIN 问题解决方案](#3-join-问题解决方案)
4. [模块分工接口定义](#4-模块分工接口定义)
5. [迁移范围清单](#5-迁移范围清单)

---

## 1. 整体架构设计

### 1.1 分层架构图

```
┌─────────────────────────────────────────────────────────────────────┐
│                         Web API Layer                               │
│  web/src/features/public-api/server/{traces,observations,scores}.ts │
│  web/src/features/query/server/{queryExecutor,queryBuilder}.ts      │
└───────────────────────────┬─────────────────────────────────────────┘
                            │
┌───────────────────────────▼─────────────────────────────────────────┐
│                       Service Layer                                  │
│  packages/shared/src/server/services/                                │
│    traces-ui-table-service.ts                                        │
│    sessions-ui-table-service.ts                                      │
│  (业务编排：组装 filter、orderBy、分页，调用 Repository)              │
└───────────────────────────┬─────────────────────────────────────────┘
                            │
                            │  feature flag: LANGFUSE_READ_DATA_SOURCE
                            │  ┌──────────────┐  ┌──────────────────┐
                            ├──► clickhouse    │  │  elasticsearch   │
                            │  └──────┬───────┘  └───────┬──────────┘
                            │         │                   │
┌─────────────────────────────────────▼───────────────────▼──────────┐
│                   Repository Layer (读取)                           │
│  packages/shared/src/server/repositories/                           │
│    traces.ts / observations.ts / scores.ts / dashboards.ts          │
│  每个函数内部通过 readDataSource() 判断走 CH 还是 ES 路径            │
└───────────┬───────────────────────────────────┬────────────────────┘
            │                                   │
  ┌─────────▼──────────┐           ┌────────────▼────────────────┐
  │ ClickHouse Path    │           │ Elasticsearch Path (NEW)     │
  │ (保持现状不改)      │           │                              │
  │                    │           │  ┌──────────────────────┐    │
  │ queryClickhouse()  │           │  │  ES Repository Base  │    │
  │ queryClickhouseS() │           │  │  queryES<T>()        │    │
  │ commandClickhouse()│           │  │  queryESStream<T>()  │    │
  │                    │           │  │  countES<T>()        │    │
  └────────┬───────────┘           │  └──────────┬───────────┘    │
           │                       │             │                │
  ┌────────▼───────────┐           │  ┌──────────▼───────────┐    │
  │ ClickHouse Filter  │           │  │  ES Filter Builder   │    │
  │ (SQL 片段生成)      │           │  │  (Query DSL 生成)     │    │
  └────────┬───────────┘           │  └──────────┬───────────┘    │
           │                       │             │                │
  ┌────────▼───────────┐           │  ┌──────────▼───────────┐    │
  │ @clickhouse/client │           │  │ @elastic/elasticsearch│    │
  │ (CH SDK)           │           │  │ (ES SDK)             │    │
  └────────────────────┘           │  └──────────────────────┘    │
                                   └──────────────────────────────┘
```

### 1.2 Feature Flag 切换机制

```typescript
// packages/shared/src/env.ts 中新增
LANGFUSE_READ_DATA_SOURCE: z.enum(["clickhouse", "elasticsearch"]).default("clickhouse")

// packages/shared/src/server/repositories/data-source.ts (新文件)
import { env } from "../../env";

export type ReadDataSource = "clickhouse" | "elasticsearch";

export function getReadDataSource(): ReadDataSource {
  return env.LANGFUSE_READ_DATA_SOURCE;
}

export function useElasticsearch(): boolean {
  return getReadDataSource() === "elasticsearch";
}
```

**切换策略**：

- 环境变量 `LANGFUSE_READ_DATA_SOURCE` 控制全局读取路径
- 默认值 `"clickhouse"`，保持向后兼容
- Repository 层各函数内部做分支判断，Service 层和 Web 层无需感知
- 切换粒度：全局级别（不支持按表或按项目单独切换，降低复杂度）

### 1.3 ES Index 命名规范

| ClickHouse 表 | ES Index 名 | 说明 |
|---|---|---|
| `traces` | `langfuse_traces` | 核心追踪表（含反范式化聚合字段） |
| `observations` | `langfuse_observations` | 观察详情表 |
| `scores` | `langfuse_scores` | 评分表 |

**命名规则**：
- 前缀 `langfuse_` 避免与其他系统冲突
- 全小写，下划线分隔
- 多租户通过 `project_id` 字段做数据隔离（非 index-per-tenant）

**别名策略**：
```
langfuse_traces       -> langfuse_traces_v1    (写入)
langfuse_traces_read  -> langfuse_traces_v1    (读取)
```
通过别名实现零停机 reindex 切换。

---

## 2. ES Index Mapping 设计

### 2.1 Traces Index Mapping

```json
{
  "mappings": {
    "dynamic": "strict",
    "properties": {
      "id":           { "type": "keyword" },
      "project_id":   { "type": "keyword" },
      "name":         { "type": "keyword", "null_value": "__NULL__" },
      "user_id":      { "type": "keyword", "null_value": "__NULL__" },
      "session_id":   { "type": "keyword", "null_value": "__NULL__" },
      "release":      { "type": "keyword" },
      "version":      { "type": "keyword" },
      "environment":  { "type": "keyword" },
      "public":       { "type": "boolean" },
      "bookmarked":   { "type": "boolean" },
      "tags":         { "type": "keyword" },
      "input":        { "type": "text", "index": false, "doc_values": false },
      "output":       { "type": "text", "index": false, "doc_values": false },
      "metadata":     { "type": "flattened" },
      "is_deleted":   { "type": "integer" },

      "timestamp":    { "type": "date", "format": "epoch_millis||strict_date_optional_time" },
      "created_at":   { "type": "date", "format": "epoch_millis||strict_date_optional_time" },
      "updated_at":   { "type": "date", "format": "epoch_millis||strict_date_optional_time" },
      "event_ts":     { "type": "date", "format": "epoch_millis||strict_date_optional_time" },

      "_obs_count":            { "type": "integer" },
      "_obs_latency_ms":       { "type": "long" },
      "_obs_usage_details":    { "type": "object", "dynamic": true },
      "_obs_cost_details":     { "type": "object", "dynamic": true },
      "_obs_level":            { "type": "keyword" },
      "_obs_error_count":      { "type": "integer" },
      "_obs_warning_count":    { "type": "integer" },
      "_obs_default_count":    { "type": "integer" },
      "_obs_debug_count":      { "type": "integer" },

      "_scores_avg":           { "type": "nested",
        "properties": {
          "name":  { "type": "keyword" },
          "value": { "type": "double" }
        }
      },
      "_score_categories":     { "type": "keyword" }
    }
  },
  "settings": {
    "number_of_shards": 5,
    "number_of_replicas": 1,
    "index.mapping.total_fields.limit": 2000,
    "refresh_interval": "5s"
  }
}
```

**关键映射说明**：

| ClickHouse 类型 | ES 类型 | 说明 |
|---|---|---|
| `Map(String, String)` (metadata) | `flattened` | 支持任意 key 的等值和前缀查询 |
| `Map(String, UInt64)` (usage_details) | `object` (dynamic) | 允许数值聚合 |
| `Map(String, Decimal64)` (cost_details) | `object` (dynamic) | 允许数值聚合 |
| `Array(String)` (tags) | `keyword` (多值) | ES keyword 天然支持数组 |
| `DateTime64(3)` | `date` (epoch_millis) | 毫秒精度 |
| `Bool` | `boolean` | 直接映射 |

**_id 策略**（替代 ReplacingMergeTree FINAL 去重）：

```
_id = {project_id}_{id}
```

外部写入时使用 `index` API（等同 upsert），同一 `_id` 的文档自动覆盖旧版本。这替代了 ClickHouse 的 `ReplacingMergeTree FINAL` 去重语义。

### 2.2 Observations Index Mapping

```json
{
  "mappings": {
    "dynamic": "strict",
    "properties": {
      "id":                      { "type": "keyword" },
      "trace_id":                { "type": "keyword" },
      "project_id":              { "type": "keyword" },
      "type":                    { "type": "keyword" },
      "parent_observation_id":   { "type": "keyword" },
      "environment":             { "type": "keyword" },
      "name":                    { "type": "keyword", "null_value": "__NULL__" },
      "level":                   { "type": "keyword" },
      "status_message":          { "type": "text", "index": false },
      "version":                 { "type": "keyword" },
      "input":                   { "type": "text", "index": false, "doc_values": false },
      "output":                  { "type": "text", "index": false, "doc_values": false },
      "provided_model_name":     { "type": "keyword" },
      "internal_model_id":       { "type": "keyword" },
      "model_parameters":        { "type": "text", "index": false },
      "total_cost":              { "type": "double" },
      "usage_pricing_tier_id":   { "type": "keyword" },
      "usage_pricing_tier_name": { "type": "keyword" },
      "prompt_id":               { "type": "keyword" },
      "prompt_name":             { "type": "keyword" },
      "prompt_version":          { "type": "integer" },
      "metadata":                { "type": "flattened" },
      "is_deleted":              { "type": "integer" },

      "provided_usage_details":  { "type": "object", "dynamic": true },
      "provided_cost_details":   { "type": "object", "dynamic": true },
      "usage_details":           { "type": "object", "dynamic": true },
      "cost_details":            { "type": "object", "dynamic": true },

      "tool_definitions":        { "type": "flattened" },
      "tool_calls":              { "type": "keyword" },
      "tool_call_names":         { "type": "keyword" },

      "start_time":              { "type": "date", "format": "epoch_millis||strict_date_optional_time" },
      "end_time":                { "type": "date", "format": "epoch_millis||strict_date_optional_time" },
      "completion_start_time":   { "type": "date", "format": "epoch_millis||strict_date_optional_time" },
      "created_at":              { "type": "date", "format": "epoch_millis||strict_date_optional_time" },
      "updated_at":              { "type": "date", "format": "epoch_millis||strict_date_optional_time" },
      "event_ts":                { "type": "date", "format": "epoch_millis||strict_date_optional_time" }
    }
  },
  "settings": {
    "number_of_shards": 5,
    "number_of_replicas": 1,
    "index.mapping.total_fields.limit": 2000,
    "refresh_interval": "5s"
  }
}
```

**_id 策略**：`_id = {project_id}_{id}`

### 2.3 Scores Index Mapping

```json
{
  "mappings": {
    "dynamic": "strict",
    "properties": {
      "id":                  { "type": "keyword" },
      "project_id":          { "type": "keyword" },
      "trace_id":            { "type": "keyword" },
      "session_id":          { "type": "keyword" },
      "observation_id":      { "type": "keyword" },
      "dataset_run_id":      { "type": "keyword" },
      "environment":         { "type": "keyword" },
      "name":                { "type": "keyword" },
      "value":               { "type": "double" },
      "source":              { "type": "keyword" },
      "comment":             { "type": "text", "index": false },
      "metadata":            { "type": "flattened" },
      "author_user_id":      { "type": "keyword" },
      "config_id":           { "type": "keyword" },
      "data_type":           { "type": "keyword" },
      "string_value":        { "type": "keyword" },
      "long_string_value":   { "type": "text", "index": false },
      "queue_id":            { "type": "keyword" },
      "execution_trace_id":  { "type": "keyword" },
      "is_deleted":          { "type": "integer" },

      "timestamp":           { "type": "date", "format": "epoch_millis||strict_date_optional_time" },
      "created_at":          { "type": "date", "format": "epoch_millis||strict_date_optional_time" },
      "updated_at":          { "type": "date", "format": "epoch_millis||strict_date_optional_time" },
      "event_ts":            { "type": "date", "format": "epoch_millis||strict_date_optional_time" }
    }
  },
  "settings": {
    "number_of_shards": 3,
    "number_of_replicas": 1,
    "refresh_interval": "5s"
  }
}
```

**_id 策略**：`_id = {project_id}_{id}`

### 2.4 ClickHouse 特有语义到 ES 的映射

| ClickHouse 语义 | ES 等价方案 |
|---|---|
| `ReplacingMergeTree FINAL` | `_id = {project_id}_{id}` upsert（最新写入覆盖） |
| `is_deleted = 1` 软删除 | 查询时加 `must_not: { term: { is_deleted: 1 } }` |
| `LIMIT 1 BY id, project_id` | `collapse: { field: "id" }` + `sort: [{ event_ts: "desc" }]`；或由 upsert 保证唯一性后不需要 |
| `ORDER BY event_ts DESC LIMIT 1 BY id` | `collapse` + `sort`（用于未完全去重的场景） |
| `arrayJoin(tags)` | ES keyword 多值字段天然支持 `terms` 聚合 |
| `sumMap(usage_details)` | 预聚合写入 traces 的 `_obs_usage_details` |
| `hasAny / hasAll` | `terms` / `bool` + `minimum_should_match` |

---

## 3. JOIN 问题解决方案

### 3.1 问题分析

Langfuse 查询大量依赖多表 JOIN：

1. **Traces 列表页**：`traces JOIN observations_stats JOIN scores_avg` — 展示每条 trace 的 latency、cost、scores 等聚合指标
2. **Observations 列表页**：`observations LEFT JOIN traces` — 展示每条 observation 所属 trace 的 name、tags
3. **Scores 列表页**：`scores LEFT JOIN traces` — 展示每条 score 所属 trace 的 name、user_id
4. **Sessions 列表页**：`traces(grouped by session) JOIN observations_agg JOIN scores_agg` — 按 session 聚合

ES 不支持 JOIN（除 nested/parent-child 外），需要通过反范式化解决。

### 3.2 反范式化方案

#### 方案：Traces 文档嵌入预聚合指标

**写入时预计算**（由外部写入程序负责）：在写入 `langfuse_traces` 时，同时计算并嵌入以下聚合字段：

```typescript
// traces 文档中的反范式化字段（以 _obs_ 和 _scores_ 前缀区分）
interface TraceDenormalizedFields {
  // 从 observations 聚合
  _obs_count: number;                         // COUNT(*) 观察数
  _obs_latency_ms: number;                    // date_diff(min_start, max_end) 毫秒
  _obs_usage_details: Record<string, number>; // sumMap(usage_details)
  _obs_cost_details: Record<string, number>;  // sumMap(cost_details)
  _obs_level: "ERROR" | "WARNING" | "DEFAULT" | "DEBUG"; // 聚合级别
  _obs_error_count: number;
  _obs_warning_count: number;
  _obs_default_count: number;
  _obs_debug_count: number;

  // 从 scores 聚合
  _scores_avg: Array<{ name: string; value: number }>;  // 数值型 scores 的均值
  _score_categories: string[];  // 分类型 scores，格式 "name:value"
}
```

**更新策略**：
- 当 observation 或 score 写入/更新时，外部写入程序需要重新计算对应 trace 的聚合字段，然后 partial update 该 trace 文档
- 使用 ES `_update` API 的 `doc` 模式进行部分更新

#### Observations 列表页的解决方案

Observations 列表需要 trace 的 `name`、`tags`、`user_id`。方案：
1. **主查询**：直接查 `langfuse_observations` index
2. **补充查询**：获取唯一 `trace_id` 列表后，批量查 `langfuse_traces` 获取 trace 元数据
3. **内存 JOIN**：在应用层做 map-join（与当前 `getObservationsTableWithModelData` 中的 `getTracesByIds` 模式一致）

这保持了现有代码模式不变（当前已经在 observations.ts 中做了类似的应用层 JOIN）。

#### Scores 列表页的解决方案

同 Observations，使用应用层批量查询 + 内存 JOIN。

#### Sessions 列表页的解决方案

Sessions 需要 traces grouped by session_id，然后 JOIN observations_agg。方案：
1. 查 `langfuse_traces` index，使用 `composite` 聚合按 `session_id` 分组
2. 利用 traces 中已嵌入的 `_obs_*` 和 `_scores_*` 字段，直接在聚合中计算 session 级别指标
3. 无需额外 JOIN observations 或 scores index

### 3.3 外部写入程序需预计算的聚合字段清单

| 目标 Index | 字段名 | 计算逻辑 | 触发时机 |
|---|---|---|---|
| `langfuse_traces` | `_obs_count` | `COUNT(observations WHERE trace_id = ?)` | observation 写入/更新 |
| `langfuse_traces` | `_obs_latency_ms` | `max(end_time) - min(start_time)` 毫秒 | observation 写入/更新 |
| `langfuse_traces` | `_obs_usage_details` | `sumMap(usage_details)` | observation 写入/更新 |
| `langfuse_traces` | `_obs_cost_details` | `sumMap(cost_details)` | observation 写入/更新 |
| `langfuse_traces` | `_obs_level` | 取最高级别 ERROR > WARNING > DEFAULT > DEBUG | observation 写入/更新 |
| `langfuse_traces` | `_obs_error_count` | `countIf(level = 'ERROR')` | observation 写入/更新 |
| `langfuse_traces` | `_obs_warning_count` | `countIf(level = 'WARNING')` | observation 写入/更新 |
| `langfuse_traces` | `_obs_default_count` | `countIf(level = 'DEFAULT')` | observation 写入/更新 |
| `langfuse_traces` | `_obs_debug_count` | `countIf(level = 'DEBUG')` | observation 写入/更新 |
| `langfuse_traces` | `_scores_avg` | `[{name, avg(value)}]` per score name, NUMERIC/BOOLEAN only | score 写入/更新 |
| `langfuse_traces` | `_score_categories` | `["name:string_value", ...]` CATEGORICAL only | score 写入/更新 |

---

## 4. 模块分工接口定义

### 4.1 ES Client 抽象层

文件：`packages/shared/src/server/elasticsearch/client.ts`

```typescript
import { Client } from "@elastic/elasticsearch";

export type ElasticsearchClientType = Client;

export class ElasticsearchClientManager {
  private static instance: ElasticsearchClientManager;
  private client: ElasticsearchClientType | null = null;

  private constructor() {}

  public static getInstance(): ElasticsearchClientManager;
  public getClient(): ElasticsearchClientType;
  public async closeConnection(): Promise<void>;
}

export const elasticsearchClient = (): ElasticsearchClientType;
```

文件：`packages/shared/src/server/elasticsearch/query.ts`

对标 `queryClickhouse` / `queryClickhouseStream` / `commandClickhouse`：

```typescript
export interface ESQueryOpts {
  index: string;
  body: Record<string, unknown>;   // ES Query DSL body
  tags?: Record<string, string>;    // 用于 tracing/logging
  requestTimeout?: number;
}

/**
 * 执行 ES 查询并返回结果数组（对标 queryClickhouse<T>）
 */
export async function queryES<T>(opts: ESQueryOpts): Promise<T[]>;

/**
 * 执行 ES 查询并以 async generator 返回结果（对标 queryClickhouseStream<T>）
 * 内部使用 ES scroll API 或 search_after
 */
export async function* queryESStream<T>(opts: ESQueryOpts): AsyncGenerator<T>;

/**
 * 执行 ES count 查询（对标 count 场景）
 */
export async function countES(opts: ESQueryOpts): Promise<number>;

/**
 * 执行 ES 聚合查询
 */
export async function aggregateES<T>(opts: ESQueryOpts): Promise<T>;
```

### 4.2 ES Index 名常量

文件：`packages/shared/src/server/elasticsearch/indices.ts`

```typescript
export const ESIndexNames = {
  traces: "langfuse_traces",
  observations: "langfuse_observations",
  scores: "langfuse_scores",
} as const;

export type ESIndexName = (typeof ESIndexNames)[keyof typeof ESIndexNames];
```

### 4.3 ES Filter Builder

文件：`packages/shared/src/server/elasticsearch/filter-builder.ts`

**输出格式**：ES Query DSL（JSON 对象），不再输出 SQL 字符串。

```typescript
/**
 * ES 查询 DSL 片段
 */
export interface ESFilterClause {
  query: Record<string, unknown>;  // 可直接放入 bool.filter/must/must_not
}

/**
 * Filter 接口（对标 ClickHouse Filter 接口）
 */
export interface ESFilter {
  apply(): ESFilterClause;
  field: string;
  operator: string;
}
```

**需要实现的 Filter 类型**（对标 `clickhouse-filter.ts` 中的每个类）：

| 类名 | ClickHouse 输出 | ES Query DSL 输出 |
|---|---|---|
| `ESStringFilter` | `field = {val}`, `position(field, val) > 0` | `term`, `wildcard`, `match_phrase_prefix` |
| `ESNumberFilter` | `field >= {val}` | `range` |
| `ESDateTimeFilter` | `field >= {val: DateTime64(3)}` | `range` (epoch_millis) |
| `ESStringOptionsFilter` | `field IN (...)` / `NOT IN` | `terms` / `bool.must_not.terms` |
| `ESArrayOptionsFilter` | `hasAny(arr, vals)` / `hasAll` | `terms` + `minimum_should_match` |
| `ESStringObjectFilter` | `metadata[key] = val` | `term` on flattened field (e.g. `metadata.key`) |
| `ESNumberObjectFilter` | `arrayFilter(x -> x.1 = key AND x.2 >= val, field)` | `nested` query 或 `script_score` |
| `ESBooleanFilter` | `field = true` | `term` |
| `ESNullFilter` | `field IS NULL` / `IS NOT NULL` | `exists` / `bool.must_not.exists` |
| `ESCategoryOptionsFilter` | `hasAny(score_categories, vals)` | `terms` on keyword array |

**Filter 映射详细规则**：

```typescript
// ESStringFilter 映射
class ESStringFilter implements ESFilter {
  apply(): ESFilterClause {
    switch (this.operator) {
      case "=":
        return { query: { term: { [this.field]: this.value } } };
      case "contains":
        return { query: { wildcard: { [this.field]: { value: `*${this.value}*` } } } };
      case "does not contain":
        return { query: { bool: { must_not: { wildcard: { [this.field]: { value: `*${this.value}*` } } } } } };
      case "starts with":
        return { query: { prefix: { [this.field]: this.value } } };
      case "ends with":
        return { query: { wildcard: { [this.field]: { value: `*${this.value}` } } } };
    }
  }
}

// ESDateTimeFilter 映射
class ESDateTimeFilter implements ESFilter {
  apply(): ESFilterClause {
    // operator: ">", "<", ">=", "<="
    const rangeKey = { ">": "gt", "<": "lt", ">=": "gte", "<=": "lte" }[this.operator];
    return {
      query: { range: { [this.field]: { [rangeKey]: this.value.getTime() } } }
    };
  }
}

// ESStringObjectFilter 映射（用于 flattened metadata 字段）
class ESStringObjectFilter implements ESFilter {
  // metadata[key] 在 ES flattened 类型中可直接用 metadata.key 访问
  apply(): ESFilterClause {
    const flatField = `${this.field}.${this.key}`;
    switch (this.operator) {
      case "=":
        return { query: { term: { [flatField]: this.value } } };
      case "contains":
        return { query: { wildcard: { [flatField]: { value: `*${this.value}*` } } } };
      // ... 同 ESStringFilter
    }
  }
}

// ESNumberObjectFilter 映射（用于 _scores_avg nested）
class ESNumberObjectFilter implements ESFilter {
  apply(): ESFilterClause {
    return {
      query: {
        nested: {
          path: "_scores_avg",
          query: {
            bool: {
              must: [
                { term: { "_scores_avg.name": this.key } },
                { range: { "_scores_avg.value": { [this.operatorToES()]: this.value } } }
              ]
            }
          }
        }
      }
    };
  }
}
```

**FilterList（对标 ClickHouse FilterList）**：

```typescript
class ESFilterList {
  private filters: ESFilter[] = [];

  push(...filters: ESFilter[]): void;

  /**
   * 组合所有 filter 为 ES bool query
   * 对标 ClickHouse FilterList.apply() 返回 AND 连接的 SQL
   */
  apply(): ESFilterClause {
    if (this.filters.length === 0) {
      return { query: { match_all: {} } };
    }
    return {
      query: {
        bool: {
          filter: this.filters.map(f => f.apply().query)
        }
      }
    };
  }
}
```

### 4.4 is_deleted 过滤的全局处理

每次查询 ES 都需要加上软删除过滤。封装为工具函数：

```typescript
// packages/shared/src/server/elasticsearch/query-utils.ts
export function withDeletedFilter(query: Record<string, unknown>): Record<string, unknown> {
  return {
    bool: {
      must: [query],
      must_not: [{ term: { is_deleted: 1 } }]
    }
  };
}
```

### 4.5 OrderBy 映射

```typescript
// packages/shared/src/server/elasticsearch/orderby.ts
export function orderByToESSortClause(
  orderBy: OrderByState | null,
  columnDefinitions: UiColumnMappings
): Array<Record<string, "asc" | "desc">> {
  // 将 UI 列名映射为 ES 字段名，生成 sort 数组
}
```

### 4.6 Search 条件映射

```typescript
// packages/shared/src/server/elasticsearch/search.ts
export function esSearchCondition(
  searchQuery?: string,
  searchType?: TracingSearchType[],
  prefix?: string
): ESFilterClause {
  // 生成 multi_match 或 query_string 查询
}
```

---

## 5. 迁移范围清单

### 5.1 新增文件（ES 抽象层）

| 文件 | 说明 | 优先级 |
|---|---|---|
| `elasticsearch/client.ts` | ES 客户端管理（Singleton） | P0 |
| `elasticsearch/query.ts` | queryES / queryESStream / countES / aggregateES | P0 |
| `elasticsearch/indices.ts` | ES index 名常量 | P0 |
| `elasticsearch/filter-builder.ts` | 所有 ES Filter 类型实现 + ESFilterList | P0 |
| `elasticsearch/query-utils.ts` | withDeletedFilter, collapseLatest 等工具函数 | P0 |
| `elasticsearch/orderby.ts` | OrderBy → ES sort 映射 | P1 |
| `elasticsearch/search.ts` | 搜索条件 → ES query 映射 | P1 |
| `elasticsearch/factory.ts` | createESFilterFromFilterState（对标 clickhouse-sql/factory.ts） | P0 |

### 5.2 需要改造的 Repository 层文件

每个函数内部加 `if (useElasticsearch())` 分支。

#### P0 — Traces 核心查询（13 个函数）

| 文件 | 函数 | 说明 |
|---|---|---|
| `repositories/traces.ts` | `getTraceById` | 单条 trace 查询 |
| `repositories/traces.ts` | `getTracesByIds` | 批量 trace 查询 |
| `repositories/traces.ts` | `getTracesBySessionId` | 按 session 查 traces |
| `repositories/traces.ts` | `hasAnyTrace` | 项目是否有 trace |
| `repositories/traces.ts` | `getTracesGroupedByName` | trace 名称分组 |
| `repositories/traces.ts` | `getTracesGroupedBySessionId` | session 分组 |
| `repositories/traces.ts` | `getTracesGroupedByUsers` | 用户分组 |
| `repositories/traces.ts` | `getTracesGroupedByTags` | tag 分组 |
| `repositories/traces.ts` | `getTracesIdentifierForSession` | session 下 trace 标识 |
| `repositories/traces.ts` | `getTracesByIdsForAnyProject` | 跨项目 trace 查询 |
| `repositories/traces.ts` | `getTotalUserCount` | 用户计数 |
| `repositories/traces.ts` | `getUserMetrics` | 用户指标 |
| `repositories/traces.ts` | `getAgentGraphData` | Agent 图数据 |

#### P0 — Observations 核心查询（11 个函数）

| 文件 | 函数 | 说明 |
|---|---|---|
| `repositories/observations.ts` | `getObservationById` | 单条 observation 查询 |
| `repositories/observations.ts` | `getObservationsById` | 批量 observation 查询 |
| `repositories/observations.ts` | `getObservationsForTrace` | trace 下所有 observations |
| `repositories/observations.ts` | `getObservationsTableCount` | observations 表计数 |
| `repositories/observations.ts` | `getObservationsTableWithModelData` | observations 表列表 |
| `repositories/observations.ts` | `getObservationsGroupedByModel` | 模型分组 |
| `repositories/observations.ts` | `getObservationsGroupedByName` | 名称分组 |
| `repositories/observations.ts` | `getObservationsGroupedByPromptName` | prompt 分组 |
| `repositories/observations.ts` | `getCostForTraces` | trace 成本 |
| `repositories/observations.ts` | `getObservationMetricsForPrompts` | prompt 指标 |
| `repositories/observations.ts` | `getObservationsGroupedByTraceId` | 按 trace 分组 |

#### P0 — Scores 核心查询（10 个函数）

| 文件 | 函数 | 说明 |
|---|---|---|
| `repositories/scores.ts` | `getScoreById` | 单条 score 查询 |
| `repositories/scores.ts` | `getScoresByIds` | 批量 score 查询 |
| `repositories/scores.ts` | `getScoresForTraces` | trace 下 scores |
| `repositories/scores.ts` | `getScoresForObservations` | observation 下 scores |
| `repositories/scores.ts` | `getScoresForSessions` | session 下 scores |
| `repositories/scores.ts` | `getScoresUiCount` | scores 表计数 |
| `repositories/scores.ts` | `getScoresUiTable` | scores 表列表 |
| `repositories/scores.ts` | `getScoresGroupedByNameSourceType` | 名称/来源分组 |
| `repositories/scores.ts` | `getNumericScoresGroupedByName` | 数值 score 名称分组 |
| `repositories/scores.ts` | `getCategoricalScoresGroupedByName` | 分类 score 名称分组 |

#### P1 — Service 层（2 个文件）

| 文件 | 说明 |
|---|---|
| `services/traces-ui-table-service.ts` | Traces 表格服务（`getTracesTableGeneric` 核心函数） |
| `services/sessions-ui-table-service.ts` | Sessions 表格服务（`getSessionsTableGeneric` 核心函数） |

#### P1 — Web API 层（4 个文件）

| 文件 | 说明 |
|---|---|
| `web/src/features/public-api/server/traces.ts` | Public API traces |
| `web/src/features/public-api/server/observations.ts` | Public API observations |
| `web/src/features/public-api/server/scores.ts` | Public API scores |
| `web/src/features/public-api/server/dailyMetrics.ts` | Daily metrics |

#### P2 — Dashboard 查询（2 个文件）

| 文件 | 说明 |
|---|---|
| `web/src/features/query/server/queryExecutor.ts` | Dashboard 查询执行器 |
| `web/src/features/query/server/queryBuilder.ts` | Dashboard 查询构造器 |

### 5.3 不需要改造的文件

以下文件涉及**写入操作**（不在本次迁移范围内）：

- `repositories/clickhouse.ts` 中的 `upsertClickhouse` / `commandClickhouse` 写入路径
- `repositories/traces.ts` 中的 `upsertTrace` / `deleteTraces` / `deleteTracesOlderThanDays` / `deleteTracesByProjectId`
- `repositories/observations.ts` 中的 `upsertObservation` / `deleteObservationsByTraceIds` / `deleteObservationsByProjectId`
- `repositories/scores.ts` 中的 `upsertScore` / `deleteScores` / `deleteScoresByTraceIds` / `deleteScoresByProjectId`
- Worker 进程中的所有文件

### 5.4 实施顺序建议

```
Phase 1 (P0) — ES 基础设施
├── elasticsearch/client.ts           ← es-client 负责
├── elasticsearch/query.ts            ← es-client 负责
├── elasticsearch/indices.ts          ← es-client 负责
├── elasticsearch/filter-builder.ts   ← filter-builder 负责
├── elasticsearch/factory.ts          ← filter-builder 负责
└── elasticsearch/query-utils.ts      ← es-client 负责

Phase 2 (P0) — Repository 层双路径改造
├── repositories/traces.ts            ← getTraceById 等核心查询
├── repositories/observations.ts      ← getObservationById 等核心查询
└── repositories/scores.ts            ← getScoreById 等核心查询

Phase 3 (P1) — Service + Web API 层
├── services/traces-ui-table-service.ts
├── services/sessions-ui-table-service.ts
└── web/src/features/public-api/server/*.ts

Phase 4 (P2) — Dashboard 查询
└── web/src/features/query/server/*.ts
```

---

## 附录

### A. 环境变量清单

| 变量名 | 说明 | 默认值 |
|---|---|---|
| `LANGFUSE_READ_DATA_SOURCE` | 读取数据源切换 | `"clickhouse"` |
| `ELASTICSEARCH_URL` | ES 连接 URL | - |
| `ELASTICSEARCH_USERNAME` | ES 用户名 | - |
| `ELASTICSEARCH_PASSWORD` | ES 密码 | - |
| `ELASTICSEARCH_CA_CERT` | ES CA 证书路径 | - |
| `ELASTICSEARCH_MAX_RETRIES` | 最大重试次数 | `3` |
| `ELASTICSEARCH_REQUEST_TIMEOUT` | 请求超时（ms） | `30000` |

### B. 数据类型映射速查表

| ClickHouse 类型 | TypeScript 类型 | ES 类型 | 备注 |
|---|---|---|---|
| `String` | `string` | `keyword` | 用于精确匹配 |
| `Nullable(String)` | `string \| null` | `keyword` (null_value) | null 值需要特殊处理 |
| `UInt8` (boolean) | `boolean` | `boolean` | |
| `Int32` / `UInt64` | `number` | `integer` / `long` | |
| `Float64` / `Decimal64` | `number` | `double` | |
| `DateTime64(3)` | `Date` | `date` (epoch_millis) | |
| `Array(String)` | `string[]` | `keyword` (多值) | |
| `Map(String, String)` | `Record<string, string>` | `flattened` | 任意 key 查询 |
| `Map(String, UInt64)` | `Record<string, number>` | `object` (dynamic) | 数值聚合 |
| `Map(String, Decimal64)` | `Record<string, number>` | `object` (dynamic) | 数值聚合 |
| `Array(Tuple(String, Float64))` | `Array<[string, number]>` | `nested` | scores_avg |
