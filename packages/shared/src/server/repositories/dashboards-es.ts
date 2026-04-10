/**
 * Elasticsearch implementations of dashboard repository functions.
 * Each function mirrors its ClickHouse counterpart but uses ES Query DSL.
 */

import { FilterState } from "../../types";
import { aggregateES, searchES } from "../elasticsearch/repository-base";
import { ElasticsearchIndexNames } from "../elasticsearch/index-names";
import { esClient } from "../elasticsearch/client";
import {
  createEsFilterFromFilterState,
  EsFilterList,
  EsStringFilter,
  EsDateTimeFilter,
} from "../queries/es-dsl";
import { dashboardColumnDefinitions } from "../tableMappings";
import { extractFromAndToTimestampsFromFilter } from "./dashboards";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** Shape returned by the ClickHouse version of getScoreAggregate */
export type ScoreAggregateRow = {
  name: string;
  count: string;
  avg_value: string;
  source: string;
  data_type: string;
};

/** Shape returned by the cost / usage time-series functions */
export type TimeseriesRow = {
  intervalStart: Date;
  key: string;
  sum: number;
};

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Split filter state into environment filters (on traces index) and the rest.
 */
function splitEnvFilter(filter: FilterState): {
  envFilter: FilterState;
  remainingFilters: FilterState;
} {
  return {
    envFilter: filter.filter((f) => f.column === "environment"),
    remainingFilters: filter.filter((f) => f.column !== "environment"),
  };
}

/**
 * Build ES filter clauses for dashboards from FilterState.
 * Returns separate filter lists for scores, observations and traces.
 */
function buildDashboardEsFilters(
  projectId: string,
  filter: FilterState,
): {
  scoresFilters: Record<string, unknown>[];
  observationsFilters: Record<string, unknown>[];
  tracesFilters: Record<string, unknown>[];
  hasTracesFilter: boolean;
} {
  const { envFilter, remainingFilters } = splitEnvFilter(filter);

  // Convert remaining filters through the ES factory
  const esFilters = createEsFilterFromFilterState(
    remainingFilters,
    dashboardColumnDefinitions,
  );

  const scoresFilters: Record<string, unknown>[] = [
    { term: { project_id: projectId } },
  ];
  const observationsFilters: Record<string, unknown>[] = [
    { term: { project_id: projectId } },
  ];
  const tracesFilters: Record<string, unknown>[] = [
    { term: { project_id: projectId } },
  ];

  let hasTracesFilter = false;

  for (const f of esFilters) {
    const clause = f.apply().query;
    if (f.index === "scores") {
      scoresFilters.push(clause);
    } else if (f.index === "observations") {
      observationsFilters.push(clause);
    } else if (f.index === "traces") {
      tracesFilters.push(clause);
      hasTracesFilter = true;
    }
  }

  // Environment filter always goes to traces
  if (envFilter.length > 0) {
    const envEsFilters = createEsFilterFromFilterState(envFilter, [
      {
        clickhouseSelect: "environment",
        clickhouseTableName: "traces",
        uiTableId: "environment",
        uiTableName: "Environment",
      },
    ]);
    for (const f of envEsFilters) {
      tracesFilters.push(f.apply().query);
      hasTracesFilter = true;
    }
  }

  return { scoresFilters, observationsFilters, tracesFilters, hasTracesFilter };
}

/**
 * Fetch trace IDs matching filter from the traces index.
 * Used when cross-index filtering is needed (scores/observations → traces).
 */
async function fetchMatchingTraceIds(
  projectId: string,
  tracesFilters: Record<string, unknown>[],
  maxIds: number = 10000,
): Promise<string[]> {
  const hits = await searchES<{ id: string }>({
    index: ElasticsearchIndexNames.traces,
    body: {
      query: { bool: { filter: tracesFilters } },
      _source: ["id"],
    },
    size: maxIds,
    tags: {
      feature: "dashboard",
      type: "traceIdLookup",
      kind: "analytic",
      projectId,
    },
  });
  return hits.map((h) => h.id);
}

/**
 * Compute bucket size in seconds for time-series aggregations.
 * Mirrors the logic in orderByTimeSeries but only returns the bucket size.
 */
