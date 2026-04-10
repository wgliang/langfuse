import { describe, it, expect, vi } from "vitest";

/**
 * CH vs ES Equivalence Tests
 *
 * These tests verify that ES Filter and ClickHouse Filter produce
 * semantically equivalent results for the same FilterState input.
 *
 * Since the output formats are completely different (SQL strings vs JSON DSL),
 * we verify semantic equivalence by checking that:
 * 1. Both produce output for the same input (no crashes)
 * 2. The logical intent is preserved (operator semantics, field targeting, values)
 * 3. Edge cases (emptyEqualsNull, multi-value) are handled consistently
 */

// ---------------------------------------------------------------------------
// Mocks — must come before module imports that trigger env/module resolution
// ---------------------------------------------------------------------------

vi.mock("../../../../env", () => ({
  env: {
    NODE_ENV: "test",
    CLICKHOUSE_URL: "http://localhost:8123",
    CLICKHOUSE_USER: "default",
    CLICKHOUSE_PASSWORD: "",
    LANGFUSE_S3_EVENT_UPLOAD_BUCKET: "test-bucket",
  },
}));

vi.mock("../../../logger", () => ({
  logger: {
    info: vi.fn(),
    error: vi.fn(),
    warn: vi.fn(),
    debug: vi.fn(),
  },
}));

vi.mock("../../../clickhouse/schemaUtils", () => ({
  isValidTableName: () => true,
}));

// Mock the repositories module to provide clickhouseCompliantRandomCharacters
vi.mock("../../../repositories", () => ({
  clickhouseCompliantRandomCharacters: () => "abc123",
}));

// ---------------------------------------------------------------------------
// Imports — after mocks
// ---------------------------------------------------------------------------

import type { FilterCondition } from "../../../../types";
import type { UiColumnMappings } from "../../../../tableDefinitions";

// CH imports
import {
  StringFilter,
  NumberFilter,
  DateTimeFilter,
  StringOptionsFilter,
  ArrayOptionsFilter,
  BooleanFilter,
  NullFilter,
  StringObjectFilter,
  NumberObjectFilter,
  FilterList,
} from "../../clickhouse-sql/clickhouse-filter";
import { createFilterFromFilterState } from "../../clickhouse-sql/factory";

// ES imports
import {
  EsStringFilter,
  EsNumberFilter,
  EsDateTimeFilter,
  EsStringOptionsFilter,
  EsArrayOptionsFilter,
  EsBooleanFilter,
  EsNullFilter,
  EsStringObjectFilter,
  EsNumberObjectFilter,
} from "../es-filter";
import { EsFilterList } from "../es-filter-list";
import { createEsFilterFromFilterState } from "../es-factory";

// ---------------------------------------------------------------------------
// Shared column mapping for tests
// ---------------------------------------------------------------------------

const sharedColumnMapping: UiColumnMappings = [
  {
    uiTableName: "Name",
    uiTableId: "name",
    clickhouseTableName: "traces",
    clickhouseSelect: "name",
    queryPrefix: "t",
    emptyEqualsNull: true,
  },
  {
    uiTableName: "Timestamp",
    uiTableId: "timestamp",
    clickhouseTableName: "traces",
    clickhouseSelect: "timestamp",
    queryPrefix: "t",
  },
  {
    uiTableName: "User ID",
    uiTableId: "userId",
    clickhouseTableName: "traces",
    clickhouseSelect: "user_id",
    queryPrefix: "t",
  },
  {
    uiTableName: "Tags",
    uiTableId: "tags",
    clickhouseTableName: "traces",
    clickhouseSelect: "tags",
    queryPrefix: "t",
  },
  {
    uiTableName: "Total Cost",
    uiTableId: "totalCost",
    clickhouseTableName: "observations",
    clickhouseSelect: "total_cost",
    queryPrefix: "o",
  },
  {
    uiTableName: "Metadata",
    uiTableId: "metadata",
    clickhouseTableName: "traces",
    clickhouseSelect: "metadata",
    queryPrefix: "t",
  },
  {
    uiTableName: "Bookmarked",
    uiTableId: "bookmarked",
    clickhouseTableName: "traces",
    clickhouseSelect: "bookmarked",
    queryPrefix: "t",
  },
  {
    uiTableName: "Session ID",
    uiTableId: "sessionId",
    clickhouseTableName: "traces",
    clickhouseSelect: "session_id",
    queryPrefix: "t",
    emptyEqualsNull: true,
  },
  {
    uiTableName: "Scores",
    uiTableId: "scores",
    clickhouseTableName: "traces",
    clickhouseSelect: "scores_values",
  },
];

