import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Ctx } from '../../ctx.js';
import { E } from '../../plugins/errors.js';
import { escapeLike, idParam, iso, keyCursor, pageOf, pageQuery, parse } from '../../lib/http.js';
import { keyset } from '../../lib/sql.js';
import { addNotification } from '../../services/notify.js';
import { pushCounts } from '../../services/firestore.js';
import { adminTx, reasonSchema, requireAdmin, where } from './audit.js';

const MOD_MAX_HOURS = 720; // moderators restrict for up to 30 days

export default function userAdmin(app: FastifyInstance, c: Ctx): void {
  async function target(id: string) {
    const r = await c.db.query<{ id: string; role: string; status: string; firebase_uid: string | null; handle: string }>(
      'SELECT id, role::text AS role, status::text AS status, firebase_uid, handle::text AS handle FROM users WHERE id = $1', [id]);
    if (!r.rows[0]) throw E.notFound('No such user.');
    return r.rows[0];
  }
  /** moderators cannot act on staff; nobody acts on themselves */
  function canTouch(req: { viewer: { id: string; role: string } | null }, t: { id: string; role: string }): void {
    if (req.viewer!.id === t.id) throw E.conflict('Not on your own account.');
    if (req.viewer!.role !== 'admin' && t.role !== 'user') throw E.forbidden('Only an admin can act on staff accounts.');
  }

  app.get('/users', async (req) => {
    const q = parse(pageQuery.extend({ q: z.string().max(80).optional(), status: z.enum(['active', 'restricted', 'suspended', 'banned', 'deleted']).optional(), role: z.enum(['user', 'moderator', 'admin']).optional() }), req.query);
    const w = where();
    if (q.q) w.add(`(u.handle::text ILIKE '%' || ? || '%' OR u.name ILIKE '%' || ? || '%' OR u.email::text ILIKE '%' || ? || '%')`, escapeLike(q.q));
    if (q.status) w.add('u.status = ?::user_status', q.status);
    if (q.role) w.add('u.role = ?::user_role', q.role);
    w.conds.push(keyset(keyCursor(q.cursor), w.params, 'u.created_at', 'u.id', 0));
    const r = await c.db.query(
      `SELECT u.id, u.handle::text AS handle, u.name, u.email::text AS email, u.role::text AS role, u.status::text AS status, u.status_until, u.patron_until,
              u.post_count, u.follower_count, u.is_seed, u.created_at, u.created_at::text AS created_key
         FROM users u WHERE ${w.sql()} ORDER BY u.created_at DESC, u.id DESC LIMIT ${q.limit + 1}`, w.params);
    const pg = pageOf(r.rows, q.limit, (x) => [x.created_key, x.id]);
    return {
      items: pg.items.map((x) => ({ id: x.id, handle: x.handle, name: x.name, email: x.email, role: x.role, status: x.status, statusUntil: iso(x.status_until), patronUntil: iso(x.patron_until), posts: x.post_count, followers: x.follower_count, isSeed: x.is_seed, createdAt: iso(x.created_at) })),
      nextCursor: pg.nextCursor,
    };
  });

  app.get('/users/:id', async (req) => {
    const { id } = parse(idParam, req.params);
    const u = await c.db.query(
      `SELECT id, handle::text AS handle, name, email::text AS email, bio, role::text AS role, status::text AS status, status_until, status_reason, patron_until, is_private, is_seed,
              post_count, follower_count, following_count, created_at, last_seen_at FROM users WHERE id = $1`, [id]);
    if (!u.rows[0]) throw E.notFound('No such user.');
    const [restr, reports, posts, pays, audit] = await Promise.all([
      c.db.query(`SELECT id, kind::text AS kind, reason, starts_at, ends_at, lifted_at, created_at FROM user_restrictions WHERE user_id = $1 ORDER BY created_at DESC LIMIT 20`, [id]),
      c.db.query(`SELECT id, reason, status::text AS status, created_at FROM reports WHERE target_type = 'user' AND target_id = $1 ORDER BY created_at DESC LIMIT 20`, [id]),
      c.db.query(`SELECT slug, title, status::text AS status, like_count, created_at FROM posts WHERE author_id = $1 AND deleted_at IS NULL ORDER BY created_at DESC LIMIT 10`, [id]),
      c.db.query(`SELECT id, kind::text AS kind, amount_cents, status::text AS status, created_at FROM payments WHERE user_id = $1 ORDER BY created_at DESC LIMIT 10`, [id]),
      c.db.query(`SELECT id, action, reason, created_at FROM audit_log WHERE target_id = $1 ORDER BY id DESC LIMIT 20`, [id]),
    ]);
    const x = u.rows[0];
    return {
      user: { id: x.id, handle: x.handle, name: x.name, email: x.email, bio: x.bio, role: x.role, status: x.status, statusUntil: iso(x.status_until), statusReason: x.status_reason, patronUntil: iso(x.patron_until), isPrivate: x.is_private, isSeed: x.is_seed, posts: x.post_count, followers: x.follower_count, following: x.following_count, createdAt: iso(x.created_at), lastSeenAt: iso(x.last_seen_at) },
      restrictions: restr.rows.map((r) => ({ id: r.id, kind: r.kind, reason: r.reason, startsAt: iso(r.starts_at), endsAt: iso(r.ends_at), liftedAt: iso(r.lifted_at) })),
      reports: reports.rows.map((r) => ({ id: r.id, reason: r.reason, status: r.status, createdAt: iso(r.created_at) })),
      posts: posts.rows.map((p) => ({ slug: p.slug, title: p.title, status: p.status, likes: p.like_count, createdAt: iso(p.created_at) })),
      payments: pays.rows.map((p) => ({ id: p.id, kind: p.kind, amountCents: p.amount_cents, status: p.status, createdAt: iso(p.created_at) })),
      audit: audit.rows.map((a) => ({ id: a.id, action: a.action, reason: a.reason, createdAt: iso(a.created_at) })),
    };
  });

  app.post('/users/:id/restrict', async (req) => {
    const { id } = parse(idParam, req.params);
    const b = parse(z.object({
      kind: z.enum(['post', 'like', 'follow', 'send', 'game', 'story', 'all']),
      hours: z.number().int().min(1).max(24 * 365).optional(), until: z.string().datetime().optional(), reason: reasonSchema,
    }), req.body);
    const t = await target(id);
    canTouch(req, t);
    let ends: Date | null = null;
    if (b.hours) ends = new Date(c.now().getTime() + b.hours * 3_600_000);
    else if (b.until) ends = new Date(b.until);
    if (ends && ends.getTime() <= c.now().getTime()) throw E.invalid('The end has to be in the future.');
    if (req.viewer!.role !== 'admin') {
      if (!ends || ends.getTime() - c.now().getTime() > MOD_MAX_HOURS * 3_600_000) throw E.forbidden('Moderators can restrict for up to 30 days.');
    }
    const rid = await adminTx(c, req, { action: 'user.restrict', targetType: 'user', targetId: id, reason: b.reason, meta: { kind: b.kind, until: ends?.toISOString() ?? null } }, async (q) => {
      const r = await q.query<{ id: string }>(
        'INSERT INTO user_restrictions (user_id, kind, reason, ends_at, created_by) VALUES ($1, $2::restriction_kind, $3, $4, $5) RETURNING id', [id, b.kind, b.reason, ends, req.viewer!.id]);
      await q.query(`UPDATE users SET status = 'restricted' WHERE id = $1 AND status = 'active'`, [id]);
      await addNotification(q, { userId: id, kind: 'moderation', data: { action: 'restricted', scope: b.kind, until: ends?.toISOString() ?? null } });
      return r.rows[0].id;
    });
    c.guards.invalidate(t.firebase_uid ?? undefined);
    await pushCounts(c, [id]);
    return { ok: true, id: rid };
  });

  app.post('/restrictions/:id/lift', async (req) => {
    const { id } = parse(idParam, req.params);
    const { reason } = parse(z.object({ reason: reasonSchema }), req.body);
    const cur = await c.db.query<{ user_id: string }>('SELECT user_id FROM user_restrictions WHERE id = $1 AND lifted_at IS NULL', [id]);
    if (!cur.rows[0]) throw E.notFound('That restriction is not active.');
    const userId = cur.rows[0].user_id;
    await adminTx(c, req, { action: 'user.lift_restriction', targetType: 'user', targetId: userId, reason, meta: { restrictionId: id } }, async (q) => {
      await q.query('UPDATE user_restrictions SET lifted_at = now(), lifted_by = $2 WHERE id = $1', [id, req.viewer!.id]);
      await q.query(
        `UPDATE users SET status = 'active' WHERE id = $1 AND status = 'restricted'
            AND NOT EXISTS (SELECT 1 FROM user_restrictions r WHERE r.user_id = $1 AND r.lifted_at IS NULL AND (r.ends_at IS NULL OR r.ends_at > now()))`, [userId]);
      await addNotification(q, { userId, kind: 'moderation', data: { action: 'restriction_lifted' } });
    });
    await pushCounts(c, [userId]);
    return { ok: true };
  });

  app.post('/users/:id/status', async (req) => {
    requireAdmin(req);
    const { id } = parse(idParam, req.params);
    const b = parse(z.object({ status: z.enum(['active', 'suspended', 'banned']), until: z.string().datetime().nullable().optional(), reason: reasonSchema }), req.body);
    const t = await target(id);
    canTouch(req, t);
    if (t.status === 'deleted') throw E.conflict('That account was deleted.');
    const until = b.status === 'suspended' && b.until ? new Date(b.until) : null;
    if (until && until.getTime() <= c.now().getTime()) throw E.invalid('The end has to be in the future.');
    await adminTx(c, req, { action: `user.${b.status === 'active' ? 'reinstate' : b.status === 'banned' ? 'ban' : 'suspend'}`, targetType: 'user', targetId: id, reason: b.reason, meta: { from: t.status, to: b.status, until: until?.toISOString() ?? null } }, async (q) => {
      await q.query('UPDATE users SET status = $2::user_status, status_until = $3, status_reason = $4 WHERE id = $1', [id, b.status, until, b.status === 'active' ? null : b.reason]);
    });
    c.guards.invalidate(t.firebase_uid ?? undefined);
    if (b.status === 'banned' && t.firebase_uid) {
      try { await c.firebase.revokeTokens(t.firebase_uid); } catch (err) { req.log.warn({ err }, 'could not revoke tokens'); }
    }
    return { ok: true };
  });

  app.post('/users/:id/role', async (req) => {
    requireAdmin(req);
    const { id } = parse(idParam, req.params);
    const b = parse(z.object({ role: z.enum(['user', 'moderator', 'admin']), reason: reasonSchema }), req.body);
    const t = await target(id);
    if (req.viewer!.id === id) throw E.conflict('Not on your own account.');
    await adminTx(c, req, { action: 'user.role', targetType: 'user', targetId: id, reason: b.reason, meta: { from: t.role, to: b.role } }, async (q) => {
      await q.query('UPDATE users SET role = $2::user_role WHERE id = $1', [id, b.role]);
    });
    c.guards.invalidate(t.firebase_uid ?? undefined);
    if (t.firebase_uid) {
      try { await c.firebase.setRole(t.firebase_uid, b.role); } catch (err) { req.log.warn({ err }, 'could not set role claim'); }
    }
    return { ok: true };
  });
}
