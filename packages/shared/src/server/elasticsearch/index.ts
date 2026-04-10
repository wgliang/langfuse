export {
  ElasticsearchClientManager,
  esClient,
  type ElasticsearchClientType,
} from "./client";

export {
  ElasticsearchIndexNames,
  getEsIndexName,
  type ElasticsearchIndexName,
} from "./index-names";

export {
  searchES,
  scrollES,
  multiSearchES,
  aggregateES,
  countES,
  type EsSearchOpts,
  type EsScrollOpts,
  type EsMultiSearchOpts,
  type EsAggregateOpts,
  type EsCountOpts,
} from "./repository-base";

export { elasticsearchEnvSchema } from "./env-schema";
