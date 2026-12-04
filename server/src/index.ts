import { assertDatabaseConfig, parseConfig } from './config.js';
import { createPool } from './db/pool.js';
import { buildApp } from './app.js';
import { makeStripe } from './services/stripe.js';
import { createFirebase } from './services/firebase.js';
import { createRealtime } from './services/firestore.js';

const config = parseConfig();
assertDatabaseConfig(config);
const handle = await createPool(config);
const app = await buildApp({
  db: handle.pool,
  config,
  firebase: createFirebase(config.FIREBASE_PROJECT_ID),
  realtime: createRealtime(config.FIREBASE_PROJECT_ID),
  stripe: makeStripe(config),
});

let closing = false;
async function shutdown(signal: string): Promise<void> {
  if (closing) return;
  closing = true;
  app.log.info({ signal }, 'shutting down');
  try {
    await app.close();
    await handle.close();
  } finally {
    process.exit(0);
  }
}
process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));

await app.listen({ port: config.PORT, host: '0.0.0.0' });
