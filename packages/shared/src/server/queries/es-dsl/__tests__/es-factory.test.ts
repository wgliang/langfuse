import { describe, it, expect, vi } from "vitest";

import type { FilterCondition } from "../../../../types";
import type { UiColumnMappings, ColumnDefinition } from "../../../../tableDefinitions";
import {
  createEsFilterFromFilterState,
  getProjectIdEsFilter,
} from "../es-factory";
import {
  EsStringFilter,
  EsDateTimeFilter,
  EsStringOptionsFilter,
  EsNumberFilter,
  EsArrayOptionsFilter,
  EsBooleanFilter,
  EsNumberObjectFilter,
  EsStringObjectFilter,
  EsNullFilter,
} from "../es-filter";

// ---------------------------------------------------------------------------
// Mocks
// ---------------------------------------------------------------------------

vi.mock("../../../logger", () => ({
  logger: {
    info: vi.fn(),
    error: vi.fn(),
    warn: vi.fn(),
    debug: vi.fn(),
  },
}));

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const testColumnMapping: UiColumnMappings = [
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
  },
  {
    uiTableName: "Scores",
    uiTableId: "scores",
    clickhouseTableName: "traces",
    clickhouseSelect: "scores_values",
  },
  {
    uiTableName: "Level",
    uiTableId: "level",
    clickhouseTableName: "observations",
    clickhouseSelect: 'o."level"',
    queryPrefix: "o",
  },
];

// ---------------------------------------------------------------------------
// Tests: createEsFilterFromFilterState
// ---------------------------------------------------------------------------

