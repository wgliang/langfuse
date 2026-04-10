/**
 * Elasticsearch implementations of scores repository functions.
 * Each function mirrors its ClickHouse counterpart but uses ES Query DSL.
 */

import {
  ScoreDataTypeType,
  ScoreDomain,
  ScoreSourceType,
  LISTABLE_SCORE_TYPES,
  ListableScoreDataType,
} from "../../domain/scores";
import { FilterCondition, FilterState } from "../../types";
import {
  searchES,
  countES,
  aggregateES,
} from "../elasticsearch/repository-base";
import { ElasticsearchIndexNames } from "../elasticsearch/index-names";
import {
  convertClickhouseScoreToDomain,
} from "./scores_converters";
import { ScoreRecordReadType } from "./definitions";
import {
  EsFilterList,
  createEsFilterFromFilterState,
  getProjectIdEsFilter,
} from "../queries/es-dsl";
import {
  scoresColumnsTableUiColumnDefinitions,
} from "../tableMappings/mapScoresColumnsTable";
import { scoresTableCols } from "../../tableDefinitions/scoresTable";
import type { GetScoresForTracesProps, GetScoresForObservationsProps } from "./scores";

// ---------------------------------------------------------------------------
// Helper: Build standard scores bool filter
// ---------------------------------------------------------------------------

function buildProjectFilter(projectId: string): Record<string, unknown> {
  return { term: { project_id: projectId } };
}

function buildDataTypeFilter(
  dataTypes: readonly string[],
): Record<string, unknown> {
  return { terms: { data_type: [...dataTypes] } };
}

// ---------------------------------------------------------------------------
// a) getScoreByIdES
// ---------------------------------------------------------------------------

export async function getScoreByIdES({
  projectId,
  scoreId,
  source,
}: {
  projectId: string;
  scoreId: string;
  source?: ScoreSourceType;
}): Promise<ScoreDomain | undefined> {
  const filter: Record<string, unknown>[] = [
    buildProjectFilter(projectId),
    { term: { id: scoreId } },
  ];

  if (source) {
    filter.push({ term: { source } });
  }

  const rows = await searchES<ScoreRecordReadType>({
    index: ElasticsearchIndexNames.scores,
    body: {
      query: { bool: { filter } },
      sort: [{ event_ts: "desc" }],
    },
    size: 1,
    tags: { feature: "tracing", type: "score", kind: "byId", projectId },
  });

  return rows.map((row) => convertClickhouseScoreToDomain(row)).shift();
}

// ---------------------------------------------------------------------------
// b) getScoresByIdsES
// ---------------------------------------------------------------------------

export async function getScoresByIdsES(
  projectId: string,
  scoreIds: string[],
  source?: ScoreSourceType,
): Promise<ScoreDomain[]> {
  if (scoreIds.length === 0) return [];

  const filter: Record<string, unknown>[] = [
    buildProjectFilter(projectId),
    { terms: { id: scoreIds } },
    buildDataTypeFilter(LISTABLE_SCORE_TYPES),
  ];

  if (source) {
    filter.push({ term: { source } });
  }

  // ES upsert guarantees uniqueness by _id = project_id_id, so no collapse needed.
  const rows = await searchES<ScoreRecordReadType>({
    index: ElasticsearchIndexNames.scores,
    body: {
      query: { bool: { filter } },
      sort: [{ event_ts: "desc" }],
    },
    size: scoreIds.length,
    tags: { feature: "tracing", type: "score", kind: "byId", projectId },
  });

  return rows.map((row) => convertClickhouseScoreToDomain(row));
}

// ---------------------------------------------------------------------------
// c) getScoresForTracesES  (supports withCorrections via dataTypes param)
// ---------------------------------------------------------------------------

export async function getScoresForTracesES<
  ExcludeMetadata extends boolean,
  IncludeHasMetadata extends boolean,
