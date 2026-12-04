import { randomBytes } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Ctx } from '../ctx.js';
import { needViewer } from '../ctx.js';
import { withTx } from '../db/tx.js';
import { selectUsers } from '../db/queries/users.js';
import { toUser } from '../dto.js';
import { cleanText, handleFrom } from '../domain/text.js';
import { LIMITS } from '../domain/limits.js';
import { E } from '../plugins/errors.js';
import { parse, uuid } from '../lib/http.js';
import { setClause } from '../lib/sql.js';
import { meResponse } from '../services/me.js';
import { pushCounts } from '../services/firestore.js';
import { addNotification } from '../services/notify.js';
import { assertOwnUpload } from '../services/storage.js';

import { HANDLE_COOLDOWN_DAYS, HANDLE_HOLD_DAYS, HANDLE_RE as HANDLE, handleProblem, isReserved } from '../domain/handles.js';
import type { Queryable } from '../db/types.js';

/** Is this handle free for `selfId` (or anyone, when null)? Returns the reason when not. */
async function handleAvailability(q: Queryable, h: string, selfId: string | null, isAdmin = false): Promise<string | null> {
  const bad = handleProblem(h);
  if (bad) return bad;
  if (isReserved(h) && !isAdmin) return 'That handle is reserved.';
  const r = await q.query<{ taken: boolean; held: boolean }>(
    `SELECT EXISTS (SELECT 1 FROM users WHERE handle = $1::citext AND id IS DISTINCT FROM $2::uuid) AS taken,
            EXISTS (SELECT 1 FROM handle_history WHERE handle = $1::citext AND held_until > now() AND user_id IS DISTINCT FROM $2::uuid) AS held`,
    [h, selfId]);
  return r.rows[0].taken || r.rows[0].held ? 'That handle is taken.' : null;
}

