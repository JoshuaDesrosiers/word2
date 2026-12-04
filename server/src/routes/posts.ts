import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Ctx } from '../ctx.js';
import { needViewer, viewerId } from '../ctx.js';
import { withTx } from '../db/tx.js';
import { getPostOr404, loadPostBySlug, selectPosts } from '../db/queries/posts.js';
import { resolveDaily } from '../db/queries/dailies.js';
import { toPost, toUserLite } from '../dto.js';
import { LIMITS, PRESET_COLORS } from '../domain/limits.js';
import { paginate } from '../domain/paginate.js';
import { checkDaily, dayIso, dayNo } from '../domain/rules.js';
import { checkPiece } from '../domain/rules.js';
import { cleanText, normTag } from '../domain/text.js';
import { E } from '../plugins/errors.js';
import { offsetCursor, encodeCursor, pageQuery, parse, slugParam, uuid } from '../lib/http.js';
import { addNotification } from '../services/notify.js';
import { pushCounts } from '../services/firestore.js';
import { applySignals } from '../services/signals.js';
import { assertOwnUpload } from '../services/storage.js';

const colorStr = z.string().regex(/^[#a-zA-Z0-9(),.%\s-]{3,40}$/);
const colorSchema = z.union([z.literal('auto'), z.enum(PRESET_COLORS), z.tuple([colorStr, colorStr, colorStr])]);
const httpsUrl = z.string().url().max(500).refine((u) => u.startsWith('https://'), 'https only');
const tz = z.object({ tz: z.coerce.number().int().min(-840).max(840).default(0) });

const createBody = z.object({
  clientId: uuid.optional(),
  title: z.string().max(300),
  body: z.string().max(200_000),
  tags: z.array(z.string().max(80)).max(40),
  color: colorSchema.optional(),
  image: z.string().url().max(2000).nullable().optional(),
  caption: z.string().max(300).nullable().optional(),
  music: z.object({ title: z.string().max(200), artist: z.string().max(200), art: httpsUrl.nullable().optional(), preview: httpsUrl.nullable().optional(), url: httpsUrl.nullable().optional() }).nullable().optional(),
  stitchOpen: z.boolean().default(false),
  parentSlug: slugParam.shape.slug.optional(),
  daily: z.object({ kind: z.enum(['prompt', 'word', 'letter', 'number']) }).optional(),
  work: z.union([
    z.object({ slug: slugParam.shape.slug }),
    z.object({ id: slugParam.shape.slug }),
    z.object({ new: z.enum(['series', 'collection']), title: z.string().min(1).max(LIMITS.workTitleMax) }),
  ]).optional(),
  replay: z.boolean().default(false),
  hand: z.object({ ops: z.array(z.array(z.any())).max(300_000), typed: z.number().int().min(0), pasted: z.number().int().min(0) }).optional(),
  typed: z.number().int().min(0),
  pasted: z.number().int().min(0),
  maxPaste: z.number().int().min(0).optional(),
  draftId: uuid.optional(),
});

export default function postRoutes(app: FastifyInstance, c: Ctx): void {
  const { optional, required, restrict } = c.guards;

  /* ───── create ───── */
  app.post('/v1/posts', { preHandler: [restrict('post')] }, async (req, reply) => {
    const v = needViewer(req);
    const b = parse(createBody, req.body);
    const { tz: tzMin } = parse(tz, req.query);
    const features = (await c.flags.get()).features;

    if (b.clientId) {
      const ex = await c.db.query<{ slug: string }>('SELECT slug FROM posts WHERE author_id = $1 AND client_id = $2', [v.id, b.clientId]);
      if (ex.rows[0]) return toPost((await loadPostBySlug(c.db, v.id, ex.rows[0].slug))!);
    }
    const title = cleanText(b.title).trim().replace(/\s+/g, ' ');
    const body = cleanText(b.body);
    const tags = [...new Set(b.tags.map(normTag).filter(Boolean))];
    const bad = checkPiece({ title, body, tags, typed: b.typed, pasted: b.pasted });
    if (bad) throw E.rule('piece', bad);
    const total = b.typed + b.pasted;
    if (total === 0) throw E.rule('typed', 'We could not confirm this was typed here. Write it in the editor and try again.');
    const pastedTooMuch =
      (b.maxPaste ?? 0) > LIMITS.pasteMax ||
      (b.hand?.ops ?? []).some((op) => op[4] && typeof op[3] === 'string' && op[3].length > LIMITS.pasteMax);
    if (pastedTooMuch) throw E.rule('paste', 'A long paste was found. word² is for writing you type yourself.');
    if (b.image) {
      if (!v.isPatron) throw E.patronOnly();
      b.image = assertOwnUpload(c.config, b.image, v.firebaseUid, 'users');
    }
    const caption = b.image && b.caption ? cleanText(b.caption).trim().slice(0, 200) || null : null;

    // stitch parent
    interface ParentRow { id: string; root_id: string | null; depth: number; author_id: string; stitch_open: boolean }
    let parent: ParentRow | null = null;
    if (b.parentSlug) {
      if (!features.stitches) throw E.forbidden('Stitching is resting for now.');
      const r = await c.db.query<ParentRow>(
        `SELECT p.id, p.root_id, p.depth, p.author_id, p.stitch_open FROM posts p
          WHERE p.slug = $2 AND p.status = 'published' AND can_see_post($1::uuid, p)`, [v.id, b.parentSlug]);
      if (!r.rows[0]) throw E.notFound('That piece is not here.');
      if (!r.rows[0].stitch_open) throw E.conflict('That piece is not open to stitches.');
      if (r.rows[0].depth >= 50) throw E.rule('depth', 'This thread has grown as long as it can.');
      parent = r.rows[0];
    }
    // daily
    let dailyKind: string | null = null, dailyDay: string | null = null;
    if (b.daily) {
      if (!features.dailies) throw E.forbidden('The dailies are resting for now.');
      const n = dayNo(c.now().getTime(), tzMin);
      const item = await resolveDaily(c.db, dayIso(n), n, b.daily.kind);
      if (!item) throw E.rule('daily', 'There is no daily of that kind today.');
      const why = checkDaily(item, body);
      if (why) throw E.rule('daily', why);
      dailyKind = item.kind; dailyDay = dayIso(n);
    }
    const color = b.color === undefined || b.color === 'auto' ? null : b.color;
    const keepHand = b.replay && !!b.hand;

    let slug: string;
    try {
      slug = await withTx(c.db, async (q) => {
        let work: string | null = null;
        if (b.work && 'new' in b.work) {
          const w = await q.query<{ id: string }>('INSERT INTO works (author_id, kind, title) VALUES ($1, $2::work_kind, $3) RETURNING id', [v.id, b.work.new, cleanText(b.work.title).trim()]);
          work = w.rows[0].id;
        } else if (b.work) {
          const ws = 'slug' in b.work ? b.work.slug : b.work.id;
          const w = await q.query<{ id: string }>('SELECT id FROM works WHERE slug = $1 AND author_id = $2', [ws, v.id]);
          if (!w.rows[0]) throw E.notFound('That series or collection is not yours.');
          work = w.rows[0].id;
        }
        let ins: { id: string; slug: string } | undefined;
        for (let i = 0; i < 5 && !ins; i++) {
          const r = await q.query<{ id: string; slug: string }>(
            `INSERT INTO posts (author_id, title, body, pages, tags, color, image_url, caption, music, stitch_open, parent_id, root_id, depth,
                                daily_kind, daily_day, replay, typed_ratio, client_id)
             VALUES ($1, $2, $3, $4::text[], $5::citext[], $6::jsonb, $7, $8, $9::jsonb, $10, $11, $12, $13, $14::daily_kind, $15::date, $16, $17, $18)
             ON CONFLICT (slug) DO NOTHING RETURNING id, slug`,
            [v.id, title, body, paginate(body), tags, color === null ? null : JSON.stringify(color), b.image ?? null, caption,
             b.music ? JSON.stringify(b.music) : null, b.stitchOpen, parent?.id ?? null, parent ? (parent.root_id ?? parent.id) : null,
             parent ? parent.depth + 1 : 0, dailyKind, dailyDay, keepHand, b.typed / total, b.clientId ?? null]);
          ins = r.rows[0];
        }
        if (!ins) throw new Error('could not allocate a slug');
        if (keepHand) await q.query('INSERT INTO post_hands (post_id, ops, typed, pasted) VALUES ($1, $2::jsonb, $3, $4)', [ins.id, JSON.stringify(b.hand!.ops), b.hand!.typed, b.hand!.pasted]);
        if (work) await q.query('INSERT INTO work_items (work_id, post_id, position) SELECT $1, $2, COALESCE(max(position), 0) + 1 FROM work_items WHERE work_id = $1', [work, ins.id]);
        if (b.draftId) await q.query('DELETE FROM drafts WHERE id = $1 AND user_id = $2', [b.draftId, v.id]);
        if (parent) await addNotification(q, { userId: parent.author_id, kind: 'stitch', actorId: v.id, postId: ins.id });
        return ins.slug;
      });
    } catch (err) {
      const e = err as { code?: string; constraint?: string };
      if (e.code === '23505' && e.constraint === 'posts_client_id' && b.clientId) {
        const ex = await c.db.query<{ slug: string }>('SELECT slug FROM posts WHERE author_id = $1 AND client_id = $2', [v.id, b.clientId]);
        if (ex.rows[0]) return toPost((await loadPostBySlug(c.db, v.id, ex.rows[0].slug))!);
      }
      throw err;
    }
    if (parent) await pushCounts(c, [parent.author_id]);
    void reply.code(201);
    return toPost((await loadPostBySlug(c.db, v.id, slug))!);
  });

  /* ───── read ───── */
  app.get('/v1/posts/:slug', { preHandler: [optional] }, async (req) => toPost(await getPostOr404(c.db, viewerId(req), parse(slugParam, req.params).slug)));

  app.get('/v1/posts/:slug/hand', { preHandler: [optional] }, async (req) => {
    const { slug } = parse(slugParam, req.params);
    await getPostOr404(c.db, viewerId(req), slug);
    const r = await c.db.query('SELECT h.ops, h.typed, h.pasted FROM post_hands h JOIN posts p ON p.id = h.post_id WHERE p.slug = $1 AND p.replay', [slug]);
    if (!r.rows[0]) throw E.notFound('This piece has no replay.');
    return r.rows[0];
  });

  app.get('/v1/posts/:slug/thread', { preHandler: [optional] }, async (req) => {
    const vid = viewerId(req);
    const { slug } = parse(slugParam, req.params);
    await getPostOr404(c.db, vid, slug);
    const chain = await c.db.query<{ id: string }>(
      `WITH RECURSIVE chain AS (
         SELECT id, parent_id, depth FROM posts WHERE slug = $1
         UNION ALL SELECT p.id, p.parent_id, p.depth FROM posts p JOIN chain ON p.id = chain.parent_id)
       SELECT id FROM chain ORDER BY depth ASC`, [slug]);
    const ids = chain.rows.map((r) => r.id);
    const rows = await selectPosts(c.db, vid, { where: 'p.id = ANY($2::uuid[])', params: [ids], limit: 60 });
    const byId = new Map(rows.map((r) => [r.id, r]));
    const out = [];
    for (let i = ids.length - 1; i >= 0; i--) { // walk from the piece toward the root, stop at the first one the viewer cannot read
      const r = byId.get(ids[i]);
      if (!r) break;
      out.unshift(toPost(r));
    }
    return { items: out };
  });

  app.get('/v1/posts/:slug/stitches', { preHandler: [optional] }, async (req) => {
    const vid = viewerId(req);
    const { slug } = parse(slugParam, req.params);
    const { cursor, limit } = parse(pageQuery, req.query);
    await getPostOr404(c.db, vid, slug);
    const off = offsetCursor(cursor);
    const rows = await selectPosts(c.db, vid, {
      where: `p.parent_id = (SELECT id FROM posts WHERE slug = $2) AND p.status = 'published'`, params: [slug],
      order: 'p.like_count DESC, p.id', limit: limit + 1, offset: off,
    });
    return { items: rows.slice(0, limit).map(toPost), nextCursor: rows.length > limit ? encodeCursor(off + limit) : null };
  });

  app.get('/v1/posts/:slug/tree', { preHandler: [optional] }, async (req) => {
    const vid = viewerId(req);
    const { slug } = parse(slugParam, req.params);
    await getPostOr404(c.db, vid, slug);
    const rows = await selectPosts(c.db, vid, {
      where: `p.status = 'published' AND (p.root_id = (SELECT COALESCE(root_id, id) FROM posts WHERE slug = $2) OR p.id = (SELECT COALESCE(root_id, id) FROM posts WHERE slug = $2))`,
      params: [slug], order: 'p.depth, p.like_count DESC, p.id', limit: 500,
    });
    const seen = new Set(rows.map((r) => r.slug));
    return {
      root: rows.find((r) => r.depth === 0)?.slug ?? slug,
      n: rows.length,
      hands: rows.filter((r) => r.has_hand).length,
      depth: rows.reduce((m, r) => Math.max(m, r.depth), 0),
      nodes: rows.map((r) => ({ slug: r.slug, parent: r.parent && seen.has(r.parent) ? r.parent : null, title: r.title, author: toUserLite(r.author as never), likes: r.likes, depth: r.depth })),
    };
  });

  /* ───── change ───── */
  app.patch('/v1/posts/:slug', { preHandler: [required] }, async (req) => {
    const v = needViewer(req);
    const { slug } = parse(slugParam, req.params);
    const b = parse(z.object({
      stitchOpen: z.boolean().optional(), title: z.string().max(300).optional(),
      tags: z.array(z.string().max(80)).max(40).optional(), color: colorSchema.optional(),
    }), req.body);
    const f: [string, unknown][] = [];
    if (b.stitchOpen !== undefined) f.push(['stitch_open', b.stitchOpen]);
    if (b.title !== undefined) {
      const t = cleanText(b.title).trim().replace(/\s+/g, ' ');
      if (!t || t.length > LIMITS.titleMax) throw E.rule('title', `A title runs 1 to ${LIMITS.titleMax} characters.`);
      f.push(['title', t]);
    }
    if (b.tags !== undefined) {
      const tags = [...new Set(b.tags.map(normTag).filter(Boolean))];
      if (!tags.length || tags.length > LIMITS.tagsMax) throw E.rule('tags', `Use 1 to ${LIMITS.tagsMax} tags.`);
      f.push(['tags', tags]);
    }
    if (b.color !== undefined) f.push(['color', b.color === 'auto' ? null : JSON.stringify(b.color)]);
    if (f.length) {
      const r = await c.db.query(
        `UPDATE posts SET ${f.map(([col], i) => `${col} = $${i + 3}${col === 'tags' ? '::citext[]' : col === 'color' ? '::jsonb' : ''}`).join(', ')}
          WHERE slug = $1 AND author_id = $2 AND deleted_at IS NULL`, [slug, v.id, ...f.map(([, val]) => val)]);
      if (!r.rowCount) throw E.notFound('That piece is not yours to change.');
    }
    return toPost(await getPostOr404(c.db, v.id, slug));
  });

  app.delete('/v1/posts/:slug', { preHandler: [required] }, async (req) => {
    const v = needViewer(req);
    const r = await c.db.query('UPDATE posts SET deleted_at = now() WHERE slug = $1 AND author_id = $2 AND deleted_at IS NULL', [parse(slugParam, req.params).slug, v.id]);
    if (!r.rowCount) throw E.notFound('That piece is not yours to remove.');
    return { ok: true };
  });

  /* ───── likes ───── */
  app.put('/v1/posts/:slug/like', { preHandler: [restrict('like')] }, async (req) => {
    const v = needViewer(req);
    const p = await getPostOr404(c.db, v.id, parse(slugParam, req.params).slug);
    const out = await withTx(c.db, async (q) => {
      const r = await q.query('INSERT INTO likes (user_id, post_id) VALUES ($1, $2) ON CONFLICT DO NOTHING', [v.id, p.id]);
      if (r.rowCount) {
        await applySignals(q, v.id, [{ postId: p.id, tags: p.tags, kind: 'like' }]);
        const dup = await q.query(`SELECT 1 FROM notifications WHERE user_id = $1 AND actor_id = $2 AND post_id = $3 AND kind = 'like'`, [p.author_id, v.id, p.id]);
        if (!dup.rowCount) await addNotification(q, { userId: p.author_id, kind: 'like', actorId: v.id, postId: p.id });
      }
      return (await q.query<{ like_count: number }>('SELECT like_count FROM posts WHERE id = $1', [p.id])).rows[0].like_count;
    });
    await pushCounts(c, [p.author_id]);
    return { likes: out, liked: true };
  });

  app.delete('/v1/posts/:slug/like', { preHandler: [required] }, async (req) => {
    const v = needViewer(req);
    const p = await getPostOr404(c.db, v.id, parse(slugParam, req.params).slug);
    const likes = await withTx(c.db, async (q) => {
      const r = await q.query('DELETE FROM likes WHERE user_id = $1 AND post_id = $2', [v.id, p.id]);
      if (r.rowCount) await applySignals(q, v.id, [{ postId: p.id, tags: p.tags, kind: 'unlike' }]);
      return (await q.query<{ like_count: number }>('SELECT like_count FROM posts WHERE id = $1', [p.id])).rows[0].like_count;
    });
    return { likes, liked: false };
  });

  /* ───── send to friends, report ───── */
  app.post('/v1/posts/:slug/send', { preHandler: [restrict('send')] }, async (req) => {
    const v = needViewer(req);
    const { to } = parse(z.object({ to: z.array(uuid).min(1).max(20) }), req.body);
    const p = await getPostOr404(c.db, v.id, parse(slugParam, req.params).slug);
    const ids = [...new Set(to)].filter((x) => x !== v.id);
    const friends = await c.db.query<{ id: string }>(
      `SELECT u.id FROM users u WHERE u.id = ANY($2::uuid[]) AND u.status NOT IN ('banned','deleted')
          AND EXISTS (SELECT 1 FROM follows a WHERE a.follower_id = $1 AND a.followee_id = u.id AND a.status = 'active')
          AND EXISTS (SELECT 1 FROM follows b WHERE b.follower_id = u.id AND b.followee_id = $1 AND b.status = 'active')
          AND NOT EXISTS (SELECT 1 FROM blocks k WHERE (k.blocker_id = u.id AND k.blocked_id = $1) OR (k.blocker_id = $1 AND k.blocked_id = u.id))`, [v.id, ids]);
    if (friends.rows.length !== ids.length) throw E.forbidden('You can send pieces to friends only: people you follow who follow you back.');
    // a friend who cannot read the piece (private account they do not follow) is skipped
    const canRead = await c.db.query<{ id: string }>('SELECT u.id FROM users u, posts p WHERE u.id = ANY($1::uuid[]) AND p.id = $2 AND can_see_post(u.id, p)', [ids, p.id]);
    const sentTo: string[] = [];
    await withTx(c.db, async (q) => {
      for (const r of canRead.rows) {
        const ins = await q.query('INSERT INTO sends (from_id, to_id, post_id) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING', [v.id, r.id, p.id]);
        if (ins.rowCount) {
          sentTo.push(r.id);
          await addNotification(q, { userId: r.id, kind: 'send', actorId: v.id, postId: p.id });
        }
      }
    });
    await pushCounts(c, sentTo);
    return { sent: sentTo.length, skipped: ids.length - sentTo.length };
  });

  app.post('/v1/posts/:slug/report', { preHandler: [required] }, async (req, reply) => {
    const v = needViewer(req);
    const { reason } = parse(z.object({ reason: z.string().min(3).max(500) }), req.body);
    const p = await getPostOr404(c.db, v.id, parse(slugParam, req.params).slug);
    await c.db.query(`INSERT INTO reports (reporter_id, target_type, target_id, reason) VALUES ($1, 'post', $2, $3) ON CONFLICT DO NOTHING`, [v.id, p.id, cleanText(reason).trim()]);
    void reply.code(201);
    return { ok: true };
  });
}

