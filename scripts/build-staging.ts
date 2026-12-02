import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadEnv } from "vite";
import {
  assertStagingIsolatedFromProduction,
  extractStagingConfigFromEnv,
  FirebaseEnvironmentConfigError,
  type FirebaseRuntimeConfig,
  validateFirebaseConfig,
} from "../src/config/firebaseEnv";
import { scanOutputDirectoryForProductionLeakage } from "./stagingBundleScanner";
import { assertSafeStagingOutDir, safeRemoveStagingOutDir } from "./stagingOutDirGuard";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_ROOT_DIR = path.resolve(__dirname, "..");

export interface StagingBuildOptions {
  rootDir?: string;
  cliArgs?: string[];
  envOverride?: Record<string, string | undefined>;
}

export interface StagingBuildResult {
  outDir: string;
  scannedFiles: string[];
}

function readProductionConfig(rootDir: string): Readonly<FirebaseRuntimeConfig> {
  const prodPath = path.join(rootDir, "firebase-applet-config.json");
  if (!fs.existsSync(prodPath)) {
    throw new FirebaseEnvironmentConfigError(
      "MISSING_REQUIRED_FIELD",
      "ملف firebase-applet-config.json غير موجود للتحقق المرجعي ضد الإنتاج."
    );
  }
  const raw = JSON.parse(fs.readFileSync(prodPath, "utf8"));
  return validateFirebaseConfig(raw, "production");
}

function loadMergedStagingEnv(
  rootDir: string,
  envOverride?: Record<string, string | undefined>
): Record<string, string | undefined> {
  if (envOverride) {
    return { ...envOverride };
  }
  const fileEnv = loadEnv("staging", rootDir, "VITE_");
  const merged: Record<string, string | undefined> = { ...fileEnv };
  for (const [key, val] of Object.entries(process.env)) {
    if (key.startsWith("VITE_") && val !== undefined) {
      merged[key] = val;
    }
  }
  return merged;
}

export function parseStagingBuildCliArgs(
  cliArgs: string[],
  rootDir: string
): { resolvedOutDir: string; forwardedViteArgs: string[] } {
  let outDirArg = "dist-staging";
  const forwardedViteArgs: string[] = [];

  for (let i = 0; i < cliArgs.length; i++) {
    const arg = cliArgs[i];
    if (arg === "--mode" || arg === "-m") {
      const nextMode = (cliArgs[i + 1] || "").trim().toLowerCase();
      if (nextMode !== "staging") {
        throw new FirebaseEnvironmentConfigError(
          "INVALID_APP_MODE",
          `يُحظر تمرير --mode غير staging لأمر build:staging (القيمة الممررة: "${nextMode || "فارغة"}").`
        );
      }
      i += 1;
      continue;
    }
    if (arg.startsWith("--mode=")) {
      const nextMode = arg.slice("--mode=".length).trim().toLowerCase();
      if (nextMode !== "staging") {
        throw new FirebaseEnvironmentConfigError(
          "INVALID_APP_MODE",
          `يُحظر تمرير --mode غير staging لأمر build:staging (القيمة الممررة: "${nextMode || "فارغة"}").`
        );
      }
      continue;
    }
    if (arg === "--outDir" && i + 1 < cliArgs.length) {
      outDirArg = cliArgs[++i].trim();
      forwardedViteArgs.push("--outDir", outDirArg);
      continue;
    }
    if (arg.startsWith("--outDir=")) {
      outDirArg = arg.slice("--outDir=".length).trim();
      forwardedViteArgs.push(`--outDir=${outDirArg}`);
      continue;
    }
    if (
      arg === "--sourcemap" ||
      arg.startsWith("--sourcemap=") ||
      arg === "--emptyOutDir" ||
      arg === "--no-emptyOutDir" ||
      arg === "--minify" ||
      arg.startsWith("--minify=")
    ) {
      forwardedViteArgs.push(arg);
      continue;
    }
    if ((arg === "--base" || arg === "--logLevel") && i + 1 < cliArgs.length) {
      forwardedViteArgs.push(arg, cliArgs[++i]);
      continue;
    }
    if (arg.startsWith("--base=") || arg.startsWith("--logLevel=")) {
      forwardedViteArgs.push(arg);
      continue;
    }
    throw new FirebaseEnvironmentConfigError(
      "INVALID_FIELD_FORMAT",
      `خيار غير مدعوم في build:staging: "${arg}".`
    );
  }

  // PC-02: حصر صارم لمسار المخرجات (يُسمح فقط بـ dist-staging أو مجلد مؤقت مباشر داخل os.tmpdir() مع منع Symlink Traversal)
  const resolvedOutDir = assertSafeStagingOutDir(outDirArg, rootDir);

  return { resolvedOutDir, forwardedViteArgs };
}

