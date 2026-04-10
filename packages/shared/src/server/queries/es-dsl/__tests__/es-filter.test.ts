import { describe, it, expect } from "vitest";

import {
  EsStringFilter,
  EsNumberFilter,
  EsDateTimeFilter,
  EsStringOptionsFilter,
  EsCategoryOptionsFilter,
  EsArrayOptionsFilter,
  EsStringObjectFilter,
  EsNumberObjectFilter,
  EsBooleanFilter,
  EsNullFilter,
} from "../es-filter";
import { EsFilterList } from "../es-filter-list";

// ==========================================================================
// EsStringFilter
// ==========================================================================
describe("EsStringFilter", () => {
  const base = { index: "traces", field: "name" };

  it('operator "=" should produce a term query', () => {
    const f = new EsStringFilter({ ...base, operator: "=", value: "my-trace" });
    expect(f.apply()).toEqual({
      query: { term: { name: "my-trace" } },
    });
  });

  it('"contains" should produce a wildcard query', () => {
    const f = new EsStringFilter({ ...base, operator: "contains", value: "search" });
    expect(f.apply()).toEqual({
      query: { wildcard: { name: "*search*" } },
    });
  });

  it('"starts with" should produce a prefix query', () => {
    const f = new EsStringFilter({ ...base, operator: "starts with", value: "pre" });
    expect(f.apply()).toEqual({
      query: { prefix: { name: "pre" } },
    });
  });

  it('"ends with" should produce a wildcard suffix query', () => {
    const f = new EsStringFilter({ ...base, operator: "ends with", value: "fix" });
    expect(f.apply()).toEqual({
      query: { wildcard: { name: "*fix" } },
    });
  });

  it('"does not contain" should produce a bool.must_not wildcard', () => {
    const f = new EsStringFilter({ ...base, operator: "does not contain", value: "bad" });
    expect(f.apply()).toEqual({
      query: {
        bool: { must_not: { wildcard: { name: "*bad*" } } },
      },
    });
  });

  // --- emptyEqualsNull ---
  it('emptyEqualsNull + "=" with empty value should match empty or missing', () => {
    const f = new EsStringFilter({
      ...base,
      operator: "=",
      value: "",
      emptyEqualsNull: true,
    });
    const result = f.apply();
    expect(result.query).toEqual({
      bool: {
        should: [
          { term: { name: "" } },
          { bool: { must_not: { exists: { field: "name" } } } },
        ],
        minimum_should_match: 1,
      },
    });
  });

  it('emptyEqualsNull + "contains" with empty value should match empty or missing', () => {
    const f = new EsStringFilter({
      ...base,
      operator: "contains",
      value: "",
      emptyEqualsNull: true,
    });
    const result = f.apply();
    expect(result.query).toHaveProperty("bool.should");
  });

  it('emptyEqualsNull + "does not contain" should exclude empty and missing', () => {
    const f = new EsStringFilter({
      ...base,
      operator: "does not contain",
      value: "test",
      emptyEqualsNull: true,
    });
    const result = f.apply();
    // Should have exists + must_not empty + original does-not-contain
    expect(result.query).toHaveProperty("bool.must");
    const must = (result.query as any).bool.must;
    expect(must).toHaveLength(3);
    expect(must[0]).toEqual({ exists: { field: "name" } });
  });

  it("should throw on unsupported operator", () => {
    const f = new EsStringFilter({
      ...base,
      operator: "invalid op" as any,
      value: "x",
    });
    expect(() => f.apply()).toThrow("Unsupported operator");
  });
});