function computeBucketSizeInSeconds(filter: FilterState): {
  bucketSizeInSeconds: number;
  fromDate: Date;
  toDate: Date;
} {
  const [from, to] = extractFromAndToTimestampsFromFilter(filter);
  if (!from || !to) {
    throw new Error("Time Filter is required for time series queries");
  }

  const fromDate = new Date(from.value as Date);
  const toDate = new Date(to.value as Date);
  const diffInSeconds = Math.abs(toDate.getTime() - fromDate.getTime()) / 1000;

  const potentialBucketSizesSeconds = [
    5, 10, 30, 60, 300, 600, 1800, 3600, 18000, 36000, 86400, 604800, 2592000,
  ];

  const bucketSizeInSeconds = potentialBucketSizesSeconds.reduce(
    (closest, size) => {
      const diffFromDesiredBuckets = Math.abs(diffInSeconds / size - 50);
      return diffFromDesiredBuckets < closest.diffFromDesiredBuckets
        ? { size, diffFromDesiredBuckets }
        : closest;
    },
    { size: 0, diffFromDesiredBuckets: Infinity },
  ).size;

  return { bucketSizeInSeconds, fromDate, toDate };
}

// ---------------------------------------------------------------------------
// a) getScoreAggregateES
// ---------------------------------------------------------------------------

export async function getScoreAggregateES(
  projectId: string,
  filter: FilterState,
): Promise<ScoreAggregateRow[]> {
  const { scoresFilters, tracesFilters, hasTracesFilter } =
    buildDashboardEsFilters(projectId, filter);

  // If there are traces-level filters, resolve matching trace_ids first
  if (hasTracesFilter) {
    const traceIds = await fetchMatchingTraceIds(projectId, tracesFilters);
    if (traceIds.length === 0) return [];
    scoresFilters.push({ terms: { trace_id: traceIds } });
  }

  // Composite aggregation: name + source + data_type
  type CompositeBucket = {
    key: { name: string; source: string; data_type: string };
    doc_count: number;
    avg_value: { value: number | null };
  };

  type AggResult = {
    group_by: {
      buckets: CompositeBucket[];
      after_key?: { name: string; source: string; data_type: string };
    };
  };

  const allBuckets: CompositeBucket[] = [];
  let afterKey: Record<string, string> | undefined;

  do {
    const aggs: Record<string, unknown> = {
      group_by: {
        composite: {
          size: 1000,
          sources: [
            { name: { terms: { field: "name" } } },
            { source: { terms: { field: "source" } } },
            { data_type: { terms: { field: "data_type" } } },
          ],
          ...(afterKey ? { after: afterKey } : {}),
        },
        aggs: {
          avg_value: { avg: { field: "value" } },
        },
      },
    };

    const result = await aggregateES<AggResult>({
      index: ElasticsearchIndexNames.scores,
      body: {
        query: { bool: { filter: scoresFilters } },
        aggs,
      },
      tags: {
        feature: "dashboard",
        type: "scoreAggregate",
        kind: "analytic",
        projectId,
      },
    });

    const buckets = result.group_by.buckets;
    allBuckets.push(...buckets);
    afterKey = result.group_by.after_key as
      | Record<string, string>
      | undefined;
  } while (afterKey);

  // Sort by doc_count descending to match CH ORDER BY count(*) DESC
  allBuckets.sort((a, b) => b.doc_count - a.doc_count);

  return allBuckets.map((bucket) => ({
    name: bucket.key.name,
    count: String(bucket.doc_count),
    avg_value: String(bucket.avg_value.value ?? 0),
    source: bucket.key.source,
    data_type: bucket.key.data_type,
  }));
}

// ---------------------------------------------------------------------------
// b) getObservationCostByTypeByTimeES
// ---------------------------------------------------------------------------

/**
 * Fetches all known sub-fields under a given parent field using field_caps API.
 * For example, for "cost_details" returns ["cost_details.input", "cost_details.output", ...].
 */
async function getObjectSubFields(
  index: string,
  parentField: string,
): Promise<string[]> {
  const client = esClient();
  const response = await client.fieldCaps({
    index,
    fields: [`${parentField}.*`],
  });

  return Object.keys(response.fields).filter(
    (f) => f.startsWith(`${parentField}.`) && f !== parentField,
  );
}

