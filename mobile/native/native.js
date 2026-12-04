// Native bridge for the Android shell. The only file that knows about Capacitor.
// Loaded after app-net.js; a no-op in a normal browser. Plugins come from Capacitor.Plugins (www is not bundled).
(function () {
  const Cap = window.Capacitor;
  if (!Cap || !window.W2_NATIVE) return;
  const P = Cap.Plugins || {};
  const { App, StatusBar, SplashScreen, Keyboard, PushNotifications, FirebaseAuthentication } = P;

  const TOKEN_KEY = 'w2.pushToken';
  const ASKED_KEY = 'w2.pushAsked';
  const THIRTY_DAYS = 30 * 24 * 3600 * 1000;
  const ls = {
    get: (k) => { try { return localStorage.getItem(k); } catch { return null; } },
    set: (k, v) => { try { localStorage.setItem(k, v); } catch { /* private mode */ } },
    del: (k) => { try { localStorage.removeItem(k); } catch { /* private mode */ } },
  };

  /* ---------- shell: status bar, splash, keyboard ---------- */
  try { StatusBar && StatusBar.setStyle({ style: 'DARK' }); } catch { /* ignore */ }
  try { StatusBar && StatusBar.setBackgroundColor({ color: '#171717' }); } catch { /* ignore */ }
  try { StatusBar && StatusBar.setOverlaysWebView({ overlay: false }); } catch { /* ignore */ }
  try { Keyboard && Keyboard.setResizeMode({ mode: 'body' }); } catch { /* ignore */ }

  /* ---------- links, routing ---------- */
  const APP_PATH = /^\/(p|u|w|t)\/[^/?#]+/;
  function openUrl(url) {
    try {
      const u = new URL(url, location.origin);
      if (!APP_PATH.test(u.pathname)) return;
      history.pushState({}, '', u.pathname + u.search);
      route();
    } catch { /* not a url */ }
  }
  // Links to other sites open in the system browser, not in the app.
  document.addEventListener('click', (e) => {
    const a = e.target instanceof Element ? e.target.closest('a[href]') : null;
    if (!a) return;
    let u;
    try { u = new URL(a.href, location.href); } catch { return; }
    if (!/^https?:$/.test(u.protocol)) return;
    if (u.origin === location.origin) return;
    e.preventDefault();
    // our own share links stay in the app; anything else leaves the WebView, which Capacitor hands to the system browser
    if (u.origin === 'https://word2-social.web.app' && APP_PATH.test(u.pathname)) openUrl(u.href);
    else location.href = u.href;
  }, true);

  if (App) {
    App.addListener('appUrlOpen', (ev) => { if (ev && ev.url) openUrl(ev.url); });
    App.addListener('backButton', () => {
      if (gD.open) gD.close();
      else if (!document.querySelector('#reader').hidden) closeReader();
      else if (tab !== 'home') go('home');
      else App.exitApp();
    });
  }

  /* ---------- sign-in ---------- */
  async function signIn() {
    const W2 = await window.W2Ready;
    const result = await FirebaseAuthentication.signInWithGoogle();
    const idToken = result && result.credential && result.credential.idToken;
    if (!idToken) throw new Error('Could not sign in.');
    return W2.auth.signInWithGoogleIdToken(idToken);
  }
  async function signOut() {
    try { await dropToken(); } catch { /* best effort */ }
    try { await FirebaseAuthentication.signOut(); } catch { /* best effort */ }
  }

  /* ---------- notifications ---------- */
  async function postToken(W2, token) {
    await W2.post('/v1/me/push-tokens', { token, platform: 'android' });
    ls.set(TOKEN_KEY, token);
  }
  async function dropToken() {
    const token = ls.get(TOKEN_KEY);
    if (!token) return;
    const W2 = await window.W2Ready;
    ls.del(TOKEN_KEY);
    await W2.del('/v1/me/push-tokens', { token });
  }

  function explain() {
    return new Promise((resolve) => {
      let answered = false;
      const done = (yes) => { if (answered) return; answered = true; if (gD.open) gD.close(); resolve(yes); };
      sheet('Notifications', 'push', '',
        h('p', { class: 'hint', style: 'margin-top:0' }, 'Story game turns, follow requests and new followers. Nothing else.'),
        h('div', { class: 'actions' },
          h('button', { class: 'btn', onclick: () => done(false) }, 'Not now'),
          h('button', { class: 'btn solid', onclick: () => done(true) }, 'Allow')));
      gD.addEventListener('close', () => done(false), { once: true });
    });
  }

  let registering = false;
  async function setupPush(W2) {
    if (!PushNotifications || registering) return;
    registering = true;
    try {
      let perm = await PushNotifications.checkPermissions();
      if (perm.receive !== 'granted') {
        const asked = Number(ls.get(ASKED_KEY) || 0);
        if (asked && Date.now() - asked < THIRTY_DAYS) return;
        const yes = await explain();
        if (!yes) { ls.set(ASKED_KEY, String(Date.now())); return; }
        perm = await PushNotifications.requestPermissions();
        if (perm.receive !== 'granted') { ls.set(ASKED_KEY, String(Date.now())); return; }
      }
      await PushNotifications.register();
    } finally { registering = false; }
  }

  async function createChannels() {
    if (!PushNotifications) return;
    const mk = (id, name, importance) => PushNotifications.createChannel({ id, name, importance, visibility: 1 }).catch(() => {});
    await mk('games', 'Story games', 4);
    await mk('social', 'Follows', 3);
    await mk('general', 'General', 3);
  }

  function openTarget(data) {
    if (!data) return;
    if (data.gameId) {
      go('inbox');
      Promise.resolve(loadGames()).catch(() => {}).then(() => openGame(data.gameId));
    } else if (data.kind === 'follow_request' || data.kind === 'follow_approved') {
      go('inbox');
    } else if (data.url) {
      openUrl(data.url);
    }
  }

  async function init() {
    const W2 = await window.W2Ready;
    if (PushNotifications) {
      await createChannels();
      PushNotifications.addListener('registration', (t) => { if (t && t.value) postToken(W2, t.value).catch(() => {}); });
      PushNotifications.addListener('pushNotificationActionPerformed', (a) => openTarget(a && a.notification && a.notification.data));
    }
    // once signed in (now or later): wait for the session, the handle picker and any open sheet, then set up push.
    // register() runs on every launch so FCM token refreshes reach the server; the explain sheet only shows when permission is missing.
    let waiting = 0;
    const whenReady = () => {
      clearInterval(waiting);
      let tries = 0;
      waiting = setInterval(() => {
        const ready = typeof ME !== 'undefined' && ME && ME.handleChosen !== false && !gD.open;
        if (ready) { clearInterval(waiting); setupPush(W2).catch(() => {}); }
        else if (++tries > 240) clearInterval(waiting); // give up after 2 minutes; next launch tries again
      }, 500);
    };
    await W2.auth.ready;
    if (W2.auth.user) whenReady();
    W2.auth.onChange((u) => { if (u) whenReady(); else clearInterval(waiting); });
    try { SplashScreen && await SplashScreen.hide(); } catch { /* ignore */ }
  }

  // W2.native must exist before anyone taps "Continue with Google"; W2 is created by api.js.
  window.W2Ready.then((W2) => { W2.native = { signIn, signOut }; });
  init().catch((e) => { console.error(e); try { SplashScreen && SplashScreen.hide(); } catch { /* ignore */ } });
})();
