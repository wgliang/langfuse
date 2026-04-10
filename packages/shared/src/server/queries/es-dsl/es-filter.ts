import { filterOperators } from "../../../interfaces/filters";

export type EsFilterResult = {
  query: Record<string, unknown>; // ES query clause (term/match/range/bool etc.)
};

export type EsOperator =
  | (typeof filterOperators)[keyof typeof filterOperators][number]
  | "!=";

export interface EsFilter {
  apply(): EsFilterResult;
  index: string; // corresponds to clickhouseTable
  field: string;
  operator: EsOperator;
}

export class EsStringFilter implements EsFilter {
  public index: string;
  public field: string;
  public value: string;
  public operator: (typeof filterOperators)["string"][number];
  public emptyEqualsNull?: boolean;

  constructor(opts: {
    index: string;
    field: string;
    operator: (typeof filterOperators)["string"][number];
    value: string;
    emptyEqualsNull?: boolean;
  }) {
    this.index = opts.index;
    this.field = opts.field;
    this.value = opts.value;
    this.operator = opts.operator;
    this.emptyEqualsNull = opts.emptyEqualsNull;
  }

  apply(): EsFilterResult {
    // '' ≡ NULL: when filtering with empty value, match both '' and missing field.
    if (this.emptyEqualsNull && this.value === "") {
      if (
        this.operator === "=" ||
        this.operator === "contains" ||
        this.operator === "starts with" ||
        this.operator === "ends with"
      ) {
        return {
          query: {
            bool: {
              should: [
                { term: { [this.field]: "" } },
                { bool: { must_not: { exists: { field: this.field } } } },
              ],
              minimum_should_match: 1,
            },
          },
        };
      }
    }

    let query: Record<string, unknown>;
    switch (this.operator) {
      case "=":
        query = { term: { [this.field]: this.value } };
        break;
      case "contains":
        query = { wildcard: { [this.field]: `*${this.value}*` } };
        break;
      case "does not contain":
        query = {
          bool: {
            must_not: { wildcard: { [this.field]: `*${this.value}*` } },
          },
        };
        break;
      case "starts with":
        query = { prefix: { [this.field]: this.value } };
        break;
      case "ends with":
        query = { wildcard: { [this.field]: `*${this.value}` } };
        break;
      default:
        throw new Error(`Unsupported operator: ${this.operator}`);
    }

    // '' ≡ NULL: "does not contain" on empty-equals-null fields should exclude empty/missing
    if (this.emptyEqualsNull && this.operator === "does not contain") {
      query = {
        bool: {
          must: [
            { exists: { field: this.field } },
            {
              bool: {
                must_not: { term: { [this.field]: "" } },
              },
            },
            query,
          ],
        },
      };
    }

    return { query };
  }
}

export class EsNumberFilter implements EsFilter {
  public index: string;
  public field: string;
  public value: number;
  public operator: (typeof filterOperators)["number"][number] | "!=";

  constructor(opts: {
    index: string;
    field: string;
    operator: (typeof filterOperators)["number"][number] | "!=";
    value: number;
  }) {
    this.index = opts.index;
    this.field = opts.field;
    this.value = opts.value;
    this.operator = opts.operator;
  }

  apply(): EsFilterResult {
    switch (this.operator) {
      case "=":
        return { query: { term: { [this.field]: this.value } } };
      case "!=":
        return {
          query: {
            bool: { must_not: { term: { [this.field]: this.value } } },
          },
        };
      case ">":
        return {
          query: { range: { [this.field]: { gt: this.value } } },
        };
      case "<":
        return {
          query: { range: { [this.field]: { lt: this.value } } },
        };
      case ">=":
        return {
          query: { range: { [this.field]: { gte: this.value } } },
        };
      case "<=":
        return {
          query: { range: { [this.field]: { lte: this.value } } },
        };
      default:
        throw new Error(`Unsupported operator: ${this.operator}`);
    }
  }
}

export class EsDateTimeFilter implements EsFilter {
  public index: string;
  public field: string;
  public value: Date;
  public operator: (typeof filterOperators)["datetime"][number];

  constructor(opts: {
    index: string;
    field: string;
    operator: (typeof filterOperators)["datetime"][number];
    value: Date;
  }) {
    this.index = opts.index;
    this.field = opts.field;
    this.value = opts.value;
    this.operator = opts.operator;
  }

  apply(): EsFilterResult {
    const isoValue = new Date(this.value).toISOString();

    const opMap: Record<string, string> = {
      ">": "gt",
      "<": "lt",
      ">=": "gte",
      "<=": "lte",
    };

    const esOp = opMap[this.operator];
    if (!esOp) {
      throw new Error(`Unsupported datetime operator: ${this.operator}`);
    }

    return {
      query: { range: { [this.field]: { [esOp]: isoValue } } },
    };
  }
}

