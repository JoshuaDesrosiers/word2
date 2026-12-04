// Deploy web/public to Firebase Hosting through the REST API, using a gcloud access token.
// Used when the Firebase CLI's own login is unavailable. Reads hosting config from firebase.json.
// Usage: TOKEN=$(gcloud auth print-access-token) node scripts/hosting-deploy.mjs
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import crypto from 'node:crypto';

const PROJECT = 'word2-social';
const SITE = process.env.SITE || PROJECT;
const TOKEN = process.env.TOKEN;
if (!TOKEN) { console.error('set TOKEN'); process.exit(1); }
const root = path.resolve('web/public');
const cfg = JSON.parse(fs.readFileSync('firebase.json', 'utf8')).hosting;
const H = { Authorization: 'Bearer ' + TOKEN, 'x-goog-user-project': PROJECT, 'Content-Type': 'application/json' };
const API = 'https://firebasehosting.googleapis.com/v1beta1';

async function call(method, url, body) {
  const r = await fetch(url, { method, headers: H, body: body ? JSON.stringify(body) : undefined });
  const t = await r.text();
  if (!r.ok) throw new Error(`${method} ${url} -> ${r.status} ${t.slice(0, 400)}`);
  return t ? JSON.parse(t) : {};
}

// firebase.json rewrites/headers -> Hosting API config
const toGlob = (src) => src;
const config = {
  cleanUrls: !!cfg.cleanUrls,
  trailingSlashBehavior: cfg.trailingSlash === false ? 'REMOVE' : 'TRAILING_SLASH_BEHAVIOR_UNSPECIFIED',
  headers: (cfg.headers || []).map((h) => ({ glob: toGlob(h.source), headers: Object.fromEntries(h.headers.map((x) => [x.key, x.value])) })),
  rewrites: (cfg.rewrites || []).map((r) => r.run
    ? { glob: toGlob(r.source), run: { serviceId: r.run.serviceId, region: r.run.region } }
    : { glob: toGlob(r.source), path: r.destination }),
};

const files = [];
(function walk(d) {
  for (const f of fs.readdirSync(d, { withFileTypes: true })) {
    const p = path.join(d, f.name);
    if (f.name.startsWith('.')) continue;
    if (f.isDirectory()) walk(p); else files.push(p);
  }
})(root);

const version = await call('POST', `${API}/sites/${SITE}/versions`, { config });
const vname = version.name;
console.log('version', vname.split('/').pop());
const gz = new Map(), map = {};
for (const f of files) {
  const z = zlib.gzipSync(fs.readFileSync(f), { level: 9 });
  const hsh = crypto.createHash('sha256').update(z).digest('hex');
  const rel = '/' + path.relative(root, f).split(path.sep).join('/');
  map[rel] = hsh; gz.set(hsh, z);
}
const pop = await call('POST', `${API}/${vname}:populateFiles`, { files: map });
const need = pop.uploadRequiredHashes || [];
for (const hsh of need) {
  const r = await fetch(`${pop.uploadUrl}/${hsh}`, { method: 'POST', headers: { Authorization: 'Bearer ' + TOKEN, 'x-goog-user-project': PROJECT, 'Content-Type': 'application/octet-stream' }, body: gz.get(hsh) });
  if (!r.ok) throw new Error('upload ' + hsh + ' ' + r.status + ' ' + (await r.text()).slice(0, 200));
}
console.log('files', files.length, 'uploaded', need.length);
await call('PATCH', `${API}/${vname}?update_mask=status`, { status: 'FINALIZED' });
const rel = await call('POST', `${API}/sites/${SITE}/releases?versionName=${encodeURIComponent(vname)}`, { message: 'deploy via REST' });
console.log('released', rel.name ? 'ok' : JSON.stringify(rel).slice(0, 200));
