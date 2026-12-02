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
import { runStagingBuildWithPostScan } from "./build-staging";
import { scanOutputDirectoryForProductionLeakage } from "./stagingBundleScanner";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_ROOT_DIR = path.resolve(__dirname, "..");

const ALLOWED_DEPLOY_ONLY_TARGETS = new Set([
  "hosting",
  "firestore:rules",
  "firestore:rules,hosting",
  "hosting,firestore:rules",
]);

export interface StagingDeployPlan {
  rootDir: string;
  targetProjectId: string;
  stagingConfigFile: string;
  outDir: string;
  only: string;
  requiresHostingBuild: boolean;
  requiresRulesLint: boolean;
  dryRun: boolean;
  firebaseCliArgs: string[];
  stagingConfig: Readonly<FirebaseRuntimeConfig>;
  prodConfig: Readonly<FirebaseRuntimeConfig>;
}

export interface StagingDeployExecutionDeps {
  runRulesLint: (plan: StagingDeployPlan) => void;
  runHostingBuild: (plan: StagingDeployPlan) => void;
  runFirebaseDeploy: (plan: StagingDeployPlan) => { status: number | null; error?: Error };
}

export interface PrepareStagingDeployOptions {
  rootDir?: string;
  envOverride?: Record<string, string | undefined>;
  cliArgs?: string[];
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

function readFirebasercDefaultProjectId(rootDir: string): string {
  const rcPath = path.join(rootDir, ".firebaserc");
  if (!fs.existsSync(rcPath)) {
    return "";
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(rcPath, "utf8")) as {
      projects?: Record<string, unknown>;
    };
    return typeof parsed?.projects?.default === "string" ? parsed.projects.default.trim() : "";
  } catch {
    return "";
  }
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

function parseCliFlags(cliArgs: string[]): {
  explicitProjectArg: string;
  only: string;
  dryRun: boolean;
} {
  let explicitProjectArg = "";
  let only = "firestore:rules,hosting";
  let dryRun = false;

  for (let i = 0; i < cliArgs.length; i++) {
    const arg = cliArgs[i];
    if (arg === "--dry-run") {
      dryRun = true;
    } else if (arg === "--project" && i + 1 < cliArgs.length) {
      explicitProjectArg = cliArgs[++i].trim();
    } else if (arg.startsWith("--project=")) {
      explicitProjectArg = arg.slice("--project=".length).trim();
    } else if (arg === "--only" && i + 1 < cliArgs.length) {
      only = cliArgs[++i].trim();
    } else if (arg.startsWith("--only=")) {
      only = arg.slice("--only=".length).trim();
    } else {
      throw new FirebaseEnvironmentConfigError(
        "INVALID_FIELD_FORMAT",
        `خيار غير مدعوم في سكربت نشر Staging: "${arg}".`
      );
    }
  }

  if (!ALLOWED_DEPLOY_ONLY_TARGETS.has(only)) {
    throw new FirebaseEnvironmentConfigError(
      "INVALID_FIELD_FORMAT",
      `هدف النشر غير مسموح (--only="${only}"). المسموح فقط: hosting, firestore:rules, firestore:rules,hosting.`
    );
  }

  return { explicitProjectArg, only, dryRun };
}

/**
 * F-02: إعداد والتحقق الصارم (Fail-Closed) لخطة نشر Staging قبل استدعاء Firebase CLI.
 * - لا يعتمد إطلاقاً على default project في .firebaserc.
 * - يرفض التنفيذ فوراً إذا كان المشروع المستهدف يساوي مشروع الإنتاج أو default في .firebaserc.
 * - يتحقق من وجود وصلاحية جميع إعدادات Staging الحقيقية ومطابقة firebase.staging.json.
 * - يمرر --project <STAGING_PROJECT_ID> و--config firebase.staging.json صراحةً إلى Firebase CLI.
 */
export function prepareStagingDeployPlan(
  options: PrepareStagingDeployOptions = {}
): StagingDeployPlan {
  const rootDir = options.rootDir ?? DEFAULT_ROOT_DIR;
  const cliArgs = options.cliArgs ?? [];
  const { explicitProjectArg, only, dryRun } = parseCliFlags(cliArgs);

  const prodConfig = readProductionConfig(rootDir);
  const firebasercDefault = readFirebasercDefaultProjectId(rootDir);
  const mergedEnv = loadMergedStagingEnv(rootDir, options.envOverride);

  // 1) التحقق من وجود واكتمال إعدادات Staging الحقيقية (يرفض الناقص والـ placeholder)
  const stagingConfig = extractStagingConfigFromEnv(mergedEnv);

  // 2) التحقق من العزل التام عن مشروع الإنتاج (projectId / databaseId / apiKey / appId / domains)
  assertStagingIsolatedFromProduction(stagingConfig, prodConfig);

  // 3) حسم projectId المستهدف والتحقق من عدم مطابقته للإنتاج أو .firebaserc default
  const targetProjectId = explicitProjectArg || stagingConfig.projectId;
  if (!targetProjectId) {
    throw new FirebaseEnvironmentConfigError(
      "MISSING_REQUIRED_FIELD",
      "معرّف مشروع Staging المستهدف مفقود."
    );
  }

  if (
    explicitProjectArg &&
    explicitProjectArg.toLowerCase() !== stagingConfig.projectId.toLowerCase()
  ) {
    throw new FirebaseEnvironmentConfigError(
      "STAGING_MODE_MISMATCH",
      `تعارض في معرّف مشروع Staging: قيمة --project (${explicitProjectArg}) لا تطابق VITE_FIREBASE_PROJECT_ID (${stagingConfig.projectId}).`
    );
  }

  if (targetProjectId.toLowerCase() === prodConfig.projectId.toLowerCase()) {
    throw new FirebaseEnvironmentConfigError(
      "STAGING_POINTS_TO_PRODUCTION",
      "تم إحباط نشر Staging (Fail-Closed): المشروع المستهدف يطابق projectId الخاص بالإنتاج!"
    );
  }

  if (firebasercDefault && targetProjectId.toLowerCase() === firebasercDefault.toLowerCase()) {
    throw new FirebaseEnvironmentConfigError(
      "STAGING_POINTS_TO_PRODUCTION",
      "تم إحباط نشر Staging (Fail-Closed): المشروع المستهدف يطابق المشروع الافتراضي (default) في .firebaserc!"
    );
  }

  // 4) التحقق من سلامة firebase.staging.json وعدم احتوائه على معرفات الإنتاج
  const stagingConfigFile = "firebase.staging.json";
  const stagingJsonPath = path.join(rootDir, stagingConfigFile);
  if (!fs.existsSync(stagingJsonPath)) {
    throw new FirebaseEnvironmentConfigError(
      "MISSING_REQUIRED_FIELD",
      `ملف ${stagingConfigFile} غير موجود.`
    );
  }
  const stagingJsonText = fs.readFileSync(stagingJsonPath, "utf8");
  if (
    stagingJsonText.includes(prodConfig.projectId) ||
    (prodConfig.firestoreDatabaseId !== "(default)" &&
      stagingJsonText.includes(prodConfig.firestoreDatabaseId))
  ) {
    throw new FirebaseEnvironmentConfigError(
      "STAGING_POINTS_TO_PRODUCTION",
      `تم إحباط النشر: ملف ${stagingConfigFile} يحتوي مرجعاً إلى مشروع أو قاعدة الإنتاج.`
    );
  }

  const parsedStagingJson = JSON.parse(stagingJsonText) as {
    firestore?: { database?: string; rules?: string };
    hosting?: { public?: string };
  };

  if (parsedStagingJson.hosting?.public !== "dist-staging") {
    throw new FirebaseEnvironmentConfigError(
      "INVALID_FIELD_FORMAT",
      `ملف ${stagingConfigFile} يجب أن يحدد hosting.public="dist-staging".`
    );
  }

  if (parsedStagingJson.firestore?.rules !== "firestore.rules") {
    throw new FirebaseEnvironmentConfigError(
      "INVALID_FIELD_FORMAT",
      `ملف ${stagingConfigFile} يجب أن يحدد firestore.rules="firestore.rules".`
    );
  }

  if (
    (parsedStagingJson.firestore?.database || "").trim() !== stagingConfig.firestoreDatabaseId
  ) {
    throw new FirebaseEnvironmentConfigError(
      "STAGING_MODE_MISMATCH",
      `عدم تطابق قاعدة البيانات: firebase.staging.json يشير إلى "${parsedStagingJson.firestore?.database || "غير محدد"}" بينما VITE_FIREBASE_DATABASE_ID يساوي "${stagingConfig.firestoreDatabaseId}".`
    );
  }

  const firebaseCliArgs = [
    "deploy",
    "--project",
    targetProjectId,
    "--config",
    stagingConfigFile,
    "--only",
    only,
    "--non-interactive",
  ];

  const onlyTargets = only.split(",").map((t) => t.trim());
  const requiresHostingBuild = onlyTargets.includes("hosting");
  const requiresRulesLint = onlyTargets.includes("firestore:rules");

  return {
    rootDir,
    targetProjectId,
    stagingConfigFile,
    outDir: path.join(rootDir, "dist-staging"),
    only,
    requiresHostingBuild,
    requiresRulesLint,
    dryRun,
    firebaseCliArgs,
    stagingConfig,
    prodConfig,
  };
}

function defaultRunRulesLint(plan: StagingDeployPlan): void {
  const npmBin = process.platform === "win32" ? "npm.cmd" : "npm";
  const lintResult = spawnSync(npmBin, ["run", "rules:lint"], {
    cwd: plan.rootDir,
    stdio: "inherit",
    shell: false,
  });
  if (lintResult.error) {
    throw new Error(
      `فشل تشغيل فحص قواعد Firestore (npm run rules:lint): ${lintResult.error.message}`
    );
  }
  if (lintResult.status !== 0) {
    throw new Error(
      `فشل فحص قواعد Firestore (npm run rules:lint) برمز خروج (${lintResult.status ?? "unknown"}) — تم إيقاف النشر فوراً.`
    );
  }
}

function defaultRunHostingBuild(plan: StagingDeployPlan): void {
  // بناء حزمة Staging عبر المسار الحتمي + الفحص البعدي الشامل بعد اكتمال VitePWA بالكامل
  runStagingBuildWithPostScan({ rootDir: plan.rootDir });

  // تحقق مزدوج إضافي قبل إرسال أي ملف إلى Firebase Hosting
  if (!fs.existsSync(plan.outDir)) {
    throw new Error("مجلد dist-staging غير موجود بعد البناء.");
  }
  scanOutputDirectoryForProductionLeakage(plan.outDir, plan.prodConfig, {
    requirePwaArtifacts: true,
  });
}

function defaultRunFirebaseDeploy(plan: StagingDeployPlan): { status: number | null; error?: Error } {
  const result = spawnSync("firebase", plan.firebaseCliArgs, {
    cwd: plan.rootDir,
    stdio: "inherit",
    shell: false,
  });
  return {
    status: result.status,
    error: result.error,
  };
}

/**
 * PC-04: تنفيذ خطوات نشر Staging المحمية بالترتيب الآمن:
 * 1) إذا كان dry-run: طباعة الخطة فقط دون أي بناء أو نشر.
 * 2) إذا كان الهدف يشمل firestore:rules: تشغيل npm run rules:lint أولاً وإيقاف النشر فوراً عند أي فشل.
 * 3) إذا كان الهدف يشمل hosting: تشغيل بناء Staging الحتمي (ويُتخطى بالكامل عند --only firestore:rules).
 * 4) تنفيذ Firebase CLI مع تمرير --project و--config الصريحين وطباعة deployResult.error.message عند أي فشل.
 */
export function executeStagingDeployPlan(
  plan: StagingDeployPlan,
  deps: Partial<StagingDeployExecutionDeps> = {}
): void {
  if (plan.dryRun) {
    console.log(
      JSON.stringify(
        {
          mode: "staging_deploy_dry_run",
          targetProjectId: plan.targetProjectId,
          databaseId: plan.stagingConfig.firestoreDatabaseId,
          configFile: plan.stagingConfigFile,
          only: plan.only,
          requiresRulesLint: plan.requiresRulesLint,
          requiresHostingBuild: plan.requiresHostingBuild,
          command: ["firebase", ...plan.firebaseCliArgs],
        },
        null,
        2
      )
    );
    return;
  }

  const runRulesLint = deps.runRulesLint ?? defaultRunRulesLint;
  const runHostingBuild = deps.runHostingBuild ?? defaultRunHostingBuild;
  const runFirebaseDeploy = deps.runFirebaseDeploy ?? defaultRunFirebaseDeploy;

  if (plan.requiresRulesLint) {
    runRulesLint(plan);
  }

  if (plan.requiresHostingBuild) {
    runHostingBuild(plan);
  }

  const deployResult = runFirebaseDeploy(plan);
  if (deployResult.error) {
    console.error(`[deploy:staging CLI ERROR] ${deployResult.error.message}`);
    throw new Error(`فشل تشغيل Firebase CLI: ${deployResult.error.message}`);
  }
  if (deployResult.status !== 0) {
    throw new Error(`فشل تنفيذ Firebase CLI deploy (exit=${deployResult.status ?? 1}).`);
  }
}

function runCli(): void {
  const plan = prepareStagingDeployPlan({
    rootDir: DEFAULT_ROOT_DIR,
    cliArgs: process.argv.slice(2),
  });
  executeStagingDeployPlan(plan);
}

const isDirectExecution =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename);

if (isDirectExecution) {
  try {
    runCli();
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`[deploy:staging FAILED] ${msg}`);
    process.exit(1);
  }
}