export default function meRoutes(app: FastifyInstance, c: Ctx): void {
  const { required } = c.guards;

  /** First sign-in creates the account; every later call returns the same payload. */
  app.post('/v1/me/session', async (req) => {
    const body = parse(z.object({ name: z.string().max(100).optional() }), req.body);
    if (req.authError === 'banned') throw E.restricted('This account can no longer be used.');
    const tok = req.fbToken;
    if (!tok) throw E.unauthenticated();
    let userId = req.viewer?.id ?? null;
    if (!userId) {
      if (!(await c.flags.get()).features.signups) throw E.forbidden('New accounts are paused for now. Please check back soon.');
      const base = cleanText(body.name ?? tok.name ?? tok.email?.split('@')[0] ?? 'Reader').trim().slice(0, LIMITS.nameMax) || 'Reader';
      const avatar = tok.picture && /^https:\/\//.test(tok.picture) && tok.picture.length < 500 ? tok.picture : null;
      userId = await withTx(c.db, async (q) => {
        for (let attempt = 0; attempt < 7; attempt++) {
          const h = handleFrom(base);
          const handle = attempt === 0 ? h : attempt < 5 ? `${h.slice(0, 24)}.${String(Math.floor(c.rand() * 9000) + 1000)}` : `reader.${randomBytes(4).toString('hex')}`;
          if (attempt < 5 && (await handleAvailability(q, handle, null))) continue; // reserved, badly shaped or held: try the next shape
          const r = await q.query<{ id: string }>(
            `INSERT INTO users (firebase_uid, email, handle, name, avatar_url) VALUES ($1, $2, $3, $4, $5)
             ON CONFLICT DO NOTHING RETURNING id`,
            [tok.uid, attempt >= 3 ? null : (tok.email ?? null), handle, base, avatar],
          );
          if (r.rows[0]) {
            await q.query('INSERT INTO user_settings (user_id) VALUES ($1)', [r.rows[0].id]);
            await q.query(`INSERT INTO collections (user_id, name) VALUES ($1, 'Saved')`, [r.rows[0].id]);
            return r.rows[0].id;
          }
          const again = await q.query<{ id: string }>('SELECT id FROM users WHERE firebase_uid = $1', [tok.uid]);
          if (again.rows[0]) return again.rows[0].id; // a parallel first call won the race
        }
        throw E.conflict('Could not pick a handle. Try again.');
      });
      c.guards.invalidate(tok.uid);
    } else {
      await c.db.query('UPDATE users SET last_seen_at = now() WHERE id = $1', [userId]);
    }
    if (c.config.ADMIN_BOOTSTRAP_UIDS.includes(tok.uid) && req.viewer?.role !== 'admin') {
      const r = await c.db.query(`UPDATE users SET role = 'admin' WHERE id = $1 AND role <> 'admin'`, [userId]);
      if (r.rowCount) {
        c.guards.invalidate(tok.uid);
        try { await c.firebase.setRole(tok.uid, 'admin'); } catch (err) { req.log.warn({ err }, 'could not set admin claim'); }
      }
    }
    return meResponse(c.db, userId);
  });

  app.get('/v1/me', { preHandler: [required] }, async (req) => meResponse(c.db, needViewer(req).id));

  app.patch('/v1/me', { preHandler: [required] }, async (req) => {
    const v = needViewer(req);
    const b = parse(z.object({
      name: z.string().min(1).max(200).optional(),
      handle: z.string().regex(HANDLE, 'Handles use a–z, 0–9, dot and underscore, 2–30 characters.').optional(),
      bio: z.string().max(2000).optional(),
      avatar: z.string().url().max(1000).nullable().optional(),
      isPrivate: z.boolean().optional(),
    }), req.body);
    const fields: [string, unknown][] = [];
    if (b.name !== undefined) {
      const n = cleanText(b.name).trim();
      if (!n || n.length > LIMITS.nameMax) throw E.invalid(`Names run 1 to ${LIMITS.nameMax} characters.`);
      fields.push(['name', n]);
    }
    if (b.bio !== undefined) {
      const bio = cleanText(b.bio).trim();
      if (bio.length > LIMITS.bioMax) throw E.invalid(`A bio is up to ${LIMITS.bioMax} characters.`);
      fields.push(['bio', bio]);
    }
    if (b.avatar !== undefined) fields.push(['avatar_url', b.avatar === null ? null : assertOwnUpload(c.config, b.avatar, v.firebaseUid, 'users')]);
    if (b.isPrivate !== undefined) fields.push(['is_private', b.isPrivate]);
    if (!fields.length && b.handle === undefined) return meResponse(c.db, v.id);
    const approved: string[] = [];
    try {
      await withTx(c.db, async (q) => {
        const prev = await q.query<{ is_private: boolean; handle: string; handle_chosen: boolean; handle_changed_at: Date | null }>(
          'SELECT is_private, handle::text AS handle, handle_chosen, handle_changed_at FROM users WHERE id = $1 FOR UPDATE', [v.id]);
        const cur = prev.rows[0];
        if (b.handle !== undefined) {
          const next = b.handle.toLowerCase();
          if (next === cur.handle.toLowerCase()) {
            fields.push(['handle_chosen', true]); // "keep this handle" on the first-run picker
          } else {
            const isAdmin = v.role === 'admin';
            if (cur.handle_chosen && cur.handle_changed_at && !isAdmin) {
              const nextAt = new Date(new Date(cur.handle_changed_at).getTime() + HANDLE_COOLDOWN_DAYS * 86_400_000);
              if (nextAt.getTime() > Date.now()) throw E.rule('handle_cooldown', `You can change your handle again on ${nextAt.toDateString().slice(4)}.`);
            }
            const why = await handleAvailability(q, next, v.id, isAdmin);
            if (why) throw why === 'That handle is taken.' ? E.exists(why) : E.invalid(why);
            await q.query(
              `INSERT INTO handle_history (handle, user_id, held_until) VALUES ($1, $2, now() + make_interval(days => $3))
               ON CONFLICT (handle) DO UPDATE SET user_id = EXCLUDED.user_id, held_until = EXCLUDED.held_until, created_at = now()`,
              [cur.handle, v.id, HANDLE_HOLD_DAYS]);
            await q.query('DELETE FROM handle_history WHERE handle = $1::citext', [next]); // reclaiming your own old one
            fields.push(['handle', next], ['handle_chosen', true]);
            // the first pick after sign-up does not start the cooldown, so a typo there can still be fixed once
            if (cur.handle_chosen) fields.push(['handle_changed_at', new Date()]);
          }
        }
        if (!fields.length) return;
        const set = setClause(fields, 2);
        await q.query(`UPDATE users SET ${set.sql} WHERE id = $1`, [v.id, ...set.values]);
        if (prev.rows[0].is_private && b.isPrivate === false) {
          const r = await q.query<{ follower_id: string }>(
            `UPDATE follows SET status = 'active', approved_at = now() WHERE followee_id = $1 AND status = 'pending' RETURNING follower_id`, [v.id]);
          for (const f of r.rows) {
            approved.push(f.follower_id);
            await addNotification(q, { userId: f.follower_id, kind: 'follow_approved', actorId: v.id });
          }
        }
      });
    } catch (err) {
      if ((err as { code?: string }).code === '23505') throw E.exists('That handle is taken.');
      throw err;
    }
    if (b.handle !== undefined) c.guards.invalidate(v.firebaseUid);
    await pushCounts(c, [v.id, ...approved]);
    return meResponse(c.db, v.id);
  });

  /** Live availability for the handle picker. */
  app.get('/v1/handles/check', { preHandler: [c.guards.optional] }, async (req) => {
    const { h } = parse(z.object({ h: z.string().min(1).max(40) }), req.query);
    const handle = h.trim().toLowerCase().replace(/^@/, '');
    const reason = await handleAvailability(c.db, handle, req.viewer?.id ?? null, req.viewer?.role === 'admin');
    return { handle, available: !reason, reason };
  });

  app.put('/v1/me/settings', { preHandler: [required] }, async (req) => {
    const v = needViewer(req);
    const b = parse(z.object({
      prefs: z.record(z.string().max(30), z.union([z.string().max(100), z.number(), z.boolean()])).refine((o) => Object.keys(o).length <= 40, 'too many settings').optional(),
      coached: z.boolean().optional(),
    }), req.body);
    const r = await c.db.query(
      `INSERT INTO user_settings (user_id, prefs, coached) VALUES ($1, $2::jsonb, COALESCE($3, false))
       ON CONFLICT (user_id) DO UPDATE SET prefs = user_settings.prefs || EXCLUDED.prefs, coached = COALESCE($3, user_settings.coached)
       RETURNING prefs, coached, color_seed, finished`,
      [v.id, JSON.stringify(b.prefs ?? {}), b.coached ?? null],
    );
    const s = r.rows[0];
    return { prefs: s.prefs, coached: s.coached, colorSeed: s.color_seed, finished: s.finished };
  });

  app.get('/v1/me/taste', { preHandler: [required] }, async (req) => {
    const v = needViewer(req);
    const [w, log] = await Promise.all([
      c.db.query<{ tag: string; weight: number }>('SELECT tag::text AS tag, weight FROM user_tag_weights WHERE user_id = $1 ORDER BY weight DESC', [v.id]),
      c.db.query(
        `SELECT s.kind::text AS kind, s.amount, s.tags, s.created_at AS at, p.slug, p.title
           FROM signals s LEFT JOIN posts p ON p.id = s.post_id AND can_see_post($1::uuid, p)
          WHERE s.user_id = $1 ORDER BY s.created_at DESC LIMIT 40`, [v.id]),
    ]);
    return {
      weights: Object.fromEntries(w.rows.map((r) => [r.tag, r.weight])),
      log: log.rows.map((r) => ({ kind: r.kind, amount: r.amount, tags: r.tags, at: new Date(r.at).toISOString(), post: r.slug ? { slug: r.slug, title: r.title } : null })),
    };
  });

  app.delete('/v1/me/taste', { preHandler: [required] }, async (req) => {
    const v = needViewer(req);
    await withTx(c.db, async (q) => {
      await q.query('DELETE FROM user_tag_weights WHERE user_id = $1', [v.id]);
      await q.query('DELETE FROM signals WHERE user_id = $1', [v.id]);
    });
    return { ok: true };
  });

  app.get('/v1/me/requests', { preHandler: [required] }, async (req) => {
    const v = needViewer(req);
    const rows = await selectUsers(c.db, v.id, {
      where: `f.followee_id = $2 AND f.status = 'pending'`, params: [v.id], join: 'JOIN follows f ON f.follower_id = u.id', order: 'f.created_at DESC', limit: 100,
    });
    return { items: rows.map((r) => toUser(r, v.id)), nextCursor: null };
  });

  app.post('/v1/me/requests/:userId', { preHandler: [required] }, async (req) => {
    const v = needViewer(req);
    const { userId } = parse(z.object({ userId: uuid }), req.params);
    const { approve } = parse(z.object({ approve: z.boolean() }), req.body);
    await withTx(c.db, async (q) => {
      const r = approve
        ? await q.query(`UPDATE follows SET status = 'active', approved_at = now() WHERE follower_id = $1 AND followee_id = $2 AND status = 'pending'`, [userId, v.id])
        : await q.query(`DELETE FROM follows WHERE follower_id = $1 AND followee_id = $2 AND status = 'pending'`, [userId, v.id]);
      if (!r.rowCount) throw E.notFound('That request is no longer pending.');
      if (approve) await addNotification(q, { userId, kind: 'follow_approved', actorId: v.id });
    });
    await pushCounts(c, [v.id, userId]);
    return { ok: true, approved: approve };
  });

  /** Soft delete: the account is anonymised and its pieces are hidden. Payments records stay. */
  app.delete('/v1/me', { preHandler: [required] }, async (req) => {
    const v = needViewer(req);
    await withTx(c.db, async (q) => {
      await q.query(
        `UPDATE users SET status = 'deleted', deleted_at = now(), name = 'Former reader', bio = '', avatar_url = NULL, email = NULL,
                handle = 'deleted.' || substr(md5(id::text || random()::text), 1, 8), firebase_uid = NULL, is_private = true
          WHERE id = $1`, [v.id]);
      await q.query(`UPDATE posts SET status = 'hidden', status_reason = 'author deleted account' WHERE author_id = $1 AND status = 'published'`, [v.id]);
      await q.query(`UPDATE games SET status = 'abandoned', turn_user_id = NULL WHERE (created_by = $1 OR partner_id = $1) AND status IN ('active','finished')`, [v.id]);
      await q.query('DELETE FROM follows WHERE follower_id = $1 OR followee_id = $1', [v.id]);
      await q.query('DELETE FROM user_tag_weights WHERE user_id = $1', [v.id]);
      await q.query('DELETE FROM user_settings WHERE user_id = $1', [v.id]);
      await q.query('DELETE FROM drafts WHERE user_id = $1', [v.id]);
      await q.query('DELETE FROM stories WHERE user_id = $1', [v.id]);
    });
    c.guards.invalidate(v.firebaseUid);
    try { await c.firebase.deleteUser(v.firebaseUid); } catch (err) { req.log.warn({ err }, 'firebase user not removed'); }
    return { ok: true };
  });
}
