// word² web client: Firebase Auth + the /v1 API + realtime nudges (maintenance banner, unread counts) + uploads.
// Loaded as a module by every page. Exposes window.W2 and resolves window.W2Ready.
import { initializeApp } from 'https://www.gstatic.com/firebasejs/10.14.1/firebase-app.js';
import {
  getAuth, onAuthStateChanged, GoogleAuthProvider, signInWithCredential, signInWithPopup, signInWithRedirect, signOut,
  sendSignInLinkToEmail, isSignInWithEmailLink, signInWithEmailLink, browserLocalPersistence, setPersistence,
} from 'https://www.gstatic.com/firebasejs/10.14.1/firebase-auth.js';
import { getFirestore, doc, onSnapshot } from 'https://www.gstatic.com/firebasejs/10.14.1/firebase-firestore.js';
import { getStorage, ref, uploadBytes, getDownloadURL } from 'https://www.gstatic.com/firebasejs/10.14.1/firebase-storage.js';

// The Firebase web config is public by design (it identifies the project; security lives in rules and the API).
const firebaseConfig = {
  apiKey: 'AIzaSyAOxZbvAZ1KduJjSffX24upLQkb9YDthIU',
  authDomain: 'word2-social.firebaseapp.com',
  projectId: 'word2-social',
  storageBucket: 'word2-social.firebasestorage.app',
  messagingSenderId: '180627286680',
  appId: '1:180627286680:web:7fe58848bbb8a273a17eed',
};

const app = initializeApp(firebaseConfig);
const auth = getAuth(app);
setPersistence(auth, browserLocalPersistence).catch(() => {});
const fs = getFirestore(app);
const storage = getStorage(app);

// API base: same origin when served by Firebase Hosting (rewrites /v1 to Cloud Run). Override for local dev.
const API = (window.W2_API_BASE ?? '').replace(/\/$/, '');

export class ApiError extends Error {
  constructor(status, body) {
    super(body?.message || 'Something went wrong. Try again in a moment.');
    this.status = status; this.code = body?.error || 'error'; this.body = body || {};
  }
}

let currentUser = null;
const authWaiters = [];
const authListeners = new Set();
onAuthStateChanged(auth, (u) => {
  currentUser = u;
  authWaiters.splice(0).forEach((r) => r(u));
  authListeners.forEach((fn) => { try { fn(u); } catch (e) { console.error(e); } });
  watchNotify(u);
});
const authReady = new Promise((r) => authWaiters.push(r));

async function token(force = false) {
  await authReady;
  return currentUser ? currentUser.getIdToken(force) : null;
}

/** call the API. method, path ('/v1/...'), body (object). Throws ApiError. */
async function api(method, path, body, opts = {}) {
  const headers = { Accept: 'application/json' };
  const t = await token();
  if (t) headers.Authorization = 'Bearer ' + t;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  let res;
  try {
    res = await fetch(API + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal: opts.signal });
  } catch (e) {
    throw new ApiError(0, { error: 'offline', message: 'Can’t reach word² right now. Check your connection.' });
  }
  if (res.status === 401 && t && !opts.retried) { await token(true); return api(method, path, body, { ...opts, retried: true }); }
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = { error: 'bad_response', message: 'Unexpected reply from the server.' }; }
  if (!res.ok) {
    const err = new ApiError(res.status, data);
    if (err.code === 'maintenance') statusListeners.forEach((fn) => fn({ mode: 'full', message: err.body.message, until: err.body.until }));
    throw err;
  }
  return data;
}
const get = (p, o) => api('GET', p, undefined, o);
const post = (p, b, o) => api('POST', p, b ?? {}, o);
const put = (p, b, o) => api('PUT', p, b ?? {}, o);
const patch = (p, b, o) => api('PATCH', p, b ?? {}, o);
const del = (p, b, o) => api('DELETE', p, b, o);

