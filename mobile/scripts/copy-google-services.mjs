// Copies the provided Firebase config into the Android app. Never regenerates it.
import { copyFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
if (existsSync(join(root, 'android', 'app'))) copyFileSync(join(root, 'google-services.json'), join(root, 'android', 'app', 'google-services.json'));
