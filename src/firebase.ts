import { deleteApp, getApp, getApps, initializeApp, type FirebaseApp } from "firebase/app";
import { ReCaptchaV3Provider, initializeAppCheck } from "firebase/app-check";
import {
  connectAuthEmulator,
  getAuth,
  GoogleAuthProvider,
  onAuthStateChanged,
  type Auth,
} from "firebase/auth";
import {
  connectFirestoreEmulator,
  doc,
  getDocFromServer,
  getFirestore,
} from "firebase/firestore";
import {
  FirebaseEnvironmentConfigError,
  type FirebaseRuntimeConfig,
} from "./config/firebaseEnv";
import {
  appEnvironment,
  emulatorConfig,
  firebaseConfig,
  firebaseEnvironment,
  getFirebaseAuthConsoleUrl,
  isProdOverrideInDev,
  isStagingEnvironment,
} from "./firebaseConfig";

export {
  appEnvironment,
  emulatorConfig,
  firebaseConfig,
  firebaseEnvironment,
  getFirebaseAuthConsoleUrl,
  isProdOverrideInDev,
  isStagingEnvironment,
};

/**
 * F-06: تهيئة أو إعادة استخدام تطبيق Firebase الأساسي مع التحقق الصارم من تطابق projectId.
 * يرفض فوراً أي محاولة لإعادة استخدام تطبيق مهيّأ مسبقاً بمعرّف مشروع مختلف.
 */
export function resolveOrInitializePrimaryApp(
  config: Readonly<FirebaseRuntimeConfig> = firebaseConfig
): FirebaseApp {
  if (getApps().length > 0) {
    const existingApp = getApp();
    const existingProjectId = (existingApp.options.projectId || "").trim().toLowerCase();
    const expectedProjectId = config.projectId.trim().toLowerCase();
    if (!existingProjectId || existingProjectId !== expectedProjectId) {
      throw new FirebaseEnvironmentConfigError(
        "FIREBASE_APP_PROJECT_MISMATCH",
        `تم رفض إعادة استخدام Firebase App: معرّف المشروع المهيّأ مسبقاً (${existingApp.options.projectId || "فارغ"}) لا يطابق البيئة النشطة (${config.projectId}).`
      );
    }
    return existingApp;
  }
  return initializeApp(config);
}

export const app: FirebaseApp = resolveOrInitializePrimaryApp(firebaseConfig);
export const db = getFirestore(app, firebaseConfig.firestoreDatabaseId);
export const auth = getAuth(app);

// F-01: عند تشغيل التطوير المحلي على المحاكي، تُربط Firestore وAuth تلقائياً بالمحاكي المحلي حصراً
if (emulatorConfig) {
  connectFirestoreEmulator(db, emulatorConfig.host, emulatorConfig.firestorePort);
  connectAuthEmulator(auth, emulatorConfig.authUrl, { disableWarnings: false });
}

export const googleProvider = new GoogleAuthProvider();
googleProvider.setCustomParameters({ prompt: "select_account" });

/**
 * إنشاء جلسة مصادقة ثانوية معزولة (تُستخدم لإنشاء حساب ورشة من لوحة المدير دون تغيير جلسة المدير)
 * باستخدام نفس التهيئة المركزية والبيئة النشطة (بما في ذلك ربط Auth Emulator عند التطوير المحلي).
 */
export function createSecondaryAuthSession(name: string): {
  secondaryApp: FirebaseApp;
  secondaryAuth: Auth;
  cleanup: () => Promise<void>;
} {
  const secondaryApp = initializeApp(firebaseConfig, name);
  const secondaryAuth = getAuth(secondaryApp);
  if (emulatorConfig) {
    connectAuthEmulator(secondaryAuth, emulatorConfig.authUrl, { disableWarnings: false });
  }
  return {
    secondaryApp,
    secondaryAuth,
    cleanup: async () => {
      await deleteApp(secondaryApp);
    },
  };
}

