import { Client, ClientOptions } from "@elastic/elasticsearch";
import { env } from "../../env";
import { logger } from "../logger";

export type ElasticsearchClientType = Client;

/**
 * ElasticsearchClientManager provides a singleton pattern for managing
 * Elasticsearch clients. It creates and reuses clients based on their
 * configuration to avoid creating a new connection for each query.
 *
 * Mirrors the ClickHouseClientManager pattern.
 */
export class ElasticsearchClientManager {
  private static instance: ElasticsearchClientManager;
  private clientMap: Map<string, ElasticsearchClientType> = new Map();

  private constructor() {}

  public static getInstance(): ElasticsearchClientManager {
    if (!ElasticsearchClientManager.instance) {
      ElasticsearchClientManager.instance = new ElasticsearchClientManager();
    }
    return ElasticsearchClientManager.instance;
  }

  /**
   * Build a deterministic cache key from the effective client options.
   */
  private generateClientKey(opts: ClientOptions): string {
    const keyParams = {
      node: opts.node ?? this.getElasticsearchUrl(),
      auth: opts.auth ?? this.getDefaultAuth(),
    };
    return JSON.stringify(keyParams);
  }

  private getElasticsearchUrl(): string {
    return (env as Record<string, unknown>).ELASTICSEARCH_URL as string ??
      "http://localhost:9200";
  }

  private getDefaultAuth():
    | { username: string; password: string }
    | undefined {
    const username = (env as Record<string, unknown>).ELASTICSEARCH_USERNAME as
      | string
      | undefined;
    const password = (env as Record<string, unknown>).ELASTICSEARCH_PASSWORD as
      | string
      | undefined;
    if (username && password) {
      return { username, password };
    }
    return undefined;
  }

  /**
   * Get or create a client based on the provided parameters.
   */
  public getClient(opts?: ClientOptions): ElasticsearchClientType {
    const effectiveOpts: ClientOptions = {
      node: this.getElasticsearchUrl(),
      ...(this.getDefaultAuth() ? { auth: this.getDefaultAuth() } : {}),
      ...opts,
    };

    const key = this.generateClientKey(effectiveOpts);

    if (!this.clientMap.has(key)) {
      logger.info("Creating new Elasticsearch client connection");
      const client = new Client(effectiveOpts);
      this.clientMap.set(key, client);
    }

    return this.clientMap.get(key)!;
  }

  /**
   * Close all client connections — useful for application shutdown.
   */
  public async closeAllConnections(): Promise<void> {
    const closePromises = Array.from(this.clientMap.values()).map((client) =>
      client.close(),
    );
    this.clientMap.clear();
    await Promise.all(closePromises);
  }
}

/**
 * Convenience accessor matching the `clickhouseClient()` pattern.
 */
export const esClient = (opts?: ClientOptions): ElasticsearchClientType => {
  return ElasticsearchClientManager.getInstance().getClient(opts);
};