>(
  props: GetScoresForTracesProps<ExcludeMetadata, IncludeHasMetadata> & {
    dataTypes?: readonly ScoreDataTypeType[];
  },
) {
  const {
    projectId,
    traceIds,
    level = "all",
    timestamp,
    dataTypes,
    limit,
    offset,
    excludeMetadata = false,
    includeHasMetadata = false,
  } = props;

  if (traceIds.length === 0) return [];

  const filter: Record<string, unknown>[] = [
    buildProjectFilter(projectId),
    { terms: { trace_id: traceIds } },
  ];

  if (dataTypes) {
    filter.push(buildDataTypeFilter(dataTypes));
  }

  if (timestamp) {
    // SCORE_TO_TRACE_OBSERVATIONS_INTERVAL = "INTERVAL 1 HOUR"
    const intervalMs = 1 * 60 * 60 * 1000; // 1 hour
    const cutoff = new Date(timestamp.getTime() - intervalMs);
    filter.push({ range: { timestamp: { gte: cutoff.toISOString() } } });
  }

  if (level === "trace") {
    // observation_id IS NULL
    filter.push({
      bool: { must_not: { exists: { field: "observation_id" } } },
    });
  } else if (level === "observation") {
    filter.push({ exists: { field: "observation_id" } });
  }

  const rows = await searchES<ScoreRecordReadType>({
    index: ElasticsearchIndexNames.scores,
    body: {
      query: { bool: { filter } },
      sort: [{ event_ts: "desc" }],
    },
    size: limit ?? 10000,
    from: offset ?? 0,
    tags: { feature: "tracing", type: "score", kind: "list", projectId },
  });

  const includeMetadataPayload = !excludeMetadata;
  return rows.map((row) => {
    const score = convertClickhouseScoreToDomain(
      {
        ...row,
        metadata: excludeMetadata ? {} : row.metadata,
      },
      includeMetadataPayload,
    );

    if (includeHasMetadata) {
      const meta = row.metadata ?? {};
      Object.assign(score, {
        hasMetadata: Object.keys(meta).length > 0,
      });
    }

    return score;
  });
}

// ---------------------------------------------------------------------------
// d) getScoresForObservationsES
// ---------------------------------------------------------------------------

export async function getScoresForObservationsES<
  ExcludeMetadata extends boolean,
  IncludeHasMetadata extends boolean,
>(
  props: GetScoresForObservationsProps<ExcludeMetadata, IncludeHasMetadata>,
) {
  const {
    projectId,
    observationIds,
    limit,
    offset,
    excludeMetadata = false,
    includeHasMetadata = false,
  } = props;

  if (observationIds.length === 0) return [];

  const filter: Record<string, unknown>[] = [
    buildProjectFilter(projectId),
    { terms: { observation_id: observationIds } },
    buildDataTypeFilter(LISTABLE_SCORE_TYPES),
  ];

  const rows = await searchES<ScoreRecordReadType>({
    index: ElasticsearchIndexNames.scores,
    body: {
      query: { bool: { filter } },
      sort: [{ event_ts: "desc" }],
    },
    size: limit ?? 10000,
    from: offset ?? 0,
    tags: { feature: "tracing", type: "score", kind: "list", projectId },
  });

  const includeMetadataPayload = !excludeMetadata;
  return rows.map((row) => ({
    ...convertClickhouseScoreToDomain(
      {
        ...row,
        metadata: excludeMetadata ? {} : row.metadata,
      },
      includeMetadataPayload,
    ),
    hasMetadata: (includeHasMetadata
      ? Object.keys(row.metadata ?? {}).length > 0
      : undefined) as IncludeHasMetadata extends true ? boolean : never,
  }));
}

// ---------------------------------------------------------------------------
// e) getScoresForSessionsES
// ---------------------------------------------------------------------------

export async function getScoresForSessionsES<
  ExcludeMetadata extends boolean,
  IncludeHasMetadata extends boolean,
>(props: {
  projectId: string;
  sessionIds: string[];
  limit?: number;
  offset?: number;
  excludeMetadata?: ExcludeMetadata;
  includeHasMetadata?: IncludeHasMetadata;
}) {
  const {
    projectId,
    sessionIds,
    limit,
    offset,
    excludeMetadata = false,
    includeHasMetadata = false,
  } = props;

  if (sessionIds.length === 0) return [];

  const filter: Record<string, unknown>[] = [
    buildProjectFilter(projectId),
    { terms: { session_id: sessionIds } },
    buildDataTypeFilter(LISTABLE_SCORE_TYPES),
  ];

  const rows = await searchES<ScoreRecordReadType>({
    index: ElasticsearchIndexNames.scores,
    body: {
      query: { bool: { filter } },
      sort: [{ event_ts: "desc" }],
    },
    size: limit ?? 10000,
    from: offset ?? 0,
    tags: { feature: "sessions", type: "score", kind: "list", projectId },
  });

  const includeMetadataPayload = !excludeMetadata;
  return rows.map((row) =>
    convertClickhouseScoreToDomain(row, includeMetadataPayload),
  );
}

// ---------------------------------------------------------------------------
// f) getScoresUiCountES
// ---------------------------------------------------------------------------

