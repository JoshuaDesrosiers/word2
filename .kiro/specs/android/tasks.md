# Android app: tasks

- [x] 1. Server: migration `db/migrations/0005_push.sql` (push_tokens, notifications.pushed_at + partial index on un-pushed), `routes/push.ts`, `services/push.ts`, hook in `pushCounts`, CORS origins. `npx tsc --noEmit -p server` passes. Add a small unit test for the message copy builder (pure function).
- [x] 2. Web: `api.js` signInWithGoogleIdToken; `app-net.js` native sign-in/sign-out branch, hidden email row, native-only Notifications settings row (prefs `pushGames`, `pushSocial`). `web/public/.well-known/assetlinks.json`. Fix `firebase.json` ignore so `.well-known` deploys.
- [x] 3. `mobile/`: package.json, capacitor.config.ts, build-www.mjs, native/native.js. `npm install`, `npx cap add android`.
- [x] 4. Android project: manifest (POST_NOTIFICATIONS, App Links intent filter with autoVerify for /p /u /w /t on word2-social.web.app, default notification channel + icon + color meta-data), google-services plugin in gradle, `ic_stat_word2` white vector drawable, icons and splash via `@capacitor/assets` from `assets/`.
- [x] 5. Build: `npm run build` then `android/gradlew assembleDebug` with JAVA_HOME set to Android Studio's jbr. The debug APK must build. Fix until it does.
- [x] 6. `mobile/README.md`: how to build, run on a device/emulator, where the APK lands, what to do for release (release keystore, add its SHA-1/256 to Firebase and assetlinks.json).
