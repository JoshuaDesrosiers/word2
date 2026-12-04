import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Ctx } from '../../ctx.js';
import { E } from '../../plugins/errors.js';
import { escapeLike, idParam, iso, keyCursor, pageOf, pageQuery, parse, slugParam } from '../../lib/http.js';
import { keyset } from '../../lib/sql.js';
import { addNotification } from '../../services/notify.js';
import { pushCounts } from '../../services/firestore.js';
import { adminTx, reasonSchema, requireAdmin, where } from './audit.js';

const dailyValue: Record<string, z.ZodType<string>> = {
  prompt: z.string().trim().min(5).max(200),
  word: z.string().trim().regex(/^[A-Za-z'-]{2,30}$/),
  letter: z.string().trim().regex(/^[A-Za-z]$/).transform((s) => s.toUpperCase()),
  number: z.string().trim().regex(/^\d{1,3}$/).refine((s) => Number(s) >= 5 && Number(s) <= 500, 'between 5 and 500'),
};

export default function contentAdmin(app: FastifyInstance, c: Ctx): void {
  /* ───── posts ───── */
  app.get('/posts', async (req) => {
    const q = parse(pageQuery.extend({ q: z.string().max(80).optional(), status: z.enum(['published', 'hidden', 'removed']).optional(), boosted: z.enum(['true', 'false']).optional() }), req.query);
    const w = where();
    w.conds.push('p.deleted_at IS NULL');
    if (q.q) w.add(`(p.title ILIKE '%' || ? || '%' OR p.slug = ? OR u.handle::text ILIKE ? || '%')`, escapeLike(q.q));
    if (q.status) w.add('p.status = ?::post_status', q.status);
    if (q.boosted) w.add('(boost_weight(p.id) > 0) = ?::boolean', q.boosted === 'true');
    w.conds.push(keyset(keyCursor(q.cursor), w.params, 'p.created_at', 'p.id', 0));
    const r = await c.db.query(
      `SELECT p.slug, p.title, p.status::text AS status, p.status_reason, p.like_count, p.created_at, p.created_at::text AS created_key, p.id, boost_weight(p.id)::float AS boost,
              u.id AS author_id, u.handle::text AS author_handle, left(p.pages[1], 300) AS excerpt
         FROM posts p JOIN users u ON u.id = p.author_id WHERE ${w.sql()} ORDER BY p.created_at DESC, p.id DESC LIMIT ${q.limit + 1}`, w.params);
    const pg = pageOf(r.rows, q.limit, (x) => [x.created_key, x.id]);
    return {
      items: pg.items.map((x) => ({ slug: x.slug, title: x.title, status: x.status, statusReason: x.status_reason, likes: x.like_count, boost: x.boost, author: { id: x.author_id, handle: x.author_handle }, excerpt: x.excerpt, createdAt: iso(x.created_at) })),
      nextCursor: pg.nextCursor,
    };
  });

  app.post('/posts/:slug/status', async (req) => {
    const { slug } = parse(slugParam, req.params);
    const b = parse(z.object({ status: z.enum(['published', 'hidden', 'removed']), reason: reasonSchema }), req.body);
    const p = await c.db.query<{ id: string; author_id: string; status: string }>('SELECT id, author_id, status::text AS status FROM posts WHERE slug = $1 AND deleted_at IS NULL', [slug]);
    if (!p.rows[0]) throw E.notFound('No such piece.');
    const action = b.status === 'published' ? 'post.restore' : b.status === 'hidden' ? 'post.hide' : 'post.remove';
    await adminTx(c, req, { action, targetType: 'post', targetId: slug, reason: b.reason, meta: { from: p.rows[0].status, to: b.status } }, async (q) => {
      await q.query('UPDATE posts SET status = $2::post_status, status_reason = $3 WHERE id = $1', [p.rows[0].id, b.status, b.status === 'published' ? null : b.reason]);
      if (b.status !== 'published') await addNotification(q, { userId: p.rows[0].author_id, kind: 'moderation', postId: p.rows[0].id, data: { action: b.status } });
    });
    await pushCounts(c, [p.rows[0].author_id]);
    return { ok: true };
  });

  app.post('/posts/:slug/boost', async (req) => {
    const { slug } = parse(slugParam, req.params);
    const b = parse(z.object({ weight: z.number().min(0.5).max(5), hours: z.number().int().min(1).max(24 * 30), reason: reasonSchema }), req.body);
    const p = await c.db.query<{ id: string }>(`SELECT id FROM posts WHERE slug = $1 AND deleted_at IS NULL AND status = 'published'`, [slug]);
    if (!p.rows[0]) throw E.notFound('No such published piece.');
    const id = await adminTx(c, req, { action: 'post.boost', targetType: 'post', targetId: slug, reason: b.reason, meta: { weight: b.weight, hours: b.hours } }, async (q) => {
      const r = await q.query<{ id: string }>(
        `INSERT INTO post_boosts (post_id, source, weight, ends_at, created_by) VALUES ($1, 'admin', $2, now() + make_interval(hours => $3), $4) RETURNING id`, [p.rows[0].id, b.weight, b.hours, req.viewer!.id]);
      return r.rows[0].id;
    });
    return { ok: true, id };
  });

  app.delete('/boosts/:id', async (req) => {
    const { id } = parse(idParam, req.params);
    const { reason } = parse(z.object({ reason: reasonSchema }), req.body);
    await adminTx(c, req, { action: 'post.boost_cancel', targetType: 'boost', targetId: id, reason }, async (q) => {
      const r = await q.query('UPDATE post_boosts SET canceled_at = now() WHERE id = $1 AND canceled_at IS NULL', [id]);
      if (!r.rowCount) throw E.notFound('That boost is not active.');
    });
    return { ok: true };
  });

  /* ───── reports ───── */
  app.get('/reports', async (req) => {
    const q = parse(pageQuery.extend({ status: z.enum(['open', 'actioned', 'dismissed']).default('open') }), req.query);
    const w = where();
    w.add('r.status = ?::report_status', q.status);
    w.conds.push(keyset(keyCursor(q.cursor), w.params, 'r.created_at', 'r.id', 0));
    const r = await c.db.query(
      `SELECT r.id, r.target_type, r.target_id, r.reason, r.status::text AS status, r.resolution_note, r.created_at, r.created_at::text AS created_key,
              rep.handle::text AS reporter, p.slug AS post_slug, p.title AS post_title, p.status::text AS post_status, left(p.pages[1], 300) AS excerpt,
              au.handle::text AS author_handle, tu.handle::text AS target_handle
         FROM reports r LEFT JOIN users rep ON rep.id = r.reporter_id
         LEFT JOIN posts p ON r.target_type = 'post' AND p.id = r.target_id LEFT JOIN users au ON au.id = p.author_id
         LEFT JOIN users tu ON r.target_type = 'user' AND tu.id = r.target_id
        WHERE ${w.sql()} ORDER BY r.created_at DESC, r.id DESC LIMIT ${q.limit + 1}`, w.params);
    const pg = pageOf(r.rows, q.limit, (x) => [x.created_key, x.id]);
    return {
      items: pg.items.map((x) => ({
        id: x.id, targetType: x.target_type, targetId: x.target_id, reason: x.reason, status: x.status, note: x.resolution_note, reporter: x.reporter, createdAt: iso(x.created_at),
        post: x.post_slug ? { slug: x.post_slug, title: x.post_title, status: x.post_status, excerpt: x.excerpt, author: x.author_handle } : null,
        user: x.target_handle ?? null,
      })),
      nextCursor: pg.nextCursor,
    };
  });

  app.post('/reports/:id/resolve', async (req) => {
    const { id } = parse(idParam, req.params);
    const b = parse(z.object({ status: z.enum(['actioned', 'dismissed']), note: reasonSchema }), req.body);
    await adminTx(c, req, { action: 'report.resolve', targetType: 'report', targetId: id, reason: b.note, meta: { status: b.status } }, async (q) => {
      const r = await q.query(`UPDATE reports SET status = $2::report_status, resolved_by = $3, resolved_at = now(), resolution_note = $4 WHERE id = $1 AND status = 'open'`, [id, b.status, req.viewer!.id, b.note]);
      if (!r.rowCount) throw E.notFound('That report is already resolved.');
    });
    return { ok: true };
  });

  /* ───── ads review ───── */
  app.get('/ads', async (req) => {
    const q = parse(pageQuery.extend({ status: z.enum(['draft', 'pending_payment', 'pending_review', 'approved', 'rejected', 'active', 'paused', 'exhausted', 'ended']).default('pending_review') }), req.query);
    const w = where();
    w.add('k.status = ?::ad_status', q.status);
    w.conds.push(keyset(keyCursor(q.cursor), w.params, 'k.created_at', 'k.id', 0));
    const r = await c.db.query(
      `SELECT k.id, k.kind::text AS kind, k.title, k.body, k.cta, k.url, k.video_url, k.tags::text[] AS tags, k.budget_cents, k.status::text AS status, k.review_note, k.created_at, k.created_at::text AS created_key,
              k.starts_at, k.ends_at, a.name AS sponsor, a.website, o.handle::text AS owner
         FROM ad_campaigns k JOIN advertisers a ON a.id = k.advertiser_id JOIN users o ON o.id = a.owner_id
        WHERE ${w.sql()} ORDER BY k.created_at DESC, k.id DESC LIMIT ${q.limit + 1}`, w.params);
    const pg = pageOf(r.rows, q.limit, (x) => [x.created_key, x.id]);
    return {
      items: pg.items.map((x) => ({ id: x.id, kind: x.kind, sponsor: x.sponsor, website: x.website, owner: x.owner, title: x.title, body: x.body, cta: x.cta, url: x.url, videoUrl: x.video_url, tags: x.tags, budgetCents: x.budget_cents, status: x.status, reviewNote: x.review_note, startsAt: iso(x.starts_at), endsAt: iso(x.ends_at), createdAt: iso(x.created_at) })),
      nextCursor: pg.nextCursor,
    };
  });

  app.post('/ads/:id/review', async (req) => {
    const { id } = parse(idParam, req.params);
    const b = parse(z.object({ approve: z.boolean(), note: z.string().trim().max(500).default('') }), req.body);
    if (!b.approve && b.note.length < 3) throw E.invalid('Say why it was not approved, so the advertiser can fix it.');
    const k = await c.db.query<{ owner_id: string; starts_at: Date | null; status: string }>(
      'SELECT a.owner_id, k.starts_at, k.status::text AS status FROM ad_campaigns k JOIN advertisers a ON a.id = k.advertiser_id WHERE k.id = $1', [id]);
    if (!k.rows[0]) throw E.notFound('No such campaign.');
    if (k.rows[0].status !== 'pending_review') throw E.conflict('That campaign is not waiting for review.');
    const live = !k.rows[0].starts_at || k.rows[0].starts_at.getTime() <= c.now().getTime();
    const next = b.approve ? (live ? 'active' : 'approved') : 'rejected';
    await adminTx(c, req, { action: b.approve ? 'ad.approve' : 'ad.reject', targetType: 'ad', targetId: id, reason: b.note || 'approved', meta: { to: next } }, async (q) => {
      await q.query('UPDATE ad_campaigns SET status = $2::ad_status, review_note = $3, reviewed_by = $4, reviewed_at = now() WHERE id = $1', [id, next, b.note || null, req.viewer!.id]);
      await addNotification(q, { userId: k.rows[0].owner_id, kind: 'ad_review', data: { campaignId: id, approved: b.approve } });
    });
    await pushCounts(c, [k.rows[0].owner_id]);
    return { ok: true, status: next };
  });

  /* ───── dailies ───── */
  app.get('/dailies', async (req) => {
    requireAdmin(req);
    const [bank, sched] = await Promise.all([
      c.db.query('SELECT id, kind::text AS kind, value, meta, active FROM daily_bank ORDER BY kind, id'),
      c.db.query(`SELECT s.day::text AS day, s.kind::text AS kind, s.bank_id AS "bankId", b.value FROM daily_schedule s JOIN daily_bank b ON b.id = s.bank_id
                   WHERE s.day >= current_date AND s.day < current_date + 30 ORDER BY s.day, s.kind`),
    ]);
    return { bank: bank.rows, schedule: sched.rows };
  });

  app.put('/dailies', async (req) => {
    requireAdmin(req);
    const b = parse(z.object({
      bank: z.array(z.object({ id: z.number().int().optional(), kind: z.enum(['prompt', 'word', 'letter', 'number']), value: z.string().max(200), meta: z.record(z.string(), z.unknown()).default({}), active: z.boolean().default(true) })).max(100).default([]),
      schedule: z.array(z.object({ day: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), kind: z.enum(['prompt', 'word', 'letter', 'number']), bankId: z.number().int().nullable() })).max(120).default([]),
      reason: reasonSchema,
    }), req.body);
    const bank = b.bank.map((x) => {
      const r = dailyValue[x.kind].safeParse(x.value);
      if (!r.success) throw E.invalid(`That is not a valid ${x.kind}.`);
      return { ...x, value: r.data };
    });
    await adminTx(c, req, { action: 'dailies.update', targetType: 'dailies', reason: b.reason, meta: { bank: bank.length, schedule: b.schedule.length } }, async (q) => {
      for (const x of bank) {
        if (x.id) await q.query('UPDATE daily_bank SET kind = $2::daily_kind, value = $3, meta = $4::jsonb, active = $5 WHERE id = $1', [x.id, x.kind, x.value, JSON.stringify(x.meta), x.active]);
        else await q.query('INSERT INTO daily_bank (kind, value, meta, active) VALUES ($1::daily_kind, $2, $3::jsonb, $4) ON CONFLICT (kind, value) DO UPDATE SET meta = EXCLUDED.meta, active = EXCLUDED.active', [x.kind, x.value, JSON.stringify(x.meta), x.active]);
      }
      for (const s of b.schedule) {
        if (s.bankId === null) await q.query('DELETE FROM daily_schedule WHERE day = $1::date AND kind = $2::daily_kind', [s.day, s.kind]);
        else {
          const ok = await q.query('SELECT 1 FROM daily_bank WHERE id = $1 AND kind = $2::daily_kind', [s.bankId, s.kind]);
          if (!ok.rowCount) throw E.invalid('A scheduled item has to come from the bank of its kind.');
          await q.query('INSERT INTO daily_schedule (day, kind, bank_id) VALUES ($1::date, $2::daily_kind, $3) ON CONFLICT (day, kind) DO UPDATE SET bank_id = EXCLUDED.bank_id', [s.day, s.kind, s.bankId]);
        }
      }
    });
    return { ok: true };
  });
}