/* ---------- sign-in ---------- */
const EMAIL_KEY = 'w2.emailForSignIn';
async function signInGoogle() {
  const provider = new GoogleAuthProvider();
  try { return await signInWithPopup(auth, provider); }
  catch (e) {
    if (e && (e.code === 'auth/popup-blocked' || e.code === 'auth/operation-not-supported-in-this-environment')) return signInWithRedirect(auth, provider);
    throw e;
  }
}
/** Native Android: sign the web SDK in with the Google ID token from the native plugin. */
async function signInWithGoogleIdToken(idToken) {
  return signInWithCredential(auth, GoogleAuthProvider.credential(idToken));
}
async function sendEmailLink(email) {
  await sendSignInLinkToEmail(auth, email, { url: location.origin + location.pathname, handleCodeInApp: true });
  try { localStorage.setItem(EMAIL_KEY, email); } catch {}
}
async function finishEmailLink() {
  if (!isSignInWithEmailLink(auth, location.href)) return null;
  let email = null;
  try { email = localStorage.getItem(EMAIL_KEY); } catch {}
  if (!email) email = window.prompt('Confirm your email to finish signing in');
  if (!email) return null;
  const r = await signInWithEmailLink(auth, email, location.href);
  try { localStorage.removeItem(EMAIL_KEY); } catch {}
  history.replaceState(null, '', location.pathname);
  return r;
}

/* ---------- realtime: maintenance banner + unread counts ---------- */
const statusListeners = new Set();
onSnapshot(doc(fs, 'system', 'status'), (snap) => {
  const v = snap.exists() ? snap.data() : { mode: 'off' };
  statusListeners.forEach((fn) => { try { fn(v); } catch (e) { console.error(e); } });
}, () => {});
const notifyListeners = new Set();
let unNotify = null;
function watchNotify(u) {
  if (unNotify) { unNotify(); unNotify = null; }
  if (!u) { notifyListeners.forEach((fn) => fn({ inbox: 0, games: 0, requests: 0, notifications: 0 })); return; }
  unNotify = onSnapshot(doc(fs, 'notify', u.uid), (snap) => {
    const v = snap.exists() ? snap.data() : {};
    notifyListeners.forEach((fn) => { try { fn(v); } catch (e) { console.error(e); } });
  }, () => {});
}

/* ---------- uploads (Firebase Storage, owner-only paths) ---------- */
async function upload(kind, fileOrBlob, ext = 'jpg') {
  await authReady;
  if (!currentUser) throw new ApiError(401, { error: 'unauthenticated', message: 'Sign in first.' });
  const path = kind === 'ad' ? `ads/${currentUser.uid}/${Date.now()}.${ext}` : `users/${currentUser.uid}/${kind}/${Date.now()}.${ext}`;
  const r = ref(storage, path);
  await uploadBytes(r, fileOrBlob, { contentType: fileOrBlob.type || (ext === 'mp4' ? 'video/mp4' : 'image/jpeg') });
  return getDownloadURL(r);
}
async function uploadDataUrl(kind, dataUrl) {
  const blob = await (await fetch(dataUrl)).blob();
  return upload(kind, blob, blob.type.includes('png') ? 'png' : 'jpg');
}

const W2 = {
  api, get, post, put, patch, del, ApiError,
  auth: {
    get user() { return currentUser; },
    ready: authReady,
    onChange: (fn) => { authListeners.add(fn); return () => authListeners.delete(fn); },
    signInGoogle, signInWithGoogleIdToken, sendEmailLink, finishEmailLink,
    signOut: () => signOut(auth),
    token,
  },
  onStatus: (fn) => { statusListeners.add(fn); return () => statusListeners.delete(fn); },
  onNotify: (fn) => { notifyListeners.add(fn); return () => notifyListeners.delete(fn); },
  upload, uploadDataUrl,
  tz: () => new Date().getTimezoneOffset(),
};
window.W2 = W2;
finishEmailLink().catch(() => {});
if (window.__w2resolve) window.__w2resolve(W2);
export default W2;
