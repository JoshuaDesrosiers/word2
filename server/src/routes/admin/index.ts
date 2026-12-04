import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Ctx } from '../../ctx.js';
import { E } from '../../plugins/errors.js';
import { decodeCursor, iso, keyCursor, pageOf, pageQuery, parse } from '../../lib/http.js';
import { keyset } from '../../lib/sql.js';
import { publishStatus } from '../../services/firestore.js';
import { adminTx, reasonSchema, requireAdmin, where } from './audit.js';
import { withTx } from '../../db/tx.js';
import { purgeSeed, seedCounts } from '../../services/seed.js';
import userAdmin from './users.js';
import contentAdmin from './content.js';

const FEATURES = ['games', 'stitches', 'dailies', 'stories', 'ads', 'boosts', 'signups'] as const;

const flagSchemas = {
  maintenance: z.object({
    mode: z.enum(['off', 'read_only', 'full']), message: z.string().max(300).default(''), until: z.string().datetime().nullable().optional(),
  }),
  features: z.object(Object.fromEntries(FEATURES.map((k) => [k, z.boolean().optional()]))),
  ranking: z.object({
    affinity: z.number().min(0).max(2).optional(), likes: z.number().min(0).max(2).optional(), fresh: z.number().min(0).max(2).optional(),
    follow: z.number().min(0).max(2).optional(), boostScale: z.number().min(0).max(5).optional(),
    adGapMin: z.number().int().min(2).max(30).optional(), adGapMax: z.number().int().min(2).max(40).optional(),
  }),
} as const;

