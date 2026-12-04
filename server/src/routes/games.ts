import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Ctx } from '../ctx.js';
import { needViewer } from '../ctx.js';
import type { Queryable } from '../db/types.js';
import { withTx } from '../db/tx.js';
import { userLiteJson, loadPostBySlug } from '../db/queries/posts.js';
import { toGame, toPost, type Game, type GameLineRow, type GameRow } from '../dto.js';
import { LIMITS } from '../domain/limits.js';
import { paginate } from '../domain/paginate.js';
import { checkGameLine, gameText } from '../domain/rules.js';
import { cleanText, normTag } from '../domain/text.js';
import { E } from '../plugins/errors.js';
import { idParam, parse, uuid } from '../lib/http.js';
import { addNotification } from '../services/notify.js';
import { pushCounts } from '../services/firestore.js';

const firstName = (n: string) => n.trim().split(/\s+/)[0] ?? '';

async function loadGames(q: Queryable, me: string, where: string, params: unknown[] = []): Promise<Game[]> {
  const g = await q.query<GameRow>(
    `SELECT g.id, g.title, g.created_by, g.partner_id, g.length, g.blind, g.status::text AS status, g.turn_user_id, g.line_count,
            p.slug AS post_slug, ${userLiteJson('o')} AS other
       FROM games g
       JOIN users o ON o.id = CASE WHEN g.created_by = $1 THEN g.partner_id ELSE g.created_by END
       LEFT JOIN posts p ON p.id = g.post_id
      WHERE (g.created_by = $1 OR g.partner_id = $1) AND ${where}
      ORDER BY (g.turn_user_id = $1 AND g.status = 'active') DESC, g.updated_at DESC LIMIT 100`,
    [me, ...params]);
  if (!g.rows.length) return [];
  const l = await q.query<GameLineRow & { game_id: string }>(
    'SELECT game_id, idx, author_id, text, para FROM game_lines WHERE game_id = ANY($1::uuid[]) ORDER BY game_id, idx', [g.rows.map((x) => x.id)]);
  return g.rows.map((x) => toGame(x, l.rows.filter((y) => y.game_id === x.id), me));
}

async function loadGame(q: Queryable, me: string, id: string): Promise<Game> {
  const g = (await loadGames(q, me, 'g.id = $2', [id]))[0];
  if (!g) throw E.notFound('That story is not here.');
  return g;
}

