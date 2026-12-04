import type { FastifyInstance } from 'fastify';
import { buildApp } from '../../src/app.js';
import { parseConfig } from '../../src/config.js';
import type { Db } from '../../src/db/types.js';
import { noopRealtime } from '../../src/services/firestore.js';
import { makeStripe } from '../../src/services/stripe.js';

type Row = Record<string, unknown>;
export type Handler = [RegExp, (params: unknown[]) => Row[]];

/** A db that answers by matching the SQL text. Anything unmatched returns no rows. No network, no postgres. */
export function fakeDb(handlers: Handler[]): Db {
  const q = async (text: string, params: unknown[] = []) => {
    for (const [re, fn] of handlers) if (re.test(text)) { const rows = fn(params); return { rows, rowCount: rows.length } as never; }
    return { rows: [], rowCount: 0 } as never;
  };
  return { query: q, connect: async () => ({ query: q, release() {} }) } as unknown as Db;
}

export const maintenanceRow = (v: Row) => [{ key: 'maintenance', value: v }];
export const userRow = (o: Row = {}): Row => ({ id: '11111111-1111-4111-8111-111111111111', firebase_uid: 'u1', role: 'user', status: 'active', handle: 'tester', is_patron: false, ...o });

export async function testApp(handlers: Handler[], env: Record<string, string> = {}): Promise<FastifyInstance> {
  const config = parseConfig({ NODE_ENV: 'test', DATABASE_URL: 'postgres://unused', ...env });
  return buildApp({
    db: fakeDb(handlers), config, realtime: noopRealtime, stripe: makeStripe(config),
    firebase: {
      verifyIdToken: async (t) => { if (t !== 'good') throw new Error('bad token'); return { uid: 'u1', auth_time: Math.floor(Date.now() / 1000) }; },
      setRole: async () => {}, revokeTokens: async () => {}, deleteUser: async () => {},
    },
  });
}

export const bearer = { authorization: 'Bearer good' };
