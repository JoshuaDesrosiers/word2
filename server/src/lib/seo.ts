// Pure SEO helpers for server-rendered share pages. No imports with side effects, so tests can load them directly.
export const esc = (s: string): string => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');

export type RouteType = 'p' | 'u' | 'w' | 't';
export interface Meta {
  title: string; description: string; url: string; image: string; route: { type: RouteType; id: string };
  /** false: noindex (private, missing, removed). Defaults to true. */
  index?: boolean;
  ogType?: 'article' | 'profile' | 'website';
  /** extra <meta property> pairs, e.g. article:published_time */
  extra?: [string, string][];
  /** schema.org object, rendered as JSON-LD */
  ld?: Record<string, unknown>;
  /** crawlable HTML for the page body; the app hides it once JavaScript runs */
  body?: string;
}

const LS = String.fromCharCode(0x2028), PS = String.fromCharCode(0x2029);
const jsonForScript = (v: unknown): string => JSON.stringify(v).replace(/</g, '\\u003c').split(LS).join('\\u2028').split(PS).join('\\u2029');

/** Inject title, canonical, robots, Open Graph, Twitter, JSON-LD and the route marker before </head>, and the crawlable body. All values escaped. */
export function injectMeta(html: string, m: Meta): string {
  const tags = [
    `<title>${esc(m.title)}</title>`,
    `<meta name="description" content="${esc(m.description)}">`,
    `<link rel="canonical" href="${esc(m.url)}">`,
    `<meta name="robots" content="${m.index === false ? 'noindex, follow' : 'index, follow, max-image-preview:large, max-snippet:-1'}">`,
    `<meta property="og:site_name" content="word²">`,
    `<meta property="og:type" content="${m.ogType ?? 'article'}">`,
    `<meta property="og:title" content="${esc(m.title)}">`,
    `<meta property="og:description" content="${esc(m.description)}">`,
    `<meta property="og:url" content="${esc(m.url)}">`,
    `<meta property="og:image" content="${esc(m.image)}">`,
    `<meta property="og:image:width" content="1200">`,
    `<meta property="og:image:height" content="630">`,
    ...(m.extra ?? []).map(([k, v]) => `<meta property="${esc(k)}" content="${esc(v)}">`),
    `<meta name="twitter:card" content="summary_large_image">`,
    `<meta name="twitter:title" content="${esc(m.title)}">`,
    `<meta name="twitter:description" content="${esc(m.description)}">`,
    `<meta name="twitter:image" content="${esc(m.image)}">`,
    m.ld ? `<script type="application/ld+json">${jsonForScript(m.ld)}</script>` : '',
    `<script>window.__ROUTE__=${jsonForScript(m.route)}</script>`,
  ].filter(Boolean).join('\n');
  let out = html
    .replace(/<title>[\s\S]*?<\/title>/i, '')
    .replace(/<meta\s+(?:property|name)="(?:og:[^"]*|twitter:[^"]*|description|robots|article:[^"]*|profile:[^"]*)"[^>]*>\s*/gi, '')
    .replace(/<link\s+rel="canonical"[^>]*>\s*/gi, '')
    .replace(/<script type="application\/ld\+json">[\s\S]*?<\/script>\s*/gi, '');
  if (!/<\/head>/i.test(out)) return `<!doctype html><html lang="en"><head><meta charset="utf-8">${tags}</head><body>${m.body ?? ''}</body></html>`;
  out = out.replace(/<\/head>/i, () => `${tags}\n</head>`);
  if (m.body != null) {
    const block = `<!--ssr--><main id="ssr">${m.body}</main><!--/ssr-->`;
    out = /<!--ssr-->[\s\S]*?<!--\/ssr-->/.test(out)
      ? out.replace(/<!--ssr-->[\s\S]*?<!--\/ssr-->/, () => block)
      : out.replace(/<body([^>]*)>/i, (_s, a: string) => `<body${a}>${block}`);
  }
  return out;
}

/** Piece text to HTML: blank lines split paragraphs, '* * *' is a divider, '---' a page break, **bold** and *italic*. Escapes first. */
export function pagesHtml(pages: string[]): string {
  const inline = (s: string) => esc(s).replace(/\[( {2,})\]/g, (_m, sp: string) => '[' + '&nbsp;'.repeat(sp.length) + ']').replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>').replace(/\*([^*\n]+)\*/g, '<em>$1</em>').replace(/\n/g, '<br>');
  const out: string[] = [];
  for (const pg of pages) {
    let para: string[] = [];
    const flush = () => { const t = para.join('\n').trim(); if (t) out.push(`<p>${inline(t)}</p>`); para = []; };
    for (const line of pg.split('\n')) {
      const l = line.trim();
      if (l === '* * *') { flush(); out.push('<hr>'); }
      else if (l === '---' || l === '') flush();
      else para.push(line);
    }
    flush();
  }
  return out.join('\n');
}

