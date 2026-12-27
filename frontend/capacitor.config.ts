import type { CapacitorConfig } from '@capacitor/cli';

const config: CapacitorConfig = {
  appId: 'com.touchlessmed.app',
  appName: 'TouchlessMed',
  webDir: 'dist',
  android: {
    allowMixedContent: false,
  },
};

export default config;