// ==========================================================================
// EsNumberFilter
// ==========================================================================
describe("EsNumberFilter", () => {
  const base = { index: "observations", field: "total_cost" };

  it('"=" should produce a term query', () => {
    const f = new EsNumberFilter({ ...base, operator: "=", value: 42 });
    expect(f.apply()).toEqual({
      query: { term: { total_cost: 42 } },
    });
  });

  it('"!=" should produce a bool.must_not.term', () => {
    const f = new EsNumberFilter({ ...base, operator: "!=", value: 0 });
    expect(f.apply()).toEqual({
      query: { bool: { must_not: { term: { total_cost: 0 } } } },
    });
  });

  it.each([
    { op: ">", esOp: "gt" },
    { op: "<", esOp: "lt" },
    { op: ">=", esOp: "gte" },
    { op: "<=", esOp: "lte" },
  ] as const)('operator "$op" should produce range.$esOp', ({ op, esOp }) => {
    const f = new EsNumberFilter({ ...base, operator: op, value: 100 });
    expect(f.apply()).toEqual({
      query: { range: { total_cost: { [esOp]: 100 } } },
    });
  });

  it("should throw on unsupported operator", () => {
    const f = new EsNumberFilter({
      ...base,
      operator: "BETWEEN" as any,
      value: 5,
    });
    expect(() => f.apply()).toThrow("Unsupported operator");
  });
});

// ==========================================================================
// EsDateTimeFilter
// ==========================================================================
describe("EsDateTimeFilter", () => {
  const base = { index: "traces", field: "timestamp" };
  const date = new Date("2024-06-15T12:00:00Z");

  it.each([
    { op: ">", esOp: "gt" },
    { op: "<", esOp: "lt" },
    { op: ">=", esOp: "gte" },
    { op: "<=", esOp: "lte" },
  ] as const)('operator "$op" should produce range.$esOp with ISO string', ({ op, esOp }) => {
    const f = new EsDateTimeFilter({ ...base, operator: op, value: date });
    const result = f.apply();
    expect(result).toEqual({
      query: { range: { timestamp: { [esOp]: date.toISOString() } } },
    });
  });

  it("should throw on unsupported operator", () => {
    const f = new EsDateTimeFilter({
      ...base,
      operator: "=" as any,
      value: date,
    });
    expect(() => f.apply()).toThrow("Unsupported datetime operator");
  });
});

// ==========================================================================
// EsStringOptionsFilter
// ==========================================================================
describe("EsStringOptionsFilter", () => {
  const base = { index: "traces", field: "user_id" };

  it('"any of" should produce a terms query', () => {
    const f = new EsStringOptionsFilter({
      ...base,
      operator: "any of",
      values: ["alice", "bob"],
    });
    expect(f.apply()).toEqual({
      query: { terms: { user_id: ["alice", "bob"] } },
    });
  });

  it('"none of" should produce bool.must_not.terms', () => {
    const f = new EsStringOptionsFilter({
      ...base,
      operator: "none of",
      values: ["charlie"],
    });
    expect(f.apply()).toEqual({
      query: {
        bool: { must_not: { terms: { user_id: ["charlie"] } } },
      },
    });
  });

  // --- emptyEqualsNull ---
  it('emptyEqualsNull + "any of" with "" should also match missing', () => {
    const f = new EsStringOptionsFilter({
      ...base,
      operator: "any of",
      values: ["", "alice"],
      emptyEqualsNull: true,
    });
    const result = f.apply();
    expect(result.query).toHaveProperty("bool.should");
    const should = (result.query as any).bool.should;
    expect(should).toHaveLength(2);
    // terms query and must_not exists
    expect(should[0]).toEqual({ terms: { user_id: ["", "alice"] } });
    expect(should[1]).toEqual({
      bool: { must_not: { exists: { field: "user_id" } } },
    });
  });

  it('emptyEqualsNull + "none of" should exclude empty/null equivalents', () => {
    const f = new EsStringOptionsFilter({
      ...base,
      operator: "none of",
      values: ["alice"],
      emptyEqualsNull: true,
    });
    const result = f.apply();
    // Should have bool.must with [must_not.terms, must_not.term("")]
    expect(result.query).toHaveProperty("bool.must");
  });

  it('emptyEqualsNull + "none of" with "" should require exists', () => {
    const f = new EsStringOptionsFilter({
      ...base,
      operator: "none of",
      values: ["", "alice"],
      emptyEqualsNull: true,
    });
    const result = f.apply();
    expect(result.query).toHaveProperty("bool.must");
    const must = (result.query as any).bool.must;
    // Guard should be exists (since hasEmpty=true)
    expect(must).toEqual(
      expect.arrayContaining([{ exists: { field: "user_id" } }]),
    );
  });
});

