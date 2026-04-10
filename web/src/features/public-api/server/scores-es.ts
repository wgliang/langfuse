import {
  searchES,
  countES,
} from "@langfuse/shared/src/server/elasticsearch/repository-base";
import { ElasticsearchIndexNames } from "@langfuse/shared/src/server/elasticsearch/index-names";
import {
  type ScoreRecordReadType,
  convertClickhouseScoreToDomain,
} from "@langfuse/shared/src/server";
import {
  type ScoreDataTypeType,
  type FilterState,
} from "@langfuse/shared";
import { convertScoreToPublicApi, type ScoreQueryType } from "./scores";

// ---------------------------------------------------------------------------
// ES-specific filter builder
// ---------------------------------------------------------------------------

function buildEsScoreFilters(
  props: ScoreQueryType,
  scoreScope: "traces_only" | "all",
  scoreDataTypes?: readonly ScoreDataTypeType[],
): Array<Record<string, unknown>> {
  const filterClauses: Array<Record<string, unknown>> = [
    { term: { project_id: props.projectId } },
  ];

  if (props.traceId) {
    filterClauses.push({ term: { trace_id: props.traceId } });
  }
  if (props.name) {
    filterClauses.push({ term: { name: props.name } });
  }
  if (props.source) {
    filterClauses.push({ term: { source: props.source } });
  }
  if (props.scoreId) {
    filterClauses.push({ term: { id: props.scoreId } });
  }
  if (props.scoreIds && props.scoreIds.length > 0) {
    filterClauses.push({ terms: { id: props.scoreIds } });
  }
  if (props.configId) {
    filterClauses.push({ term: { config_id: props.configId } });
  }
  if (props.sessionId) {
    filterClauses.push({ term: { session_id: props.sessionId } });
  }
  if (props.datasetRunId) {
    filterClauses.push({ term: { dataset_run_id: props.datasetRunId } });
  }
  if (props.queueId) {
    filterClauses.push({ term: { queue_id: props.queueId } });
  }
  if (props.dataType) {
    filterClauses.push({ term: { data_type: props.dataType } });
  }
  if (props.observationId && props.observationId.length > 0) {
    filterClauses.push({ terms: { observation_id: props.observationId } });
  }
  if (props.environment) {
    const envs = Array.isArray(props.environment)
      ? props.environment
      : [props.environment];
    filterClauses.push({ terms: { environment: envs } });
  }
  if (props.fromTimestamp) {
    filterClauses.push({
      range: {
        timestamp: { gte: new Date(props.fromTimestamp).toISOString() },
      },
    });
  }
  if (props.toTimestamp) {
    filterClauses.push({
      range: {
        timestamp: { lt: new Date(props.toTimestamp).toISOString() },
      },
    });
  }
  if (props.value !== undefined) {
    filterClauses.push({ term: { value: props.value } });
  }

  // Score data types restriction
  if (scoreDataTypes && scoreDataTypes.length > 0) {
    filterClauses.push({ terms: { data_type: [...scoreDataTypes] } });
  }

  // Score scope: traces_only means session_id IS NULL AND dataset_run_id IS NULL
  if (scoreScope === "traces_only") {
    filterClauses.push({
      bool: {
        must_not: [{ exists: { field: "session_id" } }],
      },
    });
    filterClauses.push({
      bool: {
        must_not: [{ exists: { field: "dataset_run_id" } }],
      },
    });
  }

  return filterClauses;
}

// ---------------------------------------------------------------------------
// Determine trace join requirement (mirrors CH version)
// ---------------------------------------------------------------------------

const determineTraceJoinRequirement = (
  fields: string[] | null | undefined,
) => {
  const requestedFields = fields ?? ["score", "trace"];
  const includeTrace = requestedFields.includes("trace");
  return { includeTrace };
};

// ---------------------------------------------------------------------------
// a) _handleGenerateScoresForPublicApiES
// ---------------------------------------------------------------------------

export const _handleGenerateScoresForPublicApiES = async ({
  props,
  scoreScope,
  scoreDataTypes,
}: {
  props: ScoreQueryType;
  scoreScope: "traces_only" | "all";
  scoreDataTypes?: readonly ScoreDataTypeType[];
}) => {
  const filterClauses = buildEsScoreFilters(props, scoreScope, scoreDataTypes);
  const { includeTrace } = determineTraceJoinRequirement(props.fields);

  // Pagination
  const size = props.limit ?? 50;
  const from =
    props.page !== undefined && props.limit !== undefined
      ? (props.page - 1) * props.limit
      : 0;

  const records = await searchES<ScoreRecordReadType>({
    index: ElasticsearchIndexNames.scores,
    body: {
      query: {
        bool: {
          filter: filterClauses,
        },
      },
      sort: [{ timestamp: "desc" }, { event_ts: "desc" }],
    },
    size,
    from,
    tags: {
      feature: "scoring",
      type: "score",
      projectId: props.projectId,
      scoreScope,
      operation_name: "_handleGenerateScoresForPublicApiES",
    },
  });

  // Application-layer JOIN: batch fetch traces for trace metadata
  let traceMap: Map<
    string,
    {
      user_id?: string;
      tags?: string[];
      environment?: string;
      session_id?: string | null;
    }
  > = new Map();

  if (includeTrace) {
    const traceIds = [
      ...new Set(
        records
          .map((r) => r.trace_id)
          .filter((id): id is string => id != null),
      ),
    ];

    if (traceIds.length > 0) {
      const traces = await searchES<{
        id: string;
        user_id?: string;
        tags?: string[];
        environment?: string;
        session_id?: string | null;
      }>({
        index: ElasticsearchIndexNames.traces,
        body: {
          query: {
            bool: {
              filter: [
                { term: { project_id: props.projectId } },
                { terms: { id: traceIds } },
              ],
            },
          },
          _source: ["id", "user_id", "tags", "environment", "session_id"],
        },
        size: traceIds.length,
        tags: {
          feature: "scoring",
          type: "trace",
          kind: "join",
          projectId: props.projectId,
        },
      });

      for (const t of traces) {
        traceMap.set(t.id, t);
      }
    }
  }

  return records.map((record) => {
    const domainScore = convertClickhouseScoreToDomain(record);
    const apiScore = convertScoreToPublicApi(domainScore);
    const traceData = record.trace_id ? traceMap.get(record.trace_id) : null;

    return {
      ...apiScore,
      trace:
        includeTrace && record.trace_id !== null && traceData
          ? {
              userId: traceData.user_id,
              tags: traceData.tags,
              environment: traceData.environment,
              sessionId: traceData.session_id,
            }
          : null,
    };
  });
};

// ---------------------------------------------------------------------------
// b) _handleGetScoresCountForPublicApiES
// ---------------------------------------------------------------------------

export const _handleGetScoresCountForPublicApiES = async ({
  props,
  scoreScope,
  scoreDataTypes,
}: {
  props: ScoreQueryType;
  scoreScope: "traces_only" | "all";
  scoreDataTypes?: readonly ScoreDataTypeType[];
}) => {
  const filterClauses = buildEsScoreFilters(props, scoreScope, scoreDataTypes);

  const count = await countES({
    index: ElasticsearchIndexNames.scores,
    body: {
      query: {
        bool: {
          filter: filterClauses,
        },
      },
    },
    tags: {
      feature: "scoring",
      type: "score",
      projectId: props.projectId,
      scoreScope,
      operation_name: "_handleGetScoresCountForPublicApiES",
    },
  });

  return count;
};
