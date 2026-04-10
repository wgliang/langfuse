import { env } from "../../env";

export type ReadDataSource = "clickhouse" | "elasticsearch";

export function getReadDataSource(): ReadDataSource {
  return env.LANGFUSE_READ_DATA_SOURCE ?? "clickhouse";
}

export function useElasticsearch(): boolean {
  return getReadDataSource() === "elasticsearch";
}
