// DTO shapes the client relies on (see .kiro/steering/api.md). Keep them stable.
import { iso } from './lib/http.js';

export interface UserLite { id: string; handle: string; name: string; avatar: string | null; patron: boolean; private: boolean }
export interface User extends UserLite {
  bio: string; followers: number; following: number; posts: number;
  followsYou: boolean; youFollow: 'none' | 'pending' | 'active'; friend: boolean; locked: boolean;
}
export interface Post {
  slug: string; title: string; author: UserLite; coauthors: UserLite[]; tags: string[]; pages: string[];
  color: string | string[] | null; image: string | null; caption: string | null; music: unknown;
  stitchOpen: boolean; parent: string | null; root: string | null; depth: number;
  daily: { kind: string; day: string } | null; game: { lines: number } | null;
  replay: boolean; hasHand: boolean; likes: number; liked: boolean; saved: boolean; stitches: number;
  createdAt: string; boosted: boolean; work: { slug: string; title: string; kind: string; index: number } | null;
}
export interface Ad {
  id: string; kind: 'text' | 'video'; sponsor: string; title: string; body: string; cta: string; url: string;
  videoUrl: string | null; tags: string[]; why: string;
}
export interface GameLine { idx: number; by: 'me' | 'them'; text: string | null; para: boolean }
export interface Game {
  id: string; title: string; with: UserLite; length: number; blind: boolean; status: string;
  turn: 'me' | 'them' | null; lineCount: number; lines: GameLine[]; postSlug: string | null;
}

/* ───────── rows → DTOs ───────── */
export interface UserRow {
  id: string; handle: string; name: string; avatar: string | null; patron: boolean; private: boolean;
  bio?: string; followers?: number; following?: number; posts?: number; follows_you?: boolean; you_follow?: 'none' | 'pending' | 'active';
}
export const toUserLite = (r: UserRow): UserLite => ({ id: r.id, handle: r.handle, name: r.name, avatar: r.avatar, patron: r.patron, private: r.private });

export function toUser(r: UserRow, viewerId: string | null): User {
  const youFollow = r.you_follow ?? 'none';
  const followsYou = !!r.follows_you;
  return {
    ...toUserLite(r),
    bio: r.bio ?? '',
    followers: r.followers ?? 0,
    following: r.following ?? 0,
    posts: r.posts ?? 0,
    followsYou,
    youFollow,
    friend: followsYou && youFollow === 'active',
    locked: r.private && r.id !== viewerId && youFollow !== 'active',
  };
}

export interface PostRow {
  id: string; slug: string; title: string; pages: string[]; tags: string[]; color: string | string[] | null;
  image: string | null; caption: string | null; music: unknown; stitch_open: boolean; parent: string | null; root: string | null;
  depth: number; daily_kind: string | null; daily_day: string | null; game_lines: number | null; replay: boolean; has_hand: boolean;
  likes: number; stitches: number; created_at: Date; created_key: string; status: string; author_id: string; boost: number;
  author: UserLite; coauthors: UserLite[]; liked: boolean; saved: boolean;
  work_slug: string | null; work_title: string | null; work_kind: string | null; work_index: number | null;
}

export const toPost = (r: PostRow): Post => ({
  slug: r.slug, title: r.title, author: r.author, coauthors: r.coauthors, tags: r.tags, pages: r.pages,
  color: r.color, image: r.image, caption: r.caption, music: r.music ?? null,
  stitchOpen: r.stitch_open, parent: r.parent, root: r.root, depth: r.depth,
  daily: r.daily_kind && r.daily_day ? { kind: r.daily_kind, day: r.daily_day } : null,
  game: r.game_lines != null ? { lines: r.game_lines } : null,
  replay: r.replay, hasHand: r.has_hand, likes: r.likes, liked: r.liked, saved: r.saved, stitches: r.stitches,
  createdAt: iso(r.created_at)!, boosted: r.boost > 0,
  work: r.work_slug ? { slug: r.work_slug, title: r.work_title!, kind: r.work_kind!, index: r.work_index! } : null,
});

export interface AdRow {
  id: string; kind: 'text' | 'video'; sponsor: string; title: string; body: string; cta: string; url: string;
  video_url: string | null; tags: string[];
}
export const toAd = (r: AdRow, why: string): Ad => ({
  id: r.id, kind: r.kind, sponsor: r.sponsor, title: r.title, body: r.body, cta: r.cta, url: r.url, videoUrl: r.video_url, tags: r.tags, why,
});

export interface GameRow {
  id: string; title: string; created_by: string; partner_id: string; length: number; blind: boolean; status: string;
  turn_user_id: string | null; line_count: number; post_slug: string | null; other: UserLite;
}
export interface GameLineRow { idx: number; author_id: string; text: string; para: boolean }

/** Blind and unfinished: every line except the last has its text withheld. */
export function toGame(g: GameRow, lines: GameLineRow[], viewerId: string): Game {
  const hide = g.blind && (g.status === 'active' || g.status === 'abandoned');
  const last = lines.length ? lines[lines.length - 1].idx : -1;
  return {
    id: g.id, title: g.title, with: g.other, length: g.length, blind: g.blind, status: g.status,
    turn: g.status === 'active' && g.turn_user_id ? (g.turn_user_id === viewerId ? 'me' : 'them') : null,
    lineCount: g.line_count,
    lines: lines.map((l) => ({ idx: l.idx, by: l.author_id === viewerId ? 'me' : 'them', text: hide && l.idx !== last ? null : l.text, para: l.para })),
    postSlug: g.post_slug,
  };
}
