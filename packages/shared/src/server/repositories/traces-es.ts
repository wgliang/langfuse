import { TraceRecordReadType } from "./definitions";
import { convertClickhouseToDomain } from "./traces_converters";
import {
  searchES,
  countES,
  aggregateES,
} from "../elasticsearch/repository-base";
import { ElasticsearchIndexNames } from "../elasticsearch/index-names";
import { FilterState } from "../../types";
import { UiColumnMappings, ColumnDefinition } from "../../tableDefinitions";
import { tracesTableUiColumnDefinitions } from "../tableMappings/mapTracesTable";
import { tracesTableCols } from "../../tableDefinitions/tracesTable";
import {
  createEsFilterFromFilterState,
  EsFilterList,
} from "../queries/es-dsl";
import { RenderingProps, DEFAULT_RENDERING_PROPS } from "../utils/rendering";
import { PreferredClickhouseService } from "../clickhouse/client";
import { ClickHouseClientConfigOptions } from "@clickhouse/client";
import { recordDistribution } from "../instrumentation";
import { prisma } from "../../db";
import { traceException } from "../instrumentation";
import { logger } from "../logger";

// Inline type to avoid circular import with traces.ts
export type GroupedTracesQueryPropES = {
  projectId: string;
  filter: FilterState;
  columns?: UiColumnMappings;
  columnDefinitions?: ColumnDefinition[];
};

// ---------------------------------------------------------------------------
// a) getTraceByIdES
// ---------------------------------------------------------------------------

export const getTraceByIdES = async ({
  traceId,
  projectId,
  timestamp,
  fromTimestamp,
  renderingProps = DEFAULT_RENDERING_PROPS,
  excludeInputOutput = false,
  excludeMetadata = false,
}: {
  traceId: string;
  projectId: string;
  timestamp?: Date;
  fromTimestamp?: Date;
  renderingProps?: RenderingProps;
  clickhouseFeatureTag?: string;
  preferredClickhouseService?: PreferredClickhouseService;
  excludeInputOutput?: boolean;
  excludeMetadata?: boolean;
}) => {
  const filter: Array<Record<string, unknown>> = [
    { term: { id: traceId } },
    { term: { project_id: projectId } },
  ];

  if (timestamp) {
    filter.push({
      range: {
        timestamp: {
          gte: new Date(
            timestamp.getTime() - 24 * 60 * 60 * 1000,
          ).toISOString(),
          lte: new Date(
            timestamp.getTime() + 24 * 60 * 60 * 1000,
          ).toISOString(),
        },
      },
    });
  }

  if (fromTimestamp) {
    filter.push({
      range: { timestamp: { gte: fromTimestamp.toISOString() } },
    });
  }

  // Build _source_excludes for fields we don't need
  const sourceExcludes: string[] = [];
  if (excludeInputOutput) {
    sourceExcludes.push("input", "output");
  }
  if (excludeMetadata) {
    sourceExcludes.push("metadata");
  }

  const records = await searchES<TraceRecordReadType>({
    index: ElasticsearchIndexNames.traces,
    body: {
      query: {
        bool: {
          filter,
        },
      },
      sort: [{ event_ts: "desc" }],
      size: 1,
      ...(sourceExcludes.length > 0
        ? { _source: { excludes: sourceExcludes } }
        : {}),
    },
  });

  // For excluded fields, set defaults so the record conforms to the type
  const normalized = records.map((record) => ({
    ...record,
    ...(excludeInputOutput ? { input: "", output: "" } : {}),
    ...(excludeMetadata ? { metadata: {} } : {}),
  }));

  const res = normalized.map((record) =>
    convertClickhouseToDomain(record, renderingProps),
  );

  res.forEach((trace) => {
    recordDistribution(
      "langfuse.query_by_id_age",
      new Date().getTime() - trace.timestamp.getTime(),
      {
        table: "traces",
      },
    );
  });

  return res.shift();
};

// ---------------------------------------------------------------------------
// b) getTracesByIdsES
// ---------------------------------------------------------------------------

export const getTracesByIdsES = async (
  traceIds: string[],
  projectId: string,
  timestamp?: Date,
  _clickhouseConfigs?: ClickHouseClientConfigOptions | undefined,
) => {
  const filter: Array<Record<string, unknown>> = [
    { terms: { id: traceIds } },
    { term: { project_id: projectId } },
  ];

  if (timestamp) {
    filter.push({
      range: { timestamp: { gte: timestamp.toISOString() } },
    });
  }

  const records = await searchES<TraceRecordReadType>({
    index: ElasticsearchIndexNames.traces,
    body: {
      query: {
        bool: {
          filter,
        },
      },
      sort: [{ event_ts: "desc" }],
      collapse: { field: "id" },
      size: traceIds.length,
    },
  });

  return records.map((record) =>
    convertClickhouseToDomain(record, DEFAULT_RENDERING_PROPS),
  );
};

