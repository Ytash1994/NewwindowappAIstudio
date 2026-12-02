import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { parseStagingBuildCliArgs } from "../scripts/build-staging";
import { executeStagingDeployPlan, prepareStagingDeployPlan } from "../scripts/deploy-staging";
import {
  buildForbiddenProductionLiterals,
  scanOutputDirectoryForProductionLeakage,
} from "../scripts/stagingBundleScanner";
import {
  assertSafeStagingOutDir,
  safeRemoveStagingOutDir,
} from "../scripts/stagingOutDirGuard";
import { resolveProdEnvironment } from "../src/config/firebaseConfig.prod";
import {
  assertAllowedAppMode,
  assertNoStagingVarsOutsideStagingMode,
  assertStagingIsolatedFromProduction,
  assertStagingRuntimeSafety,
  buildProductionFingerprints,
  extractDevEmulatorConfig,
  extractStagingConfigFromEnv,
  FirebaseEnvironmentConfigError,
  type FirebaseRuntimeConfig,
  sha256HexSync,
  validateFirebaseConfig,
} from "../src/config/firebaseEnv";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, "..");

const PROD_CONFIG_PATH = path.join(ROOT_DIR, "firebase-applet-config.json");
const PROD_CONFIG_RAW = JSON.parse(fs.readFileSync(PROD_CONFIG_PATH, "utf8"));
const PROD_CONFIG: Readonly<FirebaseRuntimeConfig> = validateFirebaseConfig(
  PROD_CONFIG_RAW,
  "production"
);

const SYNTHETIC_STAGING_ENV: Record<string, string> = {
  VITE_APP_ENV: "staging",
  VITE_FIREBASE_PROJECT_ID: "shubbaki-staging-iso-test",
  VITE_FIREBASE_APP_ID: "1:999888777666:web:abcdef1234567890abcdef",
  VITE_FIREBASE_API_KEY: "AIzaSyStagingTestIsolationKeyOnly000001",
  VITE_FIREBASE_AUTH_DOMAIN: "shubbaki-staging-iso-test.firebaseapp.com",
  VITE_FIREBASE_DATABASE_ID: "(default)",
  VITE_FIREBASE_STORAGE_BUCKET: "shubbaki-staging-iso-test.firebasestorage.app",
  VITE_FIREBASE_MESSAGING_SENDER_ID: "999888777666",
  VITE_FIREBASE_MEASUREMENT_ID: "",
  VITE_FIREBASE_OAUTH_CLIENT_ID: "",
  VITE_RECAPTCHA_V3_SITE_KEY: "",
};

const SYNTHETIC_STAGING_CONFIG = extractStagingConfigFromEnv(SYNTHETIC_STAGING_ENV);

let passed = 0;
let failed = 0;

async function runTest(name: string, fn: () => void | Promise<void>): Promise<void> {
  try {
    await fn();
    passed += 1;
    console.log(`PASS: ${name}`);
  } catch (err) {
    failed += 1;
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`FAIL: ${name}\n  -> ${msg}`);
  }
}

function buildCleanViteProcessEnv(extraViteVars: Record<string, string> = {}): NodeJS.ProcessEnv {
  const clean: NodeJS.ProcessEnv = {};
  for (const [key, val] of Object.entries(process.env)) {
    if (!key.startsWith("VITE_") && val !== undefined) {
      clean[key] = val;
    }
  }
  return {
    ...clean,
    ...extraViteVars,
  };
}

function runViteCommand(args: string[], extraViteVars: Record<string, string> = {}, timeoutMs = 60000) {
  const viteBin = path.join(ROOT_DIR, "node_modules", ".bin", "vite");
  const result = spawnSync(viteBin, args, {
    cwd: ROOT_DIR,
    env: buildCleanViteProcessEnv(extraViteVars),
    encoding: "utf8",
    maxBuffer: 20 * 1024 * 1024,
    timeout: timeoutMs,
  });
  return {
    status: result.status,
    stdout: result.stdout || "",
    stderr: result.stderr || "",
    combined: `${result.stdout || ""}\n${result.stderr || ""}`,
  };
}

function runViteBuild(args: string[], extraViteVars: Record<string, string> = {}) {
  return runViteCommand(["build", ...args], extraViteVars);
}

function createTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function walkFiles(dir: string): string[] {
  const files: string[] = [];
  if (!fs.existsSync(dir)) return files;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...walkFiles(full));
    } else if (entry.isFile()) {
      files.push(full);
    }
  }
  return files;
}

function assertThrowsConfigError(
  fn: () => void,
  expectedCode: FirebaseEnvironmentConfigError["code"]
): void {
  let caught: unknown = null;
  try {
    fn();
  } catch (err) {
    caught = err;
  }
  assert.ok(
    caught instanceof FirebaseEnvironmentConfigError,
    `Expected FirebaseEnvironmentConfigError(${expectedCode}), got: ${String(caught)}`
  );
  assert.equal(
    caught.code,
    expectedCode,
    `Expected error code ${expectedCode}, got ${caught.code} (${caught.message})`
  );
}

async function startEphemeralLoopbackServer(): Promise<{ server: net.Server; port: number }> {
  return new Promise((resolve, reject) => {
    const server = net.createServer((socket) => {
      socket.end();
    });
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (!addr || typeof addr === "string") {
        server.close();
        reject(new Error("Failed to resolve ephemeral loopback port"));
        return;
      }
      resolve({ server, port: addr.port });
    });
  });
}

function runBuildStagingCli(args: string[], extraViteVars: Record<string, string> = {}, timeoutMs = 90000) {
  const tsxBin = path.join(ROOT_DIR, "node_modules", ".bin", "tsx");
  const result = spawnSync(tsxBin, ["scripts/build-staging.ts", ...args], {
    cwd: ROOT_DIR,
    env: buildCleanViteProcessEnv(extraViteVars),
    encoding: "utf8",
    maxBuffer: 20 * 1024 * 1024,
    timeout: timeoutMs,
  });
  return {
    status: result.status,
    stdout: result.stdout || "",
    stderr: result.stderr || "",
    combined: `${result.stdout || ""}\n${result.stderr || ""}`,
  };
}

function snapshotDirState(dirPath: string): { exists: boolean; indexMtimeMs: number | null } {
  const exists = fs.existsSync(dirPath);
  const idx = path.join(dirPath, "index.html");
  const indexMtimeMs = fs.existsSync(idx) ? fs.statSync(idx).mtimeMs : null;
  return { exists, indexMtimeMs };
}

async function closeServer(server: net.Server | null | undefined): Promise<void> {
  if (!server || !server.listening) {
    return;
  }
  return new Promise((resolve) => {
    server.close(() => resolve());
  });
}

async function withManagedLoopbackPair<T>(
  fn: (pair: { emuFs: { server: net.Server; port: number }; emuAuth: { server: net.Server; port: number } }) => Promise<T>,
  openFirst: () => Promise<{ server: net.Server; port: number }> = startEphemeralLoopbackServer,
  openSecond: () => Promise<{ server: net.Server; port: number }> = startEphemeralLoopbackServer
): Promise<T> {
  let emuFs: { server: net.Server; port: number } | null = null;
  let emuAuth: { server: net.Server; port: number } | null = null;
  try {
    emuFs = await openFirst();
    emuAuth = await openSecond();
    return await fn({ emuFs, emuAuth });
  } finally {
    await closeServer(emuAuth?.server);
    await closeServer(emuFs?.server);
  }
}

async function getUnusedLoopbackPort(): Promise<number> {
  const { server, port } = await startEphemeralLoopbackServer();
  await closeServer(server);
  return port;
}

function httpGetText(url: string): Promise<{ statusCode: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.get(url, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => {
        body += chunk;
      });
      res.on("end", () => {
        resolve({ statusCode: res.statusCode ?? 0, body });
      });
    });
    req.on("error", reject);
    req.setTimeout(5000, () => {
      req.destroy(new Error("HTTP GET timeout"));
    });
  });
}

