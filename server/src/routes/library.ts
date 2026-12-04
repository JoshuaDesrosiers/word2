import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Ctx } from '../ctx.js';
import { needViewer, viewerId } from '../ctx.js';
import { withTx } from '../db/tx.js';
import { authorVisible, getPostOr404, selectPosts, userLiteJson } from '../db/queries/posts.js';
import { toPost } from '../dto.js';
import { LIMITS } from '../domain/limits.js';
import { cleanText } from '../domain/text.js';
import { E } from '../plugins/errors.js';
import { encodeCursor, idParam, iso, keyCursor, offsetCursor, pageOf, pageQuery, parse, slugParam, uuid } from '../lib/http.js';
import { keyset } from '../lib/sql.js';
import { pushCounts } from '../services/firestore.js';

const tone = z.enum(['ink', 'ash', 'paper']);

export default function libraryRoutes(app: FastifyInstance, c: Ctx): void {
  const { optional, required, restrict } = c.guards;

  /* ───────── inbox ───────── */
  app.get('/v1/inbox', { preHandler: [required] }, async (req) => {
    const v = needViewer(req);
    const { box, cursor, limit } = parse(pageQuery.extend({ box: z.enum(['received', 'sent']).default('received') }), req.query);
    const params: unknown[] = [];
    const ks = keyset(keyCursor(cursor), params, 's.created_at', 's.id', 1);
    const r = await c.db.query(
      `SELECT s.id, s.created_at, s.created_at::text AS created_key, s.read_at, s.post_id, ${userLiteJson('f')} AS "from", ${userLiteJson('t')} AS "to"
         FROM sends s JOIN users f ON f.id = s.from_id JOIN users t ON t.id = s.to_id
        WHERE ${box === 'received' ? 's.to_id' : 's.from_id'} = $1 AND ${ks}
        ORDER BY s.created_at DESC, s.id DESC LIMIT ${limit + 1}`, [v.id, ...params]);
    const pg = pageOf(r.rows, limit, (x) => [x.created_key, x.id]);
    const posts = pg.items.length ? await selectPosts(c.db, v.id, { where: 'p.id = ANY($2::uuid[])', params: [pg.items.map((x) => x.post_id)], limit: 60 }) : [];
    const byId = new Map(posts.map((p) => [p.id, p]));
    return {
      items: pg.items.filter((x) => byId.has(x.post_id)).map((x) => ({ id: x.id, from: x.from, to: x.to, post: toPost(byId.get(x.post_id)!), createdAt: iso(x.created_at), read: !!x.read_at })),
      nextCursor: pg.nextCursor,
    };
  });

  app.post('/v1/inbox/:id/read', { preHandler: [required] }, async (req) => {
    const v = needViewer(req);
    const r = await c.db.query('UPDATE sends SET read_at = now() WHERE id = $1 AND to_id = $2 AND read_at IS NULL', [parse(idParam, req.params).id, v.id]);
    if (r.rowCount) await pushCounts(c, [v.id]);
    return { ok: true };
  });

  /* ───────── notifications ───────── */
  app.get('/v1/notifications', { preHandler: [required] }, async (req) => {
    const v = needViewer(req);
    const { cursor, limit } = parse(pageQuery, req.query);
    const params: unknown[] = [];
    const ks = keyset(keyCursor(cursor), params, 'n.created_at', 'n.id', 1);
    const r = await c.db.query(
      `SELECT n.id, n.kind::text AS kind, n.game_id, n.data, n.created_at, n.created_at::text AS created_key, n.read_at,
              CASE WHEN a.id IS NULL THEN NULL ELSE ${userLiteJson('a')} END AS actor, p.slug AS post_slug, p.title AS post_title
         FROM notifications n LEFT JOIN users a ON a.id = n.actor_id
         LEFT JOIN posts p ON p.id = n.post_id AND can_see_post($1::uuid, p)
        WHERE n.user_id = $1 AND ${ks} ORDER BY n.created_at DESC, n.id DESC LIMIT ${limit + 1}`, [v.id, ...params]);
    const pg = pageOf(r.rows, limit, (x) => [x.created_key, x.id]);
    return {
      items: pg.items.map((x) => ({ id: x.id, kind: x.kind, actor: x.actor, post: x.post_slug ? { slug: x.post_slug, title: x.post_title } : null, gameId: x.game_id, data: x.data, createdAt: iso(x.created_at), read: !!x.read_at })),
      nextCursor: pg.nextCursor,
    };
  });

  app.post('/v1/notifications/read', { preHandler: [required] }, async (req) => {
    const v = needViewer(req);
    const b = parse(z.object({ ids: z.array(uuid).max(100).optional(), all: z.boolean().optional() }), req.body);
    if (!b.all && !b.ids?.length) throw E.invalid('Say which notifications to mark read.');
    await c.db.query(`UPDATE notifications SET read_at = now() WHERE user_id = $1 AND read_at IS NULL AND ($2::boolean OR id = ANY($3::uuid[]))`, [v.id, !!b.all, b.ids ?? []]);
    await pushCounts(c, [v.id]);
    return { ok: true };
  });

  /* ───────── drafts ───────── */
  const draftBody = z.object({
    title: z.string().max(300).default(''), body: z.string().max(LIMITS.bodyMax).default(''),
    meta: z.record(z.string(), z.unknown()).default({}),
  }).refine((d) => JSON.stringify(d.meta).length <= 600_000, 'meta too large');
  const draftOut = (d: { id: string; title: string; body: string; meta: unknown; updated_at: Date }) => ({ id: d.id, title: d.title, body: d.body, meta: d.meta, updatedAt: iso(d.updated_at) });

  app.get('/v1/drafts', { preHandler: [required] }, async (req) => {
    const r = await c.db.query('SELECT id, title, body, meta, updated_at FROM drafts WHERE user_id = $1 ORDER BY updated_at DESC LIMIT 100', [needViewer(req).id]);
    return { items: r.rows.map(draftOut) };
  });
  app.post('/v1/drafts', { preHandler: [required] }, async (req, reply) => {
    const v = needViewer(req);
    const b = parse(draftBody, req.body);
    const n = await c.db.query<{ n: number }>('SELECT count(*)::int AS n FROM drafts WHERE user_id = $1', [v.id]);
    if (n.rows[0].n >= 100) throw E.conflict('That is a lot of drafts. Finish or delete some first.');
    const r = await c.db.query('INSERT INTO drafts (user_id, title, body, meta) VALUES ($1, $2, $3, $4::jsonb) RETURNING id, title, body, meta, updated_at',
      [v.id, cleanText(b.title), cleanText(b.body), JSON.stringify(b.meta)]);
    void reply.code(201);
    return draftOut(r.rows[0]);
  });
  app.put('/v1/drafts/:id', { preHandler: [required] }, async (req) => {
    const b = parse(draftBody, req.body);
    const r = await c.db.query('UPDATE drafts SET title = $3, body = $4, meta = $5::jsonb, updated_at = now() WHERE id = $1 AND user_id = $2 RETURNING id, title, body, meta, updated_at',
      [parse(idParam, req.params).id, needViewer(req).id, cleanText(b.title), cleanText(b.body), JSON.stringify(b.meta)]);
    if (!r.rows[0]) throw E.notFound('That draft is not here.');
    return draftOut(r.rows[0]);
  });
  app.delete('/v1/drafts/:id', { preHandler: [required] }, async (req) => {
    await c.db.query('DELETE FROM drafts WHERE id = $1 AND user_id = $2', [parse(idParam, req.params).id, needViewer(req).id]);
    return { ok: true };
  });

  /* ───────── stories & highlights ───────── */
  const followedOrSelf = `(s.user_id = $1 OR EXISTS (SELECT 1 FROM follows fo WHERE fo.follower_id = $1 AND fo.followee_id = s.user_id AND fo.status = 'active'))`;

  app.get('/v1/stories', { preHandler: [optional] }, async (req) => {
    const vid = viewerId(req);
    if (!vid) return { items: [] };
    const r = await c.db.query(
      `SELECT s.id, s.user_id, s.body, s.tone::text AS tone, s.created_at, (sv.viewer_id IS NOT NULL) AS seen, ${userLiteJson('u')} AS author
         FROM stories s JOIN users u ON u.id = s.user_id LEFT JOIN story_views sv ON sv.story_id = s.id AND sv.viewer_id = $1
        WHERE s.expires_at > now() AND ${followedOrSelf} AND ${authorVisible('u')} ORDER BY s.created_at LIMIT 400`, [vid]);
    const rings = new Map<string, { user: unknown; items: unknown[]; unseen: number }>();
    for (const x of r.rows) {
      const ring: { user: unknown; items: unknown[]; unseen: number } = rings.get(x.user_id) ?? { user: x.author, items: [], unseen: 0 };
      ring.items.push({ id: x.id, text: x.body, tone: x.tone, createdAt: iso(x.created_at), seen: x.seen });
      if (!x.seen) ring.unseen++;
      rings.set(x.user_id, ring);
    }
    const list = [...rings.entries()].map(([uid, ring]) => ({ uid, ...ring }));
    list.sort((a, b) => Number(b.uid === vid) - Number(a.uid === vid) || Number(b.unseen > 0) - Number(a.unseen > 0));
    return { items: list.map(({ user, items }) => ({ user, items })) };
  });

  app.post('/v1/stories', { preHandler: [restrict('story')] }, async (req, reply) => {
    if (!(await c.flags.get()).features.stories) throw E.forbidden('Stories are resting for now.');
    const v = needViewer(req);
    const b = parse(z.object({ text: z.string().max(2000), tone: tone.default('ink') }), req.body);
    const text = cleanText(b.text).trim();
    if (text.length < LIMITS.storyMin || text.length > LIMITS.storyMax) throw E.rule('story', `A story runs ${LIMITS.storyMin} to ${LIMITS.storyMax} characters.`);
    const r = await c.db.query('INSERT INTO stories (user_id, body, tone) VALUES ($1, $2, $3::story_tone) RETURNING id, body, tone::text AS tone, created_at', [v.id, text, b.tone]);
    void reply.code(201);
    return { id: r.rows[0].id, text: r.rows[0].body, tone: r.rows[0].tone, createdAt: iso(r.rows[0].created_at), seen: false };
  });

  app.post('/v1/stories/:id/seen', { preHandler: [required] }, async (req) => {
    const v = needViewer(req);
    const id = parse(idParam, req.params).id;
    const ok = await c.db.query(
      `SELECT 1 FROM stories s JOIN users u ON u.id = s.user_id WHERE s.id = $2 AND s.expires_at > now() AND ${followedOrSelf} AND ${authorVisible('u')}`, [v.id, id]);
    if (!ok.rowCount) throw E.notFound('That story is gone.');
    await c.db.query('INSERT INTO story_views (story_id, viewer_id) VALUES ($1, $2) ON CONFLICT DO NOTHING', [id, v.id]);
    return { ok: true };
  });

  app.post('/v1/highlights', { preHandler: [required] }, async (req, reply) => {
    const v = needViewer(req);
    const b = parse(z.object({ title: z.string().min(1).max(60), storyIds: z.array(uuid).min(1).max(30) }), req.body);
    const title = cleanText(b.title).trim().slice(0, 24);
    const ids = [...new Set(b.storyIds)];
    const out = await withTx(c.db, async (q) => {
      const own = await q.query('SELECT 1 FROM stories WHERE id = ANY($1::uuid[]) AND user_id = $2', [ids, v.id]);
      if (own.rowCount !== ids.length) throw E.notFound('Some of those stories are not yours.');
      const h = await q.query<{ id: string }>('INSERT INTO highlights (user_id, title) VALUES ($1, $2) RETURNING id', [v.id, title]);
      await q.query('INSERT INTO highlight_items (highlight_id, story_id) SELECT $1, x FROM unnest($2::uuid[]) x', [h.rows[0].id, ids]);
      return h.rows[0].id;
    });
    void reply.code(201);
    return { id: out, title, count: ids.length };
  });

  /* ───────── works (series / collections of the writer) ───────── */
  async function workOut(vid: string | null, slug: string) {
    const w = await c.db.query(
      `SELECT w.id, w.slug, w.title, w.kind::text AS kind, w.descr, w.created_at, ${userLiteJson('u')} AS author
         FROM works w JOIN users u ON u.id = w.author_id WHERE w.slug = $2 AND ${authorVisible('u')}`, [vid, slug]);
    if (!w.rows[0]) {
      const hid = await c.db.query<{ is_private: boolean }>('SELECT u.is_private FROM works w JOIN users u ON u.id = w.author_id WHERE w.slug = $1 AND u.status NOT IN (\'banned\',\'deleted\')', [slug]);
      if (hid.rows[0]?.is_private) throw E.private('This writer’s account is private.');
      throw E.notFound('That work is not here.');
    }
    const posts = await selectPosts(c.db, vid, { where: `wi.work_id = $2::uuid AND p.status = 'published'`, params: [w.rows[0].id], order: 'wi.position', limit: 200 });
    const x = w.rows[0];
    return { slug: x.slug, title: x.title, kind: x.kind, descr: x.descr, author: x.author, createdAt: iso(x.created_at), posts: posts.map(toPost) };
  }

  app.get('/v1/works/:slug', { preHandler: [optional] }, async (req) => workOut(viewerId(req), parse(slugParam, req.params).slug));

  app.post('/v1/works', { preHandler: [required] }, async (req, reply) => {
    const v = needViewer(req);
    const b = parse(z.object({
      kind: z.enum(['series', 'collection']), title: z.string().min(1).max(200), descr: z.string().max(1000).default(''),
      postSlugs: z.array(slugParam.shape.slug).max(100).default([]),
    }), req.body);
    const title = cleanText(b.title).trim();
    if (!title || title.length > LIMITS.workTitleMax) throw E.rule('title', `A title runs 1 to ${LIMITS.workTitleMax} characters.`);
    const slug = await withTx(c.db, async (q) => {
      const w = await q.query<{ id: string; slug: string }>('INSERT INTO works (author_id, kind, title, descr) VALUES ($1, $2::work_kind, $3, $4) RETURNING id, slug', [v.id, b.kind, title, cleanText(b.descr).trim().slice(0, 500)]);
      const slugs = [...new Set(b.postSlugs)];
      if (slugs.length) {
        const ps = await q.query<{ id: string; slug: string }>('SELECT id, slug FROM posts WHERE slug = ANY($1::text[]) AND author_id = $2 AND deleted_at IS NULL', [slugs, v.id]);
        if (ps.rows.length !== slugs.length) throw E.notFound('Some of those pieces are not yours.');
        const order = new Map(ps.rows.map((p) => [p.slug, p.id]));
        let pos = 1;
        for (const s of slugs) {
          const r = await q.query('INSERT INTO work_items (work_id, post_id, position) VALUES ($1, $2, $3) ON CONFLICT (post_id) DO NOTHING', [w.rows[0].id, order.get(s), pos]);
          if (!r.rowCount) throw E.conflict('A piece can belong to only one series or collection.');
          pos++;
        }
      }
      return w.rows[0].slug;
    });
    void reply.code(201);
    return workOut(v.id, slug);
  });

  app.patch('/v1/works/:slug', { preHandler: [required] }, async (req) => {
    const v = needViewer(req);
    const { slug } = parse(slugParam, req.params);
    const b = parse(z.object({ title: z.string().min(1).max(200).optional(), descr: z.string().max(1000).optional(), kind: z.enum(['series', 'collection']).optional() }), req.body);
    const title = b.title === undefined ? null : cleanText(b.title).trim();
    if (title !== null && (!title || title.length > LIMITS.workTitleMax)) throw E.rule('title', `A title runs 1 to ${LIMITS.workTitleMax} characters.`);
    const r = await c.db.query(
      `UPDATE works SET title = COALESCE($3, title), descr = COALESCE($4, descr), kind = COALESCE($5::work_kind, kind) WHERE slug = $1 AND author_id = $2`,
      [slug, v.id, title, b.descr === undefined ? null : cleanText(b.descr).trim().slice(0, 500), b.kind ?? null]);
    if (!r.rowCount) throw E.notFound('That work is not yours.');
    return workOut(v.id, slug);
  });

  app.delete('/v1/works/:slug', { preHandler: [required] }, async (req) => {
    const r = await c.db.query('DELETE FROM works WHERE slug = $1 AND author_id = $2', [parse(slugParam, req.params).slug, needViewer(req).id]);
    if (!r.rowCount) throw E.notFound('That work is not yours.');
    return { ok: true };
  });

  app.put('/v1/works/:slug/items/:postSlug', { preHandler: [required] }, async (req) => {
    const v = needViewer(req);
    const { slug, postSlug } = parse(z.object({ slug: slugParam.shape.slug, postSlug: slugParam.shape.slug }), req.params);
    const r = await c.db.query(
      `INSERT INTO work_items (work_id, post_id, position)
       SELECT w.id, p.id, COALESCE((SELECT max(position) FROM work_items WHERE work_id = w.id), 0) + 1
         FROM works w, posts p WHERE w.slug = $1 AND w.author_id = $3 AND p.slug = $2 AND p.author_id = $3 AND p.deleted_at IS NULL
       ON CONFLICT (post_id) DO UPDATE SET work_id = EXCLUDED.work_id, position = EXCLUDED.position`, [slug, postSlug, v.id]);
    if (!r.rowCount) throw E.notFound('Both the work and the piece must be yours.');
    // optional { position }: move the piece to that 0-based place and renumber the rest (series order)
    const { position } = parse(z.object({ position: z.number().int().min(0).max(500).optional() }), req.body ?? {});
    if (position !== undefined) {
      const items = await c.db.query<{ post_id: string; slug: string }>(
        `SELECT wi.post_id, p.slug FROM work_items wi JOIN works w ON w.id = wi.work_id JOIN posts p ON p.id = wi.post_id
          WHERE w.slug = $1 AND w.author_id = $2 ORDER BY wi.position, p.created_at`, [slug, v.id]);
      const ids = items.rows.map((x) => x.post_id), moving = items.rows.find((x) => x.slug === postSlug);
      if (moving) {
        ids.splice(ids.indexOf(moving.post_id), 1);
        ids.splice(Math.min(position, ids.length), 0, moving.post_id);
        await c.db.query(
          `UPDATE work_items wi SET position = o.n FROM unnest($1::uuid[]) WITH ORDINALITY AS o(id, n) WHERE wi.post_id = o.id`, [ids]);
      }
    }
    return workOut(v.id, slug);
  });

  app.delete('/v1/works/:slug/items/:postSlug', { preHandler: [required] }, async (req) => {
    const v = needViewer(req);
    const { slug, postSlug } = parse(z.object({ slug: slugParam.shape.slug, postSlug: slugParam.shape.slug }), req.params);
    await c.db.query(
      `DELETE FROM work_items WHERE work_id = (SELECT id FROM works WHERE slug = $1 AND author_id = $3) AND post_id = (SELECT id FROM posts WHERE slug = $2 AND author_id = $3)`, [slug, postSlug, v.id]);
    return workOut(v.id, slug);
  });

  /* ───────── collections (reader shelves) ───────── */
  async function ownCollection(vid: string, id: string): Promise<{ id: string; name: string }> {
    const r = await c.db.query<{ id: string; name: string }>('SELECT id, name FROM collections WHERE id = $1 AND user_id = $2', [id, vid]);
    if (!r.rows[0]) throw E.notFound('That shelf is not here.');
    return r.rows[0];
  }

  app.get('/v1/collections', { preHandler: [required] }, async (req) => {
    const v = needViewer(req);
    const r = await c.db.query(
      `SELECT k.id, k.name, k.created_at,
              (SELECT count(*)::int FROM collection_items ci JOIN posts p ON p.id = ci.post_id WHERE ci.collection_id = k.id AND p.status = 'published' AND can_see_post($1::uuid, p)) AS count,
              COALESCE((SELECT jsonb_agg(t.title ORDER BY t.added_at DESC) FROM (
                 SELECT p.title, ci.added_at FROM collection_items ci JOIN posts p ON p.id = ci.post_id
                  WHERE ci.collection_id = k.id AND p.status = 'published' AND can_see_post($1::uuid, p) ORDER BY ci.added_at DESC LIMIT 3) t), '[]'::jsonb) AS titles
         FROM collections k WHERE k.user_id = $1 ORDER BY k.created_at`, [v.id]);
    return { items: r.rows.map((k) => ({ id: k.id, name: k.name, count: k.count, titles: k.titles })) };
  });

  app.post('/v1/collections', { preHandler: [required] }, async (req, reply) => {
    const v = needViewer(req);
    const { name } = parse(z.object({ name: z.string().min(1).max(200) }), req.body);
    const n = cleanText(name).trim();
    if (!n || n.length > LIMITS.collectionNameMax) throw E.rule('name', `A name runs 1 to ${LIMITS.collectionNameMax} characters.`);
    const cnt = await c.db.query<{ n: number }>('SELECT count(*)::int AS n FROM collections WHERE user_id = $1', [v.id]);
    if (cnt.rows[0].n >= 50) throw E.conflict('That is plenty of shelves.');
    const r = await c.db.query('INSERT INTO collections (user_id, name) VALUES ($1, $2) RETURNING id, name', [v.id, n]);
    void reply.code(201);
    return { id: r.rows[0].id, name: r.rows[0].name, count: 0, titles: [] };
  });

  app.get('/v1/collections/:id', { preHandler: [required] }, async (req) => {
    const v = needViewer(req);
    const k = await ownCollection(v.id, parse(idParam, req.params).id);
    const { cursor, limit } = parse(pageQuery, req.query);
    const off = offsetCursor(cursor);
    const rows = await selectPosts(c.db, v.id, {
      where: `cx.collection_id = $2::uuid AND p.status = 'published'`, params: [k.id], join: 'JOIN collection_items cx ON cx.post_id = p.id',
      order: 'cx.added_at DESC, p.id', limit: limit + 1, offset: off,
    });
    return { id: k.id, name: k.name, items: rows.slice(0, limit).map(toPost), nextCursor: rows.length > limit ? encodeCursor(off + limit) : null };
  });

  app.put('/v1/collections/:id/items/:slug', { preHandler: [required] }, async (req) => {
    const v = needViewer(req);
    const { id, slug } = parse(z.object({ id: uuid, slug: slugParam.shape.slug }), req.params);
    await ownCollection(v.id, id);
    const p = await getPostOr404(c.db, v.id, slug);
    await c.db.query('INSERT INTO collection_items (collection_id, post_id) VALUES ($1, $2) ON CONFLICT DO NOTHING', [id, p.id]);
    return { ok: true, saved: true };
  });

  app.delete('/v1/collections/:id/items/:slug', { preHandler: [required] }, async (req) => {
    const v = needViewer(req);
    const { id, slug } = parse(z.object({ id: uuid, slug: slugParam.shape.slug }), req.params);
    await ownCollection(v.id, id);
    await c.db.query('DELETE FROM collection_items WHERE collection_id = $1 AND post_id = (SELECT id FROM posts WHERE slug = $2)', [id, slug]);
    return { ok: true, saved: false };
  });

  app.delete('/v1/collections/:id', { preHandler: [required] }, async (req) => {
    const v = needViewer(req);
    const k = await ownCollection(v.id, parse(idParam, req.params).id);
    if (k.name === 'Saved') throw E.conflict('The Saved shelf stays.');
    await c.db.query('DELETE FROM collections WHERE id = $1', [k.id]);
    return { ok: true };
  });

  app.get('/v1/me/liked', { preHandler: [required] }, async (req) => {
    const v = needViewer(req);
    const { cursor, limit } = parse(pageQuery, req.query);
    const off = offsetCursor(cursor);
    const rows = await selectPosts(c.db, v.id, {
      where: `p.status = 'published'`, join: 'JOIN likes lk ON lk.post_id = p.id AND lk.user_id = $1::uuid',
      order: 'lk.created_at DESC, p.id', limit: limit + 1, offset: off,
    });
    return { items: rows.slice(0, limit).map(toPost), nextCursor: rows.length > limit ? encodeCursor(off + limit) : null };
  });
}
