# word² for Android

A Capacitor 7 shell around the web app in `web/public/`. The web app stays the single source of UI; `mobile/native/native.js` is the only native bridge.

## Build

Requirements: Node, Android Studio (its JDK and SDK platforms 35/36).

```powershell
cd mobile
npm install
npm run build        # web/public -> www/ (scripts/build-www.mjs), cap sync android, copies google-services.json (download it from the Firebase console into mobile/; not committed)
cd android
$env:JAVA_HOME = "C:\Program Files\Android\Android Studio\jbr"
$env:ANDROID_HOME = "$env:LOCALAPPDATA\Android\Sdk"   # or put sdk.dir in android/local.properties
./gradlew assembleDebug
```

The APK lands in `mobile/android/app/build/outputs/apk/debug/app-debug.apk`. `www/` is generated and git-ignored; never edit it.

## Run

- Emulator or device (USB debugging on): `adb install -r app/build/outputs/apk/debug/app-debug.apk`, or `npm run open` and press Run in Android Studio.
- The app talks to `https://word2-social.web.app`, so the API must be deployed there.
- Icon and splash come from `assets/` (built from `web/public/icon-512.png` on #171717). Regenerate with `npx capacitor-assets generate --android --iconBackgroundColor '#171717' --splashBackgroundColor '#171717'`.

## Before first use

- Apply `db/migrations/0005_push.sql` and deploy the API and hosting (this brings `/.well-known/assetlinks.json` live, which App Links need).
- Debug sign-in needs the debug keystore SHA-1/SHA-256 registered in the Firebase console for `net.word2.app`, then re-download `google-services.json`.

## Release

1. Create a release keystore (`keytool -genkeypair -v -keystore word2-release.jks -alias word2 -keyalg RSA -keysize 2048 -validity 10000`). Keep it out of the repo.
2. Add its SHA-1 and SHA-256 to the Firebase project (Android app `net.word2.app`) and replace `mobile/google-services.json` with the new download.
3. Add the release SHA-256 to `web/public/.well-known/assetlinks.json` next to the debug one, and deploy hosting.
4. Configure signing in `android/app/build.gradle` (read the passwords from environment or `~/.gradle/gradle.properties`), bump `versionCode`, then `./gradlew bundleRelease` for a Play Store bundle.