async function main() {
  console.log("=== Shubbaki Staging Isolation & Runtime Safety Test Suite ===\n");

  // 1. Pure-TS SHA-256 verification against Node crypto
  await runTest("1. sha256HexSync matches Node crypto SHA-256 across edge cases", () => {
    const samples = [
      "",
      "abc",
      "shubbaki-staging-iso-test",
      "شباكي-اختبار-العزل-الآمن",
      "a".repeat(64),
      "b".repeat(190),
    ];
    for (const s of samples) {
      const expected = crypto.createHash("sha256").update(s, "utf8").digest("hex");
      assert.equal(sha256HexSync(s), expected, `SHA-256 mismatch for input length ${s.length}`);
    }
  });

  // 2. Unit validation: missing, placeholder, and invalid format rejections
  await runTest("2. extractStagingConfigFromEnv fails closed on missing/placeholder/invalid values", () => {
    assertThrowsConfigError(
      () => extractStagingConfigFromEnv({ ...SYNTHETIC_STAGING_ENV, VITE_APP_ENV: "" }),
      "STAGING_MODE_MISMATCH"
    );
    assertThrowsConfigError(
      () => extractStagingConfigFromEnv({ ...SYNTHETIC_STAGING_ENV, VITE_APP_ENV: "production" }),
      "STAGING_MODE_MISMATCH"
    );

    const requiredKeys = [
      "VITE_FIREBASE_PROJECT_ID",
      "VITE_FIREBASE_APP_ID",
      "VITE_FIREBASE_API_KEY",
      "VITE_FIREBASE_AUTH_DOMAIN",
      "VITE_FIREBASE_DATABASE_ID",
      "VITE_FIREBASE_STORAGE_BUCKET",
      "VITE_FIREBASE_MESSAGING_SENDER_ID",
    ];
    for (const key of requiredKeys) {
      assertThrowsConfigError(
        () => extractStagingConfigFromEnv({ ...SYNTHETIC_STAGING_ENV, [key]: "" }),
        "MISSING_REQUIRED_FIELD"
      );
    }

    assertThrowsConfigError(
      () =>
        extractStagingConfigFromEnv({
          ...SYNTHETIC_STAGING_ENV,
          VITE_FIREBASE_PROJECT_ID: "<STAGING_FIREBASE_PROJECT_ID>",
        }),
      "PLACEHOLDER_VALUE"
    );
    assertThrowsConfigError(
      () =>
        extractStagingConfigFromEnv({
          ...SYNTHETIC_STAGING_ENV,
          VITE_FIREBASE_API_KEY: "your_staging_api_key",
        }),
      "PLACEHOLDER_VALUE"
    );
    assertThrowsConfigError(
      () =>
        extractStagingConfigFromEnv({
          ...SYNTHETIC_STAGING_ENV,
          VITE_FIREBASE_AUTH_DOMAIN: "other-project.firebaseapp.com",
        }),
      "INVALID_FIELD_FORMAT"
    );
    assertThrowsConfigError(
      () =>
        extractStagingConfigFromEnv({
          ...SYNTHETIC_STAGING_ENV,
          VITE_FIREBASE_STORAGE_BUCKET: "other-project.firebasestorage.app",
        }),
      "INVALID_FIELD_FORMAT"
    );
  });

  // 3. Primary Build-Time Isolation Guard (direct exact checks against prodConfig)
  await runTest("3. assertStagingIsolatedFromProduction rejects any production identifier match", () => {
    assertStagingIsolatedFromProduction(SYNTHETIC_STAGING_CONFIG, PROD_CONFIG);

    assertThrowsConfigError(
      () =>
        assertStagingIsolatedFromProduction(
          {
            ...SYNTHETIC_STAGING_CONFIG,
            projectId: PROD_CONFIG.projectId,
            authDomain: `${PROD_CONFIG.projectId}.firebaseapp.com`,
            storageBucket: `${PROD_CONFIG.projectId}.firebasestorage.app`,
          },
          PROD_CONFIG
        ),
      "STAGING_POINTS_TO_PRODUCTION"
    );

    assertThrowsConfigError(
      () =>
        assertStagingIsolatedFromProduction(
          {
            ...SYNTHETIC_STAGING_CONFIG,
            firestoreDatabaseId: PROD_CONFIG.firestoreDatabaseId,
          },
          PROD_CONFIG
        ),
      "STAGING_POINTS_TO_PRODUCTION"
    );

    assertThrowsConfigError(
      () =>
        assertStagingIsolatedFromProduction(
          {
            ...SYNTHETIC_STAGING_CONFIG,
            apiKey: PROD_CONFIG.apiKey,
          },
          PROD_CONFIG
        ),
      "STAGING_POINTS_TO_PRODUCTION"
    );

    assertThrowsConfigError(
      () =>
        assertStagingIsolatedFromProduction(
          {
            ...SYNTHETIC_STAGING_CONFIG,
            appId: PROD_CONFIG.appId,
          },
          PROD_CONFIG
        ),
      "STAGING_POINTS_TO_PRODUCTION"
    );

    assertThrowsConfigError(
      () =>
        assertStagingIsolatedFromProduction(
          {
            ...SYNTHETIC_STAGING_CONFIG,
            messagingSenderId: PROD_CONFIG.messagingSenderId,
          },
          PROD_CONFIG
        ),
      "STAGING_POINTS_TO_PRODUCTION"
    );

    if (PROD_CONFIG.oAuthClientId) {
      assertThrowsConfigError(
        () =>
          assertStagingIsolatedFromProduction(
            {
              ...SYNTHETIC_STAGING_CONFIG,
              oAuthClientId: PROD_CONFIG.oAuthClientId,
            },
            PROD_CONFIG
          ),
        "STAGING_POINTS_TO_PRODUCTION"
      );
    }
  });

  // 4. Runtime Guard: primary checks independent of SHA-256 + supplementary SHA-256 defense-in-depth
  await runTest("4. assertStagingRuntimeSafety enforces primary checks + supplementary SHA-256 guard", () => {
    const fingerprints = buildProductionFingerprints(PROD_CONFIG);

    assertThrowsConfigError(
      () =>
        assertStagingRuntimeSafety({
          runtimeMode: "production",
          declaredAppEnv: "staging",
          config: SYNTHETIC_STAGING_CONFIG,
          prodFingerprints: null,
        }),
      "STAGING_MODE_MISMATCH"
    );
    assertThrowsConfigError(
      () =>
        assertStagingRuntimeSafety({
          runtimeMode: "staging",
          declaredAppEnv: "production",
          config: SYNTHETIC_STAGING_CONFIG,
          prodFingerprints: null,
        }),
      "STAGING_MODE_MISMATCH"
    );
    assertThrowsConfigError(
      () =>
        assertStagingRuntimeSafety({
          runtimeMode: "staging",
          declaredAppEnv: "staging",
          config: { ...SYNTHETIC_STAGING_CONFIG, apiKey: "" },
          prodFingerprints: null,
        }),
      "MISSING_REQUIRED_FIELD"
    );

    assertThrowsConfigError(
      () =>
        assertStagingRuntimeSafety({
          runtimeMode: "staging",
          declaredAppEnv: "staging",
          config: {
            ...SYNTHETIC_STAGING_CONFIG,
            firestoreDatabaseId: PROD_CONFIG.firestoreDatabaseId,
          },
          prodFingerprints: fingerprints,
        }),
      "STAGING_POINTS_TO_PRODUCTION"
    );
    assertThrowsConfigError(
      () =>
        assertStagingRuntimeSafety({
          runtimeMode: "staging",
          declaredAppEnv: "staging",
          config: {
            ...SYNTHETIC_STAGING_CONFIG,
            apiKey: PROD_CONFIG.apiKey,
          },
          prodFingerprints: fingerprints,
        }),
      "STAGING_POINTS_TO_PRODUCTION"
    );

    const verified = assertStagingRuntimeSafety({
      runtimeMode: "staging",
      declaredAppEnv: "staging",
      config: SYNTHETIC_STAGING_CONFIG,
      prodFingerprints: fingerprints,
    });
    assert.equal(verified.projectId, SYNTHETIC_STAGING_CONFIG.projectId);
  });

  // 5. Static source audit: centralized Firebase config, SDK init, and F-06 recaptchaSiteKey confinement
  await runTest("5. Static audit: centralized config/SDK init + zero bypass in src/firebase.ts (F-06)", () => {
    const srcFiles = walkFiles(path.join(ROOT_DIR, "src")).filter(
      (f) => f.endsWith(".ts") || f.endsWith(".tsx")
    );
    assert.ok(srcFiles.length > 0, "Expected source files in src/");

    const allowedProdJsonImporter = path.join(ROOT_DIR, "src", "config", "firebaseConfig.prod.ts");
    const allowedFirebaseInitFile = path.join(ROOT_DIR, "src", "firebase.ts");

    const forbiddenInitPatterns = [
      /\binitializeApp\s*\(/,
      /\binitializeAppCheck\s*\(/,
      /\bgetApps\s*\(/,
      /\bgetApp\s*\(/,
      /\binitializeFirestore\s*\(/,
      /\bgetFirestore\s*\(/,
      /\bgetAuth\s*\(/,
      /\bdeleteApp\s*\(/,
      /\bconnectFirestoreEmulator\s*\(/,
      /\bconnectAuthEmulator\s*\(/,
    ];

    for (const file of srcFiles) {
      const content = fs.readFileSync(file, "utf8");
      const rel = path.relative(ROOT_DIR, file);

      if (file !== allowedProdJsonImporter) {
        assert.equal(
          content.includes("firebase-applet-config.json"),
          false,
          `Forbidden direct firebase-applet-config.json reference in ${rel}`
        );
      }

      if (file !== allowedFirebaseInitFile) {
        for (const pattern of forbiddenInitPatterns) {
          assert.equal(
            pattern.test(content),
            false,
            `Forbidden Firebase SDK initialization pattern (${pattern}) outside src/firebase.ts in ${rel}`
          );
        }
      }
    }

    // F-06: src/firebase.ts must NOT read VITE_RECAPTCHA_V3_SITE_KEY directly from import.meta.env
    const firebaseTsSrc = fs.readFileSync(allowedFirebaseInitFile, "utf8");
    assert.equal(
      firebaseTsSrc.includes("import.meta.env?.VITE_RECAPTCHA_V3_SITE_KEY"),
      false,
      "src/firebase.ts must read recaptchaSiteKey strictly from firebaseConfig.recaptchaSiteKey"
    );

    // Staging & Dev emulator providers must never reference production JSON or IDs
    for (const providerName of ["firebaseConfig.staging.ts", "firebaseConfig.dev.ts"]) {
      const providerSrc = fs.readFileSync(
        path.join(ROOT_DIR, "src", "config", providerName),
        "utf8"
      );
      assert.equal(providerSrc.includes("firebase-applet-config.json"), false);
      assert.equal(providerSrc.includes(PROD_CONFIG.projectId), false);
      assert.equal(providerSrc.includes(PROD_CONFIG.firestoreDatabaseId), false);
      assert.equal(providerSrc.includes(PROD_CONFIG.apiKey), false);
    }
  });

  // 6. F-06 Runtime checks: reject mismatched existing Firebase App projectId & centralized recaptcha validation
  await runTest("6. F-06: resolveOrInitializePrimaryApp rejects projectId mismatch + recaptchaSiteKey validated centrally", async () => {
    // Reject placeholder VITE_RECAPTCHA_V3_SITE_KEY in prod resolver
    assertThrowsConfigError(
      () =>
        resolveProdEnvironment({
          MODE: "production",
          VITE_RECAPTCHA_V3_SITE_KEY: "<RECAPTCHA_SITE_KEY>",
        }),
      "PLACEHOLDER_VALUE"
    );

    const fb = await import("../src/firebase");
    const fbCfg = await import("../src/firebaseConfig");

    assert.equal(fb.firebaseConfig.projectId, fbCfg.firebaseConfig.projectId);
    assert.equal(fb.app.options.projectId, fbCfg.firebaseConfig.projectId);
    assert.equal(fb.auth.app, fb.app);
    assert.equal(fb.db.app, fb.app);
    assert.equal(
      fb.getFirebaseAuthConsoleUrl(),
      `https://console.firebase.google.com/project/${fbCfg.firebaseConfig.projectId}/authentication/users`
    );

    // Reusing existing app with identical config succeeds
    const sameApp = fb.resolveOrInitializePrimaryApp(fb.firebaseConfig);
    assert.equal(sameApp, fb.app);

    // Reusing existing app with DIFFERENT projectId MUST throw FIREBASE_APP_PROJECT_MISMATCH
    assertThrowsConfigError(
      () =>
        fb.resolveOrInitializePrimaryApp({
          ...fb.firebaseConfig,
          projectId: "shubbaki-different-project",
        }),
      "FIREBASE_APP_PROJECT_MISMATCH"
    );

    // Secondary auth session uses the exact same centralized config and cleans up cleanly
    const secondaryName = `iso-test-secondary-${Date.now()}`;
    const session1 = fb.createSecondaryAuthSession(secondaryName);
    try {
      assert.equal(session1.secondaryApp.options.projectId, fbCfg.firebaseConfig.projectId);
      assert.equal(session1.secondaryApp.options.apiKey, fbCfg.firebaseConfig.apiKey);
      assert.equal(session1.secondaryAuth.app, session1.secondaryApp);
      assert.notEqual(session1.secondaryApp.name, fb.app.name);
    } finally {
      await session1.cleanup();
    }

    const session2 = fb.createSecondaryAuthSession(secondaryName);
    await session2.cleanup();
  });

  // 7. F-01 Unit Tests: dev mode blocks production unless explicit VITE_ALLOW_PROD_IN_DEV="true"
  await runTest("7. F-01 unit: development mode refuses production by default & enforces emulator config", () => {
    // Missing opt-in flag in development -> DEV_PROD_ACCESS_DENIED
    assertThrowsConfigError(
      () => resolveProdEnvironment({ MODE: "development" }),
      "DEV_PROD_ACCESS_DENIED"
    );
    assertThrowsConfigError(
      () => resolveProdEnvironment({ MODE: "development", VITE_ALLOW_PROD_IN_DEV: "false" }),
      "DEV_PROD_ACCESS_DENIED"
    );
    assertThrowsConfigError(
      () => resolveProdEnvironment({ MODE: "development", VITE_ALLOW_PROD_IN_DEV: "1" }),
      "DEV_PROD_ACCESS_DENIED"
    );

    // Explicit opt-in flag in development works with isProdOverrideInDev=true
    const origWarn = console.warn;
    let warnCaptured = "";
    console.warn = (...args: unknown[]) => {
      warnCaptured += args.map(String).join(" ");
    };
    try {
      const explicitProdDev = resolveProdEnvironment({
        MODE: "development",
        VITE_ALLOW_PROD_IN_DEV: "true",
      });
      assert.equal(explicitProdDev.env, "development");
      assert.equal(explicitProdDev.isProdOverrideInDev, true);
      assert.ok(
        warnCaptured.includes("VITE_ALLOW_PROD_IN_DEV=true"),
        "Explicit prod-in-dev opt-in must emit a clear warning"
      );
    } finally {
      console.warn = origWarn;
    }

    // Emulator config strict validation
    assertThrowsConfigError(() => extractDevEmulatorConfig({}), "DEV_EMULATOR_NOT_CONFIGURED");
    assertThrowsConfigError(
      () =>
        extractDevEmulatorConfig({
          VITE_EMULATOR_HOST: "10.0.0.5",
          VITE_FIRESTORE_EMULATOR_PORT: "8899",
          VITE_AUTH_EMULATOR_PORT: "9099",
        }),
      "DEV_EMULATOR_NOT_CONFIGURED"
    );
    assertThrowsConfigError(
      () =>
        extractDevEmulatorConfig({
          VITE_EMULATOR_HOST: "127.0.0.1",
          VITE_FIRESTORE_EMULATOR_PORT: "8899",
          VITE_AUTH_EMULATOR_PORT: "8899",
        }),
      "DEV_EMULATOR_NOT_CONFIGURED"
    );

    const validEmu = extractDevEmulatorConfig({
      VITE_EMULATOR_HOST: "127.0.0.1",
      VITE_FIRESTORE_EMULATOR_PORT: "8899",
      VITE_AUTH_EMULATOR_PORT: "9099",
    });
    assert.equal(validEmu.host, "127.0.0.1");
    assert.equal(validEmu.firestorePort, 8899);
    assert.equal(validEmu.authPort, 9099);
    assert.equal(validEmu.authUrl, "http://127.0.0.1:9099");
  });

  // 8. F-01 Real Vite Dev Tests: fails when emulator missing/down, succeeds isolated when emulator up
  await runTest("8. F-01 Vite: dev mode fails closed without ready emulator & isolates bundle on demo-* when ready", async () => {
    // 8a. Missing emulator vars -> dev server startup fails immediately (never falls back to production)
    const missingEmuRes = runViteCommand(["--mode", "development", "--port", "0"], {}, 15000);
    assert.notEqual(
      missingEmuRes.status,
      0,
      "npm run dev (mode=development) MUST fail when emulator config is missing"
    );
    assert.ok(
      missingEmuRes.combined.includes("VITE_EMULATOR_HOST") ||
        missingEmuRes.combined.includes("Fail-Closed"),
      `Unexpected output for missing emulator config:\n${missingEmuRes.combined.slice(-800)}`
    );

    // 8b. Emulator vars present, but loopback ports NOT listening -> fails with DEV_EMULATOR_NOT_READY
    const closedPort1 = await getUnusedLoopbackPort();
    const closedPort2 = await getUnusedLoopbackPort();
    const closedEmuRes = runViteCommand(
      ["--mode", "development", "--port", "0"],
      {
        VITE_EMULATOR_HOST: "127.0.0.1",
        VITE_FIRESTORE_EMULATOR_PORT: String(closedPort1),
        VITE_AUTH_EMULATOR_PORT: String(closedPort2),
      },
      15000
    );
    assert.notEqual(
      closedEmuRes.status,
      0,
      "Dev mode MUST fail when Firebase Emulators are not reachable"
    );
    assert.ok(
      closedEmuRes.combined.includes("Firestore Emulator") ||
        closedEmuRes.combined.includes("Auth Emulator"),
      `Unexpected output for unreachable emulator:\n${closedEmuRes.combined.slice(-800)}`
    );

    // 8c. Loopback emulator listeners active -> dev build uses demo-shubbaki-local with ZERO production config
    // NEW-04: إنشاء كلا الخادمين والمجلد المؤقت داخل try/finally آمن يضمن إغلاق الأول لو فشل فتح الثاني
    let devTempOut: string | null = null;
    try {
      await withManagedLoopbackPair(async ({ emuFs, emuAuth }) => {
        devTempOut = createTempDir("shubbaki-dev-emu-test-");
        const okDevRes = runViteBuild(["--mode", "development", "--outDir", devTempOut], {
          VITE_EMULATOR_HOST: "127.0.0.1",
          VITE_FIRESTORE_EMULATOR_PORT: String(emuFs.port),
          VITE_AUTH_EMULATOR_PORT: String(emuAuth.port),
        });
        assert.equal(
          okDevRes.status,
          0,
          `Expected dev emulator build to succeed when emulators listen, got ${okDevRes.status}:\n${okDevRes.combined.slice(-1200)}`
        );
        const devHtml = fs.readFileSync(path.join(devTempOut, "index.html"), "utf8");
        assert.ok(
          devHtml.includes("demo-shubbaki-local"),
          "Local dev emulator bundle must use demo-shubbaki-local"
        );
        // Confirm ZERO production identifiers leaked into dev emulator bundle
        scanOutputDirectoryForProductionLeakage(devTempOut, PROD_CONFIG);
      });
    } finally {
      if (devTempOut) {
        fs.rmSync(devTempOut, { recursive: true, force: true });
      }
    }

    // 8d. Explicit VITE_ALLOW_PROD_IN_DEV="true" prints loud warning
    const devProdTempOut = createTempDir("shubbaki-dev-prod-optin-test-");
    try {
      const optInRes = runViteBuild(["--mode", "development", "--outDir", devProdTempOut], {
        VITE_ALLOW_PROD_IN_DEV: "true",
      });
      assert.equal(
        optInRes.status,
        0,
        `Expected explicit VITE_ALLOW_PROD_IN_DEV=true dev build to exit 0:\n${optInRes.combined.slice(-1000)}`
      );
      assert.ok(
        optInRes.combined.includes("VITE_ALLOW_PROD_IN_DEV=true"),
        "Explicit prod-in-dev opt-in must print a prominent security warning"
      );
    } finally {
      fs.rmSync(devProdTempOut, { recursive: true, force: true });
    }
  });

  // 9. F-02 Tests: Protected Staging deploy script (never deploys, rejects prod/missing, passes explicit --project)
  await runTest("9. F-02: deploy:staging script rejects prod/missing/mismatched & passes explicit --project", () => {
    // Missing env vars -> fails closed
    assertThrowsConfigError(
      () => prepareStagingDeployPlan({ rootDir: ROOT_DIR, envOverride: {}, cliArgs: ["--dry-run"] }),
      "STAGING_MODE_MISMATCH"
    );

    // Placeholder env vars -> fails closed
    assertThrowsConfigError(
      () =>
        prepareStagingDeployPlan({
          rootDir: ROOT_DIR,
          envOverride: {
            ...SYNTHETIC_STAGING_ENV,
            VITE_FIREBASE_PROJECT_ID: "<STAGING_FIREBASE_PROJECT_ID>",
          },
          cliArgs: ["--dry-run"],
        }),
      "PLACEHOLDER_VALUE"
    );

    // Production projectId in env -> fails closed
    assertThrowsConfigError(
      () =>
        prepareStagingDeployPlan({
          rootDir: ROOT_DIR,
          envOverride: {
            ...SYNTHETIC_STAGING_ENV,
            VITE_FIREBASE_PROJECT_ID: PROD_CONFIG.projectId,
            VITE_FIREBASE_AUTH_DOMAIN: `${PROD_CONFIG.projectId}.firebaseapp.com`,
            VITE_FIREBASE_STORAGE_BUCKET: `${PROD_CONFIG.projectId}.firebasestorage.app`,
          },
          cliArgs: ["--dry-run"],
        }),
      "STAGING_POINTS_TO_PRODUCTION"
    );

    // Production projectId via --project flag -> fails closed
    assertThrowsConfigError(
      () =>
        prepareStagingDeployPlan({
          rootDir: ROOT_DIR,
          envOverride: SYNTHETIC_STAGING_ENV,
          cliArgs: ["--dry-run", "--project", PROD_CONFIG.projectId],
        }),
      "STAGING_MODE_MISMATCH"
    );

    // Mismatched database ID vs firebase.staging.json -> fails closed
    assertThrowsConfigError(
      () =>
        prepareStagingDeployPlan({
          rootDir: ROOT_DIR,
          envOverride: {
            ...SYNTHETIC_STAGING_ENV,
            VITE_FIREBASE_DATABASE_ID: "other-staging-db",
          },
          cliArgs: ["--dry-run"],
        }),
      "STAGING_MODE_MISMATCH"
    );

    // Disallowed --only target -> fails closed
    assertThrowsConfigError(
      () =>
        prepareStagingDeployPlan({
          rootDir: ROOT_DIR,
          envOverride: SYNTHETIC_STAGING_ENV,
          cliArgs: ["--dry-run", "--only", "functions"],
        }),
      "INVALID_FIELD_FORMAT"
    );

    // Valid isolated staging env -> builds safe CLI args with explicit --project and --config
    const plan = prepareStagingDeployPlan({
      rootDir: ROOT_DIR,
      envOverride: SYNTHETIC_STAGING_ENV,
      cliArgs: ["--dry-run", "--only", "hosting"],
    });
    assert.equal(plan.targetProjectId, SYNTHETIC_STAGING_CONFIG.projectId);
    assert.equal(plan.stagingConfigFile, "firebase.staging.json");
    assert.deepEqual(plan.firebaseCliArgs, [
      "deploy",
      "--project",
      SYNTHETIC_STAGING_CONFIG.projectId,
      "--config",
      "firebase.staging.json",
      "--only",
      "hosting",
      "--non-interactive",
    ]);

    // End-to-end CLI dry-run invocation via tsx (zero actual deployment)
    const tsxBin = path.join(ROOT_DIR, "node_modules", ".bin", "tsx");
    const dryRunOk = spawnSync(tsxBin, ["scripts/deploy-staging.ts", "--dry-run"], {
      cwd: ROOT_DIR,
      env: buildCleanViteProcessEnv(SYNTHETIC_STAGING_ENV),
      encoding: "utf8",
    });
    assert.equal(dryRunOk.status, 0, `deploy-staging --dry-run failed:\n${dryRunOk.stderr}`);
    assert.ok(dryRunOk.stdout.includes(SYNTHETIC_STAGING_CONFIG.projectId));
    assert.ok(dryRunOk.stdout.includes("firebase.staging.json"));

    const dryRunFail = spawnSync(tsxBin, ["scripts/deploy-staging.ts", "--dry-run"], {
      cwd: ROOT_DIR,
      env: buildCleanViteProcessEnv({}),
      encoding: "utf8",
    });
    assert.notEqual(dryRunFail.status, 0, "deploy-staging --dry-run MUST fail without staging env");

    // Verify .firebaserc has no premature staging alias
    const rc = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, ".firebaserc"), "utf8"));
    assert.equal(rc.projects?.staging, undefined, ".firebaserc must not add staging alias prematurely");
  });

  // 10. F-03 Tests: Reject ANY non-empty VITE_FIREBASE_* or mismatched VITE_APP_ENV outside staging
  await runTest("10. F-03: non-staging build & dev reject VITE_FIREBASE_* and mismatched VITE_APP_ENV", () => {
    // Unit checks
    assertThrowsConfigError(
      () =>
        assertNoStagingVarsOutsideStagingMode(
          { VITE_FIREBASE_PROJECT_ID: "shubbaki-staging-iso-test" },
          "production"
        ),
      "STAGING_VARS_IN_NON_STAGING_MODE"
    );
    assertThrowsConfigError(
      () => assertNoStagingVarsOutsideStagingMode({ VITE_APP_ENV: "staging" }, "development"),
      "STAGING_MODE_MISMATCH"
    );
    assertThrowsConfigError(
      () => assertNoStagingVarsOutsideStagingMode({ VITE_APP_ENV: "production" }, "development"),
      "STAGING_MODE_MISMATCH"
    );
    assertThrowsConfigError(
      () => assertNoStagingVarsOutsideStagingMode({ VITE_APP_ENV: "development" }, "production"),
      "STAGING_MODE_MISMATCH"
    );

    const tmpOut = createTempDir("shubbaki-f03-test-");
    try {
      // 10a. Production build with staging VITE_FIREBASE_* (without --mode staging and without VITE_APP_ENV)
      const prodWithFirebaseVars = runViteBuild(["--outDir", tmpOut], {
        VITE_FIREBASE_PROJECT_ID: SYNTHETIC_STAGING_CONFIG.projectId,
      });
      assert.notEqual(
        prodWithFirebaseVars.status,
        0,
        "Production build MUST fail when VITE_FIREBASE_* vars are present"
      );
      assert.ok(
        prodWithFirebaseVars.combined.includes("VITE_FIREBASE_PROJECT_ID"),
        `Expected VITE_FIREBASE_PROJECT_ID error:\n${prodWithFirebaseVars.combined.slice(-800)}`
      );

      // 10b. Production build with VITE_APP_ENV="staging"
      const prodWithStagingEnv = runViteBuild(["--outDir", tmpOut], {
        VITE_APP_ENV: "staging",
      });
      assert.notEqual(
        prodWithStagingEnv.status,
        0,
        "Production build MUST reject VITE_APP_ENV=staging"
      );

      // 10c. Production build with VITE_APP_ENV="development"
      const prodWithDevEnv = runViteBuild(["--outDir", tmpOut], {
        VITE_APP_ENV: "development",
      });
      assert.notEqual(
        prodWithDevEnv.status,
        0,
        "Production build MUST reject mismatched VITE_APP_ENV=development"
      );

      // 10d. Local dev (even with VITE_ALLOW_PROD_IN_DEV=true) MUST reject VITE_FIREBASE_*
      const devWithFirebaseVars = runViteBuild(["--mode", "development", "--outDir", tmpOut], {
        VITE_ALLOW_PROD_IN_DEV: "true",
        VITE_FIREBASE_API_KEY: SYNTHETIC_STAGING_CONFIG.apiKey,
      });
      assert.notEqual(
        devWithFirebaseVars.status,
        0,
        "Dev mode MUST reject VITE_FIREBASE_* vars"
      );
      assert.ok(
        devWithFirebaseVars.combined.includes("VITE_FIREBASE_API_KEY"),
        `Expected VITE_FIREBASE_API_KEY error:\n${devWithFirebaseVars.combined.slice(-800)}`
      );

      // 10e. Local dev with incompatible VITE_APP_ENV="production"
      const devWithProdAppEnv = runViteBuild(["--mode", "development", "--outDir", tmpOut], {
        VITE_ALLOW_PROD_IN_DEV: "true",
        VITE_APP_ENV: "production",
      });
      assert.notEqual(
        devWithProdAppEnv.status,
        0,
        "Dev mode MUST reject mismatched VITE_APP_ENV=production"
      );
    } finally {
      fs.rmSync(tmpOut, { recursive: true, force: true });
    }
  });

  // 11. Config templates & ignore rules sanity
  await runTest("11. firebase.staging.json, .env.staging.example, .env.example, and .gitignore are clean", () => {
    const stagingJsonText = fs.readFileSync(path.join(ROOT_DIR, "firebase.staging.json"), "utf8");
    const stagingJson = JSON.parse(stagingJsonText);
    assert.equal(stagingJson.hosting.public, "dist-staging");
    assert.equal(stagingJson.firestore.database, "(default)");
    assert.equal(stagingJson.firestore.rules, "firestore.rules");
    assert.equal(stagingJsonText.includes(PROD_CONFIG.projectId), false);
    assert.equal(stagingJsonText.includes(PROD_CONFIG.firestoreDatabaseId), false);

    const envExample = fs.readFileSync(path.join(ROOT_DIR, ".env.staging.example"), "utf8");
    assert.ok(/^VITE_APP_ENV="?staging"?$/m.test(envExample));
    assert.equal(envExample.includes(PROD_CONFIG.projectId), false);
    assert.equal(envExample.includes(PROD_CONFIG.firestoreDatabaseId), false);
    assert.equal(envExample.includes(PROD_CONFIG.apiKey), false);

    const rootEnvExample = fs.readFileSync(path.join(ROOT_DIR, ".env.example"), "utf8");
    assert.ok(rootEnvExample.includes("VITE_EMULATOR_HOST"));
    assert.ok(rootEnvExample.includes("VITE_ALLOW_PROD_IN_DEV"));
    assert.equal(rootEnvExample.includes(PROD_CONFIG.projectId), false);
    assert.equal(rootEnvExample.includes(PROD_CONFIG.apiKey), false);

    const gitignore = fs.readFileSync(path.join(ROOT_DIR, ".gitignore"), "utf8");
    assert.ok(/^\s*dist-staging\/\s*$/m.test(gitignore), ".gitignore must ignore dist-staging/");
    assert.ok(/^\s*dev-dist\/\s*$/m.test(gitignore), ".gitignore must ignore dev-dist/");
    assert.ok(/^\s*\.aistudio\/\s*$/m.test(gitignore), ".gitignore must ignore .aistudio/");
    assert.ok(/^\s*\/tmp\/\s*$/m.test(gitignore), ".gitignore must ignore root /tmp/");
    assert.ok(/^\s*\/workspace\/\s*$/m.test(gitignore), ".gitignore must ignore root /workspace/");
  });

  // 12. F-07 Isolated Production Build Compatibility (NEVER overwrites real dist/)
  await runTest("12. F-07: Production build succeeds into isolated temp outDir without touching real dist/", () => {
    const realDistIndex = path.join(ROOT_DIR, "dist", "index.html");
    const mtimeBefore = fs.existsSync(realDistIndex)
      ? fs.statSync(realDistIndex).mtimeMs
      : null;

    const tempProdOut = createTempDir("shubbaki-prod-build-test-");
    try {
      const res = runViteBuild(["--outDir", tempProdOut]);
      assert.equal(
        res.status,
        0,
        `Expected production vite build to exit 0, got ${res.status}:\n${res.combined.slice(-1200)}`
      );
      const prodIndexPath = path.join(tempProdOut, "index.html");
      assert.ok(fs.existsSync(prodIndexPath), "temp prod index.html must exist");
      const prodHtml = fs.readFileSync(prodIndexPath, "utf8");
      assert.ok(
        prodHtml.includes(PROD_CONFIG.projectId),
        "Production build must retain production projectId"
      );
      assert.ok(
        prodHtml.includes(PROD_CONFIG.firestoreDatabaseId),
        "Production build must retain production firestoreDatabaseId"
      );

      // Verify real dist/ was NOT modified
      const mtimeAfter = fs.existsSync(realDistIndex)
        ? fs.statSync(realDistIndex).mtimeMs
        : null;
      assert.equal(mtimeAfter, mtimeBefore, "Test MUST NOT overwrite real dist/ directory");
    } finally {
      fs.rmSync(tempProdOut, { recursive: true, force: true });
    }
  });

  // 13. Staging build fail-closed tests: missing env, missing field, placeholder, production values
  await runTest("13. Staging build FAILS (non-zero) on missing, placeholder, or production identifiers", () => {
    const missingEnvRes = runViteBuild(["--mode", "staging"], {});
    assert.notEqual(missingEnvRes.status, 0);

    const missingKeyRes = runViteBuild(["--mode", "staging"], {
      ...SYNTHETIC_STAGING_ENV,
      VITE_FIREBASE_API_KEY: "",
    });
    assert.notEqual(missingKeyRes.status, 0);

    const placeholderRes = runViteBuild(["--mode", "staging"], {
      ...SYNTHETIC_STAGING_ENV,
      VITE_FIREBASE_PROJECT_ID: "<STAGING_FIREBASE_PROJECT_ID>",
    });
    assert.notEqual(placeholderRes.status, 0);

    const prodProjectRes = runViteBuild(["--mode", "staging"], {
      ...SYNTHETIC_STAGING_ENV,
      VITE_FIREBASE_PROJECT_ID: PROD_CONFIG.projectId,
      VITE_FIREBASE_AUTH_DOMAIN: `${PROD_CONFIG.projectId}.firebaseapp.com`,
      VITE_FIREBASE_STORAGE_BUCKET: `${PROD_CONFIG.projectId}.firebasestorage.app`,
    });
    assert.notEqual(prodProjectRes.status, 0);

    const prodDbRes = runViteBuild(["--mode", "staging"], {
      ...SYNTHETIC_STAGING_ENV,
      VITE_FIREBASE_DATABASE_ID: PROD_CONFIG.firestoreDatabaseId,
    });
    assert.notEqual(prodDbRes.status, 0);

    const prodApiKeyRes = runViteBuild(["--mode", "staging"], {
      ...SYNTHETIC_STAGING_ENV,
      VITE_FIREBASE_API_KEY: PROD_CONFIG.apiKey,
    });
    assert.notEqual(prodApiKeyRes.status, 0);

    const prodSenderRes = runViteBuild(["--mode", "staging"], {
      ...SYNTHETIC_STAGING_ENV,
      VITE_FIREBASE_MESSAGING_SENDER_ID: PROD_CONFIG.messagingSenderId,
    });
    assert.notEqual(prodSenderRes.status, 0);
  });

  // 14. F-05 Negative Leakage Tests (disk scanner on manifest/sw/map/html + real Vite build abort on leakage)
  await runTest("14. F-05 negative: leakage in manifest/sw/source-map/messagingSenderId aborts scan & build", () => {
    const forbidden = buildForbiddenProductionLiterals(PROD_CONFIG);
    assert.ok(
      forbidden.some((item) => item.label === "messagingSenderId" && item.value === PROD_CONFIG.messagingSenderId),
      "messagingSenderId MUST be in forbidden production literals list"
    );

    // 14a. Scanner negative tests across manifest.webmanifest, sw.js, app.js.map, index.html
    const leakCases: Array<{ file: string; leakedValue: string }> = [
      { file: "manifest.webmanifest", leakedValue: PROD_CONFIG.projectId },
      { file: "sw.js", leakedValue: PROD_CONFIG.apiKey },
      { file: "assets/app.js.map", leakedValue: PROD_CONFIG.messagingSenderId },
      { file: "index.html", leakedValue: PROD_CONFIG.firestoreDatabaseId },
    ];
    for (const c of leakCases) {
      const fakeDir = createTempDir("shubbaki-leak-scan-");
      try {
        const target = path.join(fakeDir, c.file);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, `/* synthetic test file containing ${c.leakedValue} */`, "utf8");
        assertThrowsConfigError(
          () => scanOutputDirectoryForProductionLeakage(fakeDir, PROD_CONFIG),
          "STAGING_LEAKAGE_DETECTED"
        );
      } finally {
        fs.rmSync(fakeDir, { recursive: true, force: true });
      }
    }

    // 14b. Real Vite Staging Build negative test: inject production messagingSenderId via measurementId -> build MUST FAIL
    const leakedBuildOut = createTempDir("shubbaki-leaked-staging-build-");
    try {
      const leakedRes = runViteBuild(["--mode", "staging", "--outDir", leakedBuildOut], {
        ...SYNTHETIC_STAGING_ENV,
        VITE_FIREBASE_MEASUREMENT_ID: `G-${PROD_CONFIG.messagingSenderId}`,
      });
      assert.notEqual(
        leakedRes.status,
        0,
        "Staging build MUST FAIL when production messagingSenderId leaks into emitted bundle"
      );
      assert.ok(
        leakedRes.combined.includes("messagingSenderId") ||
          leakedRes.combined.includes("Fail-Closed"),
        `Expected leakage detection error:\n${leakedRes.combined.slice(-800)}`
      );
    } finally {
      fs.rmSync(leakedBuildOut, { recursive: true, force: true });
    }
  });

  // 15. F-05 / NEW-02 / NEW-04 Positive Staging Build into isolated os.tmpdir() (NEVER touches real dist/ or dist-staging/)
  await runTest("15. NEW-02/NEW-04: build:staging (+PWA +sourcemap) scans all artifacts in os.tmpdir() without touching dist/ or dist-staging/", () => {
    const realDistDir = path.join(ROOT_DIR, "dist");
    const realDistStagingDir = path.join(ROOT_DIR, "dist-staging");
    const distBefore = snapshotDirState(realDistDir);
    const distStagingBefore = snapshotDirState(realDistStagingDir);

    const tempStagingOut = createTempDir("shubbaki-staging-build-test-");
    try {
      const res = runBuildStagingCli(["--outDir", tempStagingOut, "--sourcemap"], SYNTHETIC_STAGING_ENV);
      assert.equal(
        res.status,
        0,
        `Expected deterministic build:staging to exit 0, got ${res.status}:\n${res.combined.slice(-1200)}`
      );

      const stagingIndexPath = path.join(tempStagingOut, "index.html");
      assert.ok(fs.existsSync(stagingIndexPath), "temp staging index.html must exist");

      const stagingHtml = fs.readFileSync(stagingIndexPath, "utf8");
      assert.ok(stagingHtml.includes(SYNTHETIC_STAGING_CONFIG.projectId));
      assert.ok(stagingHtml.includes(SYNTHETIC_STAGING_CONFIG.authDomain));
      assert.ok(stagingHtml.includes(SYNTHETIC_STAGING_CONFIG.apiKey));

      // Confirm VitePWA artifacts (index.html, manifest.webmanifest, sw.js, workbox-*.js) all exist & pass scan
      const { scannedFiles } = scanOutputDirectoryForProductionLeakage(tempStagingOut, PROD_CONFIG, {
        requirePwaArtifacts: true,
      });
      assert.ok(scannedFiles.includes("index.html"), "Scanned files must include index.html");
      assert.ok(
        scannedFiles.includes("manifest.webmanifest"),
        "Scanned files must include manifest.webmanifest"
      );
      assert.ok(scannedFiles.includes("sw.js"), "Scanned files must include sw.js");
      assert.ok(
        scannedFiles.some((f) => /(^|\/)workbox-[^/]+\.js$/i.test(f)),
        "Scanned files must include workbox-*.js"
      );

      // Verify pre-existing real dist/ and dist-staging/ were NEVER touched or deleted
      assert.deepEqual(
        snapshotDirState(realDistDir),
        distBefore,
        "Test MUST NOT modify or delete real dist/"
      );
      assert.deepEqual(
        snapshotDirState(realDistStagingDir),
        distStagingBefore,
        "Test MUST NOT modify or delete real dist-staging/"
      );
    } finally {
      fs.rmSync(tempStagingOut, { recursive: true, force: true });
    }
  });

  // 16. NEW-01: Explicit Vite Mode Allowlist + Dev Server Production Block + Safe vite preview
  await runTest("16. NEW-01: Mode allowlist rejects typos, blocks vite dev --mode production, and preserves vite preview", async () => {
    const disallowedModes = ["dev", "stag", "local", "qa", "preview", "prod", "test", ""];

    // 16a. Unit checks on assertAllowedAppMode & resolveProdEnvironment
    assert.equal(assertAllowedAppMode("development"), "development");
    assert.equal(assertAllowedAppMode("staging"), "staging");
    assert.equal(assertAllowedAppMode("production"), "production");

    for (const badMode of disallowedModes) {
      assertThrowsConfigError(() => assertAllowedAppMode(badMode), "INVALID_APP_MODE");
      assertThrowsConfigError(() => resolveProdEnvironment({ MODE: badMode }), "INVALID_APP_MODE");
    }

    // 16b. Real Vite dev server rejects every non-allowlisted mode typo
    for (const badMode of ["dev", "stag", "local", "qa", "preview"]) {
      const devRes = runViteCommand(["--mode", badMode, "--port", "0"], {}, 15000);
      assert.notEqual(
        devRes.status,
        0,
        `vite --mode ${badMode} MUST fail with non-zero exit`
      );
      assert.ok(
        devRes.combined.includes("mode=") || devRes.combined.includes("Fail-Closed"),
        `Expected INVALID_APP_MODE message for vite --mode ${badMode}:\n${devRes.combined.slice(-600)}`
      );
    }

    // 16c. Real Vite build rejects non-allowlisted modes and creates no output
    const badBuildOut = createTempDir("shubbaki-bad-mode-build-");
    try {
      for (const badMode of ["dev", "stag", "local", "qa", "preview"]) {
        const buildRes = runViteBuild(["--mode", badMode, "--outDir", badBuildOut]);
        assert.notEqual(
          buildRes.status,
          0,
          `vite build --mode ${badMode} MUST fail with non-zero exit`
        );
      }
      assert.equal(
        fs.existsSync(path.join(badBuildOut, "index.html")),
        false,
        "Rejected mode builds MUST NOT emit index.html"
      );
    } finally {
      fs.rmSync(badBuildOut, { recursive: true, force: true });
    }

    // 16d. Block vite dev server bypass using --mode production without literal VITE_ALLOW_PROD_IN_DEV="true"
    const devProdBypassCases: Array<Record<string, string>> = [
      {},
      { VITE_ALLOW_PROD_IN_DEV: "false" },
      { VITE_ALLOW_PROD_IN_DEV: "1" },
    ];
    for (const envCase of devProdBypassCases) {
      const bypassRes = runViteCommand(["--mode", "production", "--port", "0"], envCase, 15000);
      assert.notEqual(
        bypassRes.status,
        0,
        `vite --mode production MUST fail without VITE_ALLOW_PROD_IN_DEV="true" (env=${JSON.stringify(envCase)})`
      );
      assert.ok(
        bypassRes.combined.includes("VITE_ALLOW_PROD_IN_DEV") ||
          bypassRes.combined.includes("Fail-Closed"),
        `Expected DEV_PROD_ACCESS_DENIED message:\n${bypassRes.combined.slice(-600)}`
      );
    }

    // 16e. vite preview rejects unauthorized modes (--mode dev / --mode preview)
    for (const badMode of ["dev", "preview"]) {
      const badPreviewRes = runViteCommand(["preview", "--mode", badMode, "--port", "0"], {}, 15000);
      assert.notEqual(
        badPreviewRes.status,
        0,
        `vite preview --mode ${badMode} MUST fail with non-zero exit`
      );
    }

    // 16f. Positive isolated test: `vite preview` works cleanly without VITE_ALLOW_PROD_IN_DEV and without touching production
    const previewTmpDir = createTempDir("shubbaki-vite-preview-test-");
    const previewMarker = `SHUBBAKI_ISOLATED_PREVIEW_OK_${Date.now()}`;
    let previewProc: ReturnType<typeof spawn> | null = null;
    try {
      fs.writeFileSync(
        path.join(previewTmpDir, "index.html"),
        `<!doctype html><html><body><h1>${previewMarker}</h1></body></html>`,
        "utf8"
      );
      const viteBin = path.join(ROOT_DIR, "node_modules", ".bin", "vite");
      previewProc = spawn(
        viteBin,
        ["preview", "--outDir", previewTmpDir, "--host", "127.0.0.1", "--port", "0", "--strictPort=false"],
        {
          cwd: ROOT_DIR,
          env: buildCleanViteProcessEnv({}),
          stdio: ["ignore", "pipe", "pipe"],
        }
      );

      const previewUrl = await new Promise<string>((resolve, reject) => {
        let output = "";
        const timer = setTimeout(() => {
          reject(new Error(`Timed out waiting for vite preview URL. Output:\n${output}`));
        }, 15000);

        const onData = (chunk: Buffer | string) => {
          output += chunk.toString();
          const clean = output.replace(/\x1B\[[0-9;]*m/g, "");
          const match = clean.match(/http:\/\/127\.0\.0\.1:(\d+)\/?/);
          if (match) {
            clearTimeout(timer);
            resolve(`http://127.0.0.1:${match[1]}/`);
          }
        };

        previewProc!.stdout?.on("data", onData);
        previewProc!.stderr?.on("data", onData);
        previewProc!.once("exit", (code) => {
          clearTimeout(timer);
          reject(new Error(`vite preview exited prematurely (code=${code}). Output:\n${output}`));
        });
      });

      const resp = await httpGetText(previewUrl);
      assert.equal(resp.statusCode, 200, "vite preview must serve HTTP 200");
      assert.ok(
        resp.body.includes(previewMarker),
        "vite preview must serve the isolated temp HTML without error"
      );
    } finally {
      if (previewProc && previewProc.exitCode === null) {
        previewProc.kill("SIGTERM");
        await new Promise<void>((resolve) => {
          const killTimer = setTimeout(() => {
            if (previewProc && previewProc.exitCode === null) {
              previewProc.kill("SIGKILL");
            }
            resolve();
          }, 3000);
          previewProc!.once("exit", () => {
            clearTimeout(killTimer);
            resolve();
          });
        });
      }
      fs.rmSync(previewTmpDir, { recursive: true, force: true });
    }
  });

  // 17. NEW-02: Deterministic Post-Build Verification (build:staging CLI guards + Workbox/SW/manifest leakage cleanup)
  await runTest("17. NEW-02: build:staging enforces deterministic post-PWA scan & deletes contaminated output on leakage", () => {
    // 17a. CLI arg guards in scripts/build-staging.ts
    assertThrowsConfigError(
      () => parseStagingBuildCliArgs(["--mode", "production"], ROOT_DIR),
      "INVALID_APP_MODE"
    );
    assertThrowsConfigError(
      () => parseStagingBuildCliArgs(["--mode=dev"], ROOT_DIR),
      "INVALID_APP_MODE"
    );
    assertThrowsConfigError(
      () => parseStagingBuildCliArgs(["--outDir", "dist"], ROOT_DIR),
      "UNSAFE_OUTPUT_DIR"
    );
    assertThrowsConfigError(
      () => parseStagingBuildCliArgs(["--unknown-flag"], ROOT_DIR),
      "INVALID_FIELD_FORMAT"
    );

    // 17b. Scanner with requirePwaArtifacts rejects incomplete PWA output & detects workbox-*.js leakage
    const incompleteDir = createTempDir("shubbaki-pwa-incomplete-");
    try {
      fs.writeFileSync(path.join(incompleteDir, "index.html"), "<html></html>", "utf8");
      fs.writeFileSync(path.join(incompleteDir, "manifest.webmanifest"), "{}", "utf8");
      // Missing sw.js and workbox-*.js -> MUST FAIL
      assertThrowsConfigError(
        () =>
          scanOutputDirectoryForProductionLeakage(incompleteDir, PROD_CONFIG, {
            requirePwaArtifacts: true,
          }),
        "STAGING_LEAKAGE_DETECTED"
      );

      // Add clean sw.js + leaked workbox-*.js -> MUST FAIL
      fs.writeFileSync(path.join(incompleteDir, "sw.js"), "// clean sw", "utf8");
      fs.writeFileSync(
        path.join(incompleteDir, "workbox-9999abcd.js"),
        `/* leaked ${PROD_CONFIG.apiKey} */`,
        "utf8"
      );
      assertThrowsConfigError(
        () =>
          scanOutputDirectoryForProductionLeakage(incompleteDir, PROD_CONFIG, {
            requirePwaArtifacts: true,
          }),
        "STAGING_LEAKAGE_DETECTED"
      );
    } finally {
      fs.rmSync(incompleteDir, { recursive: true, force: true });
    }

    // 17c. End-to-end build:staging negative leakage test: contaminated bundle MUST FAIL and leave NO output dir on disk
    const leakedStagingOut = createTempDir("shubbaki-build-staging-leak-");
    try {
      const leakRes = runBuildStagingCli(["--outDir", leakedStagingOut], {
        ...SYNTHETIC_STAGING_ENV,
        VITE_FIREBASE_MEASUREMENT_ID: `G-${PROD_CONFIG.messagingSenderId}`,
      });
      assert.notEqual(
        leakRes.status,
        0,
        "build:staging MUST fail when production value leaks into bundle"
      );
      assert.equal(
        fs.existsSync(leakedStagingOut),
        false,
        "build:staging MUST delete contaminated output directory so no deployable bundle remains"
      );
    } finally {
      fs.rmSync(leakedStagingOut, { recursive: true, force: true });
    }
  });

  // 18. NEW-03: measurementId placeholder validation (optional when empty, valid allowed, placeholders rejected)
  await runTest("18. NEW-03: measurementId remains optional when empty, accepts valid IDs, rejects placeholders", () => {
    // Empty / absent measurementId -> PASS
    const emptyCfg = extractStagingConfigFromEnv({
      ...SYNTHETIC_STAGING_ENV,
      VITE_FIREBASE_MEASUREMENT_ID: "",
    });
    assert.equal(emptyCfg.measurementId, "");

    const omittedEnv = { ...SYNTHETIC_STAGING_ENV };
    delete omittedEnv.VITE_FIREBASE_MEASUREMENT_ID;
    const omittedCfg = extractStagingConfigFromEnv(omittedEnv);
    assert.equal(omittedCfg.measurementId, "");

    // Valid measurementId -> PASS
    const validCfg = extractStagingConfigFromEnv({
      ...SYNTHETIC_STAGING_ENV,
      VITE_FIREBASE_MEASUREMENT_ID: "G-STAGING9876",
    });
    assert.equal(validCfg.measurementId, "G-STAGING9876");

    // Placeholder measurementId values -> FAIL with PLACEHOLDER_VALUE
    const placeholders = [
      "<STAGING_MEASUREMENT_ID>",
      "your_measurement_id",
      "replace_measurement_id",
      "placeholder-measurement",
      "example_measurement_id",
      "changeme",
      "todo measurement",
    ];
    for (const ph of placeholders) {
      assertThrowsConfigError(
        () =>
          extractStagingConfigFromEnv({
            ...SYNTHETIC_STAGING_ENV,
            VITE_FIREBASE_MEASUREMENT_ID: ph,
          }),
        "PLACEHOLDER_VALUE"
      );
      assertThrowsConfigError(
        () =>
          validateFirebaseConfig(
            {
              ...SYNTHETIC_STAGING_CONFIG,
              measurementId: ph,
            },
            "production"
          ),
        "PLACEHOLDER_VALUE"
      );
    }

    // End-to-end build:staging rejects placeholder measurementId without creating output
    const phOut = path.join(os.tmpdir(), `shubbaki-ph-mid-${Date.now()}`);
    try {
      const phRes = runBuildStagingCli(["--outDir", phOut], {
        ...SYNTHETIC_STAGING_ENV,
        VITE_FIREBASE_MEASUREMENT_ID: "<STAGING_MEASUREMENT_ID>",
      });
      assert.notEqual(phRes.status, 0, "build:staging MUST fail on placeholder measurementId");
      assert.equal(
        fs.existsSync(phOut),
        false,
        "Pre-build validation failure must not create output directory"
      );
    } finally {
      fs.rmSync(phOut, { recursive: true, force: true });
    }
  });

  // 19. NEW-04: Safe resource cleanup on port-setup failure and build failure
  await runTest("19. NEW-04: Resource cleanup closes first loopback server if second fails & cleans temp dir on error", async () => {
    let firstServerRef: net.Server | null = null;
    let caughtPortError: unknown = null;

    try {
      await withManagedLoopbackPair(
        async () => {
          throw new Error("Should not reach body when second port fails");
        },
        async () => {
          const opened = await startEphemeralLoopbackServer();
          firstServerRef = opened.server;
          assert.equal(opened.server.listening, true);
          return opened;
        },
        async () => {
          throw new Error("Simulated second port bind failure (EADDRINUSE)");
        }
      );
    } catch (err) {
      caughtPortError = err;
    }

    assert.ok(caughtPortError instanceof Error, "Simulated port bind failure must propagate");
    assert.ok(firstServerRef !== null, "First loopback server must have been opened");
    assert.equal(
      (firstServerRef as net.Server).listening,
      false,
      "First loopback server MUST be closed cleanly when opening second server fails"
    );

    // Temp directory cleanup when build throws
    const realDistDir = path.join(ROOT_DIR, "dist");
    const realDistStagingDir = path.join(ROOT_DIR, "dist-staging");
    const distBefore = snapshotDirState(realDistDir);
    const distStagingBefore = snapshotDirState(realDistStagingDir);

    let tempWorkDir: string | null = null;
    let buildErrCaught = false;
    try {
      tempWorkDir = createTempDir("shubbaki-cleanup-on-fail-");
      fs.writeFileSync(path.join(tempWorkDir, "partial.txt"), "partial", "utf8");
      throw new Error("Simulated build failure");
    } catch {
      buildErrCaught = true;
    } finally {
      if (tempWorkDir) {
        fs.rmSync(tempWorkDir, { recursive: true, force: true });
      }
    }

    assert.equal(buildErrCaught, true);
    assert.equal(fs.existsSync(tempWorkDir!), false, "Temp dir MUST be removed in finally");
    assert.deepEqual(snapshotDirState(realDistDir), distBefore);
    assert.deepEqual(snapshotDirState(realDistStagingDir), distStagingBefore);
  });

  // 20. PC-02: Strict Path Confinement & Anti-Symlink Traversal Guard (both build-staging.ts & vite.config.ts independently)
  await runTest("20. PC-02: Path confinement rejects protected/external/symlink outDirs in both build-staging.ts and vite.config.ts without deleting anything", () => {
    const srcDir = path.join(ROOT_DIR, "src");
    const scriptsDir = path.join(ROOT_DIR, "scripts");
    const realDistDir = path.join(ROOT_DIR, "dist");
    const distBefore = snapshotDirState(realDistDir);
    const srcFilesBefore = walkFiles(srcDir).length;
    const scriptsFilesBefore = walkFiles(scriptsDir).length;

    // 20a. Valid paths accepted: exact dist-staging and direct child of os.tmpdir()
    const allowedDistStaging = assertSafeStagingOutDir("dist-staging", ROOT_DIR);
    assert.equal(allowedDistStaging, path.join(fs.realpathSync(ROOT_DIR), "dist-staging"));

    const validTempDir = createTempDir("shubbaki-pc02-valid-");
    try {
      const allowedTmp = assertSafeStagingOutDir(validTempDir, ROOT_DIR);
      assert.equal(allowedTmp, fs.realpathSync(validTempDir));
    } finally {
      fs.rmSync(validTempDir, { recursive: true, force: true });
    }

    // 20b. Reject all protected/root/parent/external/tmpdir-self/nested paths
    const forbiddenOutDirs = [
      "",
      "   ",
      ".",
      "./",
      "..",
      "../",
      "src",
      "./src",
      "src/config",
      "scripts",
      "tests",
      "public",
      ".git",
      ".github",
      "node_modules",
      "dist",
      ROOT_DIR,
      path.dirname(ROOT_DIR),
      os.tmpdir(),
      path.join(os.tmpdir(), "nested-parent", "child"),
      "/etc",
      "/var",
      "/root",
      "other-project-subdir",
    ];
    for (const badPath of forbiddenOutDirs) {
      assertThrowsConfigError(
        () => assertSafeStagingOutDir(badPath, ROOT_DIR),
        "UNSAFE_OUTPUT_DIR"
      );
      assertThrowsConfigError(
        () => safeRemoveStagingOutDir(badPath, ROOT_DIR),
        "UNSAFE_OUTPUT_DIR"
      );
    }

    // 20c. Symlink Path Traversal protection:
    //      - symlink directly inside os.tmpdir() pointing to protected src/
    //      - symlink parent inside os.tmpdir() pointing to ROOT_DIR
    const symlinkToSrc = path.join(os.tmpdir(), `shubbaki-pc02-symlink-src-${Date.now()}`);
    const symlinkToRoot = path.join(os.tmpdir(), `shubbaki-pc02-symlink-root-${Date.now()}`);
    try {
      fs.symlinkSync(srcDir, symlinkToSrc, "dir");
      fs.symlinkSync(ROOT_DIR, symlinkToRoot, "dir");

      assertThrowsConfigError(
        () => assertSafeStagingOutDir(symlinkToSrc, ROOT_DIR),
        "UNSAFE_OUTPUT_DIR"
      );
      assertThrowsConfigError(
        () => safeRemoveStagingOutDir(symlinkToSrc, ROOT_DIR),
        "UNSAFE_OUTPUT_DIR"
      );
      assertThrowsConfigError(
        () => assertSafeStagingOutDir(path.join(symlinkToRoot, "dist-staging"), ROOT_DIR),
        "UNSAFE_OUTPUT_DIR"
      );

      // End-to-end build:staging CLI rejects dangerous outDirs and symlinks BEFORE Vite runs
      for (const badCliOut of [".", "..", "src", "scripts", "/etc", symlinkToSrc]) {
        const cliRes = runBuildStagingCli(["--outDir", badCliOut], SYNTHETIC_STAGING_ENV);
        assert.notEqual(
          cliRes.status,
          0,
          `build:staging --outDir ${badCliOut} MUST fail with non-zero exit`
        );
      }

      // Independent vite.config.ts guard (bypassing build-staging.ts directly via `vite build --mode staging`)
      for (const badViteOut of [".", "..", "src", "scripts", "/etc", symlinkToSrc]) {
        const directViteRes = runViteBuild(
          ["--mode", "staging", "--outDir", badViteOut],
          SYNTHETIC_STAGING_ENV
        );
        assert.notEqual(
          directViteRes.status,
          0,
          `Direct vite build --mode staging --outDir ${badViteOut} MUST be blocked independently by vite.config.ts`
        );
      }
    } finally {
      if (fs.existsSync(symlinkToSrc) || fs.lstatSync(symlinkToSrc, { throwIfNoEntry: false })) {
        fs.unlinkSync(symlinkToSrc);
      }
      if (fs.existsSync(symlinkToRoot) || fs.lstatSync(symlinkToRoot, { throwIfNoEntry: false })) {
        fs.unlinkSync(symlinkToRoot);
      }
    }

    // 20d. Verify ZERO protected files or directories were deleted or modified
    assert.equal(fs.existsSync(srcDir), true, "src/ MUST remain intact");
    assert.equal(fs.existsSync(scriptsDir), true, "scripts/ MUST remain intact");
    assert.equal(walkFiles(srcDir).length, srcFilesBefore, "src/ file count MUST be unchanged");
    assert.equal(
      walkFiles(scriptsDir).length,
      scriptsFilesBefore,
      "scripts/ file count MUST be unchanged"
    );
    assert.deepEqual(snapshotDirState(realDistDir), distBefore, "dist/ MUST remain untouched");
  });

  // 21. PC-04: deploy:staging rules-only skips Hosting build, enforces rules:lint, and logs Firebase CLI errors
  await runTest("21. PC-04: deploy:staging skips hosting build for --only firestore:rules, enforces rules:lint, and reports CLI errors", () => {
    const rulesOnlyPlan = prepareStagingDeployPlan({
      rootDir: ROOT_DIR,
      envOverride: SYNTHETIC_STAGING_ENV,
      cliArgs: ["--only", "firestore:rules"],
    });
    assert.equal(rulesOnlyPlan.requiresRulesLint, true);
    assert.equal(rulesOnlyPlan.requiresHostingBuild, false);

    const hostingOnlyPlan = prepareStagingDeployPlan({
      rootDir: ROOT_DIR,
      envOverride: SYNTHETIC_STAGING_ENV,
      cliArgs: ["--only", "hosting"],
    });
    assert.equal(hostingOnlyPlan.requiresRulesLint, false);
    assert.equal(hostingOnlyPlan.requiresHostingBuild, true);

    const fullPlan = prepareStagingDeployPlan({
      rootDir: ROOT_DIR,
      envOverride: SYNTHETIC_STAGING_ENV,
      cliArgs: [],
    });
    assert.equal(fullPlan.requiresRulesLint, true);
    assert.equal(fullPlan.requiresHostingBuild, true);

    // 21a. --only firestore:rules runs rules:lint and skips Hosting build completely
    const stepsExecuted: string[] = [];
    executeStagingDeployPlan(rulesOnlyPlan, {
      runRulesLint: () => {
        stepsExecuted.push("rules:lint");
      },
      runHostingBuild: () => {
        stepsExecuted.push("hosting:build");
      },
      runFirebaseDeploy: () => {
        stepsExecuted.push("firebase:deploy");
        return { status: 0 };
      },
    });
    assert.deepEqual(stepsExecuted, ["rules:lint", "firebase:deploy"]);

    // 21b. Failing rules:lint aborts deploy immediately BEFORE hosting build or Firebase CLI
    const stepsOnLintFail: string[] = [];
    assert.throws(
      () =>
        executeStagingDeployPlan(fullPlan, {
          runRulesLint: () => {
            stepsOnLintFail.push("rules:lint");
            throw new Error("firestore.rules lint failed");
          },
          runHostingBuild: () => {
            stepsOnLintFail.push("hosting:build");
          },
          runFirebaseDeploy: () => {
            stepsOnLintFail.push("firebase:deploy");
            return { status: 0 };
          },
        }),
      /firestore\.rules lint failed/
    );
    assert.deepEqual(stepsOnLintFail, ["rules:lint"]);

    // 21c. Firebase CLI spawn error prints deployResult.error.message and throws
    const origErr = console.error;
    let capturedErr = "";
    console.error = (...args: unknown[]) => {
      capturedErr += args.map(String).join(" ");
    };
    try {
      assert.throws(
        () =>
          executeStagingDeployPlan(hostingOnlyPlan, {
            runHostingBuild: () => {},
            runFirebaseDeploy: () => ({
              status: null,
              error: new Error("spawn firebase ENOENT"),
            }),
          }),
        /spawn firebase ENOENT/
      );
      assert.ok(
        capturedErr.includes("spawn firebase ENOENT"),
        "deploy:staging MUST print deployResult.error.message when Firebase CLI fails to spawn"
      );
    } finally {
      console.error = origErr;
    }
  });

  console.log(`\nSummary: ${passed} passed, ${failed} failed.`);
  if (failed > 0) {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error("Unhandled test runner error:", err);
  process.exit(1);
});
