import { OrderByState } from "../../interfaces/orderBy";
import { tracesTableUiColumnDefinitions } from "../tableMappings";
import { tracesTableCols } from "../../tableDefinitions/tracesTable";
import { FilterState } from "../../types";
import { searchES, countES } from "../elasticsearch/repository-base";
import { ElasticsearchIndexNames } from "../elasticsearch/index-names";
import {
  createEsFilterFromFilterState,
  EsFilterList,
  EsStringFilter,
  orderByToEsSort,
} from "../queries/es-dsl";
import {
  parseClickhouseUTCDateTimeFormat,
} from "../repositories";
import { ObservationLevelType } from "../../domain";
import { TracingSearchType } from "../../interfaces/search";
import {
  type TracesTableReturnType,
  type TracesMetricsUiReturnType,
  type TracesTableMetricsClickhouseReturnType,
  type FetchTracesTableProps,
  convertToUiTableRows,
  convertToUITableMetrics,
} from "./traces-ui-table-service";

// ---------------------------------------------------------------------------
// ES-native return type for metrics (maps to denormalized fields in traces index)
// ---------------------------------------------------------------------------

interface TracesMetricsEsRawType {
  id: string;
  project_id: string;
  timestamp: string;
  _obs_count: number | null;
  _obs_latency_ms: number | null;
  _obs_usage_details: Record<string, number>;
  _obs_cost_details: Record<string, number>;
  _obs_level: ObservationLevelType | null;
  _obs_error_count: number | null;
  _obs_warning_count: number | null;
  _obs_default_count: number | null;
  _obs_debug_count: number | null;
  _scores_avg: Array<{ name: string; value: number }>;
  _score_categories: string[];
  public: boolean;
}

// ---------------------------------------------------------------------------
// Convert ES denormalized metrics to the shape expected by convertToUITableMetrics
// ---------------------------------------------------------------------------

function convertEsMetricsToClickhouseShape(
  row: TracesMetricsEsRawType,
): TracesTableMetricsClickhouseReturnType {
  return {
    id: row.id,
    project_id: row.project_id,
    timestamp: new Date(row.timestamp),
    level: row._obs_level ?? "DEFAULT",
    observation_count: row._obs_count ?? 0,
    // ES stores latency in ms, CH version stores seconds as string
    latency:
      row._obs_latency_ms != null
        ? String(row._obs_latency_ms / 1000)
        : null,
    usage_details: row._obs_usage_details ?? {},
    cost_details: row._obs_cost_details ?? {},
    // ES stores { name, value }, CH stores { name, avg_value }
    scores_avg: (row._scores_avg ?? []).map((s) => ({
      name: s.name,
      avg_value: s.value,
    })),
    error_count: row._obs_error_count ?? 0,
    warning_count: row._obs_warning_count ?? 0,
    default_count: row._obs_default_count ?? 0,
    debug_count: row._obs_debug_count ?? 0,
  };
}

// ---------------------------------------------------------------------------
// ES column mapping for traces UI table
// For ES, observations-based filters target denormalized _obs_* fields,
// and scores-based filters target _scores_avg / _score_categories.
// We create a modified column mapping where clickhouseTableName is "traces"
// so that ES filter builder routes them to the traces index.
// ---------------------------------------------------------------------------

