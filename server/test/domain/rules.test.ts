import { describe, expect, it } from 'vitest';
import { checkDaily, checkGameLine, checkPiece, dayIso, dayNo, rotate } from '../../src/domain/rules.js';

describe('daily rules', () => {
  it('word: must appear as a whole word', () => {
    expect(checkDaily({ kind: 'word', value: 'sonder' }, 'I felt a sudden sonder on the train.')).toBeNull();
    expect(checkDaily({ kind: 'word', value: 'sonder' }, 'Sonderland is not it.')).not.toBeNull();
  });
  it('letter: every sentence starts with it', () => {
    expect(checkDaily({ kind: 'letter', value: 'S' }, 'Silent snow settled. Slowly, streets slept.')).toBeNull();
    expect(checkDaily({ kind: 'letter', value: 'S' }, 'Silent snow settled. Then it stopped.')).not.toBeNull();
  });
  it('number: exactly N words', () => {
    expect(checkDaily({ kind: 'number', value: '5' }, 'One two three four five.')).toBeNull();
    expect(checkDaily({ kind: 'number', value: '5' }, 'One two three four.')).toMatch(/exactly 5 words/);
  });
  it('day numbers follow the reader local day and rotate over the bank', () => {
    const noon = Date.UTC(2026, 10, 29, 12, 0, 0);
    expect(dayIso(dayNo(noon, 0))).toBe('2026-11-29');
    expect(dayIso(dayNo(Date.UTC(2026, 10, 29, 2, 0, 0), 300))).toBe('2026-11-28'); // UTC-5 reader, still yesterday
    expect(rotate(['a', 'b', 'c'], 4)).toBe('b');
  });
});

describe('game line checker', () => {
  const ok = (t: string, existing: string[] = []) => checkGameLine(t, 'Mara', existing);
  it('accepts story sentences and dialogue', () => {
    expect(ok('The lighthouse had been dark for eleven years before the girl arrived.')).toBeNull();
    expect(ok('"We should not be here," whispered the keeper, "but the door is open."')).toBeNull();
    expect(ok('Where had the last boat gone?')).toBeNull();
  });
  it('refuses chat, emoji, links and @names', () => {
    expect(ok('lol that is so good')).not.toBeNull();
    expect(ok('The night was warm and the harbour was still 😀.')).toMatch(/emoji/i);
    expect(ok('Read more at www.example.com before the story ends.')).toMatch(/links/i);
    expect(ok('She waved at @mara across the water today.')).toMatch(/links|@/i);
    expect(ok('Mara, your turn now please.')).not.toBeNull();
  });
  it('refuses two sentences, bad length and missing end punctuation', () => {
    expect(ok('She opened the door. He walked right inside.')).toMatch(/one sentence/i);
    expect(ok('Too short.')).toMatch(/at least/i);
    expect(ok(Array(50).fill('word').join(' ') + '.')).toMatch(/45 words|up to 45/i);
    expect(ok('She opened the door and stepped outside')).toMatch(/End the sentence/i);
  });
  it('refuses a repeated line', () => {
    const l = 'The tide came in without a sound.';
    expect(ok(l, [l])).toMatch(/already/i);
  });
});

describe('piece checker', () => {
  const base = { title: 'A title', body: 'x'.repeat(60), tags: ['a'], typed: 100, pasted: 0 };
  it('accepts a typed piece', () => expect(checkPiece(base)).toBeNull());
  it('refuses heavy pasting', () => expect(checkPiece({ ...base, typed: 80, pasted: 20 })).toMatch(/pasted/i));
  it('refuses a short body, no tags, no title', () => {
    expect(checkPiece({ ...base, body: 'short' })).not.toBeNull();
    expect(checkPiece({ ...base, tags: [] })).not.toBeNull();
    expect(checkPiece({ ...base, title: ' ' })).not.toBeNull();
  });
});
