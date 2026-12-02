export type ShubbakiAppEnv = "production" | "development" | "staging";

export interface FirebaseRuntimeConfig {
  projectId: string;
  appId: string;
  apiKey: string;
  authDomain: string;
  firestoreDatabaseId: string;
  storageBucket: string;
  messagingSenderId: string;
  measurementId: string;
  oAuthClientId: string;
  recaptchaSiteKey: string;
}

export interface EmulatorRuntimeConfig {
  host: string;
  firestorePort: number;
  authPort: number;
  authUrl: string;
}

export interface ProductionFingerprintSet {
  projectIdSha256: string;
  authDomainSha256: string;
  storageBucketSha256: string;
  apiKeySha256: string;
  appIdSha256: string;
  messagingSenderIdSha256: string;
  customDatabaseIdSha256: string;
  oAuthClientIdSha256: string;
}

export interface ResolvedFirebaseEnvironment {
  env: ShubbakiAppEnv;
  source: "production_config_file" | "staging_env_vars" | "local_emulator";
  config: Readonly<FirebaseRuntimeConfig>;
  emulator: Readonly<EmulatorRuntimeConfig> | null;
  isProdOverrideInDev: boolean;
}

export type FirebaseEnvErrorCode =
  | "MISSING_REQUIRED_FIELD"
  | "PLACEHOLDER_VALUE"
  | "INVALID_FIELD_FORMAT"
  | "STAGING_MODE_MISMATCH"
  | "STAGING_POINTS_TO_PRODUCTION"
  | "STAGING_VARS_IN_NON_STAGING_MODE"
  | "STAGING_LEAKAGE_DETECTED"
  | "DEV_EMULATOR_NOT_CONFIGURED"
  | "DEV_EMULATOR_NOT_READY"
  | "DEV_PROD_ACCESS_DENIED"
  | "INVALID_APP_MODE"
  | "UNSAFE_OUTPUT_DIR"
  | "FIREBASE_APP_PROJECT_MISMATCH";

export class FirebaseEnvironmentConfigError extends Error {
  readonly code: FirebaseEnvErrorCode;

  constructor(code: FirebaseEnvErrorCode, message: string) {
    super(message);
    this.name = "FirebaseEnvironmentConfigError";
    this.code = code;
  }
}

const REQUIRED_CONFIG_FIELDS: Array<keyof FirebaseRuntimeConfig> = [
  "projectId",
  "appId",
  "apiKey",
  "authDomain",
  "firestoreDatabaseId",
  "storageBucket",
  "messagingSenderId",
];

const PLACEHOLDER_PATTERNS: RegExp[] = [
  /^<.+>$/,
  /^your_/i,
  /^replace_/i,
  /^changeme/i,
  /^todo\b/i,
  /^example/i,
  /^placeholder/i,
];

const ALLOWED_EMULATOR_HOSTS = new Set(["127.0.0.1", "localhost"]);

export const ALLOWED_APP_MODES = ["development", "staging", "production"] as const;
const ALLOWED_APP_MODE_SET = new Set<string>(ALLOWED_APP_MODES);

/**
 * NEW-01: قائمة أوضاع تشغيل/بناء مسموحة صراحةً (Fail-Closed).
 * يرفض أي وضع غير معروف مثل dev / stag / local / qa / preview ولا يسمح بتحوله صمتاً إلى production.
 */
export function assertAllowedAppMode(mode: string): ShubbakiAppEnv {
  const normalized = typeof mode === "string" ? mode.trim().toLowerCase() : "";
  if (!ALLOWED_APP_MODE_SET.has(normalized)) {
    throw new FirebaseEnvironmentConfigError(
      "INVALID_APP_MODE",
      `تم رفض وضع التشغيل غير المعتمد (Fail-Closed): mode="${mode || "فارغ"}". الأوضاع المسموحة فقط هي: development، staging، production.`
    );
  }
  return normalized as ShubbakiAppEnv;
}

