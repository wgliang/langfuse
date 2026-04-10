import { type z } from "zod";
import type {
  QueryType,
  ViewDeclarationType,
  metricAggregations,
  granularities,
  ViewVersion,
  views,
} from "../types";
import {
  query as queryModel,
  getValidAggregationsForMeasureType,
} from "../types";
import { getViewDeclaration } from "@/src/features/query/dataModel";
import {
  createEsFilterFromFilterState,
  EsFilterList,
  type EsFilter,
} from "@langfuse/shared/src/server/queries/es-dsl";
import {
  EsStringFilter,
  EsDateTimeFilter,
} from "@langfuse/shared/src/server/queries/es-dsl/es-filter";
import {
  getEsIndexName,
  type ElasticsearchIndexName,
} from "@langfuse/shared/src/server/elasticsearch/index-names";
import { InvalidRequestError } from "@langfuse/shared";
import { NULL_IF_EMPTY_RE } from "./nullIfEmptyFilter";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

type AppliedDimensionType = {
  field: string; // ES field name (e.g. "name", "user_id")
  alias: string; // Output alias (e.g. "name", "userId")
  type: string; // "string" | "string[]" | "number" | etc.
  isTimeDimension?: boolean;
  isMonthDimension?: boolean;
};

type AppliedMetricType = {
  field: string; // ES field name for the measure
  alias: string; // Output alias (e.g. "count", "latency")
  aggregation: z.infer<typeof metricAggregations>;
  measureName: string;
  type?: string;
};

// ---------------------------------------------------------------------------
// View → ES Index mapping
// ---------------------------------------------------------------------------

function viewToEsIndex(viewName: string): string {
  // Map view names to ES index logical names
  switch (viewName) {
    case "traces":
    case "events_traces":
      return getEsIndexName("traces");
    case "observations":
    case "events-observations":
    case "events_observations":
      return getEsIndexName("observations");
    case "scores":
    case "scores_numeric":
    case "scores_categorical":
      return getEsIndexName("scores");
    default:
      return getEsIndexName(viewName as ElasticsearchIndexName);
  }
}

// ---------------------------------------------------------------------------
// Dimension SQL → ES field mapping
// ---------------------------------------------------------------------------

/**
 * Extract the raw ES field name from a ClickHouse dimension SQL expression.
 * E.g. "traces.name" → "name", "nullIf(events_traces.user_id, '')" → "user_id"
 * "formatDateTime(traces.timestamp, '%Y-%m')" → "timestamp" (special handling)
 */
function dimensionSqlToEsField(sql: string): string {
  // Handle nullIf(table.column, '')
  const nullIfMatch = NULL_IF_EMPTY_RE.exec(sql);
  if (nullIfMatch) {
    return stripTablePrefix(nullIfMatch[1]);
  }

  // Handle formatDateTime(table.column, '%Y-%m') - month dimensions
  const formatMatch = /^formatDateTime\((.+?),\s*'.*?'\)$/.exec(sql);
  if (formatMatch) {
    return stripTablePrefix(formatMatch[1]);
  }

  // Handle COALESCE(...) — take the first argument's field
  if (sql.startsWith("COALESCE(")) {
    const inner = sql.slice("COALESCE(".length, sql.length - 1);
    // Find first simple field reference
    const firstArg = inner.split(",")[0].trim();
    return dimensionSqlToEsField(firstArg);
  }

  // Handle mapKeys(table.field) → field
  const mapKeysMatch = /^mapKeys\((.+?)\)$/.exec(sql);
  if (mapKeysMatch) {
    return stripTablePrefix(mapKeysMatch[1]);
  }

  // Simple table.column
  return stripTablePrefix(sql);
}

/**
 * Strip the table prefix from a column reference.
 * "traces.name" → "name", "scores_numeric.value" → "value"
 */
function stripTablePrefix(expr: string): string {
  const dotIdx = expr.indexOf(".");
  if (dotIdx >= 0) {
    return expr.slice(dotIdx + 1);
  }
  return expr;
}

/**
 * Extract ES field name from a measure SQL expression.
 * Examples:
 * - "count(*)" → null (use doc_count)
 * - "sum(observations.total_cost)" → "total_cost"
 * - "uniq(traces.user_id)" → "user_id"
 * - "any(value)" → "value"
 * - Complex expressions with @@AGG@@ templates → extract the field
 */