// تهيئة Firebase App Check بشكل آمن ومجاني ضمن خطة Spark:
// - F-06: يقرأ مفتاح reCAPTCHA v3 العام حصراً من firebaseConfig.recaptchaSiteKey بعد التحقق المركزي
// - يُعطّل تلقائياً في وضع المحاكي المحلي لمنع أي اتصال بخدمات الإنتاج
// - لا يفعّل Enforcement تلقائياً؛ التفعيل الإلزامي يتم فقط من Firebase Console بعد التحقق الكامل في Staging المستقل
export type AppCheckMode = "active" | "debug" | "disabled";

let appCheckInitialized = false;
let resolvedAppCheckMode: AppCheckMode = "disabled";

if (typeof window !== "undefined" && !emulatorConfig) {
  const isDev = Boolean(import.meta.env?.DEV);
  const siteKey = (firebaseConfig.recaptchaSiteKey || "").trim();

  const rawDebugToken = isDev
    ? ((import.meta.env?.VITE_APPCHECK_DEBUG_TOKEN as string | undefined) || "").trim()
    : "";

  if (isDev && rawDebugToken) {
    (self as unknown as Record<string, unknown>).FIREBASE_APPCHECK_DEBUG_TOKEN =
      rawDebugToken === "true" ? true : rawDebugToken;
  }

  if (siteKey) {
    try {
      initializeAppCheck(app, {
        provider: new ReCaptchaV3Provider(siteKey),
        isTokenAutoRefreshEnabled: true,
      });
      appCheckInitialized = true;
      resolvedAppCheckMode = isDev && rawDebugToken ? "debug" : "active";
    } catch (err) {
      console.warn("تعذر تهيئة App Check:", err);
    }
  } else if (!isDev) {
    console.warn(
      "App Check غير مفعّل بعد: أضف VITE_RECAPTCHA_V3_SITE_KEY (المفتاح العام فقط) قبل البناء وفعّل App Check من Firebase Console."
    );
  }
}

export const isAppCheckConfigured = appCheckInitialized;
export const appCheckMode: AppCheckMode = resolvedAppCheckMode;

export enum OperationType {
  CREATE = "create",
  UPDATE = "update",
  DELETE = "delete",
  LIST = "list",
  GET = "get",
  WRITE = "write",
}

export interface FirestoreErrorInfo {
  error: string;
  operationType: OperationType;
  path: string | null;
  authInfo: {
    userId?: string | null;
    email?: string | null;
    emailVerified?: boolean | null;
    isAnonymous?: boolean | null;
    tenantId?: string | null;
    providerInfo?: {
      providerId?: string | null;
      email?: string | null;
    }[];
  };
}

export function handleFirestoreError(
  error: unknown,
  operationType: OperationType,
  path: string | null
): never {
  const errInfo: FirestoreErrorInfo = {
    error: error instanceof Error ? error.message : String(error),
    authInfo: {
      userId: auth.currentUser?.uid,
      email: auth.currentUser?.email,
      emailVerified: auth.currentUser?.emailVerified,
      isAnonymous: auth.currentUser?.isAnonymous,
      tenantId: auth.currentUser?.tenantId,
      providerInfo:
        auth.currentUser?.providerData?.map((provider) => ({
          providerId: provider.providerId,
          email: provider.email,
        })) || [],
    },
    operationType,
    path,
  };
  console.error("Firestore Error: ", JSON.stringify(errInfo));
  throw new Error(JSON.stringify(errInfo));
}

// فحص الاتصال لمرة واحدة فقط بعد تسجيل الدخول لتجنب القراءات المرفوضة للزوار غير المسجلين (توفير حصة Spark)
let connectionTested = false;
if (typeof window !== "undefined") {
  const unsubProbe = onAuthStateChanged(auth, (u) => {
    if (!u || connectionTested) return;
    connectionTested = true;
    unsubProbe();
    void getDocFromServer(doc(db, "test", "connection")).catch((error) => {
      if (error instanceof Error && error.message.includes("the client is offline")) {
        console.error("يرجى التحقق من اتصال Firebase.");
      }
    });
  });
}