function normalizeField(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function isPlaceholderValue(val: string): boolean {
  return PLACEHOLDER_PATTERNS.some((re) => re.test(val));
}

function normalizeForCompare(val: string): string {
  return val.trim().toLowerCase();
}

/**
 * Pure TypeScript FIPS 180-4 SHA-256 (synchronous, zero Node-only deps).
 * Used strictly as a supplementary defense-in-depth runtime check in addition to
 * primary build-time exact checks and runtime structural/env fail-closed validation.
 */
const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

export function sha256HexSync(input: string): string {
  const bytes = new TextEncoder().encode(input);
  const bitLen = bytes.length * 8;
  const paddedLen = Math.ceil((bytes.length + 9) / 64) * 64;
  const buf = new Uint8Array(paddedLen);
  buf.set(bytes);
  buf[bytes.length] = 0x80;

  const view = new DataView(buf.buffer);
  view.setUint32(paddedLen - 8, Math.floor(bitLen / 0x100000000), false);
  view.setUint32(paddedLen - 4, bitLen >>> 0, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;

  const w = new Uint32Array(64);

  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i++) {
      w[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 64; i++) {
      const s0 =
        ((w[i - 15] >>> 7) | (w[i - 15] << 25)) ^
        ((w[i - 15] >>> 18) | (w[i - 15] << 14)) ^
        (w[i - 15] >>> 3);
      const s1 =
        ((w[i - 2] >>> 17) | (w[i - 2] << 15)) ^
        ((w[i - 2] >>> 19) | (w[i - 2] << 13)) ^
        (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }

    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;

    for (let i = 0; i < 64; i++) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  return [h0, h1, h2, h3, h4, h5, h6, h7]
    .map((n) => n.toString(16).padStart(8, "0"))
    .join("");
}

export function buildProductionFingerprints(
  prodConfig: FirebaseRuntimeConfig
): ProductionFingerprintSet {
  const customDb =
    prodConfig.firestoreDatabaseId && prodConfig.firestoreDatabaseId !== "(default)"
      ? sha256HexSync(normalizeForCompare(prodConfig.firestoreDatabaseId))
      : "";
  return {
    projectIdSha256: sha256HexSync(normalizeForCompare(prodConfig.projectId)),
    authDomainSha256: sha256HexSync(normalizeForCompare(prodConfig.authDomain)),
    storageBucketSha256: sha256HexSync(normalizeForCompare(prodConfig.storageBucket)),
    apiKeySha256: sha256HexSync(prodConfig.apiKey.trim()),
    appIdSha256: sha256HexSync(normalizeForCompare(prodConfig.appId)),
    messagingSenderIdSha256: sha256HexSync(normalizeForCompare(prodConfig.messagingSenderId)),
    customDatabaseIdSha256: customDb,
    oAuthClientIdSha256: prodConfig.oAuthClientId
      ? sha256HexSync(normalizeForCompare(prodConfig.oAuthClientId))
      : "",
  };
}

/**
 * حارس F-03: منع وجود أي متغير غير فارغ يبدأ بـ VITE_FIREBASE_ أو قيمة VITE_APP_ENV مخالفة
 * أثناء التشغيل أو البناء خارج وضع Staging — لا يُسمح بالتجاهل الصامت والرجوع للإنتاج.
 */
export function assertNoStagingVarsOutsideStagingMode(
  envMap: Record<string, unknown> | null | undefined,
  mode: string
): void {
  const trimmedMode = typeof mode === "string" ? mode.trim() : "";
  const normalizedMode = trimmedMode ? assertAllowedAppMode(trimmedMode) : "";
  if (normalizedMode === "staging") {
    return;
  }

  const src = envMap || {};
  const declaredAppEnv = normalizeField(src.VITE_APP_ENV).toLowerCase();
  if (declaredAppEnv === "staging") {
    throw new FirebaseEnvironmentConfigError(
      "STAGING_MODE_MISMATCH",
      `تم رفض العملية (Fail-Closed): تم تمرير VITE_APP_ENV="staging" مع وضع غير staging (mode="${mode || "غير محدد"}"). استخدم --mode staging.`
    );
  }

  if (declaredAppEnv) {
    const expectedEnv: ShubbakiAppEnv =
      normalizedMode === "development" ? "development" : "production";

    if (declaredAppEnv !== expectedEnv) {
      throw new FirebaseEnvironmentConfigError(
        "STAGING_MODE_MISMATCH",
        `تم رفض العملية (Fail-Closed): قيمة VITE_APP_ENV="${declaredAppEnv}" لا تتطابق مع وضع التشغيل الحالي (mode="${mode || "غير محدد"}").`
      );
    }
  }

  const offendingKeys: string[] = [];
  for (const [key, rawVal] of Object.entries(src)) {
    if (key.startsWith("VITE_FIREBASE_") && normalizeField(rawVal).length > 0) {
      offendingKeys.push(key);
    }
  }

  if (offendingKeys.length > 0) {
    throw new FirebaseEnvironmentConfigError(
      "STAGING_VARS_IN_NON_STAGING_MODE",
      `تم رفض العملية (Fail-Closed): رُصدت متغيرات Firebase خاصة بـ Staging (${offendingKeys.sort().join(", ")}) خارج وضع staging (mode="${mode || "غير محدد"}"). ممنوع تجاهلها والرجوع إلى إعدادات الإنتاج صمتاً.`
    );
  }
}

function parseStrictPort(raw: unknown, fieldName: string): number {
  const str = normalizeField(raw);
  if (!str) {
    throw new FirebaseEnvironmentConfigError(
      "DEV_EMULATOR_NOT_CONFIGURED",
      `إعداد المحاكي المحلي (${fieldName}) مفقود. يجب ضبط VITE_EMULATOR_HOST وVITE_FIRESTORE_EMULATOR_PORT وVITE_AUTH_EMULATOR_PORT وتشغيل Firebase Emulator، أو استخدام npm run dev:staging، أو التصريح صراحةً بـ VITE_ALLOW_PROD_IN_DEV=true.`
    );
  }
  if (!/^\d{2,5}$/.test(str)) {
    throw new FirebaseEnvironmentConfigError(
      "DEV_EMULATOR_NOT_CONFIGURED",
      `قيمة منفذ المحاكي المحلي (${fieldName}="${str}") غير صالحة.`
    );
  }
  const port = Number(str);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new FirebaseEnvironmentConfigError(
      "DEV_EMULATOR_NOT_CONFIGURED",
      `منفذ المحاكي المحلي (${fieldName}=${port}) خارج النطاق الصالح (1..65535).`
    );
  }
  return port;
}

/**
 * استخراج والتحقق الصارم (Fail-Closed) من إعدادات Firebase Emulator للتطوير المحلي (F-01).
 * يمنع أي عناوين غير محلية (loopback فقط) ويرفض الإعدادات الناقصة دون الرجوع للإنتاج.
 */
export function extractDevEmulatorConfig(
  envMap: Record<string, unknown> | null | undefined
): Readonly<EmulatorRuntimeConfig> {
  const src = envMap || {};
  const host = normalizeField(src.VITE_EMULATOR_HOST).toLowerCase();
  if (!host) {
    throw new FirebaseEnvironmentConfigError(
      "DEV_EMULATOR_NOT_CONFIGURED",
      "إعداد المحاكي المحلي (VITE_EMULATOR_HOST) مفقود. تم منع اتصال npm run dev بالإنتاج تلقائياً (Fail-Closed). اضبط متغيرات المحاكي المحلي وشغّل Firebase Emulator، أو استخدم npm run dev:staging، أو فعّل VITE_ALLOW_PROD_IN_DEV=true صراحةً."
    );
  }
  if (!ALLOWED_EMULATOR_HOSTS.has(host)) {
    throw new FirebaseEnvironmentConfigError(
      "DEV_EMULATOR_NOT_CONFIGURED",
      `مضيف المحاكي المحلي غير مسموح (${host}). يُسمح فقط بـ 127.0.0.1 أو localhost لضمان العزل المحلي.`
    );
  }

  const firestorePort = parseStrictPort(
    src.VITE_FIRESTORE_EMULATOR_PORT,
    "VITE_FIRESTORE_EMULATOR_PORT"
  );
  const authPort = parseStrictPort(src.VITE_AUTH_EMULATOR_PORT, "VITE_AUTH_EMULATOR_PORT");

  if (firestorePort === authPort) {
    throw new FirebaseEnvironmentConfigError(
      "DEV_EMULATOR_NOT_CONFIGURED",
      `لا يمكن تطابق منفذ Firestore Emulator (${firestorePort}) مع منفذ Auth Emulator (${authPort}).`
    );
  }

  return Object.freeze({
    host,
    firestorePort,
    authPort,
    authUrl: `http://${host}:${authPort}`,
  });
}

/**
 * إعدادات مشروع محلي اصطناعي ببادئة demo- المعتمدة من Firebase Emulator Suite.
 * تضمن عدم إرسال أي حركة مرور إلى خوادم Google Cloud أو الإنتاج.
 */
export function buildLocalEmulatorFirebaseConfig(): Readonly<FirebaseRuntimeConfig> {
  return Object.freeze({
    projectId: "demo-shubbaki-local",
    appId: "1:000000000000:web:0000000000000000000000",
    apiKey: "demo-shubbaki-emulator-local-key",
    authDomain: "localhost",
    firestoreDatabaseId: "(default)",
    storageBucket: "demo-shubbaki-local.appspot.com",
    messagingSenderId: "000000000000",
    measurementId: "",
    oAuthClientId: "",
    recaptchaSiteKey: "",
  });
}

/**
 * التحقق الصارم (Fail-Closed) من اكتمال وصحة بنية إعدادات Firebase للبيئة المحددة.
 */
export function validateFirebaseConfig(
  raw: Partial<Record<keyof FirebaseRuntimeConfig, unknown>> | null | undefined,
  env: ShubbakiAppEnv
): Readonly<FirebaseRuntimeConfig> {
  if (!raw || typeof raw !== "object") {
    throw new FirebaseEnvironmentConfigError(
      "MISSING_REQUIRED_FIELD",
      `إعدادات Firebase مفقودة لبيئة ${env}.`
    );
  }

  const normalized: FirebaseRuntimeConfig = {
    projectId: normalizeField(raw.projectId),
    appId: normalizeField(raw.appId),
    apiKey: normalizeField(raw.apiKey),
    authDomain: normalizeField(raw.authDomain),
    firestoreDatabaseId: normalizeField(raw.firestoreDatabaseId),
    storageBucket: normalizeField(raw.storageBucket),
    messagingSenderId: normalizeField(raw.messagingSenderId),
    measurementId: normalizeField(raw.measurementId),
    oAuthClientId: normalizeField(raw.oAuthClientId),
    recaptchaSiteKey: normalizeField(raw.recaptchaSiteKey),
  };

  for (const field of REQUIRED_CONFIG_FIELDS) {
    const val = normalized[field];
    if (!val) {
      throw new FirebaseEnvironmentConfigError(
        "MISSING_REQUIRED_FIELD",
        `الحقل الإلزامي (${field}) مفقود في إعدادات Firebase لبيئة ${env}.`
      );
    }
    if (isPlaceholderValue(val)) {
      throw new FirebaseEnvironmentConfigError(
        "PLACEHOLDER_VALUE",
        `الحقل (${field}) في بيئة ${env} لا يزال يحتوي قيمة نائبة غير حقيقية (placeholder).`
      );
    }
  }

  if (!/^[a-z][a-z0-9-]{4,29}$/.test(normalized.projectId)) {
    throw new FirebaseEnvironmentConfigError(
      "INVALID_FIELD_FORMAT",
      `صيغة projectId غير صالحة لبيئة ${env}.`
    );
  }

  if (!/^\d+:\d+:web:[a-fA-F0-9]+$/.test(normalized.appId)) {
    throw new FirebaseEnvironmentConfigError(
      "INVALID_FIELD_FORMAT",
      `صيغة appId غير صالحة لبيئة ${env}.`
    );
  }

  if (normalized.apiKey.length < 10 || /\s/.test(normalized.apiKey)) {
    throw new FirebaseEnvironmentConfigError(
      "INVALID_FIELD_FORMAT",
      `صيغة apiKey غير صالحة لبيئة ${env}.`
    );
  }

  if (
    normalized.authDomain !== "localhost" &&
    (!normalized.authDomain.includes(".") ||
      /\s/.test(normalized.authDomain) ||
      normalized.authDomain.includes("://"))
  ) {
    throw new FirebaseEnvironmentConfigError(
      "INVALID_FIELD_FORMAT",
      `صيغة authDomain غير صالحة لبيئة ${env}.`
    );
  }

  if (
    normalized.firestoreDatabaseId !== "(default)" &&
    !/^[a-z0-9][a-z0-9-]{2,62}$/.test(normalized.firestoreDatabaseId)
  ) {
    throw new FirebaseEnvironmentConfigError(
      "INVALID_FIELD_FORMAT",
      `صيغة firestoreDatabaseId غير صالحة لبيئة ${env}.`
    );
  }

  if (
    !normalized.storageBucket.includes(".") ||
    /\s/.test(normalized.storageBucket) ||
    normalized.storageBucket.includes("://")
  ) {
    throw new FirebaseEnvironmentConfigError(
      "INVALID_FIELD_FORMAT",
      `صيغة storageBucket غير صالحة لبيئة ${env}.`
    );
  }

  if (!/^\d{6,20}$/.test(normalized.messagingSenderId)) {
    throw new FirebaseEnvironmentConfigError(
      "INVALID_FIELD_FORMAT",
      `صيغة messagingSenderId غير صالحة لبيئة ${env}.`
    );
  }

  if (normalized.recaptchaSiteKey && isPlaceholderValue(normalized.recaptchaSiteKey)) {
    throw new FirebaseEnvironmentConfigError(
      "PLACEHOLDER_VALUE",
      `حقل recaptchaSiteKey في بيئة ${env} يحتوي قيمة نائبة غير صالحة.`
    );
  }

  if (normalized.oAuthClientId && isPlaceholderValue(normalized.oAuthClientId)) {
    throw new FirebaseEnvironmentConfigError(
      "PLACEHOLDER_VALUE",
      `حقل oAuthClientId في بيئة ${env} يحتوي قيمة نائبة غير صالحة.`
    );
  }

  // NEW-03: فحص placeholder لحقل measurementId الاختياري عند وجود قيمة غير فارغة
  if (normalized.measurementId && isPlaceholderValue(normalized.measurementId)) {
    throw new FirebaseEnvironmentConfigError(
      "PLACEHOLDER_VALUE",
      `حقل measurementId في بيئة ${env} يحتوي قيمة نائبة غير صالحة.`
    );
  }

  // تحقق إضافي لتناسق نطاقات Firebase الافتراضية في بيئة Staging لمنع خلط مشروعين
  if (env === "staging") {
    const authDomLower = normalized.authDomain.toLowerCase();
    if (
      authDomLower === "localhost" ||
      (authDomLower.endsWith(".firebaseapp.com") &&
        authDomLower !== `${normalized.projectId}.firebaseapp.com`)
    ) {
      throw new FirebaseEnvironmentConfigError(
        "INVALID_FIELD_FORMAT",
        `عدم تطابق في بيئة staging: authDomain لا ينتمي إلى projectId المحدد.`
      );
    }
    const bucketLower = normalized.storageBucket.toLowerCase();
    if (
      (bucketLower.endsWith(".firebasestorage.app") &&
        bucketLower !== `${normalized.projectId}.firebasestorage.app`) ||
      (bucketLower.endsWith(".appspot.com") &&
        bucketLower !== `${normalized.projectId}.appspot.com`)
    ) {
      throw new FirebaseEnvironmentConfigError(
        "INVALID_FIELD_FORMAT",
        `عدم تطابق في بيئة staging: storageBucket لا ينتمي إلى projectId المحدد.`
      );
    }
  }

  return Object.freeze(normalized);
}

/**
 * استخراج والتحقق الصارم من متغيرات بيئة Staging (VITE_APP_ENV + VITE_FIREBASE_*).
 * لا يوجد أي fallback صامت إلى إعدادات الإنتاج.
 */
export function extractStagingConfigFromEnv(
  envMap: Record<string, unknown> | null | undefined
): Readonly<FirebaseRuntimeConfig> {
  const src = envMap || {};
  const declaredAppEnv = normalizeField(src.VITE_APP_ENV).toLowerCase();
  if (declaredAppEnv !== "staging") {
    throw new FirebaseEnvironmentConfigError(
      "STAGING_MODE_MISMATCH",
      `يجب ضبط VITE_APP_ENV="staging" صراحةً لبناء أو تشغيل بيئة Staging (القيمة الحالية: "${declaredAppEnv || "فارغة"}").`
    );
  }

  return validateFirebaseConfig(
    {
      projectId: src.VITE_FIREBASE_PROJECT_ID,
      appId: src.VITE_FIREBASE_APP_ID,
      apiKey: src.VITE_FIREBASE_API_KEY,
      authDomain: src.VITE_FIREBASE_AUTH_DOMAIN,
      firestoreDatabaseId: src.VITE_FIREBASE_DATABASE_ID,
      storageBucket: src.VITE_FIREBASE_STORAGE_BUCKET,
      messagingSenderId: src.VITE_FIREBASE_MESSAGING_SENDER_ID,
      measurementId: src.VITE_FIREBASE_MEASUREMENT_ID ?? "",
      oAuthClientId: src.VITE_FIREBASE_OAUTH_CLIENT_ID ?? "",
      recaptchaSiteKey: src.VITE_RECAPTCHA_V3_SITE_KEY ?? "",
    },
    "staging"
  );
}

/**
 * الحارس الأساسي في وقت البناء (Build-Time Primary Guard):
 * يقارن إعدادات Staging مباشرة وبشكل صريح مع إعدادات الإنتاج الفعلية ويرفض أي تطابق.
 */
export function assertStagingIsolatedFromProduction(
  stagingConfig: FirebaseRuntimeConfig,
  prodConfig: FirebaseRuntimeConfig
): void {
  const checkedStaging = validateFirebaseConfig(stagingConfig, "staging");
  const checkedProd = validateFirebaseConfig(prodConfig, "production");

  const directChecks: Array<{
    field: keyof FirebaseRuntimeConfig;
    s: string;
    p: string;
    caseInsensitive: boolean;
  }> = [
    { field: "projectId", s: checkedStaging.projectId, p: checkedProd.projectId, caseInsensitive: true },
    { field: "authDomain", s: checkedStaging.authDomain, p: checkedProd.authDomain, caseInsensitive: true },
    { field: "storageBucket", s: checkedStaging.storageBucket, p: checkedProd.storageBucket, caseInsensitive: true },
    { field: "apiKey", s: checkedStaging.apiKey, p: checkedProd.apiKey, caseInsensitive: false },
    { field: "appId", s: checkedStaging.appId, p: checkedProd.appId, caseInsensitive: true },
    {
      field: "messagingSenderId",
      s: checkedStaging.messagingSenderId,
      p: checkedProd.messagingSenderId,
      caseInsensitive: true,
    },
  ];

  for (const item of directChecks) {
    const a = item.caseInsensitive ? normalizeForCompare(item.s) : item.s.trim();
    const b = item.caseInsensitive ? normalizeForCompare(item.p) : item.p.trim();
    if (a === b) {
      throw new FirebaseEnvironmentConfigError(
        "STAGING_POINTS_TO_PRODUCTION",
        `تم رفض بيئة Staging (Fail-Closed): الحقل (${item.field}) يطابق إعدادات مشروع الإنتاج.`
      );
    }
  }

  if (
    checkedProd.firestoreDatabaseId !== "(default)" &&
    normalizeForCompare(checkedStaging.firestoreDatabaseId) ===
      normalizeForCompare(checkedProd.firestoreDatabaseId)
  ) {
    throw new FirebaseEnvironmentConfigError(
      "STAGING_POINTS_TO_PRODUCTION",
      `تم رفض بيئة Staging (Fail-Closed): الحقل (firestoreDatabaseId) يطابق معرّف قاعدة بيانات الإنتاج.`
    );
  }

  if (
    checkedStaging.oAuthClientId &&
    checkedProd.oAuthClientId &&
    normalizeForCompare(checkedStaging.oAuthClientId) ===
      normalizeForCompare(checkedProd.oAuthClientId)
  ) {
    throw new FirebaseEnvironmentConfigError(
      "STAGING_POINTS_TO_PRODUCTION",
      `تم رفض بيئة Staging (Fail-Closed): الحقل (oAuthClientId) يطابق إعدادات الإنتاج.`
    );
  }
}

/**
 * الحارس التشغيلي لبيئة Staging (Runtime Guard):
 * 1) يتحقق أولاً من وضع التشغيل وصلاحية الإعدادات وتناسقها دون أي fallback.
 * 2) ينفّذ ثانياً فحصاً إضافياً (Defense-in-Depth) عبر بصمات SHA-256 المحقونة وقت البناء
 *    دون تضمين أي معرّف إنتاج نصي داخل حزمة Staging.
 */
export function assertStagingRuntimeSafety(params: {
  runtimeMode: string;
  declaredAppEnv: string;
  config: FirebaseRuntimeConfig;
  prodFingerprints?: ProductionFingerprintSet | null;
}): Readonly<FirebaseRuntimeConfig> {
  if (params.runtimeMode.trim().toLowerCase() !== "staging") {
    throw new FirebaseEnvironmentConfigError(
      "STAGING_MODE_MISMATCH",
      `تم تحميل وحدة إعدادات Staging خارج وضع staging (MODE="${params.runtimeMode || "غير محدد"}").`
    );
  }

  if (params.declaredAppEnv.trim().toLowerCase() !== "staging") {
    throw new FirebaseEnvironmentConfigError(
      "STAGING_MODE_MISMATCH",
      `يجب أن تكون قيمة VITE_APP_ENV مساوية لـ "staging" أثناء التشغيل.`
    );
  }

  const validated = validateFirebaseConfig(params.config, "staging");

  // فحص إضافي (Supplementary Defense-in-Depth): التحقق من عدم تطابق بصمات الإنتاج
  const fp = params.prodFingerprints;
  if (fp) {
    const supplementaryChecks: Array<{ field: string; candidateHash: string; blockedHash: string }> = [
      {
        field: "projectId",
        candidateHash: sha256HexSync(normalizeForCompare(validated.projectId)),
        blockedHash: fp.projectIdSha256,
      },
      {
        field: "authDomain",
        candidateHash: sha256HexSync(normalizeForCompare(validated.authDomain)),
        blockedHash: fp.authDomainSha256,
      },
      {
        field: "storageBucket",
        candidateHash: sha256HexSync(normalizeForCompare(validated.storageBucket)),
        blockedHash: fp.storageBucketSha256,
      },
      {
        field: "apiKey",
        candidateHash: sha256HexSync(validated.apiKey.trim()),
        blockedHash: fp.apiKeySha256,
      },
      {
        field: "appId",
        candidateHash: sha256HexSync(normalizeForCompare(validated.appId)),
        blockedHash: fp.appIdSha256,
      },
      {
        field: "messagingSenderId",
        candidateHash: sha256HexSync(normalizeForCompare(validated.messagingSenderId)),
        blockedHash: fp.messagingSenderIdSha256,
      },
    ];

    if (fp.customDatabaseIdSha256 && validated.firestoreDatabaseId !== "(default)") {
      supplementaryChecks.push({
        field: "firestoreDatabaseId",
        candidateHash: sha256HexSync(normalizeForCompare(validated.firestoreDatabaseId)),
        blockedHash: fp.customDatabaseIdSha256,
      });
    }

    if (fp.oAuthClientIdSha256 && validated.oAuthClientId) {
      supplementaryChecks.push({
        field: "oAuthClientId",
        candidateHash: sha256HexSync(normalizeForCompare(validated.oAuthClientId)),
        blockedHash: fp.oAuthClientIdSha256,
      });
    }

    for (const chk of supplementaryChecks) {
      if (chk.blockedHash && chk.candidateHash === chk.blockedHash) {
        throw new FirebaseEnvironmentConfigError(
          "STAGING_POINTS_TO_PRODUCTION",
          `فشل فحص العزل التشغيلي في Staging: الحقل (${chk.field}) يطابق بصمة بيئة الإنتاج.`
        );
      }
    }
  }

  return validated;
}