// ==========================================================================
// EsCategoryOptionsFilter
// ==========================================================================
describe("EsCategoryOptionsFilter", () => {
  const base = { index: "traces", field: "categories" };

  it('"any of" should flatten key:child and produce terms', () => {
    const f = new EsCategoryOptionsFilter({
      ...base,
      key: "env",
      operator: "any of",
      values: ["prod", "staging"],
    });
    expect(f.apply()).toEqual({
      query: { terms: { categories: ["env:prod", "env:staging"] } },
    });
  });

  it('"none of" should produce bool.must_not.terms with flattened values', () => {
    const f = new EsCategoryOptionsFilter({
      ...base,
      key: "env",
      operator: "none of",
      values: ["dev"],
    });
    expect(f.apply()).toEqual({
      query: {
        bool: {
          must_not: { terms: { categories: ["env:dev"] } },
        },
      },
    });
  });
});

// ==========================================================================
// EsArrayOptionsFilter
// ==========================================================================
describe("EsArrayOptionsFilter", () => {
  const base = { index: "traces", field: "tags" };

  it('"any of" should produce a terms query', () => {
    const f = new EsArrayOptionsFilter({
      ...base,
      operator: "any of",
      values: ["tag-a", "tag-b"],
    });
    expect(f.apply()).toEqual({
      query: { terms: { tags: ["tag-a", "tag-b"] } },
    });
  });

  it('"none of" should produce bool.must_not.terms', () => {
    const f = new EsArrayOptionsFilter({
      ...base,
      operator: "none of",
      values: ["bad-tag"],
    });
    expect(f.apply()).toEqual({
      query: {
        bool: { must_not: { terms: { tags: ["bad-tag"] } } },
      },
    });
  });

  it('"all of" should produce bool.must with individual term clauses', () => {
    const f = new EsArrayOptionsFilter({
      ...base,
      operator: "all of",
      values: ["tag-x", "tag-y", "tag-z"],
    });
    expect(f.apply()).toEqual({
      query: {
        bool: {
          must: [
            { term: { tags: "tag-x" } },
            { term: { tags: "tag-y" } },
            { term: { tags: "tag-z" } },
          ],
        },
      },
    });
  });
});

// ==========================================================================
// EsStringObjectFilter
// ==========================================================================
describe("EsStringObjectFilter", () => {
  const base = { index: "traces", field: "metadata" };

  it('"=" should produce term on nested field', () => {
    const f = new EsStringObjectFilter({
      ...base,
      key: "environment",
      operator: "=",
      value: "production",
    });
    expect(f.apply()).toEqual({
      query: { term: { "metadata.environment": "production" } },
    });
  });

  it('"contains" should produce wildcard on nested field', () => {
    const f = new EsStringObjectFilter({
      ...base,
      key: "env",
      operator: "contains",
      value: "prod",
    });
    expect(f.apply()).toEqual({
      query: { wildcard: { "metadata.env": "*prod*" } },
    });
  });

  it('"does not contain" should produce must_not wildcard', () => {
    const f = new EsStringObjectFilter({
      ...base,
      key: "env",
      operator: "does not contain",
      value: "test",
    });
    expect(f.apply()).toEqual({
      query: {
        bool: {
          must_not: { wildcard: { "metadata.env": "*test*" } },
        },
      },
    });
  });

  it('"starts with" should produce prefix on nested field', () => {
    const f = new EsStringObjectFilter({
      ...base,
      key: "env",
      operator: "starts with",
      value: "pre",
    });
    expect(f.apply()).toEqual({
      query: { prefix: { "metadata.env": "pre" } },
    });
  });

  it('"ends with" should produce wildcard suffix on nested field', () => {
    const f = new EsStringObjectFilter({
      ...base,
      key: "env",
      operator: "ends with",
      value: "ion",
    });
    expect(f.apply()).toEqual({
      query: { wildcard: { "metadata.env": "*ion" } },
    });
  });
});