function measureSqlToEsField(sql: string): string | null {
  // count(*) or @@AGG@@(1) → doc_count
  if (sql === "count(*)" || /@@\w+@@\(1\)/.test(sql)) {
    return null;
  }

  // Simple aggregation: func(table.field) or func(field)
  const simpleAggMatch = /^\w+\(([^,)]+)\)$/.exec(sql);
  if (simpleAggMatch) {
    const inner = simpleAggMatch[1].trim();
    if (inner === "*" || inner === "1") return null;
    return stripTablePrefix(inner);
  }

  // Template with single field: @@AGG@@(table.field) or @@AGG1@@(table.field)
  const templateMatch = /@@\w+@@\(([^)]+)\)/.exec(sql);
  if (templateMatch) {
    const inner = templateMatch[1].trim();
    if (inner === "1") return null;
    return stripTablePrefix(inner);
  }

  // If we can't parse it, return the stripped version
  return stripTablePrefix(sql);
}

// ---------------------------------------------------------------------------
// EsQueryBuilder
// ---------------------------------------------------------------------------

export class EsQueryBuilder {
  private chartConfig?: { bins?: number; row_limit?: number };
  private version: ViewVersion;

  constructor(
    chartConfig?: { bins?: number; row_limit?: number },
    version: ViewVersion = "v1",
  ) {
    this.chartConfig = chartConfig;
    this.version = version;
  }

  private getViewDeclaration(
    viewName: z.infer<typeof views>,
  ): ViewDeclarationType {
    return getViewDeclaration(viewName, this.version);
  }

  private mapDimensions(
    dimensions: Array<{ field: string }>,
    view: ViewDeclarationType,
    timeDimension: QueryType["timeDimension"],
    fromTimestamp: string,
    toTimestamp: string,
  ): AppliedDimensionType[] {
    const result: AppliedDimensionType[] = [];

    for (const dimension of dimensions) {
      if (!(dimension.field in view.dimensions)) {
        throw new InvalidRequestError(
          `Invalid dimension ${dimension.field}. Must be one of ${Object.keys(view.dimensions)}`,
        );
      }
      const dim = view.dimensions[dimension.field];
      const esField = dimensionSqlToEsField(dim.sql);
      const alias = dim.alias ?? dimension.field;

      // Detect month dimensions (formatDateTime with %Y-%m)
      const isMonthDimension =
        dim.sql.includes("formatDateTime") && dim.sql.includes("%Y-%m");

      result.push({
        field: esField,
        alias,
        type: dim.type ?? "string",
        isMonthDimension,
      });
    }

    return result;
  }

  private mapMetrics(
    metrics: Array<{
      measure: string;
      aggregation: z.infer<typeof metricAggregations>;
    }>,
    view: ViewDeclarationType,
  ): AppliedMetricType[] {
    return metrics.map((metric) => {
      if (!(metric.measure in view.measures)) {
        throw new InvalidRequestError(
          `Invalid metric ${metric.measure}. Must be one of ${Object.keys(view.measures)}`,
        );
      }
      const measureDef = view.measures[metric.measure];
      const validAggs = getValidAggregationsForMeasureType(measureDef.type);
      if (!validAggs.includes(metric.aggregation)) {
        throw new InvalidRequestError(
          `Aggregation "${metric.aggregation}" is not valid for measure "${metric.measure}" (type: ${measureDef.type}). Valid aggregations: ${validAggs.join(", ")}`,
        );
      }

      const esField = measureSqlToEsField(measureDef.sql);

      return {
        field: esField ?? "_count", // null means use doc_count
        alias: measureDef.alias ?? metric.measure,
        aggregation: metric.aggregation,
        measureName: metric.measure,
        type: measureDef.type,
      };
    });
  }

  private determineTimeGranularity(
    fromTimestamp: string,
    toTimestamp: string,
  ): z.infer<typeof granularities> {
    const from = new Date(fromTimestamp);
    const to = new Date(toTimestamp);
    const diffMs = to.getTime() - from.getTime();
    const diffHours = diffMs / (1000 * 60 * 60);

    if (diffHours < 2) return "minute";
    else if (diffHours < 72) return "hour";
    else if (diffHours < 1440) return "day";
    else if (diffHours < 8760) return "week";
    else return "month";
  }

  private granularityToEsInterval(
    granularity: z.infer<typeof granularities>,
  ): { fixedInterval?: string; calendarInterval?: string } {
    switch (granularity) {
      case "minute":
        return { fixedInterval: "1m" };
      case "hour":
        return { fixedInterval: "1h" };
      case "day":
        return { calendarInterval: "1d" };
      case "week":
        return { calendarInterval: "1w" };
      case "month":
        return { calendarInterval: "1M" };
      default:
        return { calendarInterval: "1d" };
    }
  }

