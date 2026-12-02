import {
  FirebaseEnvironmentConfigError,
  type ResolvedFirebaseEnvironment,
  assertNoStagingVarsOutsideStagingMode,
  buildLocalEmulatorFirebaseConfig,
  extractDevEmulatorConfig,
  validateFirebaseConfig,
} from "./firebaseEnv";

// مزوّد بيئة التطوير المحلي المعزولة على Firebase Emulator حصراً — لا يستورد ملف إعدادات الإنتاج إطلاقاً
export function resolveDevEmulatorEnvironment(
  envOverride?: Record<string, unknown>
): ResolvedFirebaseEnvironment {
  const metaEnv =
    envOverride ?? ((import.meta as unknown as { env?: Record<string, unknown> }).env || {});
  const runtimeMode = typeof metaEnv.MODE === "string" ? metaEnv.MODE.trim().toLowerCase() : "";

  if (runtimeMode !== "development") {
    throw new FirebaseEnvironmentConfigError(
      "STAGING_MODE_MISMATCH",
      `تم تحميل مزوّد المحاكي المحلي خارج وضع development (MODE="${runtimeMode || "غير محدد"}").`
    );
  }

  assertNoStagingVarsOutsideStagingMode(metaEnv, runtimeMode);

  const emulator = extractDevEmulatorConfig(metaEnv);
  const config = validateFirebaseConfig(buildLocalEmulatorFirebaseConfig(), "development");

  return Object.freeze({
    env: "development",
    source: "local_emulator",
    config,
    emulator,
    isProdOverrideInDev: false,
  });
}

export const resolvedFirebaseEnv: ResolvedFirebaseEnvironment = resolveDevEmulatorEnvironment();