// ---------------------------------------------------------------------------
// c) getTracesBySessionIdES
// ---------------------------------------------------------------------------

export const getTracesBySessionIdES = async (
  projectId: string,
  sessionIds: string[],
  timestamp?: Date,
) => {
  const filter: Array<Record<string, unknown>> = [
    { terms: { session_id: sessionIds } },
    { term: { project_id: projectId } },
  ];

  if (timestamp) {
    filter.push({
      range: { timestamp: { gte: timestamp.toISOString() } },
    });
  }

  const records = await searchES<TraceRecordReadType>({
    index: ElasticsearchIndexNames.traces,
    body: {
      query: {
        bool: {
          filter,
        },
      },
      sort: [{ event_ts: "desc" }],
      collapse: { field: "id" },
      size: 10000,
    },
  });

  const traces = records.map((record) =>
    convertClickhouseToDomain(record, DEFAULT_RENDERING_PROPS),
  );

  traces.forEach((trace) => {
    recordDistribution(
      "langfuse.traces_by_session_id_age",
      new Date().getTime() - trace.timestamp.getTime(),
    );
  });

  return traces;
};

// ---------------------------------------------------------------------------
// d) hasAnyTraceES
// ---------------------------------------------------------------------------

export const hasAnyTraceES = async (projectId: string) => {
  // Check PostgreSQL flag first — once set, it's never reverted
  try {
    const project = await prisma.project.findUnique({
      where: { id: projectId },
      select: { hasTraces: true },
    });
    if (project?.hasTraces) {
      return true;
    }
  } catch (error) {
    traceException(error);
    logger.error("Failed to read hasTraces flag from PostgreSQL", {
      projectId,
      error,
    });
  }

  const count = await countES({
    index: ElasticsearchIndexNames.traces,
    body: {
      query: {
        bool: {
          filter: [{ term: { project_id: projectId } }],
        },
      },
    },
  });

  const result = count > 0;

  // Persist positive result in PostgreSQL
  if (result) {
    try {
      await prisma.project.updateMany({
        where: { id: projectId, hasTraces: false },
        data: { hasTraces: true },
      });
    } catch (error) {
      traceException(error);
      logger.error("Failed to persist hasTraces flag to PostgreSQL", {
        projectId,
        error,
      });
    }
  }

  return result;
};

// ---------------------------------------------------------------------------
// e) getTracesGroupedByNameES
// ---------------------------------------------------------------------------

export const getTracesGroupedByNameES = async (
  projectId: string,
  tableDefinitions: UiColumnMappings = tracesTableUiColumnDefinitions,
  timestampFilter?: FilterState,
) => {
  const filterClauses: Array<Record<string, unknown>> = [
    { term: { project_id: projectId } },
    { exists: { field: "name" } },
  ];

  if (timestampFilter) {
    const esFilters = createEsFilterFromFilterState(
      timestampFilter,
      tableDefinitions,
    );
    const esFilterList = new EsFilterList(esFilters);
    const esFilterResult = esFilterList.apply();
    filterClauses.push(esFilterResult.query);
  }

  interface NameAgg {
    group_by_name: {
      buckets: Array<{ key: string; doc_count: number }>;
    };
  }

  const agg = await aggregateES<NameAgg>({
    index: ElasticsearchIndexNames.traces,
    body: {
      query: {
        bool: {
          filter: filterClauses,
        },
      },
      aggs: {
        group_by_name: {
          terms: {
            field: "name",
            size: 1000,
            order: { _count: "desc" },
          },
        },
      },
    },
  });

  return (agg.group_by_name?.buckets ?? []).map((bucket) => ({
    name: bucket.key,
    count: String(bucket.doc_count),
  }));
};

// ---------------------------------------------------------------------------
// f) getTracesGroupedByTagsES
// ---------------------------------------------------------------------------

export const getTracesGroupedByTagsES = async (
  props: GroupedTracesQueryPropES,
) => {
  const { projectId, filter, columns, columnDefinitions } = props;

  const filterClauses: Array<Record<string, unknown>> = [
    { term: { project_id: projectId } },
  ];

  const esFilters = createEsFilterFromFilterState(
    filter,
    columns ?? tracesTableUiColumnDefinitions,
    columnDefinitions ?? tracesTableCols,
  );
  if (esFilters.length > 0) {
    const esFilterResult = new EsFilterList(esFilters).apply();
    filterClauses.push(esFilterResult.query);
  }

  interface TagsAgg {
    group_by_tags: {
      buckets: Array<{ key: string; doc_count: number }>;
    };
  }

  const agg = await aggregateES<TagsAgg>({
    index: ElasticsearchIndexNames.traces,
    body: {
      query: {
        bool: {
          filter: filterClauses,
        },
      },
      aggs: {
        group_by_tags: {
          terms: {
            field: "tags",
            size: 1000,
          },
        },
      },
    },
  });

  return (agg.group_by_tags?.buckets ?? []).map((bucket) => ({
    value: bucket.key,
  }));
};

