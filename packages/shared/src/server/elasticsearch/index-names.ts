import { env } from "../../env";

const RAW_INDEX_NAMES = {
  traces: "traces",
  observations: "observations",
  scores: "scores",
  dataset_run_items: "dataset_run_items",
  blob_storage_file_log: "blob_storage_file_log",
  events_full: "events_full",
  events_core: "events_core",
} as const;

export type ElasticsearchIndexName = keyof typeof RAW_INDEX_NAMES;

/**
 * Returns the full index name with the configured prefix.
 * Reads `ELASTICSEARCH_INDEX_PREFIX` from env (defaults to `langfuse_`).
 */
export function getEsIndexName(name: ElasticsearchIndexName): string {
  const prefix =
    ((env as Record<string, unknown>).ELASTICSEARCH_INDEX_PREFIX as string) ??
    "langfuse_";
  return `${prefix}${RAW_INDEX_NAMES[name]}`;
}

/**
 * Static map of all known index names (evaluated lazily via getter so
 * the env is read at call-time, not module-load-time).
 */
export const ElasticsearchIndexNames = new Proxy(RAW_INDEX_NAMES, {
  get(_target, prop: string) {
    if (prop in RAW_INDEX_NAMES) {
      return getEsIndexName(prop as ElasticsearchIndexName);
    }
    return undefined;
  },
}) as unknown as Readonly<Record<ElasticsearchIndexName, string>>;
