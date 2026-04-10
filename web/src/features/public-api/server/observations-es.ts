import {
  searchES,
  countES,
} from "@langfuse/shared/src/server/elasticsearch/repository-base";
import { ElasticsearchIndexNames } from "@langfuse/shared/src/server/elasticsearch/index-names";
import {
  createEsFilterFromFilterState,
  EsFilterList,
} from "@langfuse/shared/src/server/queries/es-dsl";
import {
  type ObservationRecordReadType,
  convertObservation,
  observationsTableUiColumnDefinitions,
} from "@langfuse/shared/src/server";
import { observationsTableCols } from "@langfuse/shared";

import type { FilterState } from "@langfuse/shared";

type QueryType = {
  page: number;
  limit: number;
  projectId: string;
  traceId?: string;
  userId?: string;
  name?: string;
  type?: string;
  parentObservationId?: string;
  fromStartTime?: string;
  toStartTime?: string;
  version?: string;
  advancedFilters?: FilterState;
};

// ---------------------------------------------------------------------------
// ES-specific filter builder
// ---------------------------------------------------------------------------

function buildEsFilters(props: QueryType): Array<Record<string, unknown>> {
  const filterClauses: Array<Record<string, unknown>> = [
    { term: { project_id: props.projectId } },
  ];

  if (props.traceId) {
    filterClauses.push({ term: { trace_id: props.traceId } });
  }
  if (props.name) {
    filterClauses.push({ term: { name: props.name } });
  }
  if (props.type) {
    filterClauses.push({ term: { type: props.type } });
  }
  if (props.parentObservationId) {
    filterClauses.push({
      term: { parent_observation_id: props.parentObservationId },
    });
  }
  if (props.version) {
    filterClauses.push({ term: { version: props.version } });
  }
  if (props.fromStartTime) {
    filterClauses.push({
      range: {
        start_time: { gte: new Date(props.fromStartTime).toISOString() },
      },
    });
  }
  if (props.toStartTime) {
    filterClauses.push({
      range: {
        start_time: { lt: new Date(props.toStartTime).toISOString() },
      },
    });
  }

  // userId filter requires application-layer join with traces
  // For now, skip it in ES filter (handled in CH via JOIN)

  // Advanced filters
  if (props.advancedFilters && props.advancedFilters.length > 0) {
    const esFilters = createEsFilterFromFilterState(
      props.advancedFilters,
      observationsTableUiColumnDefinitions.filter(
        (c) => c.clickhouseTableName !== "scores",
      ),
      observationsTableCols,
    );
    // Only include observation-level filters (exclude traces/scores)
    const obsFilters = esFilters.filter(
      (f) =>
        !f.index.startsWith("traces") && !f.index.startsWith("scores"),
    );
    if (obsFilters.length > 0) {
      const esFilterResult = new EsFilterList(obsFilters).apply();
      filterClauses.push(esFilterResult.query);
    }
  }

  return filterClauses;
}

// ---------------------------------------------------------------------------
// a) generateObservationsForPublicApiES
// ---------------------------------------------------------------------------

export const generateObservationsForPublicApiES = async (props: QueryType) => {
  const filterClauses = buildEsFilters(props);

  // Pagination
  const size = props.limit ?? 50;
  const from =
    props.page !== undefined && props.limit !== undefined
      ? (props.page - 1) * props.limit
      : 0;

  const records = await searchES<ObservationRecordReadType>({
    index: ElasticsearchIndexNames.observations,
    body: {
      query: {
        bool: {
          filter: filterClauses,
        },
      },
      sort: [{ start_time: "desc" }],
    },
    size,
    from,
    tags: {
      feature: "tracing",
      type: "observation",
      projectId: props.projectId,
      operation_name: "generateObservationsForPublicApiES",
    },
  });

  return records.map((r) => convertObservation(r));
};

// ---------------------------------------------------------------------------
// b) getObservationsCountForPublicApiES
// ---------------------------------------------------------------------------

export const getObservationsCountForPublicApiES = async (
  props: QueryType,
) => {
  const filterClauses = buildEsFilters(props);

  const count = await countES({
    index: ElasticsearchIndexNames.observations,
    body: {
      query: {
        bool: {
          filter: filterClauses,
        },
      },
    },
    tags: {
      feature: "tracing",
      type: "observation",
      projectId: props.projectId,
      operation_name: "getObservationsCountForPublicApiES",
    },
  });

  return count;
};
