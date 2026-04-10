import {
  searchES,
  countES,
} from "@langfuse/shared/src/server/elasticsearch/repository-base";
import { ElasticsearchIndexNames } from "@langfuse/shared/src/server/elasticsearch/index-names";
import {
  createEsFilterFromFilterState,
  EsFilterList,
  EsStringFilter,
  EsDateTimeFilter,
  EsStringOptionsFilter,
  EsArrayOptionsFilter,
  orderByToEsSort,
} from "@langfuse/shared/src/server/queries/es-dsl";
import {
  type TraceRecordReadType,
  convertClickhouseTracesListToDomain,
  tracesTableUiColumnDefinitions,
  deriveFilters,
  createPublicApiTracesColumnMapping,
} from "@langfuse/shared/src/server";
import {
  type OrderByState,
  type FilterState,
  tracesTableCols,
} from "@langfuse/shared";
import {
  TRACE_FIELD_GROUPS,
  type TraceFieldGroup,
} from "@/src/features/public-api/types/traces";
import type { TraceQueryType } from "./traces";

// ---------------------------------------------------------------------------
// ES-specific filter builder
// ---------------------------------------------------------------------------

function buildEsFilters(
  props: TraceQueryType,
  advancedFilters?: FilterState,
): Array<Record<string, unknown>> {
  const filterClauses: Array<Record<string, unknown>> = [
    { term: { project_id: props.projectId } },
  ];

  if (props.traceId) {
    filterClauses.push({ term: { id: props.traceId } });
  }
  if (props.userId) {
    filterClauses.push({ term: { user_id: props.userId } });
  }
  if (props.name) {
    filterClauses.push({ term: { name: props.name } });
  }
  if (props.sessionId) {
    filterClauses.push({ term: { session_id: props.sessionId } });
  }
  if (props.version) {
    filterClauses.push({ term: { version: props.version } });
  }
  if (props.release) {
    filterClauses.push({ term: { release: props.release } });
  }
  if (props.tags) {
    const tags = Array.isArray(props.tags) ? props.tags : [props.tags];
    // hasAll semantics: all tags must be present
    for (const tag of tags) {
      filterClauses.push({ term: { tags: tag } });
    }
  }
  if (props.environment) {
    const envs = Array.isArray(props.environment)
      ? props.environment
      : [props.environment];
    filterClauses.push({ terms: { environment: envs } });
  }
  if (props.fromTimestamp) {
    filterClauses.push({
      range: { timestamp: { gte: new Date(props.fromTimestamp).toISOString() } },
    });
  }
  if (props.toTimestamp) {
    filterClauses.push({
      range: { timestamp: { lt: new Date(props.toTimestamp).toISOString() } },
    });
  }

  // Advanced filters via ES DSL factory
  if (advancedFilters && advancedFilters.length > 0) {
    const esFilters = createEsFilterFromFilterState(
      advancedFilters,
      tracesTableUiColumnDefinitions,
      tracesTableCols,
    );
    if (esFilters.length > 0) {
      const esFilterResult = new EsFilterList(esFilters).apply();
      filterClauses.push(esFilterResult.query);
    }
  }

  return filterClauses;
}

// ---------------------------------------------------------------------------
// OrderBy columns for ES (mirrors CH orderByColumns)
// ---------------------------------------------------------------------------

const esOrderByColumns = [
  "id",
  "timestamp",
  "name",
  "userId",
  "release",
  "version",
  "public",
  "bookmarked",
  "sessionId",
].map((name) => ({
  uiTableName: name,
  uiTableId: name,
  clickhouseTableName: "traces",
  clickhouseSelect:
    name === "userId"
      ? "user_id"
      : name === "sessionId"
        ? "session_id"
        : name,
  queryPrefix: undefined as string | undefined,
}));

// ---------------------------------------------------------------------------
// a) generateTracesForPublicApiES
// ---------------------------------------------------------------------------

export const generateTracesForPublicApiES = async ({
  props,
  advancedFilters,
  orderBy,
}: {
  props: TraceQueryType;
  advancedFilters?: FilterState;
  orderBy: OrderByState;
}) => {
  const requestedFields = props.fields ?? TRACE_FIELD_GROUPS;
  const includeIO = requestedFields.includes("io");
  const includeScores = requestedFields.includes("scores");
  const includeObservations = requestedFields.includes("observations");
  const includeMetrics = requestedFields.includes("metrics");

  const filterClauses = buildEsFilters(props, advancedFilters);

  // Build sort
  const esSort = orderByToEsSort(orderBy ? [orderBy] : [], esOrderByColumns);
  const sort =
    esSort.length > 0 ? esSort : [{ timestamp: "desc" as const }];

  // Build _source excludes for performance
  const sourceExcludes: string[] = [];
  if (!includeIO) {
    sourceExcludes.push("input", "output", "metadata");
  }

  // Pagination
  const size = props.limit ?? 50;
  const from =
    props.page !== undefined && props.limit !== undefined
      ? (props.page - 1) * props.limit
      : 0;

  const records = await searchES<
    TraceRecordReadType & {
      _obs_latency_ms?: number;
      _obs_usage_details?: Record<string, number>;
      _obs_cost_details?: Record<string, number>;
      totalCost?: number;
      latency?: number;
      htmlPath?: string;
    }
  >({
    index: ElasticsearchIndexNames.traces,
    body: {
      query: {
        bool: {
          filter: filterClauses,
        },
      },
      sort,
      ...(sourceExcludes.length > 0
        ? { _source: { excludes: sourceExcludes } }
        : {}),
    },
    size,
    from,
    tags: {
      feature: "tracing",
      type: "trace",
      kind: "public-api",
      projectId: props.projectId,
    },
  });

  // Map denormalized fields to match the expected format
  const mapped = records.map((record) => {
    const totalCost =
      includeMetrics && record._obs_cost_details
        ? Object.values(record._obs_cost_details).reduce(
            (sum, v) => sum + (v ?? 0),
            0,
          )
        : 0;
    const latency =
      includeMetrics && record._obs_latency_ms != null
        ? record._obs_latency_ms / 1000
        : 0;

    return {
      ...record,
      totalCost,
      latency,
      observations: [] as string[], // ES traces don't store observation IDs list
      scores: [] as string[], // ES traces don't store score IDs list
      htmlPath: `/project/${record.project_id}/traces/${record.id}`,
    };
  });

  return convertClickhouseTracesListToDomain(mapped, {
    metrics: includeMetrics,
    scores: includeScores,
    observations: includeObservations,
  });
};

// ---------------------------------------------------------------------------
// b) getTracesCountForPublicApiES
// ---------------------------------------------------------------------------

export const getTracesCountForPublicApiES = async ({
  props,
  advancedFilters,
}: {
  props: TraceQueryType;
  advancedFilters?: FilterState;
}) => {
  const filterClauses = buildEsFilters(props, advancedFilters);

  const count = await countES({
    index: ElasticsearchIndexNames.traces,
    body: {
      query: {
        bool: {
          filter: filterClauses,
        },
      },
    },
    tags: {
      feature: "tracing",
      type: "trace",
      kind: "count",
      projectId: props.projectId,
    },
  });

  return count;
};
