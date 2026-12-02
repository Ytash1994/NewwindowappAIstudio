/// <reference types="vite/client" />
/// <reference types="vite-plugin-pwa/client" />

import type { ProductionFingerprintSet } from "./config/firebaseEnv";

declare global {
  interface ImportMetaEnv {
    readonly VITE_APP_ENV?: string;
    readonly VITE_FIREBASE_PROJECT_ID?: string;
    readonly VITE_FIREBASE_APP_ID?: string;
    readonly VITE_FIREBASE_API_KEY?: string;
    readonly VITE_FIREBASE_AUTH_DOMAIN?: string;
    readonly VITE_FIREBASE_DATABASE_ID?: string;
    readonly VITE_FIREBASE_STORAGE_BUCKET?: string;
    readonly VITE_FIREBASE_MESSAGING_SENDER_ID?: string;
    readonly VITE_FIREBASE_MEASUREMENT_ID?: string;
    readonly VITE_FIREBASE_OAUTH_CLIENT_ID?: string;
    readonly VITE_RECAPTCHA_V3_SITE_KEY?: string;
    readonly VITE_APPCHECK_DEBUG_TOKEN?: string;
    readonly VITE_EMULATOR_HOST?: string;
    readonly VITE_FIRESTORE_EMULATOR_PORT?: string;
    readonly VITE_AUTH_EMULATOR_PORT?: string;
    readonly VITE_ALLOW_PROD_IN_DEV?: string;
  }

  interface ImportMeta {
    readonly env: ImportMetaEnv;
  }

  const __SHUBBAKI_PROD_FINGERPRINTS__: ProductionFingerprintSet | null;
}

export {};