const tracesTableEsColumnDefinitions = tracesTableUiColumnDefinitions.map(
  (col) => {
    // Map observations fields to ES denormalized _obs_* fields
    if (col.clickhouseTableName === "observations") {
      const fieldMap: Record<string, string> = {
        aggregated_level: "_obs_level",
        warning_count: "_obs_warning_count",
        error_count: "_obs_error_count",
        default_count: "_obs_default_count",
        debug_count: "_obs_debug_count",
        "latency_milliseconds / 1000": "_obs_latency_ms",
      };

      // Strip prefix for lookup
      let rawField = col.clickhouseSelect;
      if (col.queryPrefix) {
        rawField = rawField.replace(
          new RegExp(`^${col.queryPrefix}\\.`),
          "",
        );
      }

      const esField = fieldMap[rawField];
      if (esField) {
        return {
          ...col,
          clickhouseTableName: "traces" as const,
          clickhouseSelect: esField,
          queryPrefix: undefined,
        };
      }

      // For complex expressions (inputTokens, outputTokens, totalCost etc.)
      // map to the denormalized object fields
      if (
        col.uiTableId === "inputTokens" ||
        col.uiTableId === "outputTokens" ||
        col.uiTableId === "totalTokens" ||
        col.uiTableId === "tokens"
      ) {
        return {
          ...col,
          clickhouseTableName: "traces" as const,
          clickhouseSelect: "_obs_usage_details",
          queryPrefix: undefined,
        };
      }
      if (
        col.uiTableId === "inputCost" ||
        col.uiTableId === "outputCost" ||
        col.uiTableId === "totalCost"
      ) {
        return {
          ...col,
          clickhouseTableName: "traces" as const,
          clickhouseSelect: "_obs_cost_details",
          queryPrefix: undefined,
        };
      }

      // Fallback: prefix with _obs_ and route to traces
      return {
        ...col,
        clickhouseTableName: "traces" as const,
        clickhouseSelect: `_obs_${rawField}`,
        queryPrefix: undefined,
      };
    }

    // Map scores fields to ES denormalized fields
    if (col.clickhouseTableName === "scores") {
      if (
        col.uiTableId === "scores" ||
        col.uiTableId === "scores_avg"
      ) {
        return {
          ...col,
          clickhouseTableName: "traces" as const,
          clickhouseSelect: "_scores_avg",
          queryPrefix: undefined,
        };
      }
      if (col.uiTableId === "score_categories") {
        return {
          ...col,
          clickhouseTableName: "traces" as const,
          clickhouseSelect: "_score_categories",
          queryPrefix: undefined,
        };
      }
    }

    return col;
  },
);

// ---------------------------------------------------------------------------
// Build search condition for ES
// ---------------------------------------------------------------------------

function buildEsSearchQuery(
  searchQuery?: string,
  _searchType?: TracingSearchType[],
): Record<string, unknown> | null {
  if (!searchQuery) return null;

  return {
    query_string: {
      query: `*${searchQuery}*`,
      fields: ["id", "name", "user_id"],
      analyze_wildcard: true,
    },
  };
}

// ---------------------------------------------------------------------------
// Core generic function
// ---------------------------------------------------------------------------

