import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { paginate } from '../../src/domain/paginate.js';

interface Case { name: string; input: string; expected: string[] }
// fixtures were produced by the prototype's own paginate() (see scripts/gen-pages-fixture.mjs)
const cases: Case[] = JSON.parse(readFileSync(new URL('../fixtures/pages.json', import.meta.url), 'utf8'));

describe('paginate matches the prototype', () => {
  it('has fixtures', () => expect(cases.length).toBeGreaterThan(10));
  for (const c of cases) it(c.name, () => expect(paginate(c.input)).toEqual(c.expected));
});
