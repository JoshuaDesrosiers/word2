import type { Db, Queryable } from './types.js';

/** Run fn inside a transaction; commit on success, roll back on any error. */
export async function withTx<T>(db: Db, fn: (c: Queryable) => Promise<T>): Promise<T> {
  const c = await db.connect();
  try {
    await c.query('BEGIN');
    const out = await fn(c);
    await c.query('COMMIT');
    c.release();
    return out;
  } catch (err) {
    try {
      await c.query('ROLLBACK');
      c.release();
    } catch {
      c.release(err instanceof Error ? err : true);
    }
    throw err;
  }
}
