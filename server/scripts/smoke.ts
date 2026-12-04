// Post-deploy smoke test. Hits the live site and exits non-zero on the first failure.
//   SMOKE_BASE_URL=https://word2-social.web.app npm --prefix server run smoke
// SMOKE_SLUG is a seeded piece (default: the prototype's "Stitches").
const base = (process.env.SMOKE_BASE_URL ?? 'https://word2-social.web.app').replace(/\/$/, '');
const slug = process.env.SMOKE_SLUG ?? 's1______';

let failed = 0;
async function check(name: string, fn: () => Promise<string | void>): Promise<void> {
  try {
    const note = await fn();
    console.log(`ok   ${name}${note ? ` (${note})` : ''}`);
  } catch (err) {
    failed++;
    console.log(`FAIL ${name}: ${(err as Error).message}`);
  }
}
const get = async (path: string) => {
  const r = await fetch(base + path, { headers: { Accept: '*/*' }, signal: AbortSignal.timeout(15_000) });
  if (!r.ok) throw new Error(`${r.status} ${r.statusText}`);
  return r;
};
const expectTrue = (cond: unknown, msg: string) => { if (!cond) throw new Error(msg); };

await check('/v1/health', async () => {
  const j = (await (await get('/v1/health')).json()) as { ok?: boolean; version?: string };
  expectTrue(j.ok === true, 'ok is not true');
  return j.version;
});
await check('/v1/status', async () => {
  const j = (await (await get('/v1/status')).json()) as { maintenance?: { mode: string }; features?: object };
  expectTrue(j.maintenance && j.features, 'missing maintenance or features');
  return `maintenance ${j.maintenance!.mode}`;
});
await check('/v1/dailies/today', async () => {
  const j = (await (await get('/v1/dailies/today?tz=0')).json()) as { items?: { kind: string }[] };
  expectTrue(Array.isArray(j.items) && j.items.length === 4, 'expected the four dailies');
  return j.items!.map((i) => i.kind).join(',');
});
await check('/v1/explore', async () => {
  const j = (await (await get('/v1/explore')).json()) as { tags?: unknown[]; posts?: unknown[] };
  expectTrue(Array.isArray(j.tags) && Array.isArray(j.posts), 'missing tags or posts');
  return `${j.posts!.length} posts`;
});
await check(`/p/${slug} share link`, async () => {
  const html = await (await get(`/p/${slug}`)).text();
  expectTrue(/<meta property="og:title" content="[^"]+"/.test(html), 'no og:title');
  expectTrue(html.includes('twitter:card'), 'no twitter:card');
  return html.match(/og:title" content="([^"]+)"/)?.[1];
});

if (failed) {
  console.log(`\n${failed} check(s) failed`);
  process.exit(1);
}
console.log('\nall checks passed');
