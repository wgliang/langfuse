import { z } from "zod";

/**
 * Elasticsearch-related environment variables.
 * Merge these into the main EnvSchema when integrating.
 */
export const elasticsearchEnvSchema = {
  ELASTICSEARCH_URL: z.string().url().optional(),
  ELASTICSEARCH_USERNAME: z.string().optional(),
  ELASTICSEARCH_PASSWORD: z.string().optional(),
  ELASTICSEARCH_INDEX_PREFIX: z.string().default("langfuse_"),
  LANGFUSE_READ_DATA_SOURCE: z
    .enum(["clickhouse", "elasticsearch"])
    .default("clickhouse"),
};
