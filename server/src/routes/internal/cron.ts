import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Ctx } from '../../ctx.js';
import { E } from '../../plugins/errors.js';
import { publishStatus } from '../../services/firestore.js';

async function oidc(c: Ctx, req: FastifyRequest): Promise<void> {
  const h = req.headers.authorization;
  if (!h?.startsWith('Bearer ') || !(await c.cronVerifier(h.slice(7).trim()))) throw E.unauthenticated('Scheduler token not accepted.');
}

/** statements are separate on purpose: one failing step must not stop the rest */
async function step(out: Record<string, unknown>, name: string, fn: () => Promise<unknown>, log: FastifyRequest['log']): Promise<void> {
  try {
    out[name] = await fn();
  } catch (err) {
    log.error({ err, step: name }, 'cron step failed');
    out[name] = 'failed';
  }
}

export default function cronRoutes(app: FastifyInstance, c: Ctx): void {
  const q = (sql: string, p: unknown[] = []) => c.db.query(sql, p);
  const audit = (action: string, meta: Record<string, unknown>) =>
    q(`INSERT INTO audit_log (actor_id, action, target_type, reason, meta) VALUES (NULL, $1, 'system', 'scheduled job', $2::jsonb)`, [action, JSON.stringify(meta)]);

  app.post('/v1/internal/cron/hourly', async (req) => {
    await oidc(c, req);
    const out: Record<string, unknown> = {};
    const log = req.log;
    await step(out, 'storiesExpired', async () => (await q(`DELETE FROM stories s WHERE s.expires_at < now() AND NOT EXISTS (SELECT 1 FROM highlight_items h WHERE h.story_id = s.id)`)).rowCount, log);
    await step(out, 'boostsCleaned', async () => (await q(`DELETE FROM post_boosts WHERE source = 'admin' AND payment_id IS NULL AND COALESCE(canceled_at, ends_at) < now() - interval '30 days'`)).rowCount, log);
    await step(out, 'restrictionsLifted', async () => {
      const r = await q(`UPDATE user_restrictions SET lifted_at = now() WHERE lifted_at IS NULL AND ends_at IS NOT NULL AND ends_at <= now() RETURNING user_id`);
      await q(`UPDATE users u SET status = 'active' WHERE u.status = 'restricted'
                AND NOT EXISTS (SELECT 1 FROM user_restrictions r WHERE r.user_id = u.id AND r.lifted_at IS NULL AND (r.ends_at IS NULL OR r.ends_at > now()))`);
      if (r.rowCount) await audit('cron.restrictions_expired', { count: r.rowCount });
      return r.rowCount;
    }, log);
    await step(out, 'suspensionsEnded', async () => {
      const r = await q(`UPDATE users SET status = 'active', status_until = NULL WHERE status = 'suspended' AND status_until IS NOT NULL AND status_until <= now() RETURNING id`);
      if (r.rowCount) await audit('cron.suspensions_ended', { count: r.rowCount });
      return r.rowCount;
    }, log);
    await step(out, 'maintenanceEnded', async () => {
      const r = await q(`UPDATE system_flags SET value = jsonb_set(jsonb_set(value, '{on}', 'false'), '{until}', 'null'), updated_at = now()
                          WHERE key = 'maintenance' AND (value->>'on')::boolean AND value->>'until' IS NOT NULL AND (value->>'until')::timestamptz <= now() RETURNING key`);
      if (r.rowCount) {
        await audit('system.maintenance_off', { reason: 'end time reached' });
        c.flags.invalidate();
        await publishStatus(c, await c.flags.get());
      }
      return !!r.rowCount;
    }, log);
    await step(out, 'ads', async () => {
      const started = await q(`UPDATE ad_campaigns SET status = 'active' WHERE status = 'approved' AND (starts_at IS NULL OR starts_at <= now()) AND spent_cents < budget_cents`);
      const ended = await q(`UPDATE ad_campaigns SET status = 'ended' WHERE status IN ('active','paused','approved') AND ends_at IS NOT NULL AND ends_at <= now()`);
      const spent = await q(`UPDATE ad_campaigns SET status = 'exhausted' WHERE status = 'active' AND spent_cents >= budget_cents`);
      return { started: started.rowCount, ended: ended.rowCount, exhausted: spent.rowCount };
    }, log);
    return { ok: true, ...out };
  });

  app.post('/v1/internal/cron/daily', async (req) => {
    await oidc(c, req);
    const out: Record<string, unknown> = {};
    await step(out, 'tagStats', async () => { await q('REFRESH MATERIALIZED VIEW CONCURRENTLY tag_stats'); return 'refreshed'; }, req.log);
    await step(out, 'partitions', async () => {
      const made: string[] = [];
      const now = c.now();
      for (const ahead of [1, 2]) {
        const from = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + ahead, 1));
        const to = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + ahead + 1, 1));
        const tag = `y${from.getUTCFullYear()}m${String(from.getUTCMonth() + 1).padStart(2, '0')}`;
        for (const t of ['signals', 'ad_events']) {
          // names and bounds are computed here, never taken from a request
          await q(`CREATE TABLE IF NOT EXISTS ${t}_${tag} PARTITION OF ${t} FOR VALUES FROM ('${from.toISOString().slice(0, 10)}') TO ('${to.toISOString().slice(0, 10)}')`);
          made.push(`${t}_${tag}`);
        }
      }
      return made;
    }, req.log);
    return { ok: true, ...out };
  });
}
