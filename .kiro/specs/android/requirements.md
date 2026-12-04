# Android app: requirements

## 1. Shell
- 1.1 `mobile/` is a Capacitor 7 project (`@capacitor/core`, `@capacitor/cli`, `@capacitor/android`) with app id `net.word2.app`, name `word²`, `webDir: 'www'`, `androidScheme: 'https'`.
- 1.2 `npm run build` in `mobile/` regenerates `www/` from `web/public/` (see steering), then `npx cap sync android`.
- 1.3 The app opens on Today, works signed out, and every screen of the web app works the same (reader, feed, write, games, profile, search, inbox, settings).
- 1.4 Links to other sites (ads, profile websites) open in the system browser, not inside the app.
- 1.5 Android back button: closes an open dialog/sheet, else closes the reader, else goes to Today, else exits.
- 1.6 Status bar and splash are dark; the keyboard resizes the page so the editor and game box stay visible.
- 1.7 App icon (adaptive) and splash generated from `web/public/icon-512.png` on #171717.

## 2. Sign-in
- 2.1 "Continue with Google" uses native Google sign-in and then signs the web Firebase SDK in with the ID token, so the rest of the app (API tokens, Firestore nudges, Storage uploads) works unchanged.
- 2.2 The email-link option is hidden in the app.
- 2.3 Sign-out signs out of both the native plugin and the web SDK.

## 3. Deep links
- 3.1 `https://word2-social.web.app/p/*`, `/u/*`, `/w/*`, `/t/*` open in the app when installed (Android App Links, `autoVerify`), routed with the web app's own router.
- 3.2 `web/public/.well-known/assetlinks.json` lists `net.word2.app` with the debug SHA-256 `D7:57:D3:3F:F5:1B:A6:1C:A2:EA:A9:04:B5:AC:CE:D6:DA:6D:A8:24:90:28:6D:67:3F:B9:32:2D:5F:3C:7A:23` (release key added later).

## 4. Notifications
- 4.1 Android 13+: POST_NOTIFICATIONS is requested only after sign-in, after an in-app sheet explains what we send ("Story game turns, follow requests and new followers. Nothing else."). "Not now" waits 30 days.
- 4.2 Channels: `games` (Story games, high), `social` (Follows, default), `general` (default). Small icon is a white w² silhouette; color #614051.
- 4.3 The FCM token is sent to `POST /v1/me/push-tokens` and removed with `DELETE /v1/me/push-tokens` on sign-out.
- 4.4 Tapping a notification opens the right place: a game opens that game; a follow opens the profile; a request opens the inbox.
- 4.5 Settings (native only) has a "Notifications" row: on/off per channel, saved to user prefs (`pushGames`, `pushSocial`), honoured by the server.

## 5. Server
- 5.1 Table `push_tokens` (token PK, user_id FK cascade, platform, created_at, last_seen_at) and `notifications.pushed_at`.
- 5.2 `POST /v1/me/push-tokens {token, platform}` upserts and reassigns a token to the caller; `DELETE /v1/me/push-tokens {token}`.
- 5.3 After every request that creates notifications, the server sends one push per new un-pushed notification for kinds `game_invite`, `game_turn`, `game_finished`, `follow`, `follow_request`, `follow_approved`, honouring the user's prefs, then marks them pushed. Likes, sends and stitches are not pushed.
- 5.4 Invalid or unregistered tokens are deleted. Push never fails or slows the request (fire and forget after commit, errors logged).
- 5.5 CORS allows `https://localhost` and `capacitor://localhost`.
