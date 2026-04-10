import z from "zod";
import { OrderByState } from "../../../interfaces/orderBy";
import { UiColumnMappings } from "../../../tableDefinitions";
import { InvalidRequestError } from "../../../errors";
import { logger } from "../../logger";

/**
 * Convert OrderByState to ES sort array.
 * Equivalent to orderByToClickhouseSql but produces ES sort DSL.
 *
 * @returns Array of sort objects, e.g. [{ "timestamp": "desc" }, { "name": "asc" }]
 */
export function orderByToEsSort(
  orderBy: OrderByState | OrderByState[] | undefined,
  tableColumns: UiColumnMappings,
): Array<Record<string, "asc" | "desc">> {
  if (
    !orderBy ||
    (Array.isArray(orderBy) && orderBy.filter(Boolean).length === 0)
  ) {
    return [];
  }

  const orderByArray: NonNullable<OrderByState>[] = Array.isArray(orderBy)
    ? (orderBy.filter(Boolean) as NonNullable<OrderByState>[])
    : [orderBy as NonNullable<OrderByState>];

  const sortClauses: Array<Record<string, "asc" | "desc">> = [];

  for (const ob of orderByArray) {
    const col = tableColumns.find(
      (c) => c.uiTableName === ob.column || c.uiTableId === ob.column,
    );

    if (!col) {
      logger.warn(`Invalid order by column: ${ob.column}`);
      throw new InvalidRequestError("Invalid order by column: " + ob.column);
    }

    const orderByOrder = z.enum(["ASC", "DESC"]);
    const order = orderByOrder.safeParse(ob.order);
    if (!order.success) {
      logger.warn(`Invalid order: ${ob.order}. Expected "ASC" or "DESC"`);
      throw new Error("Invalid order: " + ob.order);
    }

    // Normalize field name: strip prefix and quotes
    let field = col.clickhouseSelect;
    if (col.queryPrefix) {
      const prefixPattern = new RegExp(`^${col.queryPrefix}\\.`);
      field = field.replace(prefixPattern, "");
    }
    field = field.replace(/^"(.*)"$/, "$1");

    sortClauses.push({
      [field]: order.data.toLowerCase() as "asc" | "desc",
    });
  }

  return sortClauses;
}
