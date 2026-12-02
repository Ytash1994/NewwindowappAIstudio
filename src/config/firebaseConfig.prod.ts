import rawProdConfig from "../../firebase-applet-config.json";
import {
  FirebaseEnvironmentConfigError,
  type ResolvedFirebaseEnvironment,
  type ShubbakiAppEnv,
  assertAllowedAppMode,
  assertNoStagingVarsOutsideStagingMode,
  validateFirebaseConfig,
} from "./firebaseEnv";

export function resolveProdEnvironment(
  envOverride?: Record<string, unknown>
): ResolvedFirebaseEnvironment {
  const metaEnv =
    envOverride ?? ((import.meta as unknown as { env?: Record<string, unknown> }).env || {});
  const hasExplicitModeContext = envOverride !== undefined || typeof metaEnv.MODE === "string";
  const rawMode = typeof metaEnv.MODE === "string" ? metaEnv.MODE.trim().toLowerCase() : "";

  // NEW-01: التحقق الصارم من قائمة الأوضاع المسموحة فقط (development / staging / production)
  // ومنع تحول أي وضع غير معروف مثل dev / stag / local / qa / preview صمتاً إلى production.
  const verifiedMode: ShubbakiAppEnv = hasExplicitModeContext
    ? assertAllowedAppMode(rawMode)
    : "production";

  // حارس Fail-Closed: ممنوع منعاً باتاً تحميل إعدادات الإنتاج في وضع Staging أو بوجود متغيرات Staging
  if (verifiedMode === "staging") {
    throw new FirebaseEnvironmentConfigError(
      "STAGING_POINTS_TO_PRODUCTION",
      "تم منع تحميل إعدادات الإنتاج داخل وضع Staging."
    );
  }

  assertNoStagingVarsOutsideStagingMode(metaEnv, hasExplicitModeContext ? verifiedMode : "");

  // حارس F-01: منع استخدام إعدادات الإنتاج في التطوير المحلي إلا باختيار صريح VITE_ALLOW_PROD_IN_DEV="true"
  let isProdOverrideInDev = false;
  if (verifiedMode === "development") {
    const allowProdFlag =
      typeof metaEnv.VITE_ALLOW_PROD_IN_DEV === "string"
        ? metaEnv.VITE_ALLOW_PROD_IN_DEV.trim()
        : "";
    if (allowProdFlag !== "true") {
      throw new FirebaseEnvironmentConfigError(
        "DEV_PROD_ACCESS_DENIED",
        'تم منع التطوير المحلي (development) من الاتصال بالإنتاج تلقائياً (Fail-Closed). استخدم Firebase Emulator محلياً، أو npm run dev:staging، أو صرّح صراحةً بـ VITE_ALLOW_PROD_IN_DEV="true".'
      );
    }
    isProdOverrideInDev = true;
    console.warn(
      "[تحذير أمان — شُبَّاكِي] وضع التطوير المحلي متصل ببيئة الإنتاج بتصريح صريح (VITE_ALLOW_PROD_IN_DEV=true). أي تعديل سيؤثر مباشرة على بيانات الإنتاج الحية!"
    );
  }

  const env: ShubbakiAppEnv = verifiedMode;

  // F-06: تمرير VITE_RECAPTCHA_V3_SITE_KEY عبر validateFirebaseConfig المركزية فقط (منع تجاوز فحص placeholder)
  const rawRecaptchaFromEnv =
    typeof metaEnv.VITE_RECAPTCHA_V3_SITE_KEY === "string"
      ? metaEnv.VITE_RECAPTCHA_V3_SITE_KEY.trim()
      : "";
  const rawRecaptchaFromFile =
    typeof (rawProdConfig as { recaptchaSiteKey?: unknown }).recaptchaSiteKey === "string"
      ? ((rawProdConfig as { recaptchaSiteKey?: string }).recaptchaSiteKey || "").trim()
      : "";

  const config = validateFirebaseConfig(
    {
      ...rawProdConfig,
      recaptchaSiteKey: rawRecaptchaFromEnv || rawRecaptchaFromFile,
    },
    env
  );

  return Object.freeze({
    env,
    source: "production_config_file",
    config,
    emulator: null,
    isProdOverrideInDev,
  });
}

export const resolvedFirebaseEnv: ResolvedFirebaseEnvironment = resolveProdEnvironment();