  /**
   * Build a single ES metric aggregation for a given metric.
   */
  private buildMetricAgg(
    metric: AppliedMetricType,
    aggKey: string,
  ): Record<string, unknown> {
    // count → use doc_count (no explicit aggregation needed)
    if (metric.aggregation === "count") {
      // For count, if the field is _count (count(*)), we use value_count on a field that always exists
      if (metric.field === "_count") {
        // doc_count is automatically available in bucket aggs.
        // For global (no bucket), we use a value_count on _id or just return total hits.
        return { [aggKey]: { value_count: { field: "_id" } } };
      }
      return { [aggKey]: { value_count: { field: metric.field } } };
    }

    switch (metric.aggregation) {
      case "sum":
        return { [aggKey]: { sum: { field: metric.field } } };
      case "avg":
        return { [aggKey]: { avg: { field: metric.field } } };
      case "max":
        return { [aggKey]: { max: { field: metric.field } } };
      case "min":
        return { [aggKey]: { min: { field: metric.field } } };
      case "p50":
        return {
          [aggKey]: {
            percentiles: { field: metric.field, percents: [50] },
          },
        };
      case "p75":
        return {
          [aggKey]: {
            percentiles: { field: metric.field, percents: [75] },
          },
        };
      case "p90":
        return {
          [aggKey]: {
            percentiles: { field: metric.field, percents: [90] },
          },
        };
      case "p95":
        return {
          [aggKey]: {
            percentiles: { field: metric.field, percents: [95] },
          },
        };
      case "p99":
        return {
          [aggKey]: {
            percentiles: { field: metric.field, percents: [99] },
          },
        };
      case "uniq":
        return {
          [aggKey]: { cardinality: { field: metric.field } },
        };
      case "histogram": {
        const bins = this.chartConfig?.bins ?? 10;
        // We'll use a histogram aggregation. The interval needs to be computed
        // from the data range, but since we don't have it upfront, use a
        // reasonable default. The caller can adjust.
        return {
          [aggKey]: {
            histogram: {
              field: metric.field,
              interval: 1, // Will be refined later if min/max stats are available
              min_doc_count: 0,
            },
          },
        };
      }
      default:
        throw new InvalidRequestError(
          `Invalid aggregation: ${metric.aggregation}`,
        );
    }
  }

  /**
   * Build the metric aggregation key name (matches CH output column naming).
   */
  private metricAggKey(metric: AppliedMetricType): string {
    return `${metric.aggregation}_${metric.alias}`;
  }

  /**
   * Build filters for the ES query from the QueryType filters + standard filters.
   */
  private buildFilters(
    query: QueryType,
    view: ViewDeclarationType,
    projectId: string,
  ): Record<string, unknown> {
    const filterList = new EsFilterList();

    // 1. Add project_id filter
    filterList.push(
      new EsStringFilter({
        index: view.name,
        field: "project_id",
        operator: "=",
        value: projectId,
      }),
    );

    // 2. Add time range filters
    const timeDimensionField = view.timeDimension;
    filterList.push(
      new EsDateTimeFilter({
        index: view.name,
        field: timeDimensionField,
        operator: ">=",
        value: new Date(query.fromTimestamp),
      }),
      new EsDateTimeFilter({
        index: view.name,
        field: timeDimensionField,
        operator: "<=",
        value: new Date(query.toTimestamp),
      }),
    );

    // 3. Add segment filters (e.g., data_type for score views)
    for (const segment of view.segments) {
      const segmentFilters = createEsFilterFromFilterState(
        [segment],
        [
          {
            uiTableName: segment.column,
            uiTableId: segment.column,
            clickhouseTableName: view.name,
            clickhouseSelect: segment.column,
            queryPrefix: "",
            type: segment.type,
          },
        ],
      );
      filterList.push(...segmentFilters);
    }

    // 4. Add user-provided filters
    if (query.filters && query.filters.length > 0) {
      const userFilterMappings = query.filters.map((filter) => {
        const dimension = view.dimensions[filter.column];
        let esField: string;
        let type: string;

        if (dimension) {
          esField = dimensionSqlToEsField(dimension.sql);
          type = dimension.type ?? "string";
        } else if (filter.column === view.timeDimension) {
          esField = view.timeDimension;
          type = "datetime";
        } else if (filter.column === "metadata") {
          esField = "metadata";
          type = "stringObject";
        } else if (filter.column.endsWith("Name") && "name" in view.dimensions) {
          esField = dimensionSqlToEsField(view.dimensions["name"].sql);
          type = "string";
        } else {
          throw new InvalidRequestError(
            `Invalid filter column ${filter.column}. Must be one of ${Object.keys(view.dimensions)} or ${view.timeDimension}`,
          );
        }

        return {
          uiTableName: filter.column,
          uiTableId: filter.column,
          clickhouseTableName: view.name,
          clickhouseSelect: esField,
          queryPrefix: "",
          type,
          emptyEqualsNull:
            dimension && NULL_IF_EMPTY_RE.test(dimension.sql) ? true : undefined,
        };
      });

      const userFilters = createEsFilterFromFilterState(
        query.filters,
        userFilterMappings,
      );
      filterList.push(...userFilters);
    }

    return filterList.apply().query;
  }