export async function getScoresUiCountES(props: {
  projectId: string;
  filter: FilterState;
}): Promise<number> {
  const { projectId, filter } = props;

  const { scoresFilter } = getProjectIdEsFilter(projectId);
  scoresFilter.push(
    ...createEsFilterFromFilterState(
      filter,
      scoresColumnsTableUiColumnDefinitions,
      scoresTableCols,
    ),
  );

  const scoresFilterResult = scoresFilter.apply();

  // Combine with data_type filter
  const combinedFilter: Record<string, unknown>[] = [
    scoresFilterResult.query,
    buildDataTypeFilter(LISTABLE_SCORE_TYPES),
  ];

  return countES({
    index: ElasticsearchIndexNames.scores,
    body: {
      query: { bool: { filter: combinedFilter } },
    },
    tags: { feature: "tracing", type: "score", kind: "count", projectId },
  });
}

// ---------------------------------------------------------------------------
// g) getScoresGroupedByNameSourceTypeES
// ---------------------------------------------------------------------------

export async function getScoresGroupedByNameSourceTypeES({
  projectId,
  filter,
  fromTimestamp,
  toTimestamp,
}: {
  projectId: string;
  filter: FilterCondition[];
  fromTimestamp?: Date;
  toTimestamp?: Date;
}): Promise<
  Array<{
    name: string;
    source: ScoreSourceType;
    dataType: ListableScoreDataType;
  }>
> {
  const mustFilters: Record<string, unknown>[] = [
    buildProjectFilter(projectId),
    buildDataTypeFilter(LISTABLE_SCORE_TYPES),
  ];

  // Add scores filter from filter state (excluding event filters)
  const esFilters = createEsFilterFromFilterState(
    filter,
    scoresColumnsTableUiColumnDefinitions,
    scoresTableCols,
  );
  const scoresOnlyFilters = esFilters.filter(
    (f) => !f.index.startsWith("events_"),
  );
  if (scoresOnlyFilters.length > 0) {
    const filterList = new EsFilterList(scoresOnlyFilters);
    mustFilters.push(filterList.apply().query);
  }

  if (fromTimestamp) {
    mustFilters.push({
      range: { timestamp: { gte: fromTimestamp.toISOString() } },
    });
  }
  if (toTimestamp) {
    mustFilters.push({
      range: { timestamp: { lte: toTimestamp.toISOString() } },
    });
  }

  // Use composite aggregation for name + source + data_type grouping
  type CompositeBucket = {
    key: { name: string; source: string; data_type: string };
    doc_count: number;
  };

  type AggResult = {
    group_by_name_source_type: {
      buckets: CompositeBucket[];
      after_key?: { name: string; source: string; data_type: string };
    };
  };

  const allBuckets: CompositeBucket[] = [];
  let afterKey: Record<string, string> | undefined;

  // Paginate through composite agg results
  do {
    const aggs: Record<string, unknown> = {
      group_by_name_source_type: {
        composite: {
          size: 1000,
          sources: [
            { name: { terms: { field: "name" } } },
            { source: { terms: { field: "source" } } },
            { data_type: { terms: { field: "data_type" } } },
          ],
          ...(afterKey ? { after: afterKey } : {}),
        },
      },
    };

    const result = await aggregateES<AggResult>({
      index: ElasticsearchIndexNames.scores,
      body: {
        query: { bool: { filter: mustFilters } },
        aggs,
      },
      tags: { feature: "tracing", type: "score", kind: "list", projectId },
    });

    const buckets = result.group_by_name_source_type.buckets;
    allBuckets.push(...buckets);
    afterKey = result.group_by_name_source_type.after_key as
      | Record<string, string>
      | undefined;
  } while (afterKey && allBuckets.length < 1000);

  // Sort by doc_count descending to match CH ORDER BY count() desc
  allBuckets.sort((a, b) => b.doc_count - a.doc_count);

  return allBuckets.slice(0, 1000).map((bucket) => ({
    name: bucket.key.name,
    source: bucket.key.source as ScoreSourceType,
    dataType: bucket.key.data_type as ListableScoreDataType,
  }));
}

// ---------------------------------------------------------------------------
// h) getNumericScoresGroupedByNameES
// ---------------------------------------------------------------------------

