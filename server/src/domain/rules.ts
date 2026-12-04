import { LIMITS } from './limits.js';
import { plainText } from './text.js';

/* ───────── dailies ───────── */
export type DailyKind = 'prompt' | 'word' | 'letter' | 'number';
export interface DailyItem { kind: DailyKind; value: string; meta?: Record<string, unknown> }

export const wordsIn = (t: string): number =>
  plainText(t).split(/\s+/).filter((w) => /[A-Za-z0-9]/.test(w)).length;

export const sentencesIn = (t: string): string[] =>
  plainText(t)
    .split(/(?<=[.!?…]["'”’)]*)\s+|\n+/)
    .map((x) => x.trim())
    .filter((x) => /[A-Za-z]/.test(x));

export const firstLetter = (x: string): string => (x.match(/[A-Za-z]/) ?? [''])[0].toUpperCase();

export const hasWord = (t: string, w: string): boolean =>
  plainText(t)
    .toLowerCase()
    .split(/[^a-z'-]+/)
    .some((x) => x.replace(/^'+|'+$/g, '') === w.toLowerCase());

/** null when the text satisfies the daily, otherwise a calm reason. */
export function checkDaily(item: DailyItem, text: string): string | null {
  switch (item.kind) {
    case 'word':
      return hasWord(text, item.value) ? null : `Daily word: use “${item.value}” somewhere.`;
    case 'letter': {
      const ss = sentencesIn(text);
      return ss.length > 0 && ss.every((s) => firstLetter(s) === item.value.toUpperCase())
        ? null
        : `Daily letter: every sentence has to start with ${item.value.toUpperCase()}.`;
    }
    case 'number': {
      const n = Number(item.value), w = wordsIn(text);
      return w === n ? null : `Daily number: exactly ${n} words (now ${w}).`;
    }
    default:
      return null;
  }
}

export const dailyRule = (item: DailyItem): string =>
  item.kind === 'word' ? `Use the word “${item.value}” somewhere.`
  : item.kind === 'letter' ? `Every sentence starts with ${item.value.toUpperCase()}.`
  : item.kind === 'number' ? `Exactly ${item.value} words. No more, no fewer.`
  : item.value;

/** Day number for a local calendar day; tzOffsetMin is Date#getTimezoneOffset() of the reader. */
export const dayNo = (nowMs: number, tzOffsetMin: number): number => Math.floor((nowMs - tzOffsetMin * 60_000) / 86_400_000);
export const dayIso = (n: number): string => new Date(n * 86_400_000).toISOString().slice(0, 10);
/** Rotation used when no schedule row exists: same as the prototype's dailyItem(). */
export const rotate = <T>(items: T[], day: number): T => items[((day % items.length) + items.length) % items.length];

/* ───────── story games: one story sentence, not a message ───────── */
/** Chat markers. Checked only on narration (outside quotes), so characters can say anything. */
const CHATTY = /\b(lol|lmao|lmfao|rofl|brb|btw|idk|idc|imo|imho|tbh|gtg|smh|omg|haha+|hehe+|your turn|ur turn|my turn|good one|nice one|gotta go)\b/i;
/** Textspeak, lowercase only, so "U-boat" or a character called K still pass. */
const TEXTSPEAK = /(^|[\s,])(u|ur|ty|thx|plz|pls|k)(?=[\s,.!?]|$)/;
const ABBR = /\b(Mr|Mrs|Ms|Mx|Dr|St|Sr|Jr|Prof|Capt|Lt|Col|Gen|Sgt|Mt|Ft|Rev|Hon|No|vs|etc|approx)\./g;
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** The line with quoted dialogue replaced by a placeholder and abbreviations/initials de-dotted, for chat and sentence checks. */
export function narration(t: string): string {
  return t
    .replace(/"[^"]*"|“[^”]*”/g, ' "Q" ')
    .replace(ABBR, '$1')
    .replace(/\b([A-Z])\.(?=\s*[A-Z])/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
}

/** null when the line is a valid story sentence; otherwise the reason shown to the writer. */
export function checkGameLine(text: string, partnerFirstName: string, existing: string[]): string | null {
  const t = text.trim().replace(/\s+/g, ' ');
  if (!t) return 'Write the next sentence of the story.';
  if (t.length > LIMITS.gameLineMaxChars) return 'One sentence, up to 45 words.';
  if (/\p{Extended_Pictographic}/u.test(t)) return 'No emoji. This is the story, not a message.';
  if (/https?:|www\.|(^|\s)@\w/i.test(t)) return 'No links or @names in a story line.';
  const n = narration(t);
  if (CHATTY.test(n) || TEXTSPEAK.test(n)) return 'That reads like a message. Write the next sentence of the story instead.';
  const first = escapeRe(partnerFirstName);
  if (first && new RegExp(`^${first}\\b[,!?]|\\b${first}\\?$`, 'i').test(n)) return `Talking to ${partnerFirstName}? Put it in the story instead.`;
  const w = t.split(' ').filter((x) => /[A-Za-z0-9]/.test(x)).length;
  if (w < LIMITS.gameLineMinWords) return `A sentence needs at least ${LIMITS.gameLineMinWords} words.`;
  if (w > LIMITS.gameLineMaxWords) return 'One sentence, up to 45 words.';
  if (!/[.!?…—–]["'”’)]*$/.test(t)) return 'End the sentence with . ! ? … or a dash.';
  if (n.split(/(?<=[.!?]["'”’)]*)\s+(?=["'“‘(]?[A-Z])/).length > 1) return 'Just one sentence per turn. Your partner writes the next.';
  if (existing.some((l) => l.toLowerCase() === t.toLowerCase())) return 'That line is already in the story.';
  return null;
}

/** The story text from its lines, honouring paragraph starts. */
export const gameText = (lines: { text: string; para: boolean }[]): string =>
  lines.map((l, i) => (i && l.para ? '\n\n' : i ? ' ' : '') + l.text).join('');

/* ───────── pieces ───────── */
export function checkPiece(p: { title: string; body: string; tags: string[]; typed: number; pasted: number }): string | null {
  if (!p.title.trim()) return 'Give it a title.';
  if (p.title.length > LIMITS.titleMax) return 'Title is too long.';
  if (!p.tags.length) return 'Pick at least one tag.';
  if (p.tags.length > LIMITS.tagsMax) return `Up to ${LIMITS.tagsMax} tags.`;
  if (p.body.trim().length < LIMITS.bodyMin) return 'Write at least a few lines.';
  if (p.body.length > LIMITS.bodyMax) return 'That is longer than a piece can be.';
  const total = p.typed + p.pasted;
  if (total > 0 && p.typed / total < LIMITS.typedRatioMin) return 'Too much of this was pasted. word² is for writing you type yourself.';
  return null;
}