// ---------------------------------------------------------------------------
// Helper: run both factories on the same FilterCondition[]
// ---------------------------------------------------------------------------

function buildBothFilters(filters: FilterCondition[]) {
  const chFilters = createFilterFromFilterState(filters, sharedColumnMapping);
  const esFilters = createEsFilterFromFilterState(filters, sharedColumnMapping);
  return { chFilters, esFilters };
}

// ---------------------------------------------------------------------------
// Equivalence tests
// ---------------------------------------------------------------------------

describe("CH vs ES Equivalence — String Filters", () => {
  const ops = ["=", "contains", "does not contain", "starts with", "ends with"] as const;

  for (const op of ops) {
    it(`operator "${op}" should be handled by both CH and ES`, () => {
      const filter: FilterCondition[] = [
        { type: "string", column: "name", operator: op, value: "test-value" },
      ];

      const { chFilters, esFilters } = buildBothFilters(filter);

      expect(chFilters).toHaveLength(1);
      expect(esFilters).toHaveLength(1);

      // Both should produce output without error
      const chResult = chFilters[0].apply();
      const esResult = esFilters[0].apply();

      // CH produces { query: string, params: object }
      expect(chResult.query).toBeDefined();
      expect(typeof chResult.query).toBe("string");

      // ES produces { query: object }
      expect(esResult.query).toBeDefined();
      expect(typeof esResult.query).toBe("object");
    });
  }

  it('emptyEqualsNull semantics are preserved for "=" with empty value', () => {
    const filter: FilterCondition[] = [
      { type: "string", column: "name", operator: "=", value: "" },
    ];

    const { chFilters, esFilters } = buildBothFilters(filter);

    const chResult = chFilters[0].apply();
    const esResult = esFilters[0].apply();

    // CH: (name = '' OR name IS NULL)
    expect(chResult.query).toContain("IS NULL");

    // ES: bool.should with term("") and must_not.exists
    expect(esResult.query).toHaveProperty("bool.should");
    const should = (esResult.query as any).bool.should;
    expect(should).toHaveLength(2);
  });
});

describe("CH vs ES Equivalence — Number Filters", () => {
  const ops = ["=", ">", "<", ">=", "<="] as const;

  for (const op of ops) {
    it(`operator "${op}" should produce matching semantics`, () => {
      const filter: FilterCondition[] = [
        { type: "number", column: "totalCost", operator: op, value: 42.5 },
      ];

      const { chFilters, esFilters } = buildBothFilters(filter);

      expect(chFilters).toHaveLength(1);
      expect(esFilters).toHaveLength(1);

      const chResult = chFilters[0].apply();
      const esResult = esFilters[0].apply();

      // CH: "o.total_cost > {numberFilterXXX: Decimal64(12)}"
      expect(chResult.query).toContain("total_cost");
      expect(chResult.query).toContain(op);

      // ES: either term or range
      expect(esResult.query).toBeDefined();
    });
  }
});

describe("CH vs ES Equivalence — DateTime Filters", () => {
  const date = new Date("2024-06-15T12:00:00Z");

  it(">= should produce time range in both systems", () => {
    const filter: FilterCondition[] = [
      { type: "datetime", column: "timestamp", operator: ">=", value: date },
    ];

    const { chFilters, esFilters } = buildBothFilters(filter);

    const chResult = chFilters[0].apply();
    const esResult = esFilters[0].apply();

    // CH: "t.timestamp >= {dateTimeFilterXXX: DateTime64(3)}"
    expect(chResult.query).toContain("timestamp");
    expect(chResult.query).toContain(">=");

    // ES: { range: { timestamp: { gte: "2024-06-15T12:00:00.000Z" } } }
    expect(esResult.query).toEqual({
      range: { timestamp: { gte: date.toISOString() } },
    });
  });
});

