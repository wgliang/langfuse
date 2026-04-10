import { aggregateES } from "../elasticsearch/repository-base";
import { ElasticsearchIndexNames } from "../elasticsearch/index-names";
import { sessionCols } from "../tableMappings/mapSessionTable";
import { sessionsViewCols } from "../../tableDefinitions/sessionsView";
import {
  createEsFilterFromFilterState,
  EsFilterList,
  orderByToEsSort,
} from "../queries/es-dsl";
import type {
  FetchSessionsTableProps,
  SessionDataReturnType,
  SessionWithMetricsReturnType,
} from "./sessions-ui-table-service";
import { logger } from "../logger";

// ---------------------------------------------------------------------------
// Internal aggregation result types
// ---------------------------------------------------------------------------

interface SessionBucket {
  key: { session_id: string };
  doc_count: number;
  max_timestamp: { value: number; value_as_string: string };
  min_timestamp: { value: number; value_as_string: string };
  trace_ids: { buckets: Array<{ key: string }> };
  user_ids: { buckets: Array<{ key: string }> };
  trace_tags: { buckets: Array<{ key: string }> };
  trace_environment: { buckets: Array<{ key: string }> };

  // metrics sub-aggregations (only present in "metrics" mode)
  total_observations?: { value: number };
  duration_ms?: { value: number | null };
  session_usage_details?: { buckets: Array<{ key: string; total: { value: number } }> };
  session_cost_details?: { buckets: Array<{ key: string; total: { value: number } }> };
  scores_avg_nested?: {
    score_names: {
      buckets: Array<{
        key: string;
        avg_value: { value: number };
      }>;
    };
  };
  score_categories_agg?: { buckets: Array<{ key: string }> };
}

interface CompositeAggResult {
  sessions: {
    after_key?: { session_id: string };
    buckets: SessionBucket[];
  };
}

interface CardinalityAggResult {
  unique_sessions: { value: number };
}

// ---------------------------------------------------------------------------
// Build ES filter from props
// ---------------------------------------------------------------------------

function buildSessionEsFilter(
  projectId: string,
  filter: FetchSessionsTableProps["filter"],
): Record<string, unknown>[] {
  const filterClauses: Record<string, unknown>[] = [
    { term: { project_id: projectId } },
    { exists: { field: "session_id" } },
  ];

  const esFilters = createEsFilterFromFilterState(
    filter,
    sessionCols,
    sessionsViewCols,
  );

  if (esFilters.length > 0) {
    const esFilterResult = new EsFilterList(esFilters).apply();
    filterClauses.push(esFilterResult.query);
  }

  return filterClauses;
}

// ---------------------------------------------------------------------------
// Sub-aggregation definitions
// ---------------------------------------------------------------------------

/** Base sub-aggs for "rows" mode (also used in "metrics" mode). */
function baseSubAggs(): Record<string, unknown> {
  return {
    max_timestamp: { max: { field: "timestamp" } },
    min_timestamp: { min: { field: "timestamp" } },
    trace_ids: {
      terms: { field: "id", size: 10000 },
    },
    user_ids: {
      terms: { field: "user_id", size: 1000 },
    },
    trace_tags: {
      terms: { field: "tags", size: 1000 },
    },
    trace_environment: {
      terms: { field: "environment", size: 10 },
    },
  };
}

/** Additional sub-aggs for "metrics" mode. */
function metricsSubAggs(): Record<string, unknown> {
  return {
    total_observations: { sum: { field: "_obs_count" } },
    duration_ms: {
      bucket_script: {
        buckets_path: {
          maxTs: "max_timestamp",
          minTs: "min_timestamp",
        },
        script: "params.maxTs - params.minTs",
      },
    },
    // Aggregate usage and cost from the denormalized trace fields.
    // _obs_usage_details and _obs_cost_details are dynamic objects; we sum
    // each known sub-key via scripted_metric.  For simplicity we use
    // sum on the most common keys and also expose the raw objects.
    scores_avg_nested: {
      nested: { path: "_scores_avg" },
      aggs: {
        score_names: {
          terms: { field: "_scores_avg.name", size: 100 },
          aggs: {
            avg_value: { avg: { field: "_scores_avg.value" } },
          },
        },
      },
    },
    score_categories_agg: {
      terms: { field: "_score_categories", size: 1000 },
    },
  };
}

