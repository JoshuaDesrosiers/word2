// Text helpers shared by validation, search and share-link previews. Ported from the prototype.

/** Remove the light formatting marks: '* * *' dividers, '---' page breaks and single or double asterisk emphasis. */
export const plainText = (t: string): string =>
  t.replace(/^\s*(\* \* \*|---)\s*$/gm, '').replace(/\*+/g, '');

/** "#Sci Fi!" -> "sci-fi" ; returns '' when nothing usable is left. */
export const normTag = (s: string): string =>
  s
    .toLowerCase()
    .replace(/^#+/, '')
    .trim()
    .replace(/\s+/g, '-')
    .replace(/[^a-z0-9-]/g, '')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 30);

/** First ~160 chars of the first page, ending on a whole word with an ellipsis. */
export function snippet(page: string, max = 160): string {
  const t = plainText(page).replace(/\s+/g, ' ').trim();
  if (t.length <= max) return t;
  const c = t.slice(0, max);
  return c.slice(0, c.lastIndexOf(' ')).replace(/[\s,.;:!?—–-]+$/, '') + '…';
}

/** Strip ASCII control characters except newline and tab; normalise CRLF. */
export const cleanText = (s: string): string =>
  s.replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '');

/** A handle from a display name: lowercase, [a-z0-9._], 2..30 chars. Caller makes it unique. */
export function handleFrom(name: string): string {
  const h = name
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9._]+/g, '.')
    .replace(/\.+/g, '.')
    .replace(/^\.|\.$/g, '')
    .slice(0, 24);
  return h.length >= 2 ? h : 'reader';
}