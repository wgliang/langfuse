import type { EsFilter, EsFilterResult } from "./es-filter";

export class EsFilterList {
  private filters: EsFilter[];

  constructor(filters: EsFilter[] = []) {
    this.filters = filters;
  }

  push(...filter: EsFilter[]): void {
    this.filters.push(...filter);
  }

  find(predicate: (filter: EsFilter) => boolean): EsFilter | undefined {
    return this.filters.find(predicate);
  }

  filter(predicate: (filter: EsFilter) => boolean): EsFilterList {
    return new EsFilterList(this.filters.filter(predicate));
  }

  map(predicate: (filter: EsFilter) => EsFilter): EsFilterList {
    return new EsFilterList(this.filters.map(predicate));
  }

  some(predicate: (filter: EsFilter) => boolean): boolean {
    return this.filters.some(predicate);
  }

  forEach(callback: (filter: EsFilter) => void): void {
    this.filters.forEach(callback);
  }

  length(): number {
    return this.filters.length;
  }

  /**
   * Combines all filters into an ES bool query.
   * All individual filter results are placed inside `bool.filter` (AND semantics, no scoring).
   */
  apply(): EsFilterResult {
    if (this.filters.length === 0) {
      return {
        query: { match_all: {} },
      };
    }

    const filterClauses = this.filters.map((f) => f.apply().query);

    if (filterClauses.length === 1) {
      return { query: filterClauses[0] };
    }

    return {
      query: {
        bool: {
          filter: filterClauses,
        },
      },
    };
  }
}