  /**
   * Build the complete ES query body.
   */
  public async build(
    query: QueryType,
    projectId: string,
  ): Promise<{
    index: string;
    body: Record<string, unknown>;
  }> {
    // Validate query
    const parseResult = queryModel.safeParse(query);
    if (!parseResult.success) {
      throw new InvalidRequestError(
        `Invalid query: ${JSON.stringify(parseResult.error.issues)}`,
      );
    }

    const view = this.getViewDeclaration(query.view);
    const index = viewToEsIndex(view.name);

    // Map dimensions and metrics
    const appliedDimensions = this.mapDimensions(
      query.dimensions,
      view,
      query.timeDimension,
      query.fromTimestamp,
      query.toTimestamp,
    );
    const appliedMetrics = this.mapMetrics(query.metrics, view);

    // Build filter query
    const filterQuery = this.buildFilters(query, view, projectId);

    // Determine time dimension handling
    const hasTimeDimension = !!query.timeDimension;
    let resolvedGranularity: z.infer<typeof granularities> | null = null;
    if (hasTimeDimension) {
      resolvedGranularity =
        query.timeDimension!.granularity === "auto"
          ? this.determineTimeGranularity(
              query.fromTimestamp,
              query.toTimestamp,
            )
          : query.timeDimension!.granularity;
    }

    // Build aggregation structure
    const aggs = this.buildAggregations(
      appliedDimensions,
      appliedMetrics,
      hasTimeDimension,
      resolvedGranularity,
      view,
      query,
    );

    const body: Record<string, unknown> = {
      size: 0, // We only care about aggregations
      query: filterQuery,
    };

    if (Object.keys(aggs).length > 0) {
      body.aggs = aggs;
    }

    return { index, body };
  }

