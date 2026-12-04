import type { FastifyInstance, FastifyReply } from 'fastify';
import type { Ctx } from '../ctx.js';
import type { PostRow } from '../dto.js';
import { loadPostBySlug, selectPosts } from '../db/queries/posts.js';
import { normTag, plainText, snippet } from '../domain/text.js';
import { slugParam, parse } from '../lib/http.js';
import { z } from 'zod';

import { esc, injectMeta, pagesHtml, type Meta, type RouteType } from '../lib/seo.js';
export { esc, injectMeta, pagesHtml };

const FALLBACK_SHELL = '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head><body><p>word²</p></body></html>';
const iso = (d: Date | string | null | undefined): string | undefined => (d ? new Date(d).toISOString() : undefined);
const words = (pages: string[]): number => plainText(pages.join(' ')).split(/\s+/).filter(Boolean).length;

export default function shareRoutes(app: FastifyInstance, c: Ctx): void {
  let shell: { at: number; html: string } | null = null;
  async function shellHtml(): Promise<string> {
    if (shell && Date.now() - shell.at < 5 * 60_000) return shell.html;
    try {
      const html = await c.fetchText(`${c.config.PUBLIC_ORIGIN}/index.html`);
      shell = { at: Date.now(), html };
      return html;
    } catch {
      return shell?.html ?? FALLBACK_SHELL;
    }
  }
  const origin = c.config.PUBLIC_ORIGIN;
  const NEUTRAL_DESC = 'This piece is private.';
  const DEFAULT_IMG = `${origin}/og/default/card.png`;
  const SITE = { '@type': 'WebSite', name: 'word²', url: `${origin}/` };

  async function send(reply: FastifyReply, status: number, m: Meta): Promise<FastifyReply> {
    const html = injectMeta(await shellHtml(), m);
    if (m.index === false) reply.header('X-Robots-Tag', 'noindex');
    return reply.code(status).header('Content-Type', 'text/html; charset=utf-8').header('Cache-Control', status === 200 ? 'public, max-age=300' : 'public, max-age=60').send(html);
  }
  const neutral = (type: RouteType, id: string, title = 'A piece on word²', desc = NEUTRAL_DESC): Meta => ({
    title, description: desc, url: `${origin}/${type}/${encodeURIComponent(id)}`, image: DEFAULT_IMG, route: { type, id }, index: false, ogType: 'website',
    body: `<h1>${esc(title)}</h1><p>${esc(desc)}</p><p><a href="/">Read on word²</a></p>`,
  });
  const nav = (): string => `<nav><a href="/">word²</a> · human writing, read slowly</nav>`;
  const byline = (p: PostRow): string => [p.author, ...p.coauthors].map((a) => `<a href="/u/${esc(a.handle)}" rel="author">${esc(a.name)}</a>`).join(' &amp; ');
  const tagLinks = (tags: string[]): string => (tags.length ? `<p>${tags.map((t) => `<a href="/t/${esc(t)}" rel="tag">#${esc(t)}</a>`).join(' ')}</p>` : '');
  const postList = (rows: PostRow[], withAuthor = true): string => (rows.length ? `<ul>${rows.map((p) =>
    `<li><a href="/p/${esc(p.slug)}">${esc(p.title)}</a>${withAuthor ? ` by ${esc(p.author.name)}` : ''} — ${esc(snippet(p.pages[0] ?? '', 140))}</li>`).join('')}</ul>` : '');
  const person = (a: { name: string; handle: string; avatar?: string | null }) =>
    ({ '@type': 'Person', name: a.name, alternateName: '@' + a.handle, url: `${origin}/u/${a.handle}`, ...(a.avatar ? { image: a.avatar } : {}) });
  const publicPosts = (where: string, params: unknown[], order?: string, limit = 50) =>
    selectPosts(c.db, null, { where: `p.status = 'published' AND ${where}`, params, order, limit });

  // share links are public: render as a signed-out reader, so private accounts and removed pieces get neutral meta and noindex
  app.get('/p/:slug', async (req, reply) => {
    const { slug } = parse(slugParam, req.params);
    const p = await loadPostBySlug(c.db, null, slug);
    if (!p) {
      const exists = await c.db.query('SELECT 1 FROM posts WHERE slug = $1 AND deleted_at IS NULL', [slug]);
      return send(reply, exists.rowCount ? 200 : 404, neutral('p', slug));
    }
    const by = [p.author.name, ...p.coauthors.map((a) => a.name)].join(' & ');
    const url = `${origin}/p/${p.slug}`, image = `${origin}/og/p/${p.slug}.png`;
    const more = await publicPosts('p.author_id = $2 AND p.slug <> $3', [p.author_id, p.slug], undefined, 6);
    const work = p.work_slug ? `<p>Part of <a href="/w/${esc(p.work_slug)}">${esc(p.work_title ?? '')}</a>.</p>` : '';
    const thread = p.parent ? `<p>Continues <a href="/p/${esc(p.parent)}">an earlier piece</a>.</p>` : '';
    const body = `${nav()}<article><header><h1>${esc(p.title)}</h1><p>by ${byline(p)} · <time datetime="${iso(p.created_at)}">${new Date(p.created_at).toDateString()}</time></p></header>
${pagesHtml(p.pages)}${p.caption ? `<p><em>${esc(p.caption)}</em></p>` : ''}
<footer>${tagLinks(p.tags)}${work}${thread}<p>${p.likes} like${p.likes === 1 ? '' : 's'}</p></footer></article>
${more.length ? `<section><h2>More from ${esc(p.author.name)}</h2>${postList(more, false)}</section>` : ''}`;
    return send(reply, 200, {
      title: `${p.title} — ${by} | word²`, description: snippet(p.pages[0] ?? '', 160), url, image, route: { type: 'p', id: p.slug }, ogType: 'article', body,
      extra: [['article:published_time', iso(p.created_at)!], ['article:author', `${origin}/u/${p.author.handle}`], ...p.tags.slice(0, 6).map((t): [string, string] => ['article:tag', t])],
      ld: {
        '@context': 'https://schema.org', '@type': 'Article', headline: p.title.slice(0, 110), url, mainEntityOfPage: url, image: [image],
        datePublished: iso(p.created_at), author: [p.author, ...p.coauthors].map(person), keywords: p.tags.join(', '),
        wordCount: words(p.pages), articleBody: plainText(p.pages.join('\n\n')).slice(0, 5000), isAccessibleForFree: true,
        publisher: { '@type': 'Organization', name: 'word²', url: `${origin}/` },
        interactionStatistic: { '@type': 'InteractionCounter', interactionType: 'https://schema.org/LikeAction', userInteractionCount: p.likes },
        ...(p.work_slug ? { isPartOf: { '@type': p.work_kind === 'series' ? 'CreativeWorkSeries' : 'Collection', name: p.work_title, url: `${origin}/w/${p.work_slug}` } } : {}),
      },
    });
  });

  app.get('/u/:handle', async (req, reply) => {
    const { handle } = parse(z.object({ handle: z.string().regex(/^[A-Za-z0-9._]{2,30}$/) }), req.params);
    const r = await c.db.query<{ id: string; handle: string; name: string; bio: string; avatar: string | null; is_private: boolean; post_count: number; follower_count: number; created_at: Date }>(
      `SELECT id, handle::text AS handle, name, bio, avatar_url AS avatar, is_private, post_count, follower_count, created_at
         FROM users WHERE handle = $1::citext AND deleted_at IS NULL AND status NOT IN ('banned','deleted')`, [handle]);
    const u = r.rows[0];
    if (!u) {
      // a recently changed handle redirects to the writer's new one while it is held
      const moved = await c.db.query<{ handle: string }>(
        `SELECT u.handle::text AS handle FROM handle_history h JOIN users u ON u.id = h.user_id
          WHERE h.handle = $1::citext AND h.held_until > now() AND u.deleted_at IS NULL AND u.status NOT IN ('banned','deleted')`, [handle]);
      if (moved.rows[0]) return reply.header('Cache-Control', 'public, max-age=86400').redirect(`/u/${moved.rows[0].handle}`, 301);
      return send(reply, 404, neutral('u', handle, 'A writer on word²', 'No one by that name here.'));
    }
    if (u.is_private) return send(reply, 200, neutral('u', u.handle, `${u.name} (@${u.handle}) on word²`, 'This account is private.'));
    const bio = plainText(u.bio).replace(/\s+/g, ' ').trim();
    const desc = (bio || `Read ${u.post_count} piece${u.post_count === 1 ? '' : 's'} by ${u.name} on word², a home for human writing.`).slice(0, 160);
    const url = `${origin}/u/${u.handle}`;
    const [posts, works] = await Promise.all([
      publicPosts('p.author_id = $2', [u.id], undefined, 60),
      c.db.query<{ slug: string; title: string; kind: string }>(`SELECT slug, title, kind::text AS kind FROM works WHERE author_id = $1 ORDER BY created_at DESC LIMIT 20`, [u.id]),
    ]);
    const body = `${nav()}<header><h1>${esc(u.name)} <small>@${esc(u.handle)}</small></h1>${bio ? `<p>${esc(bio)}</p>` : ''}<p>${u.post_count} pieces · ${u.follower_count} followers</p></header>
${works.rows.length ? `<section><h2>Works</h2><ul>${works.rows.map((w) => `<li><a href="/w/${esc(w.slug)}">${esc(w.title)}</a> (${esc(w.kind)})</li>`).join('')}</ul></section>` : ''}
<section><h2>Writing</h2>${postList(posts, false) || '<p>Nothing yet.</p>'}</section>`;
    return send(reply, 200, {
      title: `${u.name} (@${u.handle}) — writing on word²`, description: desc, url, image: u.avatar || DEFAULT_IMG, route: { type: 'u', id: u.handle }, ogType: 'profile', body,
      extra: [['profile:username', u.handle]],
      ld: {
        '@context': 'https://schema.org', '@type': 'ProfilePage', url, dateCreated: iso(u.created_at), isPartOf: SITE,
        mainEntity: { ...person(u), ...(bio ? { description: bio } : {}),
          interactionStatistic: [
            { '@type': 'InteractionCounter', interactionType: 'https://schema.org/FollowAction', userInteractionCount: u.follower_count },
            { '@type': 'InteractionCounter', interactionType: 'https://schema.org/WriteAction', userInteractionCount: u.post_count }] },
        hasPart: posts.slice(0, 20).map((p) => ({ '@type': 'Article', headline: p.title.slice(0, 110), url: `${origin}/p/${p.slug}`, datePublished: iso(p.created_at) })),
      },
    });
  });

  app.get('/w/:slug', async (req, reply) => {
    const { slug } = parse(slugParam, req.params);
    const r = await c.db.query<{ title: string; descr: string; kind: string; author: string; handle: string; avatar: string | null; is_private: boolean; created_at: Date }>(
      `SELECT w.title, w.descr, w.kind::text AS kind, u.name AS author, u.handle::text AS handle, u.avatar_url AS avatar, u.is_private, w.created_at
         FROM works w JOIN users u ON u.id = w.author_id WHERE w.slug = $1 AND u.status NOT IN ('banned','deleted')`, [slug]);
    const w = r.rows[0];
    if (!w) return send(reply, 404, neutral('w', slug, 'A work on word²', 'Nothing here.'));
    if (w.is_private) return send(reply, 200, neutral('w', slug, 'A work on word²', 'This work is private.'));
    const items = await publicPosts('w.slug = $2', [slug], 'wi.position', 200);
    const kindName = w.kind === 'series' ? 'A series' : 'A collection';
    const desc = (w.descr.trim() || `${kindName} of ${items.length} piece${items.length === 1 ? '' : 's'} by ${w.author}.`).slice(0, 160);
    const url = `${origin}/w/${slug}`;
    const body = `${nav()}<header><h1>${esc(w.title)}</h1><p>${kindName} by <a href="/u/${esc(w.handle)}" rel="author">${esc(w.author)}</a></p>${w.descr.trim() ? `<p>${esc(w.descr.trim())}</p>` : ''}</header>
<section>${items.length ? `<ol>${items.map((p) => `<li><a href="/p/${esc(p.slug)}">${esc(p.title)}</a> — ${esc(snippet(p.pages[0] ?? '', 140))}</li>`).join('')}</ol>` : '<p>Nothing here yet.</p>'}</section>`;
    return send(reply, 200, {
      title: `${w.title} — ${w.author} | word²`, description: desc, url, image: items[0] ? `${origin}/og/p/${items[0].slug}.png` : DEFAULT_IMG, route: { type: 'w', id: slug }, body,
      ld: {
        '@context': 'https://schema.org', '@type': w.kind === 'series' ? 'CreativeWorkSeries' : 'Collection', name: w.title, url, description: desc,
        dateCreated: iso(w.created_at), author: person({ name: w.author, handle: w.handle, avatar: w.avatar }),
        hasPart: items.slice(0, 50).map((p, i) => ({ '@type': 'Article', position: i + 1, headline: p.title.slice(0, 110), url: `${origin}/p/${p.slug}` })),
      },
    });
  });

  // tag landing pages: one crawlable page per topic people write about
  app.get('/t/:tag', async (req, reply) => {
    const raw = parse(z.object({ tag: z.string().min(1).max(60) }), req.params).tag;
    const tag = normTag(raw);
    if (!tag) return send(reply, 404, neutral('t', 'tag', 'A tag on word²', 'Nothing here.'));
    if (tag !== raw) return reply.redirect(`/t/${tag}`, 301);
    const posts = await publicPosts('p.tags @> ARRAY[$2]::citext[]', [tag], 'p.like_count DESC, p.created_at DESC, p.id', 60);
    if (!posts.length) return send(reply, 404, neutral('t', tag, `#${tag} on word²`, 'No pieces with this tag yet.'));
    const words_ = tag.replace(/-/g, ' ');
    const url = `${origin}/t/${tag}`;
    const desc = `${posts.length >= 60 ? '60+' : posts.length} ${words_} piece${posts.length === 1 ? '' : 's'} by human writers on word²: ${posts.slice(0, 3).map((p) => p.title).join(', ')}.`.slice(0, 160);
    const body = `${nav()}<header><h1>#${esc(tag)}</h1><p>Human writing about ${esc(words_)}.</p></header><section>${postList(posts)}</section>`;
    return send(reply, 200, {
      title: `#${tag}: ${words_} writing | word²`, description: desc, url, image: `${origin}/og/p/${posts[0].slug}.png`, route: { type: 't', id: tag }, ogType: 'website', body,
      ld: {
        '@context': 'https://schema.org', '@type': 'CollectionPage', name: `#${tag}`, url, description: desc, isPartOf: SITE,
        mainEntity: { '@type': 'ItemList', itemListElement: posts.slice(0, 30).map((p, i) => ({ '@type': 'ListItem', position: i + 1, url: `${origin}/p/${p.slug}`, name: p.title })) },
      },
    });
  });

  /* ───── sitemaps: public content only (signed-out visibility via can_see_post) ───── */
  const PER = 40_000;
  const xml = (reply: FastifyReply, body: string) =>
    reply.header('Content-Type', 'application/xml; charset=utf-8').header('Cache-Control', 'public, max-age=3600')
      .send(`<?xml version="1.0" encoding="UTF-8"?>\n${body}`);
  const urlset = (rows: { loc: string; mod?: Date | null }[]) =>
    `<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${rows.map((r) => `<url><loc>${esc(r.loc)}</loc>${r.mod ? `<lastmod>${iso(r.mod)}</lastmod>` : ''}</url>`).join('\n')}\n</urlset>`;
  const PUBLIC_POST = `p.status = 'published' AND p.deleted_at IS NULL AND can_see_post(NULL::uuid, p)`;
  const PUBLIC_USER = `u.deleted_at IS NULL AND NOT u.is_private AND u.status NOT IN ('banned','deleted','suspended')`;

  app.get('/sitemap.xml', async (_req, reply) => {
    const n = (await c.db.query<{ n: number }>(`SELECT count(*)::int AS n FROM posts p WHERE ${PUBLIC_POST}`)).rows[0].n;
    const parts = ['pages', 'users', 'works', 'tags', ...Array.from({ length: Math.max(1, Math.ceil(n / PER)) }, (_, i) => `posts-${i + 1}`)];
    return xml(reply, `<sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${parts.map((s) => `<sitemap><loc>${origin}/sitemaps/${s}.xml</loc></sitemap>`).join('\n')}\n</sitemapindex>`);
  });

  app.get('/sitemaps/:file', async (req, reply) => {
    const { file } = parse(z.object({ file: z.string().regex(/^(pages|users|works|tags|posts-\d{1,4})\.xml$/) }), req.params);
    const name = file.slice(0, -4);
    if (name === 'pages') return xml(reply, urlset([{ loc: `${origin}/` }, { loc: `${origin}/ads` }]));
    if (name === 'users') {
      const r = await c.db.query<{ handle: string; mod: Date }>(
        `SELECT u.handle::text AS handle, GREATEST(u.updated_at, (SELECT max(p.created_at) FROM posts p WHERE p.author_id = u.id AND ${PUBLIC_POST})) AS mod
           FROM users u WHERE ${PUBLIC_USER} AND u.post_count > 0 ORDER BY u.follower_count DESC LIMIT ${PER}`);
      return xml(reply, urlset(r.rows.map((x) => ({ loc: `${origin}/u/${x.handle}`, mod: x.mod }))));
    }
    if (name === 'works') {
      const r = await c.db.query<{ slug: string; mod: Date }>(
        `SELECT w.slug, w.created_at AS mod FROM works w JOIN users u ON u.id = w.author_id WHERE ${PUBLIC_USER}
            AND EXISTS (SELECT 1 FROM work_items wi JOIN posts p ON p.id = wi.post_id WHERE wi.work_id = w.id AND ${PUBLIC_POST})
          ORDER BY w.created_at DESC LIMIT ${PER}`);
      return xml(reply, urlset(r.rows.map((x) => ({ loc: `${origin}/w/${x.slug}`, mod: x.mod }))));
    }
    if (name === 'tags') {
      const r = await c.db.query<{ tag: string; mod: Date }>(
        `SELECT t::text AS tag, max(p.created_at) AS mod FROM posts p, unnest(p.tags) AS t WHERE ${PUBLIC_POST}
          GROUP BY t HAVING count(*) >= 2 ORDER BY count(*) DESC LIMIT ${PER}`);
      return xml(reply, urlset(r.rows.filter((x) => normTag(x.tag) === x.tag).map((x) => ({ loc: `${origin}/t/${x.tag}`, mod: x.mod }))));
    }
    const page = Number(name.slice(6)) - 1;
    const r = await c.db.query<{ slug: string; mod: Date }>(
      `SELECT p.slug, p.updated_at AS mod FROM posts p WHERE ${PUBLIC_POST} ORDER BY p.created_at, p.id LIMIT ${PER} OFFSET ${page * PER}`);
    if (!r.rows.length && page > 0) return reply.code(404).send({ error: 'not_found', message: 'No such sitemap.' });
    return xml(reply, urlset(r.rows.map((x) => ({ loc: `${origin}/p/${x.slug}`, mod: x.mod }))));
  });

  /* ───── 1200×630 cards ───── */
  const cards = new Map<string, { at: number; png: Buffer }>();
  const PRESETS: Record<string, [string, string, string]> = {
    ember: ['#3a1d14', '#8a3b1f', '#e9b27a'], tide: ['#10272f', '#1f5a6b', '#9fd3d8'], moss: ['#1b2a1a', '#46663a', '#c3d9a6'],
    orchid: ['#2b1a33', '#6c3f86', '#dcb8ec'], dusk: ['#1a1c33', '#3d4280', '#b9bdf0'], citrus: ['#33280d', '#8a7a1a', '#f1e08a'],
  };
  function palette(color: unknown, slug: string): [string, string, string] {
    if (Array.isArray(color) && color.length === 3 && color.every((x) => typeof x === 'string' && /^[#a-zA-Z0-9(),.%\s-]{3,40}$/.test(x))) return color as [string, string, string];
    if (typeof color === 'string' && PRESETS[color]) return PRESETS[color];
    let h = 0;
    for (const ch of slug) h = (h * 31 + ch.charCodeAt(0)) % 360;
    return [`hsl(${h},30%,12%)`, `hsl(${h},35%,24%)`, `hsl(${h},40%,80%)`];
  }
  function wrap(text: string, width: number, maxLines: number): string[] {
    const words = text.split(/\s+/).filter(Boolean);
    const lines: string[] = [];
    let cur = '';
    for (const w of words) {
      if ((cur + ' ' + w).trim().length > width) { if (cur) lines.push(cur); cur = w; } else cur = (cur + ' ' + w).trim();
      if (lines.length === maxLines) break;
    }
    if (cur && lines.length < maxLines) lines.push(cur);
    if (words.join(' ').length > lines.join(' ').length && lines.length) lines[lines.length - 1] = lines[lines.length - 1].replace(/[\s,.;:!?—–-]+$/, '') + '…';
    return lines.slice(0, maxLines);
  }
  function svg(title: string, byline: string, excerpt: string, pal: [string, string, string]): string {
    const t = wrap(title, 26, 3), x = wrap(excerpt, 62, 3);
    const tl = t.map((l, i) => `<text x="80" y="${200 + i * 84}" font-size="72" fill="${pal[2]}">${esc(l)}</text>`).join('');
    const xl = x.map((l, i) => `<text x="80" y="${200 + t.length * 84 + 40 + i * 40}" font-size="28" fill="${pal[2]}" fill-opacity="0.75">${esc(l)}</text>`).join('');
    return `<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="630" viewBox="0 0 1200 630" font-family="DejaVu Serif">
<defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="${esc(pal[0])}"/><stop offset="1" stop-color="${esc(pal[1])}"/></linearGradient></defs>
<rect width="1200" height="630" fill="url(#g)"/>${tl}${xl}
<text x="80" y="570" font-size="30" fill="${pal[2]}">${esc(byline)}</text><text x="1120" y="570" font-size="34" text-anchor="end" fill="${pal[2]}">word²</text></svg>`;
  }

  app.get('/og/:type/:file', async (req, reply) => {
    const { type, file } = parse(z.object({ type: z.enum(['p', 'default']), file: z.string().regex(/^[A-Za-z0-9_-]{1,16}\.png$/) }), req.params);
    const slug = file.slice(0, -4);
    const key = `${type}:${slug}`;
    const hit = cards.get(key);
    if (hit && Date.now() - hit.at < 86_400_000) return reply.header('Content-Type', 'image/png').header('Cache-Control', 'public, max-age=86400').send(hit.png);
    let title = 'word²', byline = 'Human writing, read slowly.', excerpt = '', pal = palette(null, 'word2');
    if (type === 'p') {
      const p = await loadPostBySlug(c.db, null, slug);
      if (p) { title = p.title; byline = [p.author.name, ...p.coauthors.map((a) => a.name)].join(' & '); excerpt = snippet(p.pages[0] ?? '', 200); pal = palette(p.color, p.slug); }
      else { title = 'A piece on word²'; byline = 'This piece is private.'; }
    }
    let png: Buffer;
    try {
      const { Resvg } = await import('@resvg/resvg-js');
      png = Buffer.from(new Resvg(svg(title, byline, excerpt, pal), { font: { loadSystemFonts: true, fontFiles: ['/usr/share/fonts/truetype/dejavu/DejaVuSerif.ttf'], defaultFontFamily: 'DejaVu Serif', serifFamily: 'DejaVu Serif', sansSerifFamily: 'DejaVu Serif' } }).render().asPng());
    } catch (err) {
      req.log.error({ err }, 'card render failed');
      return reply.code(503).send({ error: 'unavailable', message: 'Cards are not available right now.' });
    }
    if (cards.size > 200) cards.clear();
    cards.set(key, { at: Date.now(), png });
    return reply.header('Content-Type', 'image/png').header('Cache-Control', 'public, max-age=86400').send(png);
  });
}

