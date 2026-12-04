import { isIP } from 'node:net';
import type { FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { Ctx } from '../../ctx.js';
import type { Queryable } from '../../db/types.js';
import { withTx } from '../../db/tx.js';
import { E } from '../../plugins/errors.js';

/** a staff action always carries a human reason */
export const reasonSchema = z.string().trim().min(3, 'Say why, in a few words.').max(500);

export interface AuditEntry {
  action: string;
  targetType?: string;
  targetId?: string;
  reason: string;
  meta?: Record<string, unknown>;
}

/** Every admin/moderator write: the change and its audit_log row commit together or not at all. */
export async function adminTx<T>(c: Ctx, req: FastifyRequest, a: AuditEntry, fn: (q: Queryable) => Promise<T>): Promise<T> {
  const actor = req.viewer;
  if (!actor) throw E.unauthenticated();
  return withTx(c.db, async (q) => {
    const out = await fn(q);
    await q.query(
      `INSERT INTO audit_log (actor_id, action, target_type, target_id, reason, meta, ip) VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7::inet)`,
      [actor.id, a.action, a.targetType ?? null, a.targetId ?? null, a.reason, JSON.stringify(a.meta ?? {}), isIP(req.ip) ? req.ip : null],
    );
    return out;
  });
}

export function requireAdmin(req: FastifyRequest): void {
  if (req.viewer?.role !== 'admin') throw E.forbidden('That is for admins.');
}

/** WHERE builder: conditions use ? as the placeholder for the pushed value. */
export function where(): { conds: string[]; params: unknown[]; add(sql: string, v: unknown): void; sql(): string } {
  const conds: string[] = [];
  const params: unknown[] = [];
  return {
    conds, params,
    add(sql, v) { params.push(v); conds.push(sql.replaceAll('?', `$${params.length}`)); },
    sql() { return conds.length ? conds.join(' AND ') : 'TRUE'; },
  };
}