export class EsStringOptionsFilter implements EsFilter {
  public index: string;
  public field: string;
  public values: string[];
  public operator: (typeof filterOperators.stringOptions)[number];
  public emptyEqualsNull?: boolean;

  constructor(opts: {
    index: string;
    field: string;
    operator: (typeof filterOperators.stringOptions)[number];
    values: string[];
    emptyEqualsNull?: boolean;
  }) {
    this.index = opts.index;
    this.field = opts.field;
    this.values = opts.values;
    this.operator = opts.operator;
    this.emptyEqualsNull = opts.emptyEqualsNull;
  }

  apply(): EsFilterResult {
    const hasEmpty = this.emptyEqualsNull && this.values.includes("");

    if (this.operator === "any of") {
      const termsQuery: Record<string, unknown> = {
        terms: { [this.field]: this.values },
      };

      if (hasEmpty) {
        // '' ≡ NULL: also match missing field when '' is in the list
        return {
          query: {
            bool: {
              should: [
                termsQuery,
                { bool: { must_not: { exists: { field: this.field } } } },
              ],
              minimum_should_match: 1,
            },
          },
        };
      }

      return { query: termsQuery };
    }

    // "none of"
    let query: Record<string, unknown> = {
      bool: {
        must_not: { terms: { [this.field]: this.values } },
      },
    };

    if (this.emptyEqualsNull) {
      // '' ≡ NULL: exclude empty/null (which are equivalent)
      const guard = hasEmpty
        ? { exists: { field: this.field } }
        : {
            bool: {
              must_not: { term: { [this.field]: "" } },
            },
          };

      query = {
        bool: {
          must: [query, guard],
        },
      };
    }

    return { query };
  }
}

export class EsCategoryOptionsFilter implements EsFilter {
  public index: string;
  public field: string;
  public key: string;
  public values: string[];
  public operator: (typeof filterOperators.categoryOptions)[number];

  constructor(opts: {
    index: string;
    field: string;
    operator: (typeof filterOperators.categoryOptions)[number];
    key: string;
    values: string[];
  }) {
    this.index = opts.index;
    this.field = opts.field;
    this.key = opts.key;
    this.values = opts.values;
    this.operator = opts.operator;
  }

  apply(): EsFilterResult {
    // Flatten the hierarchical structure into "parent:child" strings
    const flattenedValues = this.values.map(
      (child) => `${this.key}:${child}`,
    );

    switch (this.operator) {
      case "any of":
        return {
          query: { terms: { [this.field]: flattenedValues } },
        };
      case "none of":
        return {
          query: {
            bool: {
              must_not: { terms: { [this.field]: flattenedValues } },
            },
          },
        };
      default:
        throw new Error(`Unsupported operator: ${this.operator}`);
    }
  }
}

/**
 * StringObjectFilter for ES — filters on metadata stored as flattened object type.
 * In ES, metadata is mapped as a flattened/object type, so we access nested keys
 * via dot notation: "metadata.key".
 */
export class EsStringObjectFilter implements EsFilter {
  public index: string;
  public field: string;
  public key: string;
  public value: string;
  public operator: (typeof filterOperators)["stringObject"][number];

  constructor(opts: {
    index: string;
    field: string;
    operator: (typeof filterOperators)["stringObject"][number];
    key: string;
    value: string;
  }) {
    this.index = opts.index;
    this.field = opts.field;
    this.value = opts.value;
    this.operator = opts.operator;
    this.key = opts.key;
  }

  apply(): EsFilterResult {
    const nestedField = `${this.field}.${this.key}`;

    switch (this.operator) {
      case "=":
        return {
          query: { term: { [nestedField]: this.value } },
        };
      case "contains":
        return {
          query: { wildcard: { [nestedField]: `*${this.value}*` } },
        };
      case "does not contain":
        return {
          query: {
            bool: {
              must_not: {
                wildcard: { [nestedField]: `*${this.value}*` },
              },
            },
          },
        };
      case "starts with":
        return {
          query: { prefix: { [nestedField]: this.value } },
        };
      case "ends with":
        return {
          query: { wildcard: { [nestedField]: `*${this.value}` } },
        };
      default:
        throw new Error(`Unsupported operator: ${this.operator}`);
    }
  }
}

export class EsArrayOptionsFilter implements EsFilter {
  public index: string;
  public field: string;
  public values: string[];
  public operator: (typeof filterOperators.arrayOptions)[number];