describe("createEsFilterFromFilterState", () => {
  it("should create EsStringFilter for string type", () => {
    const filter: FilterCondition[] = [
      { type: "string", column: "name", operator: "=", value: "my-trace" },
    ];

    const result = createEsFilterFromFilterState(filter, testColumnMapping);
    expect(result).toHaveLength(1);
    expect(result[0]).toBeInstanceOf(EsStringFilter);
    expect(result[0].field).toBe("name");
    // Verify the DSL output
    expect(result[0].apply()).toEqual({
      query: { term: { name: "my-trace" } },
    });
  });

  it("should create EsDateTimeFilter for datetime type", () => {
    const date = new Date("2024-06-15T12:00:00Z");
    const filter: FilterCondition[] = [
      { type: "datetime", column: "timestamp", operator: ">=", value: date },
    ];

    const result = createEsFilterFromFilterState(filter, testColumnMapping);
    expect(result).toHaveLength(1);
    expect(result[0]).toBeInstanceOf(EsDateTimeFilter);
    expect(result[0].apply()).toEqual({
      query: { range: { timestamp: { gte: date.toISOString() } } },
    });
  });

  it("should create EsStringOptionsFilter for stringOptions type", () => {
    const filter: FilterCondition[] = [
      {
        type: "stringOptions",
        column: "userId",
        operator: "any of",
        value: ["alice", "bob"],
      },
    ];

    const result = createEsFilterFromFilterState(filter, testColumnMapping);
    expect(result).toHaveLength(1);
    expect(result[0]).toBeInstanceOf(EsStringOptionsFilter);
    expect(result[0].apply()).toEqual({
      query: { terms: { user_id: ["alice", "bob"] } },
    });
  });

  it("should create EsArrayOptionsFilter for arrayOptions type", () => {
    const filter: FilterCondition[] = [
      {
        type: "arrayOptions",
        column: "tags",
        operator: "all of",
        value: ["tag-a", "tag-b"],
      },
    ];

    const result = createEsFilterFromFilterState(filter, testColumnMapping);
    expect(result).toHaveLength(1);
    expect(result[0]).toBeInstanceOf(EsArrayOptionsFilter);
  });

  it("should create EsNumberFilter for number type", () => {
    const filter: FilterCondition[] = [
      { type: "number", column: "totalCost", operator: ">", value: 100 },
    ];

    const result = createEsFilterFromFilterState(filter, testColumnMapping);
    expect(result).toHaveLength(1);
    expect(result[0]).toBeInstanceOf(EsNumberFilter);
    expect(result[0].apply()).toEqual({
      query: { range: { total_cost: { gt: 100 } } },
    });
  });

  it("should create EsBooleanFilter for boolean type", () => {
    const filter: FilterCondition[] = [
      { type: "boolean", column: "bookmarked", operator: "=", value: true },
    ];

    const result = createEsFilterFromFilterState(filter, testColumnMapping);
    expect(result).toHaveLength(1);
    expect(result[0]).toBeInstanceOf(EsBooleanFilter);
  });

  it("should create EsStringObjectFilter for stringObject type", () => {
    const filter: FilterCondition[] = [
      {
        type: "stringObject",
        column: "metadata",
        key: "environment",
        operator: "=",
        value: "production",
      },
    ];

    const result = createEsFilterFromFilterState(filter, testColumnMapping);
    expect(result).toHaveLength(1);
    expect(result[0]).toBeInstanceOf(EsStringObjectFilter);
    expect(result[0].apply()).toEqual({
      query: { term: { "metadata.environment": "production" } },
    });
  });

  it("should create EsNumberObjectFilter for numberObject type", () => {
    const filter: FilterCondition[] = [
      {
        type: "numberObject",
        column: "scores",
        key: "accuracy",
        operator: ">=",
        value: 0.9,
      },
    ];

    const result = createEsFilterFromFilterState(filter, testColumnMapping);
    expect(result).toHaveLength(1);
    expect(result[0]).toBeInstanceOf(EsNumberObjectFilter);
    expect(result[0].apply()).toEqual({
      query: { range: { "scores_values.accuracy": { gte: 0.9 } } },
    });
  });

  it("should create EsNullFilter for null type", () => {
    const filter: FilterCondition[] = [
      { type: "null", column: "sessionId", operator: "is null", value: "" },
    ];

    const result = createEsFilterFromFilterState(filter, testColumnMapping);
    expect(result).toHaveLength(1);
    expect(result[0]).toBeInstanceOf(EsNullFilter);
  });

  it("should strip table prefix from field name", () => {
    const filter: FilterCondition[] = [
      { type: "string", column: "name", operator: "=", value: "test" },
    ];

    const result = createEsFilterFromFilterState(filter, testColumnMapping);
    // "t.name" -> "name" after stripping prefix
    expect(result[0].field).toBe("name");
  });

  it("should strip quotes from field name", () => {
    const filter: FilterCondition[] = [
      {
        type: "stringOptions",
        column: "level",
        operator: "any of",
        value: ["ERROR"],
      },
    ];

    const result = createEsFilterFromFilterState(filter, testColumnMapping);
    // 'o."level"' -> "level" after stripping prefix and quotes
    expect(result[0].field).toBe("level");
  });

  it("should skip positionInTrace filters", () => {
    const filter: FilterCondition[] = [
      { type: "string", column: "name", operator: "=", value: "test" },
      // positionInTrace should be skipped
      {
        type: "positionInTrace" as any,
        column: "position",
        operator: "=",
        key: "root",
      },
    ];

    const result = createEsFilterFromFilterState(filter, testColumnMapping);
    expect(result).toHaveLength(1);
  });

  it("should handle multiple filters", () => {
    const filter: FilterCondition[] = [
      { type: "string", column: "name", operator: "=", value: "test" },
      {
        type: "datetime",
        column: "timestamp",
        operator: ">=",
        value: new Date("2024-01-01"),
      },
      { type: "number", column: "totalCost", operator: "<", value: 50 },
    ];

    const result = createEsFilterFromFilterState(filter, testColumnMapping);
    expect(result).toHaveLength(3);
  });

  it("should throw on invalid column", () => {
    const filter: FilterCondition[] = [
      {
        type: "string",
        column: "nonExistentColumn",
        operator: "=",
        value: "test",
      },
    ];

    expect(() =>
      createEsFilterFromFilterState(filter, testColumnMapping),
    ).toThrow("does not match");
  });

  it("should pass emptyEqualsNull from column mapping", () => {
    const filter: FilterCondition[] = [
      { type: "string", column: "name", operator: "=", value: "" },
    ];

    const result = createEsFilterFromFilterState(filter, testColumnMapping);
    const stringFilter = result[0] as EsStringFilter;
    expect(stringFilter.emptyEqualsNull).toBe(true);
    // Verify it affects the output
    expect(stringFilter.apply().query).toHaveProperty("bool.should");
  });

  it("should validate column definition compatibility", () => {
    const columnDefs: ColumnDefinition[] = [
      {
        name: "Name",
        id: "name",
        type: "number", // Incompatible with "string" filter
        internal: "name",
      },
    ];

    const filter: FilterCondition[] = [
      { type: "string", column: "name", operator: "=", value: "test" },
    ];

    expect(() =>
      createEsFilterFromFilterState(filter, testColumnMapping, columnDefs),
    ).toThrow("Invalid filter type");
  });
});

// ---------------------------------------------------------------------------
// Tests: getProjectIdEsFilter
// ---------------------------------------------------------------------------

describe("getProjectIdEsFilter", () => {
  it("should create filters for all three tables", () => {
    const result = getProjectIdEsFilter("proj-123");

    expect(result.tracesFilter.length()).toBe(1);
    expect(result.scoresFilter.length()).toBe(1);
    expect(result.observationsFilter.length()).toBe(1);
  });

  it("should produce correct ES DSL for project_id filter", () => {
    const result = getProjectIdEsFilter("proj-abc");

    expect(result.tracesFilter.apply()).toEqual({
      query: { term: { project_id: "proj-abc" } },
    });

    expect(result.scoresFilter.apply()).toEqual({
      query: { term: { project_id: "proj-abc" } },
    });

    expect(result.observationsFilter.apply()).toEqual({
      query: { term: { project_id: "proj-abc" } },
    });
  });
});