export async function getNumericScoresGroupedByNameES(
  projectId: string,
  filter?: FilterState,
): Promise<Array<{ name: string }>> {
  const mustFilters: Record<string, unknown>[] = [
    buildProjectFilter(projectId),
    { terms: { data_type: ["NUMERIC", "BOOLEAN"] } },
  ];

  if (filter) {
    const esFilters = createEsFilterFromFilterState(
      filter,
      scoresColumnsTableUiColumnDefinitions,
      scoresTableCols,
    );
    if (esFilters.length > 0) {
      const filterList = new EsFilterList(esFilters);
      mustFilters.push(filterList.apply().query);
    }
  }

  type AggResult = {
    names: {
      buckets: Array<{ key: string; doc_count: number }>;
    };
  };

  const result = await aggregateES<AggResult>({
    index: ElasticsearchIndexNames.scores,
    body: {
      query: { bool: { filter: mustFilters } },
      aggs: {
        names: {
          terms: {
            field: "name",
            size: 1000,
            order: { _count: "desc" },
          },
        },
      },
    },
    tags: { feature: "tracing", type: "score", kind: "list", projectId },
  });

  return result.names.buckets.map((bucket) => ({
    name: bucket.key,
  }));
}

// ---------------------------------------------------------------------------
// i) getCategoricalScoresGroupedByNameES
// ---------------------------------------------------------------------------

export async function getCategoricalScoresGroupedByNameES(
  projectId: string,
  filter?: FilterState,
): Promise<Array<{ label: string; values: string[] }>> {
  const mustFilters: Record<string, unknown>[] = [
    buildProjectFilter(projectId),
    { term: { data_type: "CATEGORICAL" } },
  ];

  if (filter) {
    const esFilters = createEsFilterFromFilterState(
      filter,
      scoresColumnsTableUiColumnDefinitions,
      scoresTableCols,
    );
    if (esFilters.length > 0) {
      const filterList = new EsFilterList(esFilters);
      mustFilters.push(filterList.apply().query);
    }
  }

  type AggResult = {
    names: {
      buckets: Array<{
        key: string;
        doc_count: number;
        values: { buckets: Array<{ key: string }> };
      }>;
    };
  };

  const result = await aggregateES<AggResult>({
    index: ElasticsearchIndexNames.scores,
    body: {
      query: { bool: { filter: mustFilters } },
      aggs: {
        names: {
          terms: {
            field: "name",
            size: 1000,
            order: { _count: "desc" },
          },
          aggs: {
            values: {
              terms: {
                field: "string_value",
                size: 1000,
              },
            },
          },
        },
      },
    },
    tags: { feature: "tracing", type: "score", kind: "list", projectId },
  });

  return result.names.buckets.map((bucket) => ({
    label: bucket.key,
    values: bucket.values.buckets.map((v) => v.key),
  }));
}

// ---------------------------------------------------------------------------
// j) searchExistingAnnotationScoreES
// ---------------------------------------------------------------------------

export async function searchExistingAnnotationScoreES(
  projectId: string,
  observationId: string | null,
  traceId: string | null,
  sessionId: string | null,
  name: string | undefined,
  configId: string | undefined,
  dataType: ScoreDataTypeType,
): Promise<ScoreDomain | undefined> {
  if (!name && !configId) {
    throw new Error("Either name or configId (or both) must be provided.");
  }

  const filter: Record<string, unknown>[] = [
    buildProjectFilter(projectId),
    { term: { source: "ANNOTATION" } },
    { term: { data_type: dataType } },
  ];

  // trace_id: match value or match null/missing
  if (traceId) {
    filter.push({ term: { trace_id: traceId } });
  } else {
    filter.push({
      bool: { must_not: { exists: { field: "trace_id" } } },
    });
  }

  // observation_id
  if (observationId) {
    filter.push({ term: { observation_id: observationId } });
  } else {
    filter.push({
      bool: { must_not: { exists: { field: "observation_id" } } },
    });
  }

  // session_id
  if (sessionId) {
    filter.push({ term: { session_id: sessionId } });
  } else {
    filter.push({
      bool: { must_not: { exists: { field: "session_id" } } },
    });
  }

  // name OR configId
  const shouldClauses: Record<string, unknown>[] = [];
  if (name) {
    shouldClauses.push({ term: { name } });
  }
  if (configId) {
    shouldClauses.push({ term: { config_id: configId } });
  }
  filter.push({
    bool: { should: shouldClauses, minimum_should_match: 1 },
  });

  const rows = await searchES<ScoreRecordReadType>({
    index: ElasticsearchIndexNames.scores,
    body: {
      query: { bool: { filter } },
      sort: [{ event_ts: "desc" }],
    },
    size: 1,
    tags: { feature: "tracing", type: "score", kind: "list", projectId },
  });

  return rows.map((row) => convertClickhouseScoreToDomain(row)).shift();
}
