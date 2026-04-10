import { logger } from "../logger";
import { InternalServerError, LangfuseNotFoundError } from "../../errors";
import { prisma } from "../../db";
import { ObservationRecordReadType } from "./definitions";
import { FilterState } from "../../types";
import {
  searchES,
  countES,
  aggregateES,
} from "../elasticsearch/repository-base";
import { ElasticsearchIndexNames } from "../elasticsearch/index-names";
import {
  EsFilterList,
  EsStringFilter,
  createEsFilterFromFilterState,
} from "../queries/es-dsl";
import {
  observationsTableUiColumnDefinitions,
} from "../tableMappings";
import {
  convertObservation,
  enrichObservationWithModelData,
} from "./observations_converters";
import { env } from "../../env";
import { observationsTableCols } from "../../observationsTable";
import { recordDistribution } from "../instrumentation";
import type { ObservationTableQuery } from "./observations";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const OBS_INDEX = ElasticsearchIndexNames.observations;

function projectFilter(projectId: string): EsFilterList {
  return new EsFilterList([
    new EsStringFilter({
      index: "observations",
      field: "project_id",
      operator: "=",
      value: projectId,
    }),
  ]);
}

// ---------------------------------------------------------------------------
// a) getObservationByIdES
// ---------------------------------------------------------------------------

export const getObservationByIdES = async ({
  id,
  projectId,
  fetchWithInputOutput = false,
}: {
  id: string;
  projectId: string;
  fetchWithInputOutput?: boolean;
}) => {
  const sourceExcludes =
    !fetchWithInputOutput ? ["input", "output"] : undefined;

  const records = await searchES<ObservationRecordReadType>({
    index: OBS_INDEX,
    body: {
      query: {
        bool: {
          filter: [
            { term: { id } },
            { term: { project_id: projectId } },
          ],
        },
      },
      sort: [{ event_ts: "desc" }],
      ...( sourceExcludes ? { _source: { excludes: sourceExcludes } } : {}),
    },
    size: 1,
    tags: {
      feature: "tracing",
      type: "observation",
      kind: "byId",
      projectId,
    },
  });

  if (records.length === 0) {
    throw new LangfuseNotFoundError(`Observation with id ${id} not found`);
  }

  if (records.length > 1) {
    logger.error(
      `Multiple observations found for id ${id} and project ${projectId}`,
    );
    throw new InternalServerError(
      `Multiple observations found for id ${id} and project ${projectId}`,
    );
  }

  const observation = convertObservation(records[0]);
  recordDistribution(
    "langfuse.query_by_id_age",
    new Date().getTime() - observation.startTime.getTime(),
    { table: "observations" },
  );

  // Enrich with model data
  const model = observation.internalModelId
    ? await prisma.model.findFirst({
        where: {
          id: observation.internalModelId,
          OR: [{ projectId }, { projectId: null }],
        },
        include: { Price: true },
      })
    : null;

  return {
    ...observation,
    ...enrichObservationWithModelData(model),
  };
};

// ---------------------------------------------------------------------------
// b) getObservationsByIdES
// ---------------------------------------------------------------------------

export const getObservationsByIdES = async (
  ids: string[],
  projectId: string,
  fetchWithInputOutput: boolean = false,
) => {
  if (ids.length === 0) return [];

  const sourceExcludes =
    !fetchWithInputOutput ? ["input", "output"] : undefined;

  const records = await searchES<ObservationRecordReadType>({
    index: OBS_INDEX,
    body: {
      query: {
        bool: {
          filter: [
            { terms: { id: ids } },
            { term: { project_id: projectId } },
          ],
        },
      },
      collapse: { field: "id" },
      sort: [{ event_ts: "desc" }],
      ...(sourceExcludes ? { _source: { excludes: sourceExcludes } } : {}),
    },
    size: ids.length,
    tags: {
      feature: "tracing",
      type: "observation",
      kind: "list",
      projectId,
    },
  });

  return records.map((record) => convertObservation(record));
};

