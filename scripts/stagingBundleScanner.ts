import fs from "node:fs";
import path from "node:path";
import {
  FirebaseEnvironmentConfigError,
  type FirebaseRuntimeConfig,
} from "../src/config/firebaseEnv.ts";

export interface ForbiddenProductionLiteral {
  label: string;
  value: string;
}

const SCANNABLE_TEXT_EXTENSIONS = new Set([
  ".html",
  ".htm",
  ".js",
  ".mjs",
  ".cjs",
  ".css",
  ".json",
  ".webmanifest",
  ".map",
  ".txt",
  ".xml",
  ".svg",
]);

/**
 * بناء قائمة القيم الإنتاجية المحظور ظهورها في أي ملف ضمن حزمة Staging النهائية.
 * ملف Node-only (لا يُضمَّن أبداً في حزمة المتصفح) ويشمل جميع المعرفات بما فيها messagingSenderId.
 */
export function buildForbiddenProductionLiterals(
  prodConfig: FirebaseRuntimeConfig
): ForbiddenProductionLiteral[] {
  const forbidden: ForbiddenProductionLiteral[] = [
    { label: "projectId", value: prodConfig.projectId },
    { label: "authDomain", value: prodConfig.authDomain },
    { label: "storageBucket", value: prodConfig.storageBucket },
    { label: "apiKey", value: prodConfig.apiKey },
    { label: "appId", value: prodConfig.appId },
    { label: "messagingSenderId", value: prodConfig.messagingSenderId },
    { label: "productionConfigFile", value: "firebase-applet-config.json" },
  ];
  if (prodConfig.firestoreDatabaseId && prodConfig.firestoreDatabaseId !== "(default)") {
    forbidden.push({
      label: "firestoreDatabaseId",
      value: prodConfig.firestoreDatabaseId,
    });
  }
  if (prodConfig.oAuthClientId) {
    forbidden.push({
      label: "oAuthClientId",
      value: prodConfig.oAuthClientId,
    });
  }
  return forbidden;
}

/**
 * فحص محتوى نصي لأي ملف ناتج في حزمة Staging ضد قائمة القيم الإنتاجية المحظورة.
 */
export function scanTextForProductionLeakage(
  fileName: string,
  content: string,
  forbiddenLiterals: ForbiddenProductionLiteral[]
): void {
  for (const item of forbiddenLiterals) {
    if (item.value && content.includes(item.value)) {
      throw new FirebaseEnvironmentConfigError(
        "STAGING_LEAKAGE_DETECTED",
        `تم إحباط بناء Staging (Fail-Closed): رُصدت قيمة إنتاجية (${item.label}) داخل الملف الناتج (${fileName}).`
      );
    }
  }
}

function walkOutputFiles(dirPath: string): string[] {
  const results: string[] = [];
  if (!fs.existsSync(dirPath)) {
    return results;
  }
  for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
    const fullPath = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      results.push(...walkOutputFiles(fullPath));
    } else if (entry.isFile()) {
      results.push(fullPath);
    }
  }
  return results;
}

export interface ScanOutputDirectoryOptions {
  requirePwaArtifacts?: boolean;
}

/**
 * F-05 / NEW-02: فحص شامل لجميع الملفات النهائية الناتجة داخل مجلد حزمة Staging (مثل dist-staging/)
 * بعد اكتمال Vite وviteSingleFile وVitePWA — يشمل index.html وmanifest.webmanifest وsw.js وworkbox-*.js وملفات .map.
 */
export function scanOutputDirectoryForProductionLeakage(
  outputDir: string,
  prodConfig: FirebaseRuntimeConfig,
  options: ScanOutputDirectoryOptions = {}
): { scannedFiles: string[] } {
  if (!fs.existsSync(outputDir)) {
    throw new FirebaseEnvironmentConfigError(
      "STAGING_LEAKAGE_DETECTED",
      `تعذر فحص حزمة Staging (Fail-Closed): مجلد المخرجات غير موجود (${outputDir}).`
    );
  }

  const forbiddenLiterals = buildForbiddenProductionLiterals(prodConfig);
  const allFiles = walkOutputFiles(outputDir);
  const scannedFiles: string[] = [];

  for (const filePath of allFiles) {
    const ext = path.extname(filePath).toLowerCase();
    if (!SCANNABLE_TEXT_EXTENSIONS.has(ext)) {
      continue;
    }
    const relPath = (path.relative(outputDir, filePath) || path.basename(filePath)).replace(
      /\\/g,
      "/"
    );
    const content = fs.readFileSync(filePath, "utf8");
    scanTextForProductionLeakage(relPath, content, forbiddenLiterals);
    scannedFiles.push(relPath);
  }

  if (options.requirePwaArtifacts) {
    const hasIndex = scannedFiles.includes("index.html");
    const hasManifest = scannedFiles.includes("manifest.webmanifest");
    const hasSw = scannedFiles.includes("sw.js");
    const hasWorkbox = scannedFiles.some((f) => /(^|\/)workbox-[^/]+\.js$/i.test(f));

    const missingArtifacts: string[] = [];
    if (!hasIndex) missingArtifacts.push("index.html");
    if (!hasManifest) missingArtifacts.push("manifest.webmanifest");
    if (!hasSw) missingArtifacts.push("sw.js");
    if (!hasWorkbox) missingArtifacts.push("workbox-*.js");

    if (missingArtifacts.length > 0) {
      throw new FirebaseEnvironmentConfigError(
        "STAGING_LEAKAGE_DETECTED",
        `فشل التحقق البعدي لحزمة Staging (Fail-Closed): مخرجات PWA الأساسية غير مكتملة قبل الفحص (${missingArtifacts.join(", ")}).`
      );
    }
  }

  return { scannedFiles };
}
