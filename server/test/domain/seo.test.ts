import { describe, expect, it } from 'vitest';
import { injectMeta, pagesHtml } from '../../src/lib/seo.js';

const SHELL = '<!doctype html><html><head><title>word²</title><meta name="description" content="old"><link rel="canonical" href="https://x/"><script type="application/ld+json">{"old":1}</script></head><body class="b"><!--ssr--><main id="ssr">home</main><!--/ssr--><div id="app"></div></body></html>';

describe('injectMeta', () => {
  const html = injectMeta(SHELL, {
    title: 'A <b> title', description: 'd "q"', url: 'https://x/p/abc', image: 'https://x/og/p/abc.png', route: { type: 'p', id: 'abc' },
    ld: { '@type': 'Article', headline: '</script><script>alert(1)</script>' }, body: '<article>hi</article>',
  });
  it('replaces old head tags once', () => {
    expect(html.match(/<title>/g)).toHaveLength(1);
    expect(html.match(/rel="canonical"/g)).toHaveLength(1);
    expect(html.match(/application\/ld\+json/g)).toHaveLength(1);
    expect(html).not.toContain('content="old"');
    expect(html).toContain('<title>A &lt;b&gt; title</title>');
  });
  it('cannot break out of JSON-LD', () => {
    expect(html).not.toContain('</script><script>alert');
  });
  it('swaps the crawlable body block', () => {
    expect(html).toContain('<main id="ssr"><article>hi</article></main>');
    expect(html).not.toContain('>home<');
  });
  it('noindex for private pages', () => {
    const h = injectMeta(SHELL, { title: 't', description: 'd', url: 'u', image: 'i', route: { type: 'u', id: 'x' }, index: false });
    expect(h).toContain('content="noindex, follow"');
  });
});

describe('pagesHtml', () => {
  it('renders paragraphs, emphasis and dividers, escaped', () => {
    const out = pagesHtml(['**Bold** and *it* <x>\nline two\n\n* * *\n\nnext', '---\nsecond page']);
    expect(out).toContain('<p><strong>Bold</strong> and <em>it</em> &lt;x&gt;<br>line two</p>');
    expect(out).toContain('<hr>');
    expect(out).toContain('<p>next</p>');
    expect(out).toContain('<p>second page</p>');
  });
});
