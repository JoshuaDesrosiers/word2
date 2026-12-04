import { z } from 'zod';

const csv = z
  .string()
  .optional()
  .transform((s) => (s ?? '').split(',').map((x) => x.trim()).filter(Boolean));

const schema = z.object({
  NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
  PORT: z.coerce.number().int().default(8080),
  LOG_LEVEL: z.string().default('info'),
  DATABASE_URL: z.string().optional(),
  INSTANCE_CONNECTION_NAME: z.string().optional(),
  DB_USER: z.string().optional(),
  DB_PASSWORD: z.string().optional(),
  DB_NAME: z.string().default('word2'),
  FIREBASE_PROJECT_ID: z.string().default('word2-social'),
  STORAGE_BUCKET: z.string().default('word2-social.firebasestorage.app'),
  STRIPE_SECRET_KEY: z.string().optional(),
  STRIPE_WEBHOOK_SECRET: z.string().optional(),
  PUBLIC_ORIGIN: z.string().url().default('https://word2-social.web.app'),
  CRON_AUDIENCE: z.string().optional(),
  CRON_SERVICE_ACCOUNT: z.string().optional(),
  ADMIN_BOOTSTRAP_UIDS: csv,
  APP_VERSION: z.string().default('dev'),
});

export type Config = z.infer<typeof schema>;

/** Parse and validate environment variables. Throws a readable error listing every problem. */
export function parseConfig(env: Record<string, string | undefined> = process.env): Config {
  const e = { ...env };
  if (e.APP_VERSION === undefined) e.APP_VERSION = e.K_REVISION ?? 'dev';
  const r = schema.safeParse(e);
  if (!r.success) {
    throw new Error('Invalid configuration: ' + r.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '));
  }
  return r.data;
}

/** Boot-time check that a database is configured one way or the other. */
export function assertDatabaseConfig(c: Config): void {
  if (c.DATABASE_URL) return;
  if (c.INSTANCE_CONNECTION_NAME && c.DB_USER && c.DB_PASSWORD) return;
  throw new Error('Invalid configuration: set DATABASE_URL, or INSTANCE_CONNECTION_NAME with DB_USER and DB_PASSWORD');
}