// ---------------------------------------------------------------------------
// c) getObservationsForTraceES
// ---------------------------------------------------------------------------

export const getObservationsForTraceES = async <IncludeIO extends boolean>({
  traceId,
  projectId,
  includeIO = false as IncludeIO,
}: {
  traceId: string;
  projectId: string;
  includeIO?: IncludeIO;
}) => {
  const sourceExcludes =
    !includeIO ? ["input", "output"] : undefined;

  const records = await searchES<ObservationRecordReadType>({
    index: OBS_INDEX,
    body: {
      query: {
        bool: {
          filter: [
            { term: { trace_id: traceId } },
            { term: { project_id: projectId } },
          ],
        },
      },
      sort: [{ start_time: "asc" }],
      ...(sourceExcludes ? { _source: { excludes: sourceExcludes } } : {}),
    },
    size: 10000, // generous upper bound
    tags: {
      feature: "tracing",
      type: "observation",
      kind: "list",
      projectId,
    },
  });

  // Payload size check (same as CH version)
  let payloadSize = 0;
  for (const observation of records) {
    for (const key of ["input", "output"] as const) {
      const value = observation[key];
      if (value && typeof value === "string") {
        payloadSize += value.length;
      }
    }
    const metadataValues = Object.values(observation["metadata"] ?? {});
    metadataValues.forEach((value) => {
      if (value && typeof value === "string") {
        payloadSize += value.length;
      }
    });
    if (payloadSize >= env.LANGFUSE_API_TRACE_OBSERVATIONS_SIZE_LIMIT_BYTES) {
      const errorMessage = `Observations in trace are too large: ${(payloadSize / 1e6).toFixed(2)}MB exceeds limit of ${(env.LANGFUSE_API_TRACE_OBSERVATIONS_SIZE_LIMIT_BYTES / 1e6).toFixed(2)}MB`;
      throw new Error(errorMessage);
    }
  }

  return records.map((r) => {
    const observation = convertObservation({
      ...r,
      metadata: r.metadata ?? {},
    });
    recordDistribution(
      "langfuse.query_by_id_age",
      new Date().getTime() - observation.startTime.getTime(),
      { table: "observations" },
    );
    return observation;
  });
};

// ---------------------------------------------------------------------------
// d) getObservationsTableCountES
// ---------------------------------------------------------------------------

export const getObservationsTableCountES = async (
  opts: ObservationTableQuery,
) => {
  const { projectId, filter } = opts;

  const observationsFilter = projectFilter(projectId);
  observationsFilter.push(
    ...createEsFilterFromFilterState(
      filter,
      observationsTableUiColumnDefinitions,
      observationsTableCols,
    ),
  );

  const appliedFilter = observationsFilter.apply();

  const count = await countES({
    index: OBS_INDEX,
    body: {
      query: appliedFilter.query,
    },
    tags: {
      feature: "tracing",
      type: "observation",
      kind: "count",
      projectId,
    },
  });

  return count;
};

// ---------------------------------------------------------------------------
// e) getObservationsGroupedByModelES
// ---------------------------------------------------------------------------

interface TermsBucket {
  key: string;
  doc_count: number;
}

interface TermsAggregation {
  buckets: TermsBucket[];
}

export const getObservationsGroupedByModelES = async (
  projectId: string,
  filter: FilterState,
) => {
  const observationsFilter = projectFilter(projectId);
  observationsFilter.push(
    ...createEsFilterFromFilterState(
      filter,
      observationsTableUiColumnDefinitions,
      observationsTableCols,
    ),
  );

  // Also restrict to GENERATION type (matching CH query)
  observationsFilter.push(
    new EsStringFilter({
      index: "observations",
      field: "type",
      operator: "=",
      value: "GENERATION",
    }),
  );

  const appliedFilter = observationsFilter.apply();

  const aggs = await aggregateES<{
    model_names: TermsAggregation;
  }>({
    index: OBS_INDEX,
    body: {
      query: appliedFilter.query,
      aggs: {
        model_names: {
          terms: {
            field: "provided_model_name",
            size: 1000,
          },
        },
      },
    },
    tags: {
      feature: "tracing",
      type: "observation",
      kind: "analytic",
      projectId,
    },
  });

  return (aggs.model_names?.buckets ?? []).map((b) => ({ model: b.key }));
};