/**
 * NEW-02: مسار بناء Staging الحتمي (Deterministic Post-Build Verification).
 *
 * لماذا هذا ضروري فوق closeBundle داخل Vite؟
 * في Vite 8.3.8 / Rolldown 1.2.19، ينفّذ vite-plugin-pwa توليد sw.js وworkbox-*.js
 * بشكل غير متزامن داخل closeBundle، بينما لا يمرر Rolldown خيار sequential لـ closeBundle.
 * لذلك يضمن هذا السكربت:
 * 1) التحقق المسبق من إعدادات Staging والعزل قبل تشغيل Vite (Fail-Closed بدون مساس بأي مجلد مسبق).
 * 2) تنفيذ `vite build --mode staging` وانتظار خروج العملية بالكامل واكتمال كافة كتابات VitePWA على القرص.
 * 3) تشغيل الفحص الشامل لجميع الملفات النهائية (index.html, manifest.webmanifest, sw.js, workbox-*.js, .map, ...).
 * 4) حذف مجلد المخرجات المستهدف فوراً عند أي فشل أو رصد تسرب بحيث لا تبقى أي حزمة قابلة للنشر.
 */
export function runStagingBuildWithPostScan(
  options: StagingBuildOptions = {}
): StagingBuildResult {
  const rootDir = options.rootDir ?? DEFAULT_ROOT_DIR;
  const cliArgs = options.cliArgs ?? [];

  const { resolvedOutDir, forwardedViteArgs } = parseStagingBuildCliArgs(cliArgs, rootDir);
  const prodConfig = readProductionConfig(rootDir);
  const mergedEnv = loadMergedStagingEnv(rootDir, options.envOverride);

  // 1) تحقق مسبق صارم قبل لمس القرص أو تشغيل Vite
  const stagingConfig = extractStagingConfigFromEnv(mergedEnv);
  assertStagingIsolatedFromProduction(stagingConfig, prodConfig);

  // تجهيز بيئة العملية الفرعية لـ Vite
  const childEnv: NodeJS.ProcessEnv = { ...process.env };
  if (options.envOverride) {
    for (const key of Object.keys(childEnv)) {
      if (key.startsWith("VITE_")) {
        delete childEnv[key];
      }
    }
    for (const [key, val] of Object.entries(options.envOverride)) {
      if (val !== undefined) {
        childEnv[key] = val;
      }
    }
  }

  // 2) تشغيل Vite Build وانتظار خروجه الكامل (ضمان اكتمال جميع عمليات VitePWA/Workbox غير المتزامنة)
  const viteBin = path.join(rootDir, "node_modules", ".bin", "vite");
  const viteArgs = ["build", "--mode", "staging", ...forwardedViteArgs];
  const buildResult = spawnSync(viteBin, viteArgs, {
    cwd: rootDir,
    env: childEnv,
    stdio: "inherit",
    shell: false,
  });

  if (buildResult.status !== 0) {
    // إزالة آمنة ومحصورة لأي مخرجات جزئية أو ملوّثة ناتجة عن البناء الفاشل (PC-02)
    safeRemoveStagingOutDir(resolvedOutDir, rootDir);
    throw new FirebaseEnvironmentConfigError(
      "STAGING_LEAKAGE_DETECTED",
      `فشل بناء Staging (exit=${buildResult.status ?? "unknown"}) وتمت إزالة مجلد المخرجات المستهدف لضمان عدم بقاء حزمة غير آمنة.`
    );
  }

  // 3) الفحص الحتمي البعدي الكامل بعد خروج Vite + VitePWA بالكامل
  try {
    const { scannedFiles } = scanOutputDirectoryForProductionLeakage(resolvedOutDir, prodConfig, {
      requirePwaArtifacts: true,
    });
    console.log(
      `[build:staging] تم التحقق البعدي الحتمي بنجاح: ${scannedFiles.length} ملفاً تم فحصه (بما فيها index.html وmanifest.webmanifest وsw.js وworkbox-*.js) مع صفر تسرب لقيم الإنتاج.`
    );
    return { outDir: resolvedOutDir, scannedFiles };
  } catch (err) {
    // أي تسرب أو نقص مخرجات يزيل الحزمة عبر الحذف الآمن المحصور فوراً كي لا تبقى قابلة للنشر (PC-02)
    safeRemoveStagingOutDir(resolvedOutDir, rootDir);
    throw err;
  }
}

const isDirectExecution =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename);

if (isDirectExecution) {
  try {
    runStagingBuildWithPostScan({
      rootDir: DEFAULT_ROOT_DIR,
      cliArgs: process.argv.slice(2),
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`[build:staging FAILED] ${msg}`);
    process.exit(1);
  }
}