// ---------------------------------------------------------------------------
// g) getTracesGroupedByUsersES
// ---------------------------------------------------------------------------

export const getTracesGroupedByUsersES = async (
  projectId: string,
  filter: FilterState,
  searchQuery?: string,
  limit?: number,
  offset?: number,
  columns?: UiColumnMappings,
  columnDefinitions?: ColumnDefinition[],
) => {
  const filterClauses: Array<Record<string, unknown>> = [
    { term: { project_id: projectId } },
    { exists: { field: "user_id" } },
    {
      bool: {
        must_not: { term: { user_id: "" } },
      },
    },
  ];

  const esFilters = createEsFilterFromFilterState(
    filter,
    columns ?? tracesTableUiColumnDefinitions,
    columnDefinitions ?? tracesTableCols,
  );
  if (esFilters.length > 0) {
    const esFilterResult = new EsFilterList(esFilters).apply();
    filterClauses.push(esFilterResult.query);
  }

  if (searchQuery) {
    filterClauses.push({
      query_string: {
        query: `*${searchQuery}*`,
        fields: ["id", "name", "user_id", "session_id"],
      },
    });
  }

  interface UsersAgg {
    group_by_user: {
      buckets: Array<{ key: string; doc_count: number }>;
    };
  }

  const aggSize = limit ?? 1000;

  const agg = await aggregateES<UsersAgg>({
    index: ElasticsearchIndexNames.traces,
    body: {
      query: {
        bool: {
          filter: filterClauses,
        },
      },
      aggs: {
        group_by_user: {
          terms: {
            field: "user_id",
            size: aggSize + (offset ?? 0),
            order: { _count: "desc" },
          },
        },
      },
    },
  });

  let buckets = agg.group_by_user?.buckets ?? [];

  // Apply offset manually since ES terms aggregation doesn't have native offset
  if (offset !== undefined) {
    buckets = buckets.slice(offset);
  }

  if (limit !== undefined) {
    buckets = buckets.slice(0, limit);
  }

  return buckets.map((bucket) => ({
    user: bucket.key,
    count: String(bucket.doc_count),
  }));
};

// ---------------------------------------------------------------------------
// h) getTracesGroupedBySessionIdES
// ---------------------------------------------------------------------------

export const getTracesGroupedBySessionIdES = async (
  projectId: string,
  filter: FilterState,
  searchQuery?: string,
  limit?: number,
  offset?: number,
  columns?: UiColumnMappings,
  columnDefinitions?: ColumnDefinition[],
) => {
  const filterClauses: Array<Record<string, unknown>> = [
    { term: { project_id: projectId } },
    { exists: { field: "session_id" } },
    {
      bool: {
        must_not: { term: { session_id: "" } },
      },
    },
  ];

  const esFilters = createEsFilterFromFilterState(
    filter,
    columns ?? tracesTableUiColumnDefinitions,
    columnDefinitions ?? tracesTableCols,
  );
  if (esFilters.length > 0) {
    const esFilterResult = new EsFilterList(esFilters).apply();
    filterClauses.push(esFilterResult.query);
  }

  if (searchQuery) {
    filterClauses.push({
      query_string: {
        query: `*${searchQuery}*`,
        fields: ["id", "name", "user_id", "session_id"],
      },
    });
  }

  interface SessionAgg {
    group_by_session: {
      buckets: Array<{ key: string; doc_count: number }>;
    };
  }

  const aggSize = limit ?? 1000;

  const agg = await aggregateES<SessionAgg>({
    index: ElasticsearchIndexNames.traces,
    body: {
      query: {
        bool: {
          filter: filterClauses,
        },
      },
      aggs: {
        group_by_session: {
          terms: {
            field: "session_id",
            size: aggSize + (offset ?? 0),
            order: { _count: "desc" },
          },
        },
      },
    },
  });

  let buckets = agg.group_by_session?.buckets ?? [];

  if (offset !== undefined) {
    buckets = buckets.slice(offset);
  }

  if (limit !== undefined) {
    buckets = buckets.slice(0, limit);
  }

  return buckets.map((bucket) => ({
    session_id: bucket.key,
    count: String(bucket.doc_count),
  }));
};