export default function adminRoutes(app: FastifyInstance, c: Ctx): void {
  app.addHook('preHandler', c.guards.role('moderator'));

  /* ───── demo (seed) content: counts, dry run, purge ───── */
  app.get('/seed', async () => seedCounts(c.db));
  app.post('/seed/purge', async (req) => {
    requireAdmin(req);
    const b = parse(z.object({ dryRun: z.boolean().default(true), includeDailies: z.boolean().default(false), confirm: z.string().optional(), reason: reasonSchema }), req.body);
    const before = await seedCounts(c.db);
    if (b.dryRun) {
      const ROLLBACK = new Error('dry-run');
      let changes: Record<string, number> = {};
      try { await withTx(c.db, async (q) => { changes = await purgeSeed(q, b); throw ROLLBACK; }); } catch (e) { if (e !== ROLLBACK) throw e; }
      return { dryRun: true, before, changes };
    }
    if (b.confirm !== 'DELETE SEED') throw E.invalid('Type DELETE SEED to confirm.');
    const changes = await adminTx(c, req, { action: 'seed.purge', targetType: 'system', reason: b.reason, meta: { before, includeDailies: b.includeDailies } },
      (q) => purgeSeed(q, b));
    return { dryRun: false, before, changes, after: await seedCounts(c.db) };
  });

  app.get('/overview', async () => {
    const t = Date.now();
    await c.db.query('SELECT 1');
    const dbLatencyMs = Date.now() - t;
    const one = async (sql: string) => Number((await c.db.query<{ n: string | number | null }>(sql)).rows[0].n ?? 0);
    const [users, dau, postsToday, likesToday, revenue, reports, pendingAds, games, daily] = await Promise.all([
      one(`SELECT count(*) AS n FROM users WHERE NOT is_seed AND status <> 'deleted'`),
      one(`SELECT count(DISTINCT user_id) AS n FROM signals WHERE created_at >= date_trunc('day', now())`),
      one(`SELECT count(*) AS n FROM posts WHERE created_at >= date_trunc('day', now())`),
      one(`SELECT count(*) AS n FROM likes WHERE created_at >= date_trunc('day', now())`),
      one(`SELECT COALESCE(sum(amount_cents), 0) AS n FROM payments WHERE status = 'succeeded' AND created_at > now() - interval '30 days'`),
      one(`SELECT count(*) AS n FROM reports WHERE status = 'open'`),
      one(`SELECT count(*) AS n FROM ad_campaigns WHERE status = 'pending_review'`),
      one(`SELECT count(*) AS n FROM games WHERE status = 'active'`),
      c.db.query('SELECT day::text AS day, signups, posts, likes, active_readers AS "activeReaders", revenue_cents AS "revenueCents" FROM admin_daily_stats ORDER BY day'),
    ]);
    const hourAgo = Date.now() - 3_600_000;
    return {
      users, dau, postsToday, likesToday, revenueCents30d: revenue, openReports: reports, pendingAds, activeGames: games,
      dbLatencyMs, version: c.config.APP_VERSION, uptimeSec: Math.round(process.uptime()), recentErrors: c.metrics.errors.filter((x) => x > hourAgo).length,
      daily: daily.rows,
    };
  });

  /* ───── flags ───── */
  app.get('/flags', async () => {
    const r = await c.db.query('SELECT key, value, updated_at FROM system_flags ORDER BY key');
    const f = await c.flags.get();
    return { items: r.rows.map((x) => ({ key: x.key, value: x.key === 'maintenance' ? f.maintenance : x.value, updatedAt: iso(x.updated_at) })) };
  });

  app.put('/flags/:key', async (req) => {
    requireAdmin(req);
    const { key } = parse(z.object({ key: z.enum(['maintenance', 'features', 'ranking']) }), req.params);
    const reason = parse(z.object({ reason: reasonSchema }), req.body).reason;
    const raw = (req.body as { value?: unknown })?.value;
    const value = parse(flagSchemas[key], raw) as Record<string, unknown>;
    let stored: Record<string, unknown> = value;
    let action = 'flags.update';
    if (key === 'maintenance') {
      const m = value as z.infer<typeof flagSchemas.maintenance>;
      if (m.until && new Date(m.until).getTime() <= c.now().getTime()) throw E.invalid('The end time has to be in the future.');
      stored = { on: m.mode !== 'off', readOnly: m.mode === 'read_only', message: m.message, until: m.mode === 'off' ? null : (m.until ?? null) };
      action = m.mode === 'off' ? 'system.maintenance_off' : m.mode === 'read_only' ? 'system.maintenance_read_only' : 'system.maintenance_on';
    } else if (key === 'ranking') {
      const cur = (await c.flags.get()).ranking;
      const next = { ...cur, ...Object.fromEntries(Object.entries(value).filter(([, x]) => x !== undefined)) };
      if (next.adGapMax < next.adGapMin) throw E.invalid('The ad gap maximum cannot be below the minimum.');
    }
    await adminTx(c, req, { action, targetType: 'flag', targetId: key, reason, meta: { key, value: stored } }, async (q) => {
      await q.query(
        `UPDATE system_flags SET value = CASE WHEN $1 = 'maintenance' THEN $2::jsonb ELSE value || $2::jsonb END, updated_by = $3, updated_at = now() WHERE key = $1`,
        [key, JSON.stringify(stored), req.viewer!.id]);
    });
    c.flags.invalidate();
    await publishStatus(c, await c.flags.get());
    return { ok: true, flags: await c.flags.get() };
  });

  /* ───── audit & payments ───── */
  app.get('/audit', async (req) => {
    const q = parse(z.object({ actor: z.string().max(64).optional(), action: z.string().max(60).optional(), target: z.string().max(80).optional(), cursor: z.string().max(100).optional(), limit: pageQuery.shape.limit }), req.query);
    const w = where();
    if (q.actor) w.add('(u.id::text = ? OR u.handle::text = lower(?))', q.actor);
    if (q.action) w.add(`a.action LIKE ? || '%'`, q.action.replace(/[\\%_]/g, (m) => '\\' + m));
    if (q.target) w.add('a.target_id = ?', q.target);
    const cur = decodeCursor<number>(q.cursor);
    if (cur !== null) w.add('a.id < ?', Number(cur));
    const r = await c.db.query(
      `SELECT a.id, a.action, a.target_type, a.target_id, a.reason, a.meta, a.created_at, u.id AS actor_id, u.handle::text AS actor_handle
         FROM audit_log a LEFT JOIN users u ON u.id = a.actor_id WHERE ${w.sql()} ORDER BY a.id DESC LIMIT ${q.limit + 1}`, w.params);
    const pg = pageOf(r.rows, q.limit, (x) => x.id);
    return {
      items: pg.items.map((x) => ({ id: x.id, actor: x.actor_id ? { id: x.actor_id, handle: x.actor_handle } : null, action: x.action, targetType: x.target_type, targetId: x.target_id, reason: x.reason, meta: x.meta, createdAt: iso(x.created_at) })),
      nextCursor: pg.nextCursor,
    };
  });

  app.get('/payments', async (req) => {
    requireAdmin(req);
    const { cursor, limit } = parse(pageQuery, req.query);
    const params: unknown[] = [];
    const ks = keyset(keyCursor(cursor), params, 'y.created_at', 'y.id', 0);
    const r = await c.db.query(
      `SELECT y.id, y.kind::text AS kind, y.amount_cents, y.currency, y.status::text AS status, y.created_at, y.created_at::text AS created_key, u.handle::text AS handle
         FROM payments y LEFT JOIN users u ON u.id = y.user_id WHERE ${ks} ORDER BY y.created_at DESC, y.id DESC LIMIT ${limit + 1}`, params);
    const pg = pageOf(r.rows, limit, (x) => [x.created_key, x.id]);
    return { items: pg.items.map((x) => ({ id: x.id, kind: x.kind, amountCents: x.amount_cents, currency: x.currency, status: x.status, handle: x.handle, createdAt: iso(x.created_at) })), nextCursor: pg.nextCursor };
  });

  userAdmin(app, c);
  contentAdmin(app, c);
}

