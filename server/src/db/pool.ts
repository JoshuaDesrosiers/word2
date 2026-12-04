import pg from 'pg';
import type { Config } from '../config.js';

// bigint counts and plain dates arrive as numbers / 'YYYY-MM-DD' strings
pg.types.setTypeParser(20, (v) => parseInt(v, 10));
pg.types.setTypeParser(1082, (v) => v);

export interface PoolHandle {
  pool: pg.Pool;
  close(): Promise<void>;
}

/**
 * DATABASE_URL wins. On Cloud Run (K_SERVICE set) connect through the unix socket the platform mounts.
 * Anywhere else use the Cloud SQL connector with Application Default Credentials (no proxy binary).
 */
export async function createPool(c: Config): Promise<PoolHandle> {
  const common = { max: 10, idleTimeoutMillis: 30_000, connectionTimeoutMillis: 5_000, statement_timeout: 15_000 };
  if (c.DATABASE_URL) {
    const pool = new pg.Pool({ connectionString: c.DATABASE_URL, ...common });
    return { pool, close: () => pool.end() };
  }
  const instance = c.INSTANCE_CONNECTION_NAME!;
  const auth = { user: c.DB_USER, password: c.DB_PASSWORD, database: c.DB_NAME };
  if (process.env.K_SERVICE) {
    const pool = new pg.Pool({ host: `/cloudsql/${instance}`, ...auth, ...common });
    return { pool, close: () => pool.end() };
  }
  const { Connector, IpAddressTypes } = await import('@google-cloud/cloud-sql-connector');
  const connector = new Connector();
  const opts = await connector.getOptions({ instanceConnectionName: instance, ipType: IpAddressTypes.PUBLIC });
  const pool = new pg.Pool({ ...opts, ...auth, ...common });
  return {
    pool,
    close: async () => {
      await pool.end();
      connector.close();
    },
  };
}