// ---------------------------------------------------------------------------
// f) getObservationsGroupedByNameES
// ---------------------------------------------------------------------------

export const getObservationsGroupedByNameES = async (
  projectId: string,
  filter: FilterState,
  type: string | null = "GENERATION",
) => {
  const observationsFilter = projectFilter(projectId);
  observationsFilter.push(
    ...createEsFilterFromFilterState(
      filter,
      observationsTableUiColumnDefinitions,
      observationsTableCols,
    ),
  );

  if (type) {
    observationsFilter.push(
      new EsStringFilter({
        index: "observations",
        field: "type",
        operator: "=",
        value: type,
      }),
    );
  }

  const appliedFilter = observationsFilter.apply();

  const aggs = await aggregateES<{
    obs_names: TermsAggregation;
  }>({
    index: OBS_INDEX,
    body: {
      query: appliedFilter.query,
      aggs: {
        obs_names: {
          terms: {
            field: "name",
            size: 1000,
          },
        },
      },
    },
    tags: {
      feature: "tracing",
      type: "observation",
      kind: "analytic",
      projectId,
    },
  });

  return (aggs.obs_names?.buckets ?? []).map((b) => ({ name: b.key }));
};

// ---------------------------------------------------------------------------
// g) getObservationsGroupedByPromptNameES
// ---------------------------------------------------------------------------

export const getObservationsGroupedByPromptNameES = async (
  projectId: string,
  filter: FilterState,
) => {
  const observationsFilter = projectFilter(projectId);
  observationsFilter.push(
    ...createEsFilterFromFilterState(
      filter,
      observationsTableUiColumnDefinitions,
      observationsTableCols,
    ),
  );

  // Restrict to GENERATION type and non-null prompt_id
  observationsFilter.push(
    new EsStringFilter({
      index: "observations",
      field: "type",
      operator: "=",
      value: "GENERATION",
    }),
  );

  const appliedFilter = observationsFilter.apply();

  const aggs = await aggregateES<{
    prompt_ids: TermsAggregation;
  }>({
    index: OBS_INDEX,
    body: {
      query: {
        bool: {
          filter: [
            appliedFilter.query,
            { exists: { field: "prompt_id" } },
          ],
        },
      },
      aggs: {
        prompt_ids: {
          terms: {
            field: "prompt_id",
            size: 1000,
          },
        },
      },
    },
    tags: {
      feature: "tracing",
      type: "observation",
      kind: "analytic",
      projectId,
    },
  });

  const prompts = (aggs.prompt_ids?.buckets ?? [])
    .map((b) => b.key)
    .filter((id): id is string => Boolean(id));

  const pgPrompts =
    prompts.length > 0
      ? await prisma.prompt.findMany({
          select: { id: true, name: true },
          where: {
            id: { in: prompts },
            projectId,
          },
        })
      : [];

  return pgPrompts.map((p) => ({
    promptName: p.name,
  }));
};

// ---------------------------------------------------------------------------
// h) getCostForTracesES
// ---------------------------------------------------------------------------

export const getCostForTracesES = async (
  projectId: string,
  _timestamp: Date,
  traceIds: string[],
) => {
  if (traceIds.length === 0) return undefined;

  const aggs = await aggregateES<{
    total_cost: { value: number | null };
  }>({
    index: OBS_INDEX,
    body: {
      query: {
        bool: {
          filter: [
            { term: { project_id: projectId } },
            { terms: { trace_id: traceIds } },
          ],
        },
      },
      aggs: {
        total_cost: {
          sum: { field: "total_cost" },
        },
      },
    },
    tags: {
      feature: "tracing",
      type: "observation",
      kind: "analytic",
      projectId,
    },
  });

  return aggs.total_cost?.value != null
    ? Number(aggs.total_cost.value)
    : undefined;
};
