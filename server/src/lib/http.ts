import { z } from 'zod';
import { E } from '../plugins/errors.js';
import { LIMITS } from '../domain/limits.js';

/** Validate untrusted input; zod issues become a 400 invalid. Unknown keys are stripped. */
export function parse<S extends z.ZodTypeAny>(schema: S, value: unknown): z.infer<S> {
  const r = schema.safeParse(value ?? {});
  if (!r.success) throw E.invalid('Some of that does not look right.', { issues: r.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })) });
  return r.data;
}

export const uuid = z.string().uuid();
export const slugParam = z.object({ slug: z.string().regex(/^[A-Za-z0-9_-]{4,16}$/) });
export const idParam = z.object({ id: uuid });
/** a user is addressed by uuid or by handle */
export const userRef = z.string().regex(/^([0-9a-fA-F-]{36}|[A-Za-z0-9._]{2,30})$/);
export const UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

export const pageQuery = z.object({
  cursor: z.string().max(300).optional(),
  limit: z.coerce.number().int().min(1).max(LIMITS.pageSizeMax).default(LIMITS.pageSize),
});

/* ───── cursors: opaque base64url ───── */
export const encodeCursor = (v: unknown): string => Buffer.from(JSON.stringify(v)).toString('base64url');
export function decodeCursor<T>(c: string | undefined): T | null {
  if (!c) return null;
  try {
    return JSON.parse(Buffer.from(c, 'base64url').toString('utf8')) as T;
  } catch {
    throw E.invalid('That page marker is not valid.');
  }
}

/** keyset cursor on (timestamp text, id) */
export type KeyCursor = [string, string];
export function keyCursor(c: string | undefined): KeyCursor | null {
  const v = decodeCursor<unknown>(c);
  if (v === null) return null;
  if (!Array.isArray(v) || v.length !== 2 || typeof v[0] !== 'string' || typeof v[1] !== 'string') throw E.invalid('That page marker is not valid.');
  return [v[0], v[1]];
}
export function offsetCursor(c: string | undefined): number {
  const v = decodeCursor<unknown>(c);
  if (v === null) return 0;
  if (typeof v !== 'number' || !Number.isInteger(v) || v < 0 || v > 100_000) throw E.invalid('That page marker is not valid.');
  return v;
}

/** rows fetched with limit+1; returns the page and the cursor for the next one */
export function pageOf<T>(rows: T[], limit: number, cursorOf: (last: T) => unknown): { items: T[]; nextCursor: string | null } {
  const more = rows.length > limit;
  const items = more ? rows.slice(0, limit) : rows;
  return { items, nextCursor: more ? encodeCursor(cursorOf(items[items.length - 1])) : null };
}

export const escapeLike = (s: string): string => s.replace(/[\\%_]/g, (m) => '\\' + m);
export const iso = (d: Date | string | null | undefined): string | null => (d == null ? null : new Date(d).toISOString());
