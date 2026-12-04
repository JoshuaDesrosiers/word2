import type { FastifyReply, FastifyRequest } from 'fastify';
import type Stripe from 'stripe';
import type { Config } from './config.js';
import type { Db } from './db/types.js';
import type { Metrics } from './plugins/errors.js';
import type { PushSender } from './services/push.js';

export type Role = 'user' | 'moderator' | 'admin';
export interface Viewer {
  id: string;
  firebaseUid: string;
  role: Role;
  isPatron: boolean;
  status: string;
  handle: string;
}
export interface DecodedToken {
  uid: string;
  email?: string;
  name?: string;
  picture?: string;
  auth_time: number;
}
export interface FirebaseLike {
  verifyIdToken(token: string, checkRevoked?: boolean): Promise<DecodedToken>;
  setRole(uid: string, role: Role): Promise<void>;
  revokeTokens(uid: string): Promise<void>;
  deleteUser(uid: string): Promise<void>;
}
export interface NotifyCounts { inbox: number; games: number; requests: number; notifications: number }
/** Firestore nudges: counts and the maintenance banner only, never content. */
export interface Realtime {
  setStatus(status: Record<string, unknown>): Promise<void>;
  setNotify(firebaseUid: string, counts: NotifyCounts): Promise<void>;
}
export interface Flags {
  maintenance: { mode: 'off' | 'read_only' | 'full'; message: string; until: string | null };
  features: Record<string, boolean>;
  ranking: { affinity: number; likes: number; fresh: number; follow: number; boostScale: number; adGapMin: number; adGapMax: number };
}

export interface Deps {
  db: Db;
  config: Config;
  firebase: FirebaseLike;
  realtime: Realtime;
  stripe: () => Stripe; // throws 503 payments_unconfigured when no key
  now?: () => Date;
  rand?: () => number;
  /** true when the bearer token is a valid Cloud Scheduler OIDC token */
  cronVerifier?: (token: string) => Promise<boolean>;
  /** fetch the web app shell for share links */
  fetchText?: (url: string) => Promise<string>;
  /** FCM sender; defaults to firebase-admin messaging (none in tests) */
  messaging?: PushSender;
}

export interface Guards {
  optional: (req: FastifyRequest, reply: FastifyReply) => Promise<void>;
  required: (req: FastifyRequest, reply: FastifyReply) => Promise<void>;
  role: (min: 'moderator' | 'admin') => (req: FastifyRequest, reply: FastifyReply) => Promise<void>;
  /** 403 restricted when the viewer holds a live restriction of this kind (or is suspended) */
  restrict: (kind: 'post' | 'like' | 'follow' | 'send' | 'game' | 'story') => (req: FastifyRequest, reply: FastifyReply) => Promise<void>;
  invalidate: (firebaseUid?: string) => void;
}

export interface Ctx {
  db: Db;
  config: Config;
  firebase: FirebaseLike;
  realtime: Realtime;
  stripe: () => Stripe;
  now: () => Date;
  rand: () => number;
  cronVerifier: (token: string) => Promise<boolean>;
  fetchText: (url: string) => Promise<string>;
  messaging?: PushSender;
  metrics: Metrics;
  guards: Guards;
  flags: { get(): Promise<Flags>; invalidate(): void };
}

declare module 'fastify' {
  interface FastifyRequest {
    viewer: Viewer | null;
    fbToken: DecodedToken | null;
    authError: string | null;
  }
}

export const viewerId = (req: FastifyRequest): string | null => req.viewer?.id ?? null;
export function needViewer(req: FastifyRequest): Viewer {
  if (!req.viewer) throw new Error('route is missing its auth guard');
  return req.viewer;
}

