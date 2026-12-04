// Copies ../db/migrations/*.sql into server/migrations so the container (built from server/ only) carries them.
// Tolerant: inside the Docker build the source folder does not exist and the copy already made is used.
import { cpSync, existsSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const src = join(here, '..', '..', 'db', 'migrations');
const dst = join(here, '..', 'migrations');
if (existsSync(src)) {
  mkdirSync(dst, { recursive: true });
  cpSync(src, dst, { recursive: true });
  console.log('migrations synced');
}
