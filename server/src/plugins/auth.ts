import type { FastifyReply, FastifyRequest } from 'fastify';
import type { Ctx, Guards, Role, Viewer } from '../ctx.js';
import type { Db } from '../db/types.js';
import { AppError, E } from './errors.js';

const RANK: Record<Role, number> = { user: 0, moderator: 1, admin: 2 };
const FRESH_SECONDS = 12 * 3600;

interface UserRow {
  id: string; firebase_uid: string; role: Role; status: string; handle: string; is_patron: boolean;
}

/** Resolve the bearer token on every request (never throws); guards below decide what is required. */
export function makeAuth(c: Pick<Ctx, 'db' | 'firebase' | 'now'>): { hook: (req: FastifyRequest) => Promise<void>; guards: Guards } {
  const cache = new Map<string, { at: number; v: Viewer | 'banned' | null }>();
  const TTL = 60_000;

  async function load(db: Db, uid: string): Promise<Viewer | 'banned' | null> {
    const hit = cache.get(uid);
    if (hit && Date.now() - hit.at < TTL) return hit.v;
    const r = await db.query<UserRow>(
      `SELECT id, firebase_uid, role, status, handle::text AS handle, COALESCE(patron_until > now(), false) AS is_patron
         FROM users WHERE firebase_uid = $1 AND deleted_at IS NULL`,
      [uid],
    );
    const u = r.rows[0];
    let v: Viewer | 'banned' | null = null;
    if (u) v = u.status === 'banned' || u.status === 'deleted' ? 'banned' : { id: u.id, firebaseUid: u.firebase_uid, role: u.role, status: u.status, handle: u.handle, isPatron: u.is_patron };
    cache.set(uid, { at: Date.now(), v });
    if (cache.size > 5000) cache.delete(cache.keys().next().value as string);
    return v;
  }

  const hook = async (req: FastifyRequest): Promise<void> => {
    req.viewer = null;
    req.fbToken = null;
    req.authError = null;
    const h = req.headers.authorization;
    if (!h || !h.startsWith('Bearer ')) return;
    try {
      const tok = await c.firebase.verifyIdToken(h.slice(7).trim());
      req.fbToken = tok;
      const v = await load(c.db, tok.uid);
      if (v === 'banned') req.authError = 'banned';
      else req.viewer = v;
    } catch (err) {
      req.authError = err instanceof AppError ? err.code : 'invalid_token';
      req.log.debug({ err }, 'token not accepted');
    }
  };

  const noop = async () => {};
  const required = async (req: FastifyRequest): Promise<void> => {
    if (req.authError === 'banned') throw E.restricted('This account can no longer be used.');
    if (!req.fbToken) throw E.unauthenticated();
    if (!req.viewer) throw E.unauthenticated('Finish signing in to word².', { reason: 'no_session' });
  };
  const role = (min: 'moderator' | 'admin') => async (req: FastifyRequest, _reply: FastifyReply): Promise<void> => {
    await required(req);
    if (RANK[req.viewer!.role] < RANK[min]) throw E.forbidden('That is for the word² team.');
    // staff routes need a token that was not revoked and was issued by a recent sign-in
    const token = req.headers.authorization!.slice(7).trim();
    let fresh;
    try {
      fresh = await c.firebase.verifyIdToken(token, true);
    } catch {
      throw E.unauthenticated('Sign in again to continue.', { reauth: true });
    }
    if (c.now().getTime() / 1000 - fresh.auth_time > FRESH_SECONDS) throw E.unauthenticated('Sign in again to open the console.', { reauth: true });
  };
  const restrict = (kind: 'post' | 'like' | 'follow' | 'send' | 'game' | 'story') => async (req: FastifyRequest): Promise<void> => {
    await required(req);
    const r = await c.db.query<{ r: boolean }>('SELECT is_restricted($1, $2::restriction_kind) AS r', [req.viewer!.id, kind]);
    if (!r.rows[0]?.r) return;
    const u = await c.db.query<{ until: Date | null }>(
      `SELECT max(CASE WHEN x.ends_at IS NULL THEN 'infinity'::timestamptz ELSE x.ends_at END) AS until FROM (
         SELECT r.ends_at FROM user_restrictions r
          WHERE r.user_id = $1 AND r.lifted_at IS NULL AND r.starts_at <= now() AND (r.ends_at IS NULL OR r.ends_at > now()) AND (r.kind = $2::restriction_kind OR r.kind = 'all')
         UNION ALL SELECT status_until FROM users WHERE id = $1 AND status = 'suspended') x`,
      [req.viewer!.id, kind],
    );
    const until = u.rows[0]?.until;
    throw E.restricted('This part of word² is paused for your account.', until && isFinite(new Date(until).getTime()) ? new Date(until).toISOString() : null);
  };
  const tag = <F extends (...a: never[]) => unknown>(f: F, guard: string): F => Object.assign(f, { guard });
  return {
    hook,
    guards: {
      optional: tag(noop, 'optional'),
      required: tag(required, 'auth'),
      role: (min) => tag(role(min), min),
      restrict: (kind) => tag(restrict(kind), 'auth+restrict:' + kind),
      invalidate: (uid) => (uid ? cache.delete(uid) : cache.clear()),
    },
  };
}