describe("CH vs ES Equivalence — StringOptions Filters", () => {
  it('"any of" should produce IN (CH) / terms (ES)', () => {
    const filter: FilterCondition[] = [
      {
        type: "stringOptions",
        column: "userId",
        operator: "any of",
        value: ["alice", "bob"],
      },
    ];

    const { chFilters, esFilters } = buildBothFilters(filter);

    const chResult = chFilters[0].apply();
    const esResult = esFilters[0].apply();

    expect(chResult.query).toContain("IN");
    expect(esResult.query).toEqual({
      terms: { user_id: ["alice", "bob"] },
    });
  });

  it('"none of" should produce NOT IN (CH) / must_not.terms (ES)', () => {
    const filter: FilterCondition[] = [
      {
        type: "stringOptions",
        column: "userId",
        operator: "none of",
        value: ["charlie"],
      },
    ];

    const { chFilters, esFilters } = buildBothFilters(filter);

    const chResult = chFilters[0].apply();
    const esResult = esFilters[0].apply();

    expect(chResult.query).toContain("NOT IN");
    expect(esResult.query).toHaveProperty("bool.must_not");
  });
});

describe("CH vs ES Equivalence — ArrayOptions Filters", () => {
  it('"any of" should produce hasAny (CH) / terms (ES)', () => {
    const filter: FilterCondition[] = [
      {
        type: "arrayOptions",
        column: "tags",
        operator: "any of",
        value: ["tag-a"],
      },
    ];

    const { chFilters, esFilters } = buildBothFilters(filter);

    const chResult = chFilters[0].apply();
    const esResult = esFilters[0].apply();

    expect(chResult.query).toContain("hasAny");
    expect(esResult.query).toEqual({
      terms: { tags: ["tag-a"] },
    });
  });

  it('"all of" should produce hasAll (CH) / bool.must[term...] (ES)', () => {
    const filter: FilterCondition[] = [
      {
        type: "arrayOptions",
        column: "tags",
        operator: "all of",
        value: ["tag-x", "tag-y"],
      },
    ];

    const { chFilters, esFilters } = buildBothFilters(filter);

    const chResult = chFilters[0].apply();
    const esResult = esFilters[0].apply();

    expect(chResult.query).toContain("hasAll");
    expect(esResult.query).toEqual({
      bool: {
        must: [
          { term: { tags: "tag-x" } },
          { term: { tags: "tag-y" } },
        ],
      },
    });
  });

  it('"none of" should produce hasAny=False (CH) / must_not.terms (ES)', () => {
    const filter: FilterCondition[] = [
      {
        type: "arrayOptions",
        column: "tags",
        operator: "none of",
        value: ["bad"],
      },
    ];

    const { chFilters, esFilters } = buildBothFilters(filter);

    const chResult = chFilters[0].apply();
    const esResult = esFilters[0].apply();

    expect(chResult.query).toContain("hasAny");
    expect(chResult.query).toContain("False");
    expect(esResult.query).toHaveProperty("bool.must_not");
  });
});

describe("CH vs ES Equivalence — Metadata (StringObject) Filters", () => {
  it('"=" on metadata should target correct nested path', () => {
    const filter: FilterCondition[] = [
      {
        type: "stringObject",
        column: "metadata",
        key: "environment",
        operator: "=",
        value: "production",
      },
    ];

    const { chFilters, esFilters } = buildBothFilters(filter);

    const chResult = chFilters[0].apply();
    const esResult = esFilters[0].apply();

    // CH: metadata[{key: String}] = {value: String}
    expect(chResult.query).toContain("metadata");
    expect(Object.keys(chResult.params).length).toBe(2);

    // ES: term on "metadata.environment"
    expect(esResult.query).toEqual({
      term: { "metadata.environment": "production" },
    });
  });
});

describe("CH vs ES Equivalence — NumberObject Filters", () => {
  it('">" on score should target correct nested path', () => {
    const filter: FilterCondition[] = [
      {
        type: "numberObject",
        column: "scores",
        key: "accuracy",
        operator: ">",
        value: 0.8,
      },
    ];

    const { chFilters, esFilters } = buildBothFilters(filter);

    const chResult = chFilters[0].apply();
    const esResult = esFilters[0].apply();

    // CH: complex arrayFilter expression
    expect(chResult.query).toContain("arrayFilter");

    // ES: range on "scores_values.accuracy"
    expect(esResult.query).toEqual({
      range: { "scores_values.accuracy": { gt: 0.8 } },
    });
  });
});

