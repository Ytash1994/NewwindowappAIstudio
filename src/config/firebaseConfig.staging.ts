import {
  type ProductionFingerprintSet,
  type ResolvedFirebaseEnvironment,
  assertStagingRuntimeSafety,
  extractStagingConfigFromEnv,
} from "./firebaseEnv";

// ملف إعدادات Staging المستقل حصراً — لا يستورد ملف إعدادات الإنتاج إطلاقاً
function resolveStagingEnvironment(): ResolvedFirebaseEnvironment {
  const metaEnv = (import.meta as unknown as { env?: Record<string, unknown> }).env || {};
  const runtimeMode = typeof metaEnv.MODE === "string" ? metaEnv.MODE : "";
  const declaredAppEnv = typeof metaEnv.VITE_APP_ENV === "string" ? metaEnv.VITE_APP_ENV : "";

  const extractedConfig = extractStagingConfigFromEnv(metaEnv);
  const prodFingerprints: ProductionFingerprintSet | null =
    typeof __SHUBBAKI_PROD_FINGERPRINTS__ !== "undefined" ? __SHUBBAKI_PROD_FINGERPRINTS__ : null;

  const validatedConfig = assertStagingRuntimeSafety({
    runtimeMode,
    declaredAppEnv,
    config: extractedConfig,
    prodFingerprints,
  });

  return Object.freeze({
    env: "staging",
    source: "staging_env_vars",
    config: validatedConfig,
    emulator: null,
    isProdOverrideInDev: false,
  });
}

export const resolvedFirebaseEnv: ResolvedFirebaseEnvironment = resolveStagingEnvironment();
