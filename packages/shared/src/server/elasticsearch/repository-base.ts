import { SpanKind } from "@opentelemetry/api";
import { esClient } from "./client";
import { logger } from "../logger";
import { env } from "../../env";
import { instrumentAsync, getTracer } from "../instrumentation";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface EsSearchOpts {
  index: string;
  body: Record<string, unknown>;
  size?: number;
  from?: number;
  sort?: Array<Record<string, unknown>>;
  tags?: Record<string, string>;
  /** When true the automatic `is_deleted` filter is NOT injected. */
  includeDeleted?: boolean;
}

export interface EsScrollOpts {
  index: string;
  body: Record<string, unknown>;
  /** Scroll keep-alive window, defaults to "1m". */
  scrollWindow?: string;
  size?: number;
  tags?: Record<string, string>;
  includeDeleted?: boolean;
}

export interface EsMultiSearchOpts {
  searches: Array<{
    index: string;
    body: Record<string, unknown>;
  }>;
  tags?: Record<string, string>;
  includeDeleted?: boolean;
}

export interface EsAggregateOpts {
  index: string;
  body: Record<string, unknown>;
  tags?: Record<string, string>;
  includeDeleted?: boolean;
}

export interface EsCountOpts {
  index: string;
  body: Record<string, unknown>;
  tags?: Record<string, string>;
  includeDeleted?: boolean;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Injects a `must_not: { term: { is_deleted: 1 } }` clause into the query
 * body unless `includeDeleted` is true.
 */
function injectDeletedFilter(
  body: Record<string, unknown>,
  includeDeleted?: boolean,
): Record<string, unknown> {
  if (includeDeleted) return body;

  const deletedFilter = { term: { is_deleted: 1 } };

  // Clone to avoid mutating the caller's object
  const cloned = structuredClone(body);

  if (!cloned.query) {
    cloned.query = {
      bool: { must_not: [deletedFilter] },
    };
    return cloned;
  }

  const query = cloned.query as Record<string, unknown>;

  // Ensure bool wrapper
  if (!query.bool) {
    // Wrap existing query into a bool.must
    cloned.query = {
      bool: {
        must: [{ ...query }],
        must_not: [deletedFilter],
      },
    };
    return cloned;
  }

  const bool = query.bool as Record<string, unknown>;
  const existing = (bool.must_not as unknown[]) ?? [];
  bool.must_not = [...existing, deletedFilter];

  return cloned;
}

function logDevQuery(operation: string, index: string, body: unknown): void {
  if (env.NODE_ENV === "development") {
    logger.info(
      `elasticsearch:${operation} index=${index} body=${JSON.stringify(body).slice(0, 500)}`,
    );
  }
}

// ---------------------------------------------------------------------------
// Core functions
// ---------------------------------------------------------------------------

/**
 * Execute an Elasticsearch search and return typed hits.
 * Analogous to `queryClickhouse<T>()`.
 */
export async function searchES<T>(opts: EsSearchOpts): Promise<T[]> {
  return instrumentAsync(
    { name: "es-search", spanKind: SpanKind.CLIENT },
    async (span) => {
      span.setAttribute("db.system", "elasticsearch");
      span.setAttribute("db.operation.name", "SEARCH");
      span.setAttribute("es.index", opts.index);
      if (opts.tags) {
        span.setAttribute("es.tags", JSON.stringify(opts.tags));
      }

      const body = injectDeletedFilter(opts.body, opts.includeDeleted);
      logDevQuery("search", opts.index, body);

      try {
        const response = await esClient().search<T>({
          index: opts.index,
          body,
          size: opts.size,
          from: opts.from,
          sort: opts.sort as string[] | undefined,
        });

        const hits = response.hits.hits.map((h) => h._source as T);
        span.setAttribute("es.hits.total", hits.length);
        return hits;
      } catch (error) {
        logger.error(
          `Elasticsearch search failed on index=${opts.index}`,
          error,
        );
        throw error;
      }
    },
  );
}

/**
 * Scroll through large result sets via the Scroll API.
 * Analogous to `queryClickhouseStream<T>()`.
 */
export async function* scrollES<T>(
  opts: EsScrollOpts,
): AsyncGenerator<T> {
  const tracer = getTracer("es-scroll");
  const span = tracer.startSpan("es-scroll", { kind: SpanKind.CLIENT });

  span.setAttribute("db.system", "elasticsearch");
  span.setAttribute("db.operation.name", "SCROLL");
  span.setAttribute("es.index", opts.index);

  const scrollWindow = opts.scrollWindow ?? "1m";
  const body = injectDeletedFilter(opts.body, opts.includeDeleted);
  logDevQuery("scroll", opts.index, body);

  let scrollId: string | undefined;

  try {
    const client = esClient();

    // Initial search with scroll
    const initial = await client.search<T>({
      index: opts.index,
      body,
      scroll: scrollWindow,
      size: opts.size ?? 1000,
    });

    scrollId = initial._scroll_id;

    for (const hit of initial.hits.hits) {
      if (hit._source) yield hit._source;
    }

    // Continue scrolling until no more results
    while (scrollId) {
      const scrollResult = await client.scroll<T>({
        scroll_id: scrollId,
        scroll: scrollWindow,
      });

      scrollId = scrollResult._scroll_id;
      const hits = scrollResult.hits.hits;

      if (hits.length === 0) break;

      for (const hit of hits) {
        if (hit._source) yield hit._source;
      }
    }
  } catch (error) {
    logger.error(`Elasticsearch scroll failed on index=${opts.index}`, error);
    throw error;
  } finally {
    // Clean up the scroll context
    if (scrollId) {
      try {
        await esClient().clearScroll({ scroll_id: scrollId });
      } catch (clearError) {
        logger.warn("Failed to clear ES scroll context", clearError);
      }
    }
    span.end();
  }
}

/**
 * Execute multiple searches in a single round-trip (msearch).
 * Analogous to ClickHouse UNION ALL queries.
 */
export async function multiSearchES<T>(
  opts: EsMultiSearchOpts,
): Promise<T[]> {
  return instrumentAsync(
    { name: "es-msearch", spanKind: SpanKind.CLIENT },
    async (span) => {
      span.setAttribute("db.system", "elasticsearch");
      span.setAttribute("db.operation.name", "MSEARCH");
      span.setAttribute(
        "es.indices",
        opts.searches.map((s) => s.index).join(","),
      );

      const searches = opts.searches.flatMap((s) => {
        const body = injectDeletedFilter(s.body, opts.includeDeleted);
        logDevQuery("msearch", s.index, body);
        return [{ index: s.index }, body];
      });

      try {
        const response = await esClient().msearch<T>({
          searches,
        });

        const results: T[] = [];
        for (const resp of response.responses) {
          if ("error" in resp && resp.error) {
            logger.error("Elasticsearch msearch partial error", resp.error);
            continue;
          }
          if ("hits" in resp) {
            for (const hit of resp.hits.hits) {
              if (hit._source) results.push(hit._source);
            }
          }
        }

        span.setAttribute("es.hits.total", results.length);
        return results;
      } catch (error) {
        logger.error("Elasticsearch msearch failed", error);
        throw error;
      }
    },
  );
}

/**
 * Execute an aggregation query and return the aggregations payload.
 * The caller is responsible for typing the aggregation result.
 */
export async function aggregateES<T>(opts: EsAggregateOpts): Promise<T> {
  return instrumentAsync(
    { name: "es-aggregate", spanKind: SpanKind.CLIENT },
    async (span) => {
      span.setAttribute("db.system", "elasticsearch");
      span.setAttribute("db.operation.name", "AGGREGATE");
      span.setAttribute("es.index", opts.index);

      const body = injectDeletedFilter(opts.body, opts.includeDeleted);
      logDevQuery("aggregate", opts.index, body);

      try {
        const response = await esClient().search({
          index: opts.index,
          body,
          size: 0, // We only care about aggregations
        });

        return response.aggregations as T;
      } catch (error) {
        logger.error(
          `Elasticsearch aggregation failed on index=${opts.index}`,
          error,
        );
        throw error;
      }
    },
  );
}

/**
 * Count documents matching a query.
 */
export async function countES(opts: EsCountOpts): Promise<number> {
  return instrumentAsync(
    { name: "es-count", spanKind: SpanKind.CLIENT },
    async (span) => {
      span.setAttribute("db.system", "elasticsearch");
      span.setAttribute("db.operation.name", "COUNT");
      span.setAttribute("es.index", opts.index);

      const body = injectDeletedFilter(opts.body, opts.includeDeleted);
      logDevQuery("count", opts.index, body);

      try {
        const response = await esClient().count({
          index: opts.index,
          body,
        });

        const count =
          typeof response.count === "number" ? response.count : 0;
        span.setAttribute("es.count", count);
        return count;
      } catch (error) {
        logger.error(
          `Elasticsearch count failed on index=${opts.index}`,
          error,
        );
        throw error;
      }
    },
  );
}
