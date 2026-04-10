import {
  aggregateES,
  countES,
} from "@langfuse/shared/src/server/elasticsearch/repository-base";
import { ElasticsearchIndexNames } from "@langfuse/shared/src/server/elasticsearch/index-names";

type QueryType = {
  page: number;
  limit: number;
  projectId: string;
  userId?: string;
  tags?: string | string[];
  traceName?: string;
  fromTimestamp?: string;
  toTimestamp?: string;
};

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function buildTracesFilter(props: QueryType): Array<Record<string, unknown>> {
  const filter: Array<Record<string, unknown>> = [
    { term: { project_id: props.projectId } },
  ];
  if (props.userId) {
    filter.push({ term: { user_id: props.userId } });
  }
  if (props.traceName) {
    filter.push({ term: { name: props.traceName } });
  }
  if (props.tags) {
    const tags = Array.isArray(props.tags) ? props.tags : [props.tags];
    for (const tag of tags) {
      filter.push({ term: { tags: tag } });
    }
  }
  if (props.fromTimestamp) {
    filter.push({
      range: {
        timestamp: { gte: new Date(props.fromTimestamp).toISOString() },
      },
    });
  }
  if (props.toTimestamp) {
    filter.push({
      range: {
        timestamp: { lt: new Date(props.toTimestamp).toISOString() },
      },
    });
  }
  return filter;
}

function buildObservationsFilter(
  props: QueryType,
): Array<Record<string, unknown>> {
  const filter: Array<Record<string, unknown>> = [
    { term: { project_id: props.projectId } },
  ];
  if (props.fromTimestamp) {
    // Add interval buffer like CH version (TRACE_TO_OBSERVATIONS_INTERVAL = 2 days)
    const from = new Date(props.fromTimestamp);
    from.setDate(from.getDate() - 2);
    filter.push({
      range: { start_time: { gte: from.toISOString() } },
    });
  }
  return filter;
}

// ---------------------------------------------------------------------------
// Type definitions for aggregation responses
// ---------------------------------------------------------------------------

interface ModelBucket {
  key: string;
  doc_count: number;
  input_usage: { value: number | null };
  output_usage: { value: number | null };
  total_usage: { value: number | null };
  total_cost: { value: number | null };
  trace_count: { value: number | null };
}

interface DateBucket {
  key_as_string: string;
  key: number;
  doc_count: number;
  by_model: {
    buckets: ModelBucket[];
  };
  total_cost: { value: number | null };
}

interface ObsAggResult {
  by_date: {
    buckets: DateBucket[];
  };
}

interface TraceDateBucket {
  key_as_string: string;
  key: number;
  doc_count: number;
}

interface TracesAggResult {
  by_date: {
    buckets: TraceDateBucket[];
  };
}

// ---------------------------------------------------------------------------
// a) generateDailyMetricsES
// ---------------------------------------------------------------------------

