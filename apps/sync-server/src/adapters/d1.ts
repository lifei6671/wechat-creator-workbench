import type { Database, Statement } from "../storage.js";

interface Prepared {
  bind(...values: Statement extends [string, ...infer Bindings] ? Bindings : never): Prepared;
  all(): Promise<{ results: object[] }>;
}

export interface D1Binding {
  prepare(sql: string): Prepared;
  batch(statements: Prepared[]): Promise<{ results: object[] }[]>;
}

export function d1Database(binding: D1Binding): Database {
  return {
    async batch(statements) {
      const prepared = statements.map(([sql, ...values]) => binding.prepare(sql).bind(...values));
      // A single SQLite statement is already atomic. Avoid the provider's batch
      // transaction envelope on hot reads; multi-statement writes stay batched.
      const results = prepared.length === 1 ? [await prepared[0].all()] : await binding.batch(prepared);
      return results.map(({ results }) => results);
    },
  };
}
