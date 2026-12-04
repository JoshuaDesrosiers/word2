import type { Db } from '../db/types.js';
import type { Flags } from '../ctx.js';

const DEFAULTS: Flags = {
  maintenance: { mode: 'off', message: '', until: null },
  features: { games: true, stitches: true, dailies: true, stories: true, ads: true, boosts: true, signups: true },
  ranking: { affinity: 0.45, likes: 0.15, fresh: 0.1, follow: 0.08, boostScale: 0.6, adGapMin: 5, adGapMax: 8 },
};

export function flagsFromRows(rows: { key: string; value: Record<string, unknown> }[], now: Date): Flags {
  const f: Flags = { maintenance: { ...DEFAULTS.maintenance }, features: { ...DEFAULTS.features }, ranking: { ...DEFAULTS.ranking } };
  for (const r of rows) {
    if (r.key === 'maintenance') {
      const v = r.value as { on?: boolean; readOnly?: boolean; message?: string; until?: string | null };
      const expired = v.until ? new Date(v.until).getTime() < now.getTime() : false;
      f.maintenance = {
        mode: !v.on || expired ? 'off' : v.readOnly ? 'read_only' : 'full',
        message: v.message ?? '',
        until: v.until ?? null,
      };
    } else if (r.key === 'features') Object.assign(f.features, r.value);
    else if (r.key === 'ranking') Object.assign(f.ranking, r.value);
  }
  return f;
}

/** system_flags, cached for 10 seconds per instance. Admin writes call invalidate(). */
export function makeFlags(db: Db, now: () => Date, ttlMs = 10_000) {
  let cached: { at: number; v: Flags } | null = null;
  return {
    async get(): Promise<Flags> {
      const t = Date.now();
      if (cached && t - cached.at < ttlMs) return cached.v;
      try {
        const r = await db.query<{ key: string; value: Record<string, unknown> }>('SELECT key, value FROM system_flags');
        cached = { at: t, v: flagsFromRows(r.rows, now()) };
      } catch {
        if (!cached) return DEFAULTS; // never lock everyone out because the flag read failed
      }
      return cached!.v;
    },
    invalidate(): void {
      cached = null;
    },
  };
}