// ==========================================================================
// EsNumberObjectFilter
// ==========================================================================
describe("EsNumberObjectFilter", () => {
  const base = { index: "traces", field: "scores" };

  it('"=" should produce term on nested field', () => {
    const f = new EsNumberObjectFilter({
      ...base,
      key: "accuracy",
      operator: "=",
      value: 0.95,
    });
    expect(f.apply()).toEqual({
      query: { term: { "scores.accuracy": 0.95 } },
    });
  });

  it('"!=" should produce bool.must_not.term', () => {
    const f = new EsNumberObjectFilter({
      ...base,
      key: "accuracy",
      operator: "!=",
      value: 0,
    });
    expect(f.apply()).toEqual({
      query: {
        bool: { must_not: { term: { "scores.accuracy": 0 } } },
      },
    });
  });

  it.each([
    { op: ">", esOp: "gt" },
    { op: "<", esOp: "lt" },
    { op: ">=", esOp: "gte" },
    { op: "<=", esOp: "lte" },
  ] as const)('operator "$op" should produce range.$esOp on nested field', ({ op, esOp }) => {
    const f = new EsNumberObjectFilter({
      ...base,
      key: "score",
      operator: op,
      value: 0.5,
    });
    expect(f.apply()).toEqual({
      query: { range: { "scores.score": { [esOp]: 0.5 } } },
    });
  });
});

// ==========================================================================
// EsBooleanFilter
// ==========================================================================
describe("EsBooleanFilter", () => {
  const base = { index: "traces", field: "bookmarked" };

  it('"=" should produce a term query', () => {
    const f = new EsBooleanFilter({ ...base, operator: "=", value: true });
    expect(f.apply()).toEqual({
      query: { term: { bookmarked: true } },
    });
  });

  it('"<>" should produce bool.must_not.term', () => {
    const f = new EsBooleanFilter({ ...base, operator: "<>", value: true });
    expect(f.apply()).toEqual({
      query: {
        bool: { must_not: { term: { bookmarked: true } } },
      },
    });
  });

  it('"=" with false should produce term with false', () => {
    const f = new EsBooleanFilter({ ...base, operator: "=", value: false });
    expect(f.apply()).toEqual({
      query: { term: { bookmarked: false } },
    });
  });
});

// ==========================================================================
// EsNullFilter
// ==========================================================================
describe("EsNullFilter", () => {
  const base = { index: "traces", field: "session_id" };

  it('"is null" should produce bool.must_not.exists', () => {
    const f = new EsNullFilter({ ...base, operator: "is null" });
    expect(f.apply()).toEqual({
      query: {
        bool: { must_not: { exists: { field: "session_id" } } },
      },
    });
  });

  it('"is not null" should produce exists query', () => {
    const f = new EsNullFilter({ ...base, operator: "is not null" });
    expect(f.apply()).toEqual({
      query: { exists: { field: "session_id" } },
    });
  });

  // --- emptyEqualsNull ---
  it('emptyEqualsNull + "is null" should match empty or missing', () => {
    const f = new EsNullFilter({
      ...base,
      operator: "is null",
      emptyEqualsNull: true,
    });
    const result = f.apply();
    expect(result.query).toEqual({
      bool: {
        should: [
          { term: { session_id: "" } },
          { bool: { must_not: { exists: { field: "session_id" } } } },
        ],
        minimum_should_match: 1,
      },
    });
  });

  it('emptyEqualsNull + "is not null" should require exists AND not empty', () => {
    const f = new EsNullFilter({
      ...base,
      operator: "is not null",
      emptyEqualsNull: true,
    });
    const result = f.apply();
    expect(result.query).toEqual({
      bool: {
        must: [
          { exists: { field: "session_id" } },
          {
            bool: {
              must_not: { term: { session_id: "" } },
            },
          },
        ],
      },
    });
  });
});

