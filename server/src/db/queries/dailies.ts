import type { Queryable } from '../types.js';
import { type DailyItem, type DailyKind, rotate } from '../../domain/rules.js';

export const DAILY_KINDS: DailyKind[] = ['prompt', 'word', 'letter', 'number'];
export interface DailyResolved extends DailyItem { bankId: number; meta: Record<string, unknown> }

/** The daily for a local day number: the scheduled row if there is one, else rotation over the active bank (prototype dailyItem). */
export async function resolveDaily(q: Queryable, day: string, dayNumber: number, kind: DailyKind): Promise<DailyResolved | null> {
  const s = await q.query<{ id: number; value: string; meta: Record<string, unknown> }>(
    `SELECT b.id, b.value, b.meta FROM daily_schedule s JOIN daily_bank b ON b.id = s.bank_id WHERE s.day = $1::date AND s.kind = $2::daily_kind`, [day, kind]);
  if (s.rows[0]) return { kind, value: s.rows[0].value, meta: s.rows[0].meta, bankId: s.rows[0].id };
  const b = await q.query<{ id: number; value: string; meta: Record<string, unknown> }>(
    `SELECT id, value, meta FROM daily_bank WHERE kind = $1::daily_kind AND active ORDER BY id`, [kind]);
  if (!b.rows.length) return null;
  const x = rotate(b.rows, dayNumber);
  return { kind, value: x.value, meta: x.meta, bankId: x.id };
}
