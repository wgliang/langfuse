import z from "zod";
import { singleFilter } from "../../../interfaces/filters";
import { FilterCondition } from "../../../types";
import { InvalidRequestError } from "../../../errors";
import { logger } from "../../logger";
import {
  type ColumnDefinition,
  type UiColumnMappings,
} from "../../../tableDefinitions";
import {
  EsStringFilter,
  EsDateTimeFilter,
  EsStringOptionsFilter,
  EsCategoryOptionsFilter,
  EsNumberFilter,
  EsArrayOptionsFilter,
  EsBooleanFilter,
  EsNumberObjectFilter,
  EsStringObjectFilter,
  EsNullFilter,
  type EsFilter,
} from "./es-filter";
import { EsFilterList } from "./es-filter-list";

export class EsQueryBuilderError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EsQueryBuilderError";
  }
}

// Maps each ColumnDefinition.type to the filter types that are structurally compatible
const COMPATIBLE_FILTER_TYPES: Record<string, string[]> = {
  string: ["string", "stringOptions"],
  stringOptions: ["string", "stringOptions"],
  arrayOptions: ["arrayOptions", "stringOptions"],
  datetime: ["datetime"],
  number: ["number"],
  boolean: ["boolean"],
  stringObject: ["stringObject"],
  numberObject: ["numberObject"],
  categoryOptions: ["categoryOptions", "stringOptions"],
};

/**
 * Converts frontend FilterState into an array of EsFilter instances.
 * This is the ES equivalent of createFilterFromFilterState for ClickHouse.
 */
export const createEsFilterFromFilterState = (
  filter: FilterCondition[],
  columnMapping: UiColumnMappings,
  columnDefinitions?: ColumnDefinition[],
): EsFilter[] => {
  const applicableFilters = filter.filter(
    (frontEndFilter) => frontEndFilter.type !== "positionInTrace",
  );

  return applicableFilters.map((frontEndFilter) => {
    const column = matchAndVerifyColumn(frontEndFilter, columnMapping);

    if (columnDefinitions && frontEndFilter.type !== "null") {
      const colDef = columnDefinitions.find((c) => c.id === column.uiTableId);
      if (colDef) {
        const compatible = COMPATIBLE_FILTER_TYPES[colDef.type];
        if (compatible && !compatible.includes(frontEndFilter.type)) {
          throw new InvalidRequestError(
            `Invalid filter type '${frontEndFilter.type}' for column '${frontEndFilter.column}'. Expected filter type '${colDef.type}'.`,
          );
        }
      }
    }

    // Use clickhouseSelect as the ES field name. Strip table prefix/quotes for ES field paths.
    const esField = normalizeFieldName(
      column.clickhouseSelect,
      column.queryPrefix,
    );
    const esIndex = column.clickhouseTableName;

    switch (frontEndFilter.type) {
      case "string":
        return new EsStringFilter({
          index: esIndex,
          field: esField,
          operator: frontEndFilter.operator,
          value: frontEndFilter.value,
          emptyEqualsNull: column.emptyEqualsNull,
        });
      case "datetime":
        return new EsDateTimeFilter({
          index: esIndex,
          field: esField,
          operator: frontEndFilter.operator,
          value: frontEndFilter.value,
        });
      case "stringOptions":
        return new EsStringOptionsFilter({
          index: esIndex,
          field: esField,
          operator: frontEndFilter.operator,
          values: frontEndFilter.value,
          emptyEqualsNull: column.emptyEqualsNull,
        });
      case "categoryOptions":
        return new EsCategoryOptionsFilter({
          index: esIndex,
          field: esField,
          operator: frontEndFilter.operator,
          key: frontEndFilter.key,
          values: frontEndFilter.value,
        });
      case "number":
        return new EsNumberFilter({
          index: esIndex,
          field: esField,
          operator: frontEndFilter.operator,
          value: frontEndFilter.value,
        });
      case "arrayOptions":
        return new EsArrayOptionsFilter({
          index: esIndex,
          field: esField,
          operator: frontEndFilter.operator,
          values: frontEndFilter.value,
        });
      case "boolean":
        return new EsBooleanFilter({
          index: esIndex,
          field: esField,
          value: frontEndFilter.value,
          operator: frontEndFilter.operator,
        });
      case "numberObject":
        return new EsNumberObjectFilter({
          index: esIndex,
          field: esField,
          key: frontEndFilter.key,
          operator: frontEndFilter.operator,
          value: frontEndFilter.value,
        });
      case "stringObject":
        return new EsStringObjectFilter({
          index: esIndex,
          field: esField,
          operator: frontEndFilter.operator,
          key: frontEndFilter.key,
          value: frontEndFilter.value,
        });
      case "null":
        return new EsNullFilter({
          index: esIndex,
          field: esField,
          operator: frontEndFilter.operator,
          emptyEqualsNull: column.emptyEqualsNull,
        });
      default:
        // eslint-disable-next-line no-case-declarations
        const exhaustiveCheck: never = frontEndFilter;
        logger.error(`Invalid filter type: ${JSON.stringify(exhaustiveCheck)}`);
        throw new EsQueryBuilderError(`Invalid filter type`);
    }
  });
};

/**
 * Match a frontend filter column to the UI column mapping and verify it exists.
 */
const matchAndVerifyColumn = (
  filter: z.infer<typeof singleFilter>,
  uiTableDefinitions: UiColumnMappings,
) => {
  const uiTable = uiTableDefinitions.find(
    (col) =>
      col.uiTableName === filter.column || col.uiTableId === filter.column,
  );

  if (!uiTable) {
    const errorMessage = `Column ${filter.column} does not match a UI / ES index mapping.`;
    logger.error(errorMessage, {
      filterColumn: filter.column,
      filterType: filter.type,
      availableColumns: uiTableDefinitions.map(
        (col) => col.uiTableId ?? col.uiTableName,
      ),
    });
    throw new InvalidRequestError(errorMessage);
  }

  return uiTable;
};

/**
 * Normalize ClickHouse field reference to a clean ES field name.
 * Strips table prefix (e.g., "t.", "o."), quotes, and SQL expressions.
 */
function normalizeFieldName(
  clickhouseSelect: string,
  queryPrefix?: string,
): string {
  let field = clickhouseSelect;

  // Remove table prefix like "t." or "o."
  if (queryPrefix) {
    const prefixPattern = new RegExp(`^${queryPrefix}\\.`);
    field = field.replace(prefixPattern, "");
  }

  // Remove surrounding double quotes
  field = field.replace(/^"(.*)"$/, "$1");

  return field;
}

/**
 * Get a project-level default filter for ES queries.
 * Equivalent to getProjectIdDefaultFilter in the ClickHouse factory.
 */
export function getProjectIdEsFilter(
  projectId: string,
  opts?: { tracesPrefix?: string },
): {
  tracesFilter: EsFilterList;
  scoresFilter: EsFilterList;
  observationsFilter: EsFilterList;
} {
  return {
    tracesFilter: new EsFilterList([
      new EsStringFilter({
        index: "traces",
        field: "project_id",
        operator: "=",
        value: projectId,
      }),
    ]),
    scoresFilter: new EsFilterList([
      new EsStringFilter({
        index: "scores",
        field: "project_id",
        operator: "=",
        value: projectId,
      }),
    ]),
    observationsFilter: new EsFilterList([
      new EsStringFilter({
        index: "observations",
        field: "project_id",
        operator: "=",
        value: projectId,
      }),
    ]),
  };
}