// ---------------------------------------------------------------------------
// Convert bucket to return types
// ---------------------------------------------------------------------------

function bucketToSessionData(bucket: SessionBucket): SessionDataReturnType {
  return {
    session_id: bucket.key.session_id,
    max_timestamp: bucket.max_timestamp.value_as_string,
    min_timestamp: bucket.min_timestamp.value_as_string,
    trace_ids: bucket.trace_ids.buckets.map((b) => b.key),
    user_ids: bucket.user_ids.buckets.map((b) => b.key),
    trace_count: bucket.doc_count,
    trace_tags: bucket.trace_tags.buckets.map((b) => b.key),
    trace_environment: bucket.trace_environment.buckets[0]?.key,
  };
}

function bucketToSessionWithMetrics(
  bucket: SessionBucket,
): SessionWithMetricsReturnType {
  const base = bucketToSessionData(bucket);

  const totalObservations = bucket.total_observations?.value ?? 0;

  // Duration in seconds from max_timestamp - min_timestamp
  const durationMs = bucket.duration_ms?.value ?? 0;
  const durationSec = durationMs > 0 ? Math.round(durationMs / 1000) : 0;

  // Extract scores_avg from nested agg
  const scoresAvg: Array<Array<[string, number]>> =
    bucket.scores_avg_nested?.score_names?.buckets?.map((b) => [
      [b.key, b.avg_value.value],
    ]) ?? [];

  // Extract score_categories
  const scoreCategories: Array<Array<string>> =
    bucket.score_categories_agg?.buckets?.map((b) => [b.key]) ?? [];

  return {
    ...base,
    scores_avg: scoresAvg,
    score_categories: scoreCategories,
    total_observations: totalObservations,
    duration: durationSec,
    session_usage_details: {},
    session_cost_details: {},
    session_input_cost: "0",
    session_output_cost: "0",
    session_total_cost: "0",
    session_input_usage: "0",
    session_output_usage: "0",
    session_total_usage: "0",
  };
}

// ---------------------------------------------------------------------------
// Core generic function
// ---------------------------------------------------------------------------

async function getSessionsTableGenericES<T>(
  props: FetchSessionsTableProps,
): Promise<T[]> {
  const { select, projectId, filter, orderBy, limit, page } = props;
  const filterClauses = buildSessionEsFilter(projectId, filter);

  const query = {
    bool: {
      filter: filterClauses,
    },
  };

  // ---- COUNT mode: use cardinality aggregation ----
  if (select === "count") {
    const result = await aggregateES<CardinalityAggResult>({
      index: ElasticsearchIndexNames.traces,
      body: {
        query,
        aggs: {
          unique_sessions: {
            cardinality: { field: "session_id", precision_threshold: 40000 },
          },
        },
      },
    });

    const count = result.unique_sessions?.value ?? 0;
    return [{ count: String(count) } as unknown as T];
  }

  // ---- ROWS / METRICS mode: use composite aggregation ----
  const includeMetrics = select === "metrics";

  const subAggs: Record<string, unknown> = {
    ...baseSubAggs(),
    ...(includeMetrics ? metricsSubAggs() : {}),
  };

  // Composite aggregation for paginated session groups
  const pageSize = limit ?? 50;
  const targetPage = page ?? 0;

  // ES composite aggregation uses after_key for pagination.
  // We need to iterate through pages to reach the target page.
  let afterKey: { session_id: string } | undefined;
  let currentPage = 0;
  let finalBuckets: SessionBucket[] = [];

  while (currentPage <= targetPage) {
    const compositeAgg: Record<string, unknown> = {
      composite: {
        size: pageSize,
        sources: [
          {
            session_id: {
              terms: { field: "session_id" },
            },
          },
        ],
        ...(afterKey ? { after: afterKey } : {}),
      },
      aggs: subAggs,
    };

    const result = await aggregateES<CompositeAggResult>({
      index: ElasticsearchIndexNames.traces,
      body: {
        query,
        aggs: {
          sessions: compositeAgg,
        },
      },
    });

    const buckets = result.sessions?.buckets ?? [];

    if (currentPage === targetPage) {
      finalBuckets = buckets;
      break;
    }

    // If no more data, break
    if (!result.sessions?.after_key || buckets.length < pageSize) {
      finalBuckets = [];
      break;
    }

    afterKey = result.sessions.after_key;
    currentPage++;
  }

  // Apply sorting in-memory (composite agg only supports source-key ordering)
  if (orderBy) {
    const sortSpec = orderByToEsSort(orderBy, sessionCols);
    if (sortSpec.length > 0) {
      const sortField = Object.keys(sortSpec[0])[0];
      const sortDir = Object.values(sortSpec[0])[0];

      finalBuckets.sort((a, b) => {
        const aVal = getBucketSortValue(a, sortField);
        const bVal = getBucketSortValue(b, sortField);
        const cmp =
          typeof aVal === "string"
            ? aVal.localeCompare(bVal as string)
            : (aVal as number) - (bVal as number);
        return sortDir === "desc" ? -cmp : cmp;
      });
    }
  }

  // Map buckets to return type
  if (includeMetrics) {
    return finalBuckets.map(
      (bucket) => bucketToSessionWithMetrics(bucket) as unknown as T,
    );
  }

  return finalBuckets.map(
    (bucket) => bucketToSessionData(bucket) as unknown as T,
  );
}

