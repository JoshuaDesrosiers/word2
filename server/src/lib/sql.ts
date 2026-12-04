import { type KeyCursor } from './http.js';

/** keyset condition on (timestamp text, id). `params` excludes $1 when `base` is 1 (viewer); pass base 0 when there is no viewer param. */
export function keyset(cursor: KeyCursor | null, params: unknown[], ts = 'p.created_at', id = 'p.id', base = 1): string {
  if (!cursor) return 'TRUE';
  const a = params.push(cursor[0]) + base;
  const b = params.push(cursor[1]) + base;
  return `(${ts}, ${id}) < ($${a}::timestamptz, $${b}::uuid)`;
}

/** SET clause from a whitelist of columns chosen by code (never by the client). Values go through placeholders. */
export function setClause(fields: [column: string, value: unknown][], startAt: number): { sql: string; values: unknown[] } {
  return { sql: fields.map(([c], i) => `${c} = $${startAt + i}`).join(', '), values: fields.map(([, v]) => v) };
}
