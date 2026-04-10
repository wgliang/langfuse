import { aggregateES } from "../elasticsearch/repository-base";
import { ElasticsearchIndexNames as idx } from "../elasticsearch/index-names";
import { LISTABLE_SCORE_TYPES } from "../../domain/scores";
import type { EnvironmentFilterProps } from "./environments";

interface TermsAggResult {
  environments: {
    buckets: Array<{ key: string }>;
  };
}

/**
 * Fetch distinct environments from traces, observations, and scores indices
 * using parallel aggregation queries. Equivalent to the ClickHouse UNION ALL
 * approach in `getEnvironmentsForProject`.
 */
export const getEnvironmentsForProjectES = async (
  props: EnvironmentFilterProps,
): Promise<{ environment: string }[]> => {
  const { projectId, fromTimestamp } = props;

  // Build a terms aggregation query for each index
  const buildAggQuery = (
    timestampField: string,
    extraFilters?: Array<Record<string, unknown>>,
  ): Record<string, unknown> => {
    const must: Array<Record<string, unknown>> = [
      { term: { project_id: projectId } },
    ];

    if (fromTimestamp) {
      must.push({
        range: { [timestampField]: { gte: fromTimestamp.getTime() } },
      });
    }

    if (extraFilters) {
      must.push(...extraFilters);
    }

    return {
      query: { bool: { must } },
      aggs: {
        environments: {
          terms: { field: "environment", size: 1000 },
        },
      },
    };
  };

  // Run three aggregation queries in parallel
  const [tracesAgg, observationsAgg, scoresAgg] = await Promise.all([
    aggregateES<TermsAggResult>({
      index: idx.traces,
      body: buildAggQuery("timestamp"),
      tags: {
        feature: "tracing",
        type: "environment",
        kind: "traces",
        projectId,
      },
    }),
    aggregateES<TermsAggResult>({
      index: idx.observations,
      body: buildAggQuery("start_time"),
      tags: {
        feature: "tracing",
        type: "environment",
        kind: "observations",
        projectId,
      },
    }),
    aggregateES<TermsAggResult>({
      index: idx.scores,
      body: buildAggQuery("timestamp", [
        { terms: { data_type: [...LISTABLE_SCORE_TYPES] } },
      ]),
      tags: {
        feature: "tracing",
        type: "environment",
        kind: "scores",
        projectId,
      },
    }),
  ]);

  // Merge and deduplicate environments from all three indices
  const allBuckets = [
    ...(tracesAgg?.environments?.buckets ?? []),
    ...(observationsAgg?.environments?.buckets ?? []),
    ...(scoresAgg?.environments?.buckets ?? []),
  ];

  const uniqueEnvironments = new Set(allBuckets.map((b) => b.key));

  // Always add "default" environment
  uniqueEnvironments.add("default");

  return Array.from(uniqueEnvironments).map((environment) => ({
    environment,
  }));
};