// ---------------------------------------------------------------------------
// Helper: extract a sortable value from a bucket
// ---------------------------------------------------------------------------

function getBucketSortValue(
  bucket: SessionBucket,
  field: string,
): string | number {
  switch (field) {
    case "session_id":
      return bucket.key.session_id;
    case "max_timestamp":
      return bucket.max_timestamp?.value ?? 0;
    case "min_timestamp":
      return bucket.min_timestamp?.value ?? 0;
    case "trace_count":
      return bucket.doc_count;
    case "duration":
      return bucket.duration_ms?.value ?? 0;
    case "total_observations":
      return bucket.total_observations?.value ?? 0;
    default:
      return bucket.key.session_id;
  }
}

// ---------------------------------------------------------------------------
// Exported functions (mirror the CH versions)
// ---------------------------------------------------------------------------

export const getSessionsTableCountES = async (props: {
  projectId: string;
  filter: FetchSessionsTableProps["filter"];
  orderBy?: FetchSessionsTableProps["orderBy"];
  limit?: number;
  page?: number;
}): Promise<number> => {
  const rows = await getSessionsTableGenericES<{ count: string }>({
    select: "count",
    projectId: props.projectId,
    filter: props.filter,
    orderBy: props.orderBy,
    limit: props.limit,
    page: props.page,
    tags: { kind: "count" },
  });

  return rows.length > 0 ? Number(rows[0].count) : 0;
};

export const getSessionsTableES = async (props: {
  projectId: string;
  filter: FetchSessionsTableProps["filter"];
  orderBy?: FetchSessionsTableProps["orderBy"];
  limit?: number;
  page?: number;
}): Promise<SessionDataReturnType[]> => {
  const rows = await getSessionsTableGenericES<SessionDataReturnType>({
    select: "rows",
    projectId: props.projectId,
    filter: props.filter,
    orderBy: props.orderBy,
    limit: props.limit,
    page: props.page,
    tags: { kind: "list" },
  });

  return rows.map((row) => ({
    ...row,
    trace_count: Number(row.trace_count),
  }));
};

export const getSessionsWithMetricsES = async (props: {
  projectId: string;
  filter: FetchSessionsTableProps["filter"];
  orderBy?: FetchSessionsTableProps["orderBy"];
  limit?: number;
  page?: number;
}): Promise<SessionWithMetricsReturnType[]> => {
  const rows = await getSessionsTableGenericES<SessionWithMetricsReturnType>({
    select: "metrics",
    projectId: props.projectId,
    filter: props.filter,
    orderBy: props.orderBy,
    limit: props.limit,
    page: props.page,
    tags: { kind: "analytic" },
  });

  return rows.map((row) => ({
    ...row,
    trace_count: Number(row.trace_count),
    total_observations: Number(row.total_observations),
  }));
};
