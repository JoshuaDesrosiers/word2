import type { Config } from '../config.js';
import { E } from '../plugins/errors.js';

/**
 * Accept only download URLs from our own bucket, under the caller's prefix: users/{uid}/... or ads/{uid}/...
 * Firebase download URLs look like https://firebasestorage.googleapis.com/v0/b/{bucket}/o/{url-encoded path}?alt=media&token=...
 */
export function assertOwnUpload(config: Config, url: string, firebaseUid: string, root: 'users' | 'ads'): string {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    throw E.invalid('That file link is not valid.');
  }
  let object: string | null = null;
  if (u.protocol === 'https:' && u.hostname === 'firebasestorage.googleapis.com') {
    const m = u.pathname.match(/^\/v0\/b\/([^/]+)\/o\/(.+)$/);
    if (m && m[1] === config.STORAGE_BUCKET) object = decodeURIComponent(m[2]);
  } else if (u.protocol === 'https:' && u.hostname === 'storage.googleapis.com') {
    const m = u.pathname.match(/^\/([^/]+)\/(.+)$/);
    if (m && m[1] === config.STORAGE_BUCKET) object = decodeURIComponent(m[2]);
  }
  if (!object || object.includes('..') || !object.startsWith(`${root}/${firebaseUid}/`)) throw E.invalid('Upload files from your own account only.');
  return u.toString();
}
