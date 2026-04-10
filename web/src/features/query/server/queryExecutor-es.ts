import { aggregateES } from "@langfuse/shared/src/server/elasticsearch/repository-base";
import { EsQueryBuilder } from "@/src/features/query/server/esQueryBuilder";
import { type QueryType, type ViewVersion } from "@/src/features/query/types";
import { getViewDeclaration } from "@/src/features/query/dataModel";

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

export async function executeQueryES(
  projectId: string,
  query: QueryType,
  version: ViewVersion = "v1",
): Promise<Array<Record<string, unknown>>> {
  const chartConfig =
    (query as unknown as { config?: QueryType["chartConfig"] }).config ??
    query.chartConfig;
  const builder = new EsQueryBuilder(chartConfig, version);
  const { index, body } = await builder.build(query, projectId);

  const result = await aggregateES<Record<string, unknown>>({
    index,
    body,
    tags: {
      feature: "custom-queries",
      type: query.view,
      kind: "analytic",
      projectId,
    },
  });

  return flattenAggregationResponse(result, query);
}

// ---------------------------------------------------------------------------
// Flatten ES aggregation response → flat row format
// ---------------------------------------------------------------------------

/**
 * Convert ES aggregation response to the same flat row format that ClickHouse returns.
 *
 * ES aggregation responses are nested:
 * ```json
 * {
 *   "time_dimension": {
 *     "buckets": [
 *       { "key_as_string": "2024-01-01T00:00:00.000Z", "doc_count": 42,
 *         "count_count": { "value": 42 } }
 *     ]
 *   }
 * }
 * ```
 *
 * We convert to:
 * ```json
 * [
 *   { "time_dimension": "2024-01-01T00:00:00.000Z", "count_count": 42 }
 * ]
 * ```
 */
export function flattenAggregationResponse(
  aggs: Record<string, unknown> | null | undefined,
  query: QueryType,
): Array<Record<string, unknown>> {
  if (!aggs || Object.keys(aggs).length === 0) {
    return [];
  }

  // Build the set of metric aggregation keys we expect
  const metricKeys = new Set<string>();
  const view = getViewDeclaration(query.view);
  for (const metric of query.metrics) {
    const measureDef = view.measures[metric.measure];
    const alias = measureDef?.alias ?? metric.measure;
    metricKeys.add(`${metric.aggregation}_${alias}`);
  }

  // Case 1: composite aggregation
  if ("composite_buckets" in aggs) {
    return flattenCompositeBuckets(
      aggs.composite_buckets as Record<string, unknown>,
      metricKeys,
    );
  }

  // Case 2: single-level bucket aggregation (terms / date_histogram)
  const topLevelKeys = Object.keys(aggs);
  const bucketKey = topLevelKeys.find((k) => {
    const val = aggs[k] as Record<string, unknown>;
    return val && ("buckets" in val);
  });

  if (bucketKey) {
    return flattenSingleBucket(
      bucketKey,
      aggs[bucketKey] as Record<string, unknown>,
      metricKeys,
    );
  }

  // Case 3: global aggregation (no dimensions)
  return [flattenGlobalAggs(aggs, metricKeys)];
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

function flattenCompositeBuckets(
  compositeAgg: Record<string, unknown>,
  metricKeys: Set<string>,
): Array<Record<string, unknown>> {
  const buckets = (compositeAgg as { buckets?: unknown[] }).buckets;
  if (!buckets || !Array.isArray(buckets)) return [];

  return buckets.map((bucket: unknown) => {
    const b = bucket as Record<string, unknown>;
    const row: Record<string, unknown> = {};

    // Composite key is an object: { dim1: val1, dim2: val2 }
    const key = b.key as Record<string, unknown>;
    if (key) {
      for (const [dimName, dimValue] of Object.entries(key)) {
        row[dimName] = dimValue;
      }
    }

    // Extract metric values from sub-aggregations
    extractMetricValues(b, metricKeys, row);

    return row;
  });
}

function flattenSingleBucket(
  bucketKey: string,
  bucketAgg: Record<string, unknown>,
  metricKeys: Set<string>,
): Array<Record<string, unknown>> {
  const buckets = bucketAgg.buckets;
  if (!buckets || !Array.isArray(buckets)) return [];

  return (buckets as Array<Record<string, unknown>>).map((bucket) => {
    const row: Record<string, unknown> = {};

    // Bucket key value
    // For date_histogram: use key_as_string if available, else key
    // For terms: use key
    if ("key_as_string" in bucket) {
      row[bucketKey] = bucket.key_as_string;
    } else {
      const keyVal = bucket.key;
      // Handle the __null__ sentinel used for missing values
      row[bucketKey] = keyVal === "__null__" ? null : keyVal;
    }

    // Extract metric values
    extractMetricValues(bucket, metricKeys, row);

    return row;
  });
}

function flattenGlobalAggs(
  aggs: Record<string, unknown>,
  metricKeys: Set<string>,
): Record<string, unknown> {
  const row: Record<string, unknown> = {};
  extractMetricValues(aggs, metricKeys, row);
  return row;
}

/**
 * Extract metric values from an ES bucket/aggregation response.
 * Handles various aggregation response shapes:
 * - { value: N } for sum/avg/min/max/value_count/cardinality
 * - { values: { "50.0": N } } for percentiles
 * - doc_count for count (when using doc_count directly)
 */
function extractMetricValues(
  bucket: Record<string, unknown>,
  metricKeys: Set<string>,
  row: Record<string, unknown>,
): void {
  for (const key of metricKeys) {
    if (key in bucket) {
      const aggResult = bucket[key] as Record<string, unknown>;
      if (aggResult === null || aggResult === undefined) {
        row[key] = null;
        continue;
      }

      // Percentiles response: { values: { "50.0": 123.4 } }
      if ("values" in aggResult) {
        const values = aggResult.values as Record<string, number>;
        const firstValue = Object.values(values)[0];
        row[key] = firstValue ?? null;
        continue;
      }

      // Standard metric response: { value: 123 }
      if ("value" in aggResult) {
        row[key] = aggResult.value;
        continue;
      }

      // Fallback: the aggregation result itself
      row[key] = aggResult;
    } else {
      // For count metrics that may not have an explicit sub-agg,
      // try using doc_count
      if (
        key.startsWith("count_") &&
        "doc_count" in bucket
      ) {
        row[key] = bucket.doc_count;
      }
    }
  }

  // If no metric keys matched and we have doc_count, include it as "count"
  if (metricKeys.size === 0 && "doc_count" in bucket) {
    row["count"] = bucket.doc_count;
  }
}
