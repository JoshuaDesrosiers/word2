import { LIMITS } from './limits.js';

/**
 * Split a body into reading pages, exactly like the prototype client.
 * - an explicit page break is a line containing only '---'
 * - otherwise paragraphs are packed into pages of up to ~620 chars; a very long paragraph is split on sentences
 */
export function paginate(text: string): string[] {
  text = text.replace(/\r/g, '').trim();
  if (/\n\s*---\s*\n/.test(text)) {
    return text
      .split(/\n\s*---\s*\n/)
      .map((s) => s.trim())
      .filter(Boolean);
  }
  const LIMIT = LIMITS.pageChars;
  const out: string[] = [];
  let cur = '';
  for (const para of text.split(/\n{2,}/)) {
    const bits = para.length > LIMIT ? para.match(/[^.!?]+[.!?]+["')\]]*\s*|[^.!?]+$/g) ?? [para] : [para];
    bits.forEach((raw, k) => {
      const b = raw.trim();
      if (!b) return;
      const sep = !cur ? '' : k === 0 ? '\n\n' : ' ';
      if (cur && (cur + sep + b).length > LIMIT) {
        out.push(cur);
        cur = b;
      } else cur += sep + b;
    });
  }
  if (cur) out.push(cur);
  return out.length ? out : [text];
}