export const generateDailyMetricsES = async (props: QueryType) => {
  const hasNonTimestampFilters = !!(
    props.userId ||
    props.traceName ||
    props.tags
  );

  // 1. Observations aggregation: date_histogram + terms(model)
  // If there are trace-level filters (userId, traceName, tags), we need to
  // first get matching trace_ids, then filter observations by those trace_ids
  let obsTraceFilter: Record<string, unknown>[] = [];

  if (hasNonTimestampFilters) {
    // Get matching trace IDs from traces index
    const tracesFilter = buildTracesFilter(props);

    interface TraceIdAgg {
      trace_ids: {
        buckets: Array<{ key: string }>;
      };
    }

    const traceAgg = await aggregateES<TraceIdAgg>({
      index: ElasticsearchIndexNames.traces,
      body: {
        query: { bool: { filter: tracesFilter } },
        aggs: {
          trace_ids: {
            terms: { field: "id", size: 65535 },
          },
        },
      },
      tags: {
        feature: "tracing",
        type: "trace",
        kind: "daily_metrics_trace_ids",
        projectId: props.projectId,
      },
    });

    const traceIds = (traceAgg.trace_ids?.buckets ?? []).map((b) => b.key);
    if (traceIds.length > 0) {
      obsTraceFilter = [{ terms: { trace_id: traceIds } }];
    } else {
      // No matching traces, return empty
      return [];
    }
  }

  const obsFilter = [...buildObservationsFilter(props), ...obsTraceFilter];

  const obsAgg = await aggregateES<ObsAggResult>({
    index: ElasticsearchIndexNames.observations,
    body: {
      query: { bool: { filter: obsFilter } },
      aggs: {
        by_date: {
          date_histogram: {
            field: "start_time",
            calendar_interval: "day",
            format: "yyyy-MM-dd",
            order: { _key: "desc" },
          },
          aggs: {
            by_model: {
              terms: {
                field: "provided_model_name",
                size: 1000,
                missing: "__none__",
              },
              aggs: {
                input_usage: {
                  sum: {
                    script: {
                      source: `
                        double total = 0;
                        if (doc.containsKey('usage_details') == false) return total;
                        def ud = params._source?.usage_details;
                        if (ud == null) return total;
                        for (entry in ud.entrySet()) {
                          if (entry.getKey().toLowerCase().contains('input')) {
                            total += entry.getValue();
                          }
                        }
                        return total;
                      `,
                      lang: "painless",
                    },
                  },
                },
                output_usage: {
                  sum: {
                    script: {
                      source: `
                        double total = 0;
                        if (doc.containsKey('usage_details') == false) return total;
                        def ud = params._source?.usage_details;
                        if (ud == null) return total;
                        for (entry in ud.entrySet()) {
                          if (entry.getKey().toLowerCase().contains('output')) {
                            total += entry.getValue();
                          }
                        }
                        return total;
                      `,
                      lang: "painless",
                    },
                  },
                },
                total_usage: {
                  sum: {
                    script: {
                      source: `
                        def ud = params._source?.usage_details;
                        if (ud == null) return 0;
                        def total = ud.get('total');
                        return total != null ? total : 0;
                      `,
                      lang: "painless",
                    },
                  },
                },
                total_cost: {
                  sum: { field: "total_cost" },
                },
                trace_count: {
                  cardinality: { field: "trace_id" },
                },
              },
            },
            total_cost: {
              sum: { field: "total_cost" },
            },
          },
        },
      },
    },
    tags: {
      feature: "tracing",
      type: "trace",
      kind: "daily_metrics",
      projectId: props.projectId,
    },
  });

  // 2. Traces aggregation: date_histogram for trace counts
  const tracesFilter = buildTracesFilter(props);

  const tracesAgg = await aggregateES<TracesAggResult>({
    index: ElasticsearchIndexNames.traces,
    body: {
      query: { bool: { filter: tracesFilter } },
      aggs: {
        by_date: {
          date_histogram: {
            field: "timestamp",
            calendar_interval: "day",
            format: "yyyy-MM-dd",
            order: { _key: "desc" },
          },
        },
      },
    },
    tags: {
      feature: "tracing",
      type: "trace",
      kind: "daily_metrics_traces",
      projectId: props.projectId,
    },
  });

  // 3. Merge results (FULL OUTER JOIN on date)
  const obsMap = new Map<
    string,
    {
      countObservations: number;
      totalCost: number;
      usage: Array<{
        model: string | null;
        inputUsage: number;
        outputUsage: number;
        totalUsage: number;
        totalCost: number;
        countObservations: number;
        countTraces: number;
      }>;
    }
  >();

  for (const bucket of obsAgg.by_date?.buckets ?? []) {
    const date = bucket.key_as_string;
    const models = (bucket.by_model?.buckets ?? []).map((mb) => ({
      model: mb.key === "__none__" ? null : mb.key,
      inputUsage: Number(mb.input_usage?.value ?? 0),
      outputUsage: Number(mb.output_usage?.value ?? 0),
      totalUsage: Number(mb.total_usage?.value ?? 0),
      totalCost: Number(mb.total_cost?.value ?? 0),
      countObservations: mb.doc_count,
      countTraces: Number(mb.trace_count?.value ?? 0),
    }));

    obsMap.set(date, {
      countObservations: bucket.doc_count,
      totalCost: Number(bucket.total_cost?.value ?? 0),
      usage: models,
    });
  }

  const tracesMap = new Map<string, number>();
  for (const bucket of tracesAgg.by_date?.buckets ?? []) {
    tracesMap.set(bucket.key_as_string, bucket.doc_count);
  }

  // Merge all dates
  const allDates = new Set([...obsMap.keys(), ...tracesMap.keys()]);
  let results = [...allDates]
    .sort((a, b) => b.localeCompare(a)) // desc
    .map((date) => {
      const obs = obsMap.get(date);
      return {
        date,
        countTraces: tracesMap.get(date) ?? 0,
        countObservations: obs?.countObservations ?? 0,
        totalCost: obs?.totalCost ?? 0,
        usage: obs?.usage ?? [],
      };
    });

  // Apply pagination
  if (props.page !== undefined && props.limit !== undefined) {
    const offset = (props.page - 1) * props.limit;
    results = results.slice(offset, offset + props.limit);
  }

  return results;
};

// ---------------------------------------------------------------------------
// b) getDailyMetricsCountES
// ---------------------------------------------------------------------------

export const getDailyMetricsCountES = async (props: QueryType) => {
  const tracesFilter = buildTracesFilter(props);

  interface CardinalityAgg {
    unique_dates: { value: number };
  }

  const agg = await aggregateES<CardinalityAgg>({
    index: ElasticsearchIndexNames.traces,
    body: {
      query: { bool: { filter: tracesFilter } },
      aggs: {
        unique_dates: {
          cardinality: {
            script: {
              source:
                "doc['timestamp'].value.toInstant().atZone(java.time.ZoneOffset.UTC).toLocalDate().toString()",
              lang: "painless",
            },
          },
        },
      },
    },
    tags: {
      feature: "tracing",
      type: "trace",
      kind: "daily_metrics_count",
      projectId: props.projectId,
    },
  });

  return agg.unique_dates?.value ?? 0;
};
