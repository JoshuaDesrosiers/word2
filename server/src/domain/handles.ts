// Handle rules: shape, reserved names, and how long changes are held.

export const HANDLE_RE = /^[a-z0-9._]{2,30}$/;
/** Days between handle changes (admins are exempt; the first pick after sign-up is free). */
export const HANDLE_COOLDOWN_DAYS = 30;
/** Days an old handle redirects to the new one and stays unavailable to anyone else. */
export const HANDLE_HOLD_DAYS = 90;

/** Exact names (dots and underscores ignored) nobody can take: staff, product words, routes, impersonation bait. */
const RESERVED = new Set([
  'admin', 'administrator', 'root', 'system', 'sysadmin', 'support', 'help', 'helpdesk', 'staff', 'team', 'official', 'verified',
  'word2', 'wordsquared', 'word', 'words', 'mod', 'mods', 'moderator', 'moderators', 'devops', 'ops', 'security', 'abuse', 'legal',
  'privacy', 'terms', 'tos', 'api', 'www', 'mail', 'email', 'noreply', 'ads', 'advertise', 'advertising', 'billing', 'payments',
  'patron', 'patrons', 'stripe', 'settings', 'about', 'explore', 'search', 'feed', 'today', 'inbox', 'profile', 'me', 'you',
  'null', 'undefined', 'anonymous', 'anon', 'deleted', 'everyone', 'here', 'news', 'blog', 'press', 'jobs', 'careers', 'status',
  'app', 'google', 'firebase', 'kiro', 'daily', 'dailies', 'prompt', 'owner', 'founder', 'ceo', 'contact', 'login', 'signin',
  'signup', 'register', 'account', 'accounts', 'user', 'users', 'test', 'sitemap', 'robots',
]);
/** Prefixes that read as official: word2.team, admin_jo, support.desk ... */
const RESERVED_PREFIX = /^(word2|wordsquared|admin|official|support|moderator|staff|devops|deleted)/;

export const isReserved = (h: string): boolean => RESERVED.has(h.replace(/[._]/g, '')) || RESERVED_PREFIX.test(h);

/** Why a handle is not allowed (ignoring whether someone has it), or null when the shape is fine. */
export function handleProblem(h: string): string | null {
  if (!HANDLE_RE.test(h)) return 'Handles use a–z, 0–9, dot and underscore, 2–30 characters.';
  if (!/^[a-z0-9]/.test(h) || /[._]$/.test(h)) return 'Start and end with a letter or number.';
  if (/[._]{2}/.test(h)) return 'No two dots or underscores in a row.';
  if (/^[0-9._]+$/.test(h)) return 'Use at least one letter.';
  return null;
}