  /**
   * Build the ES aggregation structure based on dimensions and metrics.
   */
  private buildAggregations(
    appliedDimensions: AppliedDimensionType[],
    appliedMetrics: AppliedMetricType[],
    hasTimeDimension: boolean,
    granularity: z.infer<typeof granularities> | null,
    view: ViewDeclarationType,
    query: QueryType,
  ): Record<string, unknown> {
    // Build metric sub-aggregations
    const metricAggs: Record<string, unknown> = {};
    for (const metric of appliedMetrics) {
      const aggKey = this.metricAggKey(metric);
      Object.assign(metricAggs, this.buildMetricAgg(metric, aggKey));
    }

    // No dimensions at all → global aggregation with metrics only
    if (appliedDimensions.length === 0 && !hasTimeDimension) {
      // If no metrics either, add a default count
      if (appliedMetrics.length === 0) {
        return { count: { value_count: { field: "_id" } } };
      }
      return metricAggs;
    }

    // Collect all dimension sources (regular + time)
    const allDimensionSources: Array<{
      key: string;
      aggDef: Record<string, unknown>;
    }> = [];

    // Add time dimension bucket
    if (hasTimeDimension && granularity) {
      const timeDimensionField = view.timeDimension;
      const intervalConfig = this.granularityToEsInterval(granularity);

      const dateHistogramConfig: Record<string, unknown> = {
        field: timeDimensionField,
        ...intervalConfig,
        min_doc_count: 0,
        extended_bounds: {
          min: query.fromTimestamp,
          max: query.toTimestamp,
        },
      };

      allDimensionSources.push({
        key: "time_dimension",
        aggDef: { date_histogram: dateHistogramConfig },
      });
    }

    // Add regular dimensions
    for (const dim of appliedDimensions) {
      if (dim.isMonthDimension) {
        // Month dimension → date_histogram with calendar_interval month
        allDimensionSources.push({
          key: dim.alias,
          aggDef: {
            date_histogram: {
              field: dim.field,
              calendar_interval: "1M",
              format: "yyyy-MM",
              min_doc_count: 0,
            },
          },
        });
      } else if (dim.type === "string[]") {
        // Array fields → terms aggregation (ES handles multi-value fields natively)
        allDimensionSources.push({
          key: dim.alias,
          aggDef: {
            terms: {
              field: dim.field,
              size: this.chartConfig?.row_limit ?? 1000,
            },
          },
        });
      } else {
        // Regular string/number dimension → terms aggregation
        allDimensionSources.push({
          key: dim.alias,
          aggDef: {
            terms: {
              field: dim.field,
              size: this.chartConfig?.row_limit ?? 1000,
              ...(dim.type === "string" ? { missing: "__null__" } : {}),
            },
          },
        });
      }
    }

    // Build aggregation structure
    if (allDimensionSources.length === 1) {
      // Single dimension → single-level bucket agg with metric sub-aggs
      const source = allDimensionSources[0];
      const orderConfig = this.buildTermsOrder(
        query.orderBy,
        appliedDimensions,
        appliedMetrics,
        hasTimeDimension,
        source.key,
      );

      const aggDef = { ...source.aggDef };
      // Apply order to terms aggregations
      if (orderConfig && "terms" in aggDef) {
        (aggDef.terms as Record<string, unknown>).order = orderConfig;
      }

      return {
        [source.key]: {
          ...aggDef,
          ...(Object.keys(metricAggs).length > 0
            ? { aggs: metricAggs }
            : {}),
        },
      };
    }

    // Multiple dimensions → use composite aggregation
    const compositeSources = allDimensionSources.map((source) => {
      const sourceType = Object.keys(source.aggDef)[0];
      const sourceConfig = (source.aggDef as Record<string, unknown>)[
        sourceType
      ] as Record<string, unknown>;

      // For composite, we remove min_doc_count, extended_bounds, missing, order from inner config
      const compositeSourceConfig: Record<string, unknown> = {};

      if (sourceType === "date_histogram") {
        compositeSourceConfig.field = sourceConfig.field;
        if (sourceConfig.fixed_interval)
          compositeSourceConfig.fixed_interval = sourceConfig.fixed_interval;
        if (sourceConfig.calendar_interval)
          compositeSourceConfig.calendar_interval =
            sourceConfig.calendar_interval;
        if (sourceConfig.format)
          compositeSourceConfig.format = sourceConfig.format;
      } else if (sourceType === "terms") {
        compositeSourceConfig.field = sourceConfig.field;
        if (sourceConfig.missing)
          compositeSourceConfig.missing_bucket = true;
      }

      return { [source.key]: { [sourceType]: compositeSourceConfig } };
    });

    return {
      composite_buckets: {
        composite: {
          sources: compositeSources,
          size: this.chartConfig?.row_limit ?? 1000,
        },
        ...(Object.keys(metricAggs).length > 0 ? { aggs: metricAggs } : {}),
      },
    };
  }

  /**
   * Build ES sort order for terms aggregation.
   */
  private buildTermsOrder(
    orderBy: Array<{ field: string; direction: string }> | null,
    appliedDimensions: AppliedDimensionType[],
    appliedMetrics: AppliedMetricType[],
    hasTimeDimension: boolean,
    bucketKey: string,
  ): Record<string, string> | undefined {
    if (!orderBy || orderBy.length === 0) {
      // Default: time dimension → _key asc, otherwise first metric desc
      if (hasTimeDimension && bucketKey === "time_dimension") {
        return { _key: "asc" };
      }
      if (appliedMetrics.length > 0) {
        return { [this.metricAggKey(appliedMetrics[0])]: "desc" };
      }
      return { _key: "asc" };
    }

    const first = orderBy[0];
    if (first.field === "time_dimension") {
      return { _key: first.direction };
    }

    // Check if ordering by a metric
    const metricMatch = appliedMetrics.find(
      (m) => this.metricAggKey(m) === first.field,
    );
    if (metricMatch) {
      return { [this.metricAggKey(metricMatch)]: first.direction };
    }

    // Check if ordering by a dimension (bucket key)
    const dimMatch = appliedDimensions.find(
      (d) => d.alias === first.field,
    );
    if (dimMatch) {
      return { _key: first.direction };
    }

    return undefined;
  }
}