export default function gameRoutes(app: FastifyInstance, c: Ctx): void {
  const { required, restrict } = c.guards;

  async function requireOn() {
    if (!(await c.flags.get()).features.games) throw E.forbidden('Story games are resting for now.');
  }

  app.get('/v1/games', { preHandler: [required] }, async (req) => {
    const v = needViewer(req);
    return { items: await loadGames(c.db, v.id, `g.status <> 'abandoned'`) };
  });

  app.post('/v1/games', { preHandler: [restrict('game')] }, async (req, reply) => {
    await requireOn();
    const v = needViewer(req);
    const b = parse(z.object({
      partnerId: uuid, title: z.string().min(1).max(200), length: z.number().int(), blind: z.boolean().default(false),
      firstLine: z.string().max(2000), clientId: uuid.optional(),
    }), req.body);
    if (!(LIMITS.gameLengths as readonly number[]).includes(b.length)) throw E.rule('length', `A story runs ${LIMITS.gameLengths.join(', ')} lines.`);
    if (b.clientId) {
      const ex = await c.db.query<{ id: string }>('SELECT id FROM games WHERE created_by = $1 AND client_id = $2', [v.id, b.clientId]);
      if (ex.rows[0]) return loadGame(c.db, v.id, ex.rows[0].id);
    }
    if (b.partnerId === v.id) throw E.invalid('Pick someone to write with.');
    const partner = await c.db.query<{ id: string; name: string }>(
      `SELECT u.id, u.name FROM users u WHERE u.id = $2 AND u.status NOT IN ('banned','deleted')
          AND EXISTS (SELECT 1 FROM follows f WHERE f.follower_id = $1 AND f.followee_id = u.id AND f.status = 'active')
          AND NOT EXISTS (SELECT 1 FROM blocks k WHERE (k.blocker_id = u.id AND k.blocked_id = $1) OR (k.blocker_id = $1 AND k.blocked_id = u.id))`, [v.id, b.partnerId]);
    if (!partner.rows[0]) throw E.forbidden('You can write with people you follow.');
    const title = cleanText(b.title).trim().replace(/\s+/g, ' ').slice(0, 70);
    if (!title) throw E.invalid('Give the story a title.');
    const text = cleanText(b.firstLine).trim().replace(/\s+/g, ' ');
    const bad = checkGameLine(text, firstName(partner.rows[0].name), []);
    if (bad) throw E.rule('line', bad);
    const id = await withTx(c.db, async (q) => {
      const g = await q.query<{ id: string }>(
        `INSERT INTO games (title, created_by, partner_id, length, blind, turn_user_id, line_count, client_id) VALUES ($1, $2, $3, $4, $5, $3, 1, $6) RETURNING id`,
        [title, v.id, b.partnerId, b.length, b.blind, b.clientId ?? null]);
      await q.query('INSERT INTO game_lines (game_id, idx, author_id, text, para) VALUES ($1, 0, $2, $3, false)', [g.rows[0].id, v.id, text]);
      await addNotification(q, { userId: b.partnerId, kind: 'game_invite', actorId: v.id, gameId: g.rows[0].id });
      return g.rows[0].id;
    });
    await pushCounts(c, [b.partnerId]);
    void reply.code(201);
    return loadGame(c.db, v.id, id);
  });

  app.get('/v1/games/:id', { preHandler: [required] }, async (req) => loadGame(c.db, needViewer(req).id, parse(idParam, req.params).id));

  app.post('/v1/games/:id/lines', { preHandler: [restrict('game')] }, async (req) => {
    const v = needViewer(req);
    const { id } = parse(idParam, req.params);
    const b = parse(z.object({ text: z.string().max(2000), para: z.boolean().default(false), clientId: uuid.optional() }), req.body);
    const notify: string[] = [];
    await withTx(c.db, async (q) => {
      const gr = await q.query<{ id: string; created_by: string; partner_id: string; status: string; turn_user_id: string | null; line_count: number; length: number }>(
        'SELECT id, created_by, partner_id, status::text AS status, turn_user_id, line_count, length FROM games WHERE id = $1 FOR UPDATE', [id]);
      const g = gr.rows[0];
      if (!g || (g.created_by !== v.id && g.partner_id !== v.id)) throw E.notFound('That story is not here.');
      if (b.clientId) {
        const dup = await q.query('SELECT 1 FROM game_lines WHERE game_id = $1 AND client_id = $2', [id, b.clientId]);
        if (dup.rowCount) return; // a retry of a line that already landed
      }
      if (g.status !== 'active') throw E.conflict('This story is not open for new lines.');
      if (g.turn_user_id !== v.id) throw E.notYourTurn('Wait for your partner’s line.');
      const other = g.created_by === v.id ? g.partner_id : g.created_by;
      const [who, lines] = await Promise.all([
        q.query<{ name: string }>('SELECT name FROM users WHERE id = $1', [other]),
        q.query<{ text: string }>('SELECT text FROM game_lines WHERE game_id = $1', [id]),
      ]);
      const text = cleanText(b.text).trim().replace(/\s+/g, ' ');
      const bad = checkGameLine(text, firstName(who.rows[0]?.name ?? ''), lines.rows.map((l) => l.text));
      if (bad) throw E.rule('line', bad);
      await q.query('INSERT INTO game_lines (game_id, idx, author_id, text, para, client_id) VALUES ($1, $2, $3, $4, $5, $6)', [id, g.line_count, v.id, text, b.para, b.clientId ?? null]);
      const done = g.line_count + 1 >= g.length;
      await q.query(`UPDATE games SET line_count = line_count + 1, status = $2::game_status, turn_user_id = $3 WHERE id = $1`, [id, done ? 'finished' : 'active', done ? null : other]);
      if (done) {
        await addNotification(q, { userId: other, kind: 'game_finished', actorId: v.id, gameId: id });
        await addNotification(q, { userId: v.id, kind: 'game_finished', gameId: id });
        notify.push(other, v.id);
      } else {
        await addNotification(q, { userId: other, kind: 'game_turn', actorId: v.id, gameId: id });
        notify.push(other);
      }
    });
    await pushCounts(c, notify);
    return loadGame(c.db, v.id, id);
  });

  app.post('/v1/games/:id/extend', { preHandler: [required] }, async (req) => {
    const v = needViewer(req);
    const { id } = parse(idParam, req.params);
    let other = '';
    await withTx(c.db, async (q) => {
      const gr = await q.query<{ created_by: string; partner_id: string; status: string; length: number }>(
        'SELECT created_by, partner_id, status::text AS status, length FROM games WHERE id = $1 FOR UPDATE', [id]);
      const g = gr.rows[0];
      if (!g || (g.created_by !== v.id && g.partner_id !== v.id)) throw E.notFound('That story is not here.');
      if (g.status !== 'finished') throw E.conflict('Only a finished story can be extended.');
      if (g.length + LIMITS.gameExtendBy > 120) throw E.conflict('This story cannot grow any longer.');
      const last = await q.query<{ author_id: string }>('SELECT author_id FROM game_lines WHERE game_id = $1 ORDER BY idx DESC LIMIT 1', [id]);
      other = last.rows[0].author_id === g.created_by ? g.partner_id : g.created_by;
      await q.query(`UPDATE games SET status = 'active', length = length + $2, turn_user_id = $3 WHERE id = $1`, [id, LIMITS.gameExtendBy, other]);
      await addNotification(q, { userId: other, kind: 'game_turn', actorId: v.id, gameId: id });
    });
    await pushCounts(c, [other, v.id]);
    return loadGame(c.db, v.id, id);
  });

  app.post('/v1/games/:id/post', { preHandler: [restrict('post')] }, async (req, reply) => {
    const v = needViewer(req);
    const { id } = parse(idParam, req.params);
    const { tags: rawTags } = parse(z.object({ tags: z.array(z.string().max(80)).min(1).max(40) }), req.body);
    const tags = [...new Set(rawTags.map(normTag).filter(Boolean))];
    if (!tags.length || tags.length > LIMITS.tagsMax) throw E.rule('tags', `Use 1 to ${LIMITS.tagsMax} tags.`);
    const slug = await withTx(c.db, async (q) => {
      const gr = await q.query<{ title: string; created_by: string; partner_id: string; status: string; post_id: string | null }>(
        'SELECT title, created_by, partner_id, status::text AS status, post_id FROM games WHERE id = $1 FOR UPDATE', [id]);
      const g = gr.rows[0];
      if (!g || (g.created_by !== v.id && g.partner_id !== v.id)) throw E.notFound('That story is not here.');
      if (g.status === 'posted' && g.post_id) return (await q.query<{ slug: string }>('SELECT slug FROM posts WHERE id = $1', [g.post_id])).rows[0].slug;
      if (g.status !== 'finished') throw E.conflict('Finish the story before posting it.');
      const lines = await q.query<{ text: string; para: boolean }>('SELECT text, para FROM game_lines WHERE game_id = $1 ORDER BY idx', [id]);
      const body = gameText(lines.rows);
      const partner = g.created_by === v.id ? g.partner_id : g.created_by;
      let ins: { id: string; slug: string } | undefined;
      for (let i = 0; i < 5 && !ins; i++) {
        const r = await q.query<{ id: string; slug: string }>(
          `INSERT INTO posts (author_id, title, body, pages, tags, game_id, typed_ratio) VALUES ($1, $2, $3, $4::text[], $5::citext[], $6, 1)
           ON CONFLICT (slug) DO NOTHING RETURNING id, slug`, [v.id, g.title, body, paginate(body), tags, id]);
        ins = r.rows[0];
      }
      if (!ins) throw new Error('could not allocate a slug');
      await q.query('INSERT INTO post_coauthors (post_id, user_id, position) VALUES ($1, $2, 0), ($1, $3, 1)', [ins.id, v.id, partner]);
      await q.query(`UPDATE games SET status = 'posted', post_id = $2, turn_user_id = NULL WHERE id = $1`, [id, ins.id]);
      return ins.slug;
    });
    void reply.code(201);
    return toPost((await loadPostBySlug(c.db, v.id, slug))!);
  });

  app.delete('/v1/games/:id', { preHandler: [required] }, async (req) => {
    const v = needViewer(req);
    const { id } = parse(idParam, req.params);
    const r = await c.db.query<{ turn_user_id: string | null }>(
      `UPDATE games SET status = 'abandoned', turn_user_id = NULL WHERE id = $1 AND (created_by = $2 OR partner_id = $2) AND status IN ('active','finished') RETURNING created_by, partner_id`, [id, v.id]);
    if (!r.rowCount) throw E.notFound('That story is not here, or it has already been posted.');
    await pushCounts(c, [v.id, (r.rows[0] as unknown as { created_by: string; partner_id: string }).created_by, (r.rows[0] as unknown as { partner_id: string }).partner_id]);
    return { ok: true };
  });
}