describe("CH vs ES Equivalence — Boolean Filters", () => {
  it('"=" should produce matching semantics', () => {
    const filter: FilterCondition[] = [
      { type: "boolean", column: "bookmarked", operator: "=", value: true },
    ];

    const { chFilters, esFilters } = buildBothFilters(filter);

    const chResult = chFilters[0].apply();
    const esResult = esFilters[0].apply();

    expect(chResult.query).toContain("bookmarked");
    expect(chResult.query).toContain("=");

    expect(esResult.query).toEqual({
      term: { bookmarked: true },
    });
  });

  it('"<>" should negate in both systems', () => {
    const filter: FilterCondition[] = [
      { type: "boolean", column: "bookmarked", operator: "<>", value: false },
    ];

    const { chFilters, esFilters } = buildBothFilters(filter);

    const chResult = chFilters[0].apply();
    const esResult = esFilters[0].apply();

    expect(chResult.query).toContain("<>");
    expect(esResult.query).toEqual({
      bool: { must_not: { term: { bookmarked: false } } },
    });
  });
});

describe("CH vs ES Equivalence — Null Filters", () => {
  it('"is null" should produce IS NULL (CH) / must_not.exists (ES)', () => {
    const filter: FilterCondition[] = [
      { type: "null", column: "sessionId", operator: "is null", value: "" },
    ];

    const { chFilters, esFilters } = buildBothFilters(filter);

    const chResult = chFilters[0].apply();
    const esResult = esFilters[0].apply();

    // CH with emptyEqualsNull: (session_id = '' OR session_id IS NULL)
    expect(chResult.query).toContain("IS NULL");

    // ES with emptyEqualsNull: bool.should[term(""), must_not.exists]
    expect(esResult.query).toHaveProperty("bool.should");
  });

  it('"is not null" should produce IS NOT NULL (CH) / exists + not empty (ES)', () => {
    const filter: FilterCondition[] = [
      { type: "null", column: "sessionId", operator: "is not null", value: "" },
    ];

    const { chFilters, esFilters } = buildBothFilters(filter);

    const chResult = chFilters[0].apply();
    const esResult = esFilters[0].apply();

    // CH with emptyEqualsNull: (session_id != '' AND session_id IS NOT NULL)
    expect(chResult.query).toContain("IS NOT NULL");

    // ES with emptyEqualsNull: bool.must[exists, must_not.term("")]
    expect(esResult.query).toHaveProperty("bool.must");
  });
});

describe("CH vs ES Equivalence — Combined Filters", () => {
  it("multiple filters should combine with AND in both systems", () => {
    const filters: FilterCondition[] = [
      { type: "string", column: "name", operator: "contains", value: "test" },
      {
        type: "datetime",
        column: "timestamp",
        operator: ">=",
        value: new Date("2024-01-01"),
      },
      { type: "number", column: "totalCost", operator: ">", value: 0 },
    ];

    const chFilters = createFilterFromFilterState(filters, sharedColumnMapping);
    const esFilters = createEsFilterFromFilterState(
      filters,
      sharedColumnMapping,
    );

    expect(chFilters).toHaveLength(3);
    expect(esFilters).toHaveLength(3);

    // CH: FilterList joins with AND
    const chList = new FilterList(chFilters);
    const chCombined = chList.apply();
    expect(chCombined.query).toContain("AND");

    // ES: EsFilterList uses bool.filter (AND semantics)
    const esList = new EsFilterList(esFilters);
    const esCombined = esList.apply();
    expect(esCombined.query).toHaveProperty("bool.filter");
    expect((esCombined.query as any).bool.filter).toHaveLength(3);
  });

  it("empty filter set should produce identity in both systems", () => {
    const chList = new FilterList([]);
    const esList = new EsFilterList([]);

    const chResult = chList.apply();
    const esResult = esList.apply();

    // CH: empty string (no conditions)
    expect(chResult.query).toBe("");

    // ES: match_all
    expect(esResult.query).toEqual({ match_all: {} });
  });
});