async function getTracesTableGenericES(props: FetchTracesTableProps) {
  const {
    select,
    projectId,
    filter,
    orderBy,
    limit,
    page,
    searchQuery,
    searchType,
  } = props;

  // Build ES filters from FilterState using the ES-adapted column mapping
  const esFilters = createEsFilterFromFilterState(
    filter,
    tracesTableEsColumnDefinitions,
    tracesTableCols,
  );

  const filterList = new EsFilterList([
    new EsStringFilter({
      index: "traces",
      field: "project_id",
      operator: "=",
      value: projectId,
    }),
    ...esFilters,
  ]);

  const filterResult = filterList.apply();
  let query: Record<string, unknown> = filterResult.query;

  // Add search condition if present
  const searchClause = buildEsSearchQuery(searchQuery, searchType);
  if (searchClause) {
    query = {
      bool: {
        must: [query, searchClause],
      },
    };
  }

  // Build sort. For ES, we map the orderBy through our ES-adapted column defs.
  const sort = orderByToEsSort(orderBy, tracesTableEsColumnDefinitions);

  const idx = ElasticsearchIndexNames;
  const offset = limit !== undefined && page !== undefined ? page * limit : 0;

  switch (select) {
    case "count": {
      const count = await countES({
        index: idx.traces,
        body: { query },
      });
      return [{ count: String(count) }];
    }

    case "rows": {
      const rows = await searchES<TracesTableReturnType>({
        index: idx.traces,
        body: {
          query,
          _source: [
            "id",
            "project_id",
            "timestamp",
            "tags",
            "bookmarked",
            "name",
            "release",
            "version",
            "user_id",
            "environment",
            "session_id",
            "public",
          ],
        },
        sort,
        size: limit,
        from: offset,
      });
      return rows;
    }

    case "metrics": {
      const rawMetrics = await searchES<TracesMetricsEsRawType>({
        index: idx.traces,
        body: {
          query,
          _source: [
            "id",
            "project_id",
            "timestamp",
            "_obs_count",
            "_obs_latency_ms",
            "_obs_usage_details",
            "_obs_cost_details",
            "_obs_level",
            "_obs_error_count",
            "_obs_warning_count",
            "_obs_default_count",
            "_obs_debug_count",
            "_scores_avg",
            "_score_categories",
            "public",
          ],
        },
        sort,
        size: limit,
        from: offset,
      });
      // Convert ES denormalized shape to CH-compatible shape
      return rawMetrics.map(convertEsMetricsToClickhouseShape);
    }

    case "identifiers": {
      const identifiers = await searchES<{
        id: string;
        project_id: string;
        timestamp: string;
      }>({
        index: idx.traces,
        body: {
          query,
          _source: ["id", "project_id", "timestamp"],
        },
        sort,
        size: limit,
        from: offset,
      });
      return identifiers.map((row) => ({
        id: row.id,
        projectId: row.project_id,
        timestamp: row.timestamp,
      }));
    }

    default:
      throw new Error(`Unknown select type: ${select}`);
  }
}

// ---------------------------------------------------------------------------
// Exported ES functions (mirror the CH versions)
// ---------------------------------------------------------------------------

export const getTracesTableCountES = async (props: {
  projectId: string;
  filter: FilterState;
  searchQuery?: string;
  searchType: TracingSearchType[];
  orderBy?: OrderByState;
  limit?: number;
  page?: number;
}) => {
  const countRows = await getTracesTableGenericES({
    select: "count",
    ...props,
  });

  const converted = countRows.map((row) => ({
    count: Number((row as { count: string }).count),
  }));

  return converted.length > 0 ? converted[0].count : 0;
};

export const getTracesTableMetricsES = async (props: {
  projectId: string;
  filter: FilterState;
  searchQuery?: string;
  orderBy?: OrderByState;
  limit?: number;
  page?: number;
}): Promise<Array<Omit<TracesMetricsUiReturnType, "scores">>> => {
  const metricsRows = (await getTracesTableGenericES({
    select: "metrics",
    ...props,
  })) as TracesTableMetricsClickhouseReturnType[];

  return metricsRows.map(convertToUITableMetrics);
};

export const getTracesTableES = async (p: {
  projectId: string;
  filter: FilterState;
  searchQuery?: string;
  searchType?: TracingSearchType[];
  orderBy?: OrderByState;
  limit?: number;
  page?: number;
}) => {
  const rows = (await getTracesTableGenericES({
    select: "rows",
    ...p,
  })) as TracesTableReturnType[];

  return rows.map(convertToUiTableRows);
};

export const getTraceIdentifiersES = async (props: {
  projectId: string;
  filter: FilterState;
  searchQuery?: string;
  searchType?: TracingSearchType[];
  orderBy?: OrderByState;
  limit?: number;
  page?: number;
}) => {
  const identifiers = (await getTracesTableGenericES({
    select: "identifiers",
    ...props,
  })) as Array<{ id: string; projectId: string; timestamp: string }>;

  return identifiers.map((row) => ({
    id: row.id,
    projectId: row.projectId,
    timestamp: parseClickhouseUTCDateTimeFormat(row.timestamp),
  }));
};
