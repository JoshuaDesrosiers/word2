import { getMessaging } from 'firebase-admin/messaging';
import type { Ctx } from '../ctx.js';
import { firebaseApp } from './firebase.js';

export type PushKind = 'game_invite' | 'game_turn' | 'game_finished' | 'follow' | 'follow_request' | 'follow_approved';
export const PUSH_KINDS: PushKind[] = ['game_invite', 'game_turn', 'game_finished', 'follow', 'follow_request', 'follow_approved'];

export interface PushMessage {
  tokens: string[];
  notification: { title: string; body: string };
  data: Record<string, string>;
  android: { priority: 'high'; notification: { channelId: string; tag: string; icon: string; color: string } };
}
/** The slice of firebase-admin messaging we use. Tests pass a fake. */
export interface PushSender {
  send(m: PushMessage): Promise<{ failures: (string | undefined)[] }>;
}
export type PushCtx = Pick<Ctx, 'db' | 'config'> & { messaging?: PushSender };

/** Plain copy. Never quotes a game line or any piece text. */
export function pushCopy(kind: PushKind, actor: string | null, title: string | null): { title: string; body: string } {
  const who = actor || 'Someone';
  const t = title || 'your story';
  switch (kind) {
    case 'game_invite': return { title: `${who} started a story with you`, body: t };
    case 'game_turn': return { title: `Your turn in ${t}`, body: `${who} added a sentence.` };
    case 'game_finished': return { title: `${t} is finished`, body: 'Read it and post it together.' };
    case 'follow': return { title: `${who} followed you`, body: '' };
    case 'follow_request': return { title: `${who} asked to follow you`, body: '' };
    case 'follow_approved': return { title: `${who} accepted your request`, body: '' };
  }
}

export const channelFor = (kind: PushKind): 'games' | 'social' => (kind.startsWith('game_') ? 'games' : 'social');

/** Where a tap should land. Relative to the app origin. */
export function pushUrl(kind: PushKind, handle: string | null): string {
  if ((kind === 'follow' || kind === 'follow_approved') && handle) return `/u/${handle}`;
  return '';
}

export const BAD_TOKEN_CODES = ['messaging/registration-token-not-registered', 'messaging/invalid-registration-token'];

function adminSender(projectId: string): PushSender {
  const m = getMessaging(firebaseApp(projectId));
  return {
    async send(msg) {
      const r = await m.sendEachForMulticast(msg);
      return { failures: r.responses.map((x) => (x.success ? undefined : (x.error?.code ?? 'error'))) };
    },
  };
}

interface Claimed {
  user_id: string; kind: PushKind; game_id: string | null; actor_name: string | null; actor_handle: string | null;
  title: string | null; prefs: Record<string, unknown> | null;
}

/**
 * Push every new, un-pushed notification for these users. Rows are claimed with one UPDATE ... RETURNING,
 * so two instances never send the same one. Never throws.
 */
export async function sendPending(c: PushCtx, userIds: string[]): Promise<void> {
  try {
    if (!userIds.length) return;
    const sender = c.messaging ?? (c.config.NODE_ENV === 'test' ? null : adminSender(c.config.FIREBASE_PROJECT_ID));
    if (!sender) return;
    const claimed = await c.db.query<Claimed>(
      `WITH n AS (
         UPDATE notifications SET pushed_at = now()
          WHERE user_id = ANY($1::uuid[]) AND pushed_at IS NULL AND created_at > now() - interval '10 minutes'
            AND kind = ANY($2::notify_kind[])
          RETURNING user_id, kind, actor_id, game_id)
       SELECT n.user_id, n.kind, n.game_id, a.name AS actor_name, a.handle AS actor_handle, g.title, s.prefs
         FROM n LEFT JOIN users a ON a.id = n.actor_id
                LEFT JOIN games g ON g.id = n.game_id
                LEFT JOIN user_settings s ON s.user_id = n.user_id`,
      [userIds, PUSH_KINDS],
    );
    for (const n of claimed.rows) {
      const channel = channelFor(n.kind);
      const pref = n.prefs?.[channel === 'games' ? 'pushGames' : 'pushSocial'];
      if (pref === false || pref === 'false') continue;
      const toks = await c.db.query<{ token: string }>('SELECT token FROM push_tokens WHERE user_id = $1', [n.user_id]);
      const tokens = toks.rows.map((r) => r.token);
      if (!tokens.length) continue;
      const copy = pushCopy(n.kind, n.actor_name, n.title);
      const data: Record<string, string> = { kind: n.kind, url: pushUrl(n.kind, n.actor_handle) };
      if (n.game_id) data.gameId = n.game_id;
      const r = await sender.send({
        tokens, notification: copy, data,
        android: { priority: 'high', notification: { channelId: channel, tag: n.game_id ?? n.kind, icon: 'ic_stat_word2', color: '#614051' } },
      });
      const dead = tokens.filter((_, i) => r.failures[i] && BAD_TOKEN_CODES.includes(r.failures[i]!));
      if (dead.length) await c.db.query('DELETE FROM push_tokens WHERE token = ANY($1::text[])', [dead]);
    }
  } catch (e) {
    console.error('push failed', e instanceof Error ? e.message : e);
  }
}
