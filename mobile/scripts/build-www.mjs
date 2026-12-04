// Generates mobile/www from web/public for the Capacitor shell. Never edit www/ by hand.
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const src = join(root, '..', 'web', 'public');
const out = join(root, 'www');

rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });
cpSync(src, out, { recursive: true, filter: (p) => !/[\\/]devops([\\/]|$)/.test(p) });
cpSync(join(root, 'native', 'native.js'), join(out, 'native.js'));

const file = join(out, 'index.html');
let html = readFileSync(file, 'utf8');
const inject = `<script>window.W2_API_BASE = 'https://word2-social.web.app'; window.W2_NATIVE = true;</script>\n`;
const apiTag = /<script type="module" src="\/api\.js"><\/script>/;
const netTag = /<script src="\/app-net\.js"><\/script>/;
if (!apiTag.test(html) || !netTag.test(html)) throw new Error('index.html: api.js or app-net.js script tag not found');
html = html.replace(apiTag, (m) => inject + m).replace(netTag, (m) => m + '\n<script type="module" src="/native.js"></script>');
writeFileSync(file, html);
console.log('www built');
