import type { CapacitorConfig } from '@capacitor/cli';

const config: CapacitorConfig = {
  appId: 'net.word2.app',
  appName: 'word\u00b2',
  webDir: 'www',
  android: { backgroundColor: '#0a0a0a' },
  server: { androidScheme: 'https' },
  plugins: {
    SplashScreen: { launchAutoHide: false, backgroundColor: '#171717', showSpinner: false },
    Keyboard: { resize: 'body' },
    StatusBar: { style: 'DARK', backgroundColor: '#171717', overlaysWebView: false },
    PushNotifications: { presentationOptions: [] },
    FirebaseAuthentication: { skipNativeAuth: true, providers: ['google.com'] },
  },
};

export default config;
