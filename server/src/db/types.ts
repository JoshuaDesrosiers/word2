import type { QueryResult, QueryResultRow } from 'pg';

export interface Queryable {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  query<R extends QueryResultRow = any>(text: string, params?: unknown[]): Promise<QueryResult<R>>;
}
/** What the app needs from a pool. pg.Pool satisfies it; tests pass a fake. */
export interface Db extends Queryable {
  connect(): Promise<Queryable & { release(err?: Error | boolean): void }>;
}
