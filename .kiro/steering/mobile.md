---
inclusion: fileMatch
fileMatchPattern: ["mobile/**", "server/src/services/push.ts", "server/src/routes/push.ts"]
---
# Android app (Capacitor)

- The Android app is a Capacitor 7 shell in `mobile/` around the same web app in `web/public/`. The web app stays the single source of UI. No forked screens, no React, no bundler.
- `mobile/scripts/build-www.mjs` copies `web/public/` to `mobile/www/` (skipping `devops/`), injects `window.W2_API_BASE = 'https://word2-social.web.app'` and `window.W2_NATIVE = true` before `/api.js`, and adds `<script type="module" src="/native.js">` after `/app-net.js`. Never edit `mobile/www/` by hand; it is generated and git-ignored.
- `mobile/native/native.js` is the only native bridge. It talks to the page through the globals the web app already exposes (`W2`, `ME`, `go`, `tab`, `gD`, `closeReader`, `route`, `openGame`, `toast`). It must be a no-op when `window.Capacitor` is missing.
- App id `net.word2.app`, name `word²`. `mobile/google-services.json` is the Firebase config; copy it into `android/app/` on sync. Do not regenerate it.
- Sign-in on Android is native Google sign-in (`@capacitor-firebase/authentication`, `skipNativeAuth: true`), then the web Firebase SDK signs in with the returned Google ID token. Google blocks OAuth inside WebViews, so the popup flow must never run natively. Email-link sign-in is hidden in the app.
- Permissions: only what a feature uses. INTERNET and POST_NOTIFICATIONS. No camera, storage, location or contacts permissions: image picking uses the system photo picker through `<input type=file>`.
- Notifications are FCM through `@capacitor/push-notifications`. Ask for permission at a moment that explains itself (after sign-in, with an in-app sheet first), never on cold start. Respect a "no" and don't ask again for 30 days.
- Look: dark (#171717 status bar and splash, #0a0a0a background), accent #614051, icon is the w² mark in `web/public/icon-512.png`.
- Builds use Android Studio's JDK: `JAVA_HOME="C:\Program Files\Android\Android Studio\jbr"`, SDK at `%LOCALAPPDATA%\Android\Sdk` (platforms 35/36).