export async function getObservationCostByTypeByTimeES(
  projectId: string,
  filter: FilterState,
): Promise<TimeseriesRow[]> {
  const { observationsFilters, tracesFilters, hasTracesFilter } =
    buildDashboardEsFilters(projectId, filter);

  // If traces-level filters exist, resolve matching trace_ids first
  if (hasTracesFilter) {
    const traceIds = await fetchMatchingTraceIds(projectId, tracesFilters);
    if (traceIds.length === 0) return [];
    observationsFilters.push({ terms: { trace_id: traceIds } });
  }

  const { bucketSizeInSeconds, fromDate, toDate } =
    computeBucketSizeInSeconds(filter);

  // Discover all cost_details sub-fields dynamically
  const costFields = await getObjectSubFields(
    ElasticsearchIndexNames.observations,
    "cost_details",
  );

  if (costFields.length === 0) return [];

  // Build a sum aggregation per cost_details sub-field inside each time bucket
  const costAggs: Record<string, unknown> = {};
  for (const field of costFields) {
    const key = field.replace("cost_details.", "");
    costAggs[`cost_${key}`] = { sum: { field } };
  }

  type TimeBucket = {
    key_as_string: string;
    key: number;
    doc_count: number;
  } & Record<string, { value: number | null }>;

  type AggResult = {
    by_time: {
      buckets: TimeBucket[];
    };
  };

  const result = await aggregateES<AggResult>({
    index: ElasticsearchIndexNames.observations,
    body: {
      query: { bool: { filter: observationsFilters } },
      aggs: {
        by_time: {
          date_histogram: {
            field: "start_time",
            fixed_interval: `${bucketSizeInSeconds}s`,
            min_doc_count: 0,
            extended_bounds: {
              min: fromDate.getTime(),
              max: toDate.getTime(),
            },
          },
          aggs: costAggs,
        },
      },
    },
    tags: {
      feature: "dashboard",
      type: "observationCostByTypeByTime",
      kind: "analytic",
      projectId,
    },
  });

  // Collect all cost keys from field names
  const costKeys = costFields.map((f) => f.replace("cost_details.", ""));

  // Flatten into the same shape as the CH version
  return result.by_time.buckets.flatMap((bucket) => {
    const intervalStart = new Date(bucket.key);
    return costKeys.map((key) => ({
      intervalStart,
      key,
      sum: bucket[`cost_${key}`]?.value
        ? Number(bucket[`cost_${key}`].value)
        : 0,
    }));
  });
}

// ---------------------------------------------------------------------------
// c) getObservationUsageByTypeByTimeES
// ---------------------------------------------------------------------------

export async function getObservationUsageByTypeByTimeES(
  projectId: string,
  filter: FilterState,
): Promise<TimeseriesRow[]> {
  const { observationsFilters, tracesFilters, hasTracesFilter } =
    buildDashboardEsFilters(projectId, filter);

  // If traces-level filters exist, resolve matching trace_ids first
  if (hasTracesFilter) {
    const traceIds = await fetchMatchingTraceIds(projectId, tracesFilters);
    if (traceIds.length === 0) return [];
    observationsFilters.push({ terms: { trace_id: traceIds } });
  }

  const { bucketSizeInSeconds, fromDate, toDate } =
    computeBucketSizeInSeconds(filter);

  // Discover all usage_details sub-fields dynamically
  const usageFields = await getObjectSubFields(
    ElasticsearchIndexNames.observations,
    "usage_details",
  );

  if (usageFields.length === 0) return [];

  // Build a sum aggregation per usage_details sub-field inside each time bucket
  const usageAggs: Record<string, unknown> = {};
  for (const field of usageFields) {
    const key = field.replace("usage_details.", "");
    usageAggs[`usage_${key}`] = { sum: { field } };
  }

  type TimeBucket = {
    key_as_string: string;
    key: number;
    doc_count: number;
  } & Record<string, { value: number | null }>;

  type AggResult = {
    by_time: {
      buckets: TimeBucket[];
    };
  };

  const result = await aggregateES<AggResult>({
    index: ElasticsearchIndexNames.observations,
    body: {
      query: { bool: { filter: observationsFilters } },
      aggs: {
        by_time: {
          date_histogram: {
            field: "start_time",
            fixed_interval: `${bucketSizeInSeconds}s`,
            min_doc_count: 0,
            extended_bounds: {
              min: fromDate.getTime(),
              max: toDate.getTime(),
            },
          },
          aggs: usageAggs,
        },
      },
    },
    tags: {
      feature: "dashboard",
      type: "observationUsageByTime",
      kind: "analytic",
      projectId,
    },
  });

  // Collect all usage keys from field names
  const usageKeys = usageFields.map((f) => f.replace("usage_details.", ""));

  // Flatten into the same shape as the CH version
  return result.by_time.buckets.flatMap((bucket) => {
    const intervalStart = new Date(bucket.key);
    return usageKeys.map((key) => ({
      intervalStart,
      key,
      sum: bucket[`usage_${key}`]?.value
        ? Number(bucket[`usage_${key}`].value)
        : 0,
    }));
  });
}