// ==========================================================================
// EsFilterList
// ==========================================================================
describe("EsFilterList", () => {
  it("empty list should produce match_all", () => {
    const list = new EsFilterList();
    expect(list.apply()).toEqual({
      query: { match_all: {} },
    });
  });

  it("single filter should return its query directly", () => {
    const list = new EsFilterList([
      new EsStringFilter({
        index: "traces",
        field: "name",
        operator: "=",
        value: "test",
      }),
    ]);
    expect(list.apply()).toEqual({
      query: { term: { name: "test" } },
    });
  });

  it("multiple filters should combine with bool.filter (AND)", () => {
    const list = new EsFilterList([
      new EsStringFilter({
        index: "traces",
        field: "name",
        operator: "=",
        value: "test",
      }),
      new EsNumberFilter({
        index: "traces",
        field: "total_cost",
        operator: ">",
        value: 100,
      }),
    ]);
    expect(list.apply()).toEqual({
      query: {
        bool: {
          filter: [
            { term: { name: "test" } },
            { range: { total_cost: { gt: 100 } } },
          ],
        },
      },
    });
  });

  it("push() should add filters", () => {
    const list = new EsFilterList();
    expect(list.length()).toBe(0);

    list.push(
      new EsBooleanFilter({
        index: "traces",
        field: "bookmarked",
        operator: "=",
        value: true,
      }),
    );
    expect(list.length()).toBe(1);
  });

  it("find() should locate a filter", () => {
    const list = new EsFilterList([
      new EsStringFilter({
        index: "traces",
        field: "name",
        operator: "=",
        value: "x",
      }),
      new EsNumberFilter({
        index: "traces",
        field: "cost",
        operator: ">",
        value: 0,
      }),
    ]);

    const found = list.find((f) => f.field === "cost");
    expect(found).toBeDefined();
    expect(found!.field).toBe("cost");
  });

  it("filter() should return a subset", () => {
    const list = new EsFilterList([
      new EsStringFilter({
        index: "traces",
        field: "name",
        operator: "=",
        value: "x",
      }),
      new EsStringFilter({
        index: "observations",
        field: "type",
        operator: "=",
        value: "GENERATION",
      }),
    ]);

    const filtered = list.filter((f) => f.index === "traces");
    expect(filtered.length()).toBe(1);
  });

  it("some() should test predicate", () => {
    const list = new EsFilterList([
      new EsStringFilter({
        index: "traces",
        field: "name",
        operator: "=",
        value: "x",
      }),
    ]);

    expect(list.some((f) => f.field === "name")).toBe(true);
    expect(list.some((f) => f.field === "missing")).toBe(false);
  });

  it("forEach() should iterate all filters", () => {
    const fields: string[] = [];
    const list = new EsFilterList([
      new EsStringFilter({
        index: "traces",
        field: "a",
        operator: "=",
        value: "1",
      }),
      new EsStringFilter({
        index: "traces",
        field: "b",
        operator: "=",
        value: "2",
      }),
    ]);

    list.forEach((f) => fields.push(f.field));
    expect(fields).toEqual(["a", "b"]);
  });

  it("map() should transform filters", () => {
    const list = new EsFilterList([
      new EsStringFilter({
        index: "traces",
        field: "name",
        operator: "=",
        value: "x",
      }),
    ]);

    const mapped = list.map(
      (f) =>
        new EsStringFilter({
          index: f.index,
          field: "mapped_" + f.field,
          operator: "=",
          value: "y",
        }),
    );

    const found = mapped.find((f) => f.field === "mapped_name");
    expect(found).toBeDefined();
  });
});