  constructor(opts: {
    index: string;
    field: string;
    operator: (typeof filterOperators.arrayOptions)[number];
    values: string[];
  }) {
    this.index = opts.index;
    this.field = opts.field;
    this.values = opts.values;
    this.operator = opts.operator;
  }

  apply(): EsFilterResult {
    switch (this.operator) {
      case "any of":
        // Match documents where the array field contains any of the values
        return {
          query: { terms: { [this.field]: this.values } },
        };
      case "none of":
        // Match documents where the array field contains none of the values
        return {
          query: {
            bool: {
              must_not: { terms: { [this.field]: this.values } },
            },
          },
        };
      case "all of":
        // Match documents where the array field contains ALL of the values
        // Each value needs its own term clause, combined with AND (bool.must)
        return {
          query: {
            bool: {
              must: this.values.map((v) => ({
                term: { [this.field]: v },
              })),
            },
          },
        };
      default:
        throw new Error(`Unsupported operator: ${this.operator}`);
    }
  }
}

export class EsNullFilter implements EsFilter {
  public index: string;
  public field: string;
  public operator: (typeof filterOperators)["null"][number];
  public emptyEqualsNull?: boolean;

  constructor(opts: {
    index: string;
    field: string;
    operator: (typeof filterOperators)["null"][number];
    emptyEqualsNull?: boolean;
  }) {
    this.index = opts.index;
    this.field = opts.field;
    this.operator = opts.operator;
    this.emptyEqualsNull = opts.emptyEqualsNull;
  }

  apply(): EsFilterResult {
    const isNull = this.operator === "is null";

    if (this.emptyEqualsNull) {
      // '' ≡ NULL: treat empty string and missing field as the same
      if (isNull) {
        return {
          query: {
            bool: {
              should: [
                { term: { [this.field]: "" } },
                { bool: { must_not: { exists: { field: this.field } } } },
              ],
              minimum_should_match: 1,
            },
          },
        };
      } else {
        // "is not null" — field must exist AND not be empty
        return {
          query: {
            bool: {
              must: [
                { exists: { field: this.field } },
                {
                  bool: {
                    must_not: { term: { [this.field]: "" } },
                  },
                },
              ],
            },
          },
        };
      }
    }

    if (isNull) {
      return {
        query: {
          bool: { must_not: { exists: { field: this.field } } },
        },
      };
    }

    return {
      query: { exists: { field: this.field } },
    };
  }
}

/**
 * NumberObjectFilter for ES — filters on nested numeric values by key.
 * In ES, the field is accessed via dot notation: "field.key".
 */
export class EsNumberObjectFilter implements EsFilter {
  public index: string;
  public field: string;
  public key: string;
  public value: number;
  public operator: (typeof filterOperators)["numberObject"][number] | "!=";

  constructor(opts: {
    index: string;
    field: string;
    operator: (typeof filterOperators)["numberObject"][number] | "!=";
    key: string;
    value: number;
  }) {
    this.index = opts.index;
    this.field = opts.field;
    this.value = opts.value;
    this.operator = opts.operator;
    this.key = opts.key;
  }

  apply(): EsFilterResult {
    const nestedField = `${this.field}.${this.key}`;

    switch (this.operator) {
      case "=":
        return {
          query: { term: { [nestedField]: this.value } },
        };
      case "!=":
        return {
          query: {
            bool: { must_not: { term: { [nestedField]: this.value } } },
          },
        };
      case ">":
        return {
          query: { range: { [nestedField]: { gt: this.value } } },
        };
      case "<":
        return {
          query: { range: { [nestedField]: { lt: this.value } } },
        };
      case ">=":
        return {
          query: { range: { [nestedField]: { gte: this.value } } },
        };
      case "<=":
        return {
          query: { range: { [nestedField]: { lte: this.value } } },
        };
      default:
        throw new Error(`Unsupported operator: ${this.operator}`);
    }
  }
}

export class EsBooleanFilter implements EsFilter {
  public index: string;
  public field: string;
  public operator: (typeof filterOperators)["boolean"][number];
  public value: boolean;

  constructor(opts: {
    index: string;
    field: string;
    operator: (typeof filterOperators)["boolean"][number];
    value: boolean;
  }) {
    this.index = opts.index;
    this.field = opts.field;
    this.value = opts.value;
    this.operator = opts.operator;
  }

  apply(): EsFilterResult {
    switch (this.operator) {
      case "=":
        return {
          query: { term: { [this.field]: this.value } },
        };
      case "<>":
        return {
          query: {
            bool: { must_not: { term: { [this.field]: this.value } } },
          },
        };
      default:
        throw new Error(`Unsupported operator: ${this.operator}`);
    }
  }
}
