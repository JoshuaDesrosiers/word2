// Regenerates test/fixtures/pages.json by running the prototype's own paginate() (from ../index.html)
// on a set of inputs. Run only when the prototype algorithm changes on purpose:
//   node server/scripts/gen-pages-fixture.mjs
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const html = readFileSync(join(root, 'index.html'), 'utf8');
const start = html.indexOf('function paginate(text){');
const end = html.indexOf('function downscale', start);
if (start < 0 || end < 0) throw new Error('prototype paginate() not found');
const paginate = new Function(`${html.slice(start, end)}; return paginate;`)();

const seed = JSON.parse(readFileSync(join(root, 'db', 'seed', 'seed.json'), 'utf8'));
const sentence = 'The harbour woke slowly, one lamp at a time, and the gulls argued about it. ';
const cases = [
  { name: 'one short paragraph', input: 'A single short paragraph, nothing more to it than this.' },
  { name: 'explicit page breaks', input: 'First page.\n\n---\n\nSecond page, a little longer than the first.\n---\nThird.' },
  { name: 'crlf line endings', input: 'One paragraph.\r\n\r\nTwo paragraph.\r\n\r\nThree paragraph.' },
  { name: 'long single paragraph is split on sentences', input: sentence.repeat(18) },
  { name: 'many paragraphs are packed into pages', input: Array.from({ length: 14 }, (_, i) => `Paragraph ${i + 1}. ${sentence.repeat(2)}`).join('\n\n') },
  { name: 'quotes and brackets after sentence ends', input: `He said, "Go now." ${sentence.repeat(9)}(It was late.) ${sentence.repeat(4)}` },
  { name: 'text with no sentence ends', input: 'word '.repeat(300) },
  { name: 'whitespace around', input: '\n\n   Padded text with room around it.   \n\n' },
  ...seed.posts.slice(0, 24).map((p) => ({ name: `seed ${p.key}`, input: p.pages.join('\n\n') })),
].map((c) => ({ ...c, expected: paginate(c.input) }));

writeFileSync(join(root, 'server', 'test', 'fixtures', 'pages.json'), JSON.stringify(cases, null, 1) + '\n');
console.log(`wrote ${cases.length} cases`);
