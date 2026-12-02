import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import fs from 'fs';
import net from 'net';
import path from 'path';
import {defineConfig, loadEnv, type Plugin} from 'vite';
import {VitePWA} from 'vite-plugin-pwa';
import {viteSingleFile} from 'vite-plugin-singlefile';
import {
  buildForbiddenProductionLiterals,
  scanOutputDirectoryForProductionLeakage,
  scanTextForProductionLeakage,
} from './scripts/stagingBundleScanner';
import {
  assertSafeStagingOutDir,
  safeRemoveStagingOutDir,
} from './scripts/stagingOutDirGuard';
import {
  assertAllowedAppMode,
  assertNoStagingVarsOutsideStagingMode,
  assertStagingIsolatedFromProduction,
  buildProductionFingerprints,
  extractDevEmulatorConfig,
  extractStagingConfigFromEnv,
  FirebaseEnvironmentConfigError,
  type FirebaseRuntimeConfig,
  type ProductionFingerprintSet,
  validateFirebaseConfig,
} from './src/config/firebaseEnv';

function readProductionConfigFile(rootDir: string): Readonly<FirebaseRuntimeConfig> {
  const prodConfigPath = path.resolve(rootDir, 'firebase-applet-config.json');
  const raw = JSON.parse(fs.readFileSync(prodConfigPath, 'utf8'));
  return validateFirebaseConfig(raw, 'production');
}

function checkLoopbackPortReachable(host: string, port: number, timeoutMs = 600): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.createConnection({host, port});
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => finish(true));
    socket.once('timeout', () => finish(false));
    socket.once('error', () => finish(false));
  });
}

function createFirebaseEnvPrePlugin(params: {
  mode: string;
  rootDir: string;
  prodConfig: Readonly<FirebaseRuntimeConfig>;
  redirectTarget: 'staging' | 'dev_emulator' | null;
}): Plugin {
  const isStaging = params.mode === 'staging';
  const blockProdJson = params.redirectTarget !== null;
  const prodModulePath = path.resolve(params.rootDir, 'src/config/firebaseConfig.prod.ts');
  const targetModulePath =
    params.redirectTarget === 'staging'
      ? path.resolve(params.rootDir, 'src/config/firebaseConfig.staging.ts')
      : params.redirectTarget === 'dev_emulator'
        ? path.resolve(params.rootDir, 'src/config/firebaseConfig.dev.ts')
        : null;
  const prodJsonPath = path.resolve(params.rootDir, 'firebase-applet-config.json');
  const forbiddenLiterals = buildForbiddenProductionLiterals(params.prodConfig);

  return {
    name: 'shubbaki-firebase-env-isolation',
    enforce: 'pre',
    resolveId(source, importer) {
      if (!blockProdJson || !targetModulePath) {
        return null;
      }

      const modeLabel = isStaging ? 'Staging' : 'التطوير المحلي (Emulator)';
      const errorCode = isStaging ? 'STAGING_POINTS_TO_PRODUCTION' : 'DEV_PROD_ACCESS_DENIED';

      // 1) حظر صريح لاستيراد ملف إعدادات الإنتاج في Staging أو التطوير المحلي الافتراضي
      if (source.includes('firebase-applet-config.json')) {
        throw new FirebaseEnvironmentConfigError(
          errorCode,
          `تم حظر استيراد firebase-applet-config.json داخل وضع ${modeLabel} (المستورد: ${importer || 'unknown'}).`
        );
      }

      // 2) توجيه مزوّد الإعدادات المركزي إلى المزوّد المعزول للبيئة النشطة
      if (
        source === './config/firebaseConfig.prod' ||
        source === './config/firebaseConfig.prod.ts' ||
        source.endsWith('/src/config/firebaseConfig.prod') ||
        source.endsWith('/src/config/firebaseConfig.prod.ts')
      ) {
        return targetModulePath;
      }

      if (importer) {
        const resolvedCandidate = path.resolve(path.dirname(importer), source);
        if (resolvedCandidate === prodJsonPath) {
          throw new FirebaseEnvironmentConfigError(
            errorCode,
            `تم حظر استيراد ملف إعدادات الإنتاج داخل وضع ${modeLabel} (المستورد: ${importer}).`
          );
        }
        if (resolvedCandidate === prodModulePath || `${resolvedCandidate}.ts` === prodModulePath) {
          return targetModulePath;
        }
      }

      return null;
    },
    generateBundle(_options, bundle) {
      if (!isStaging) {
        return;
      }

      // فحص مبكر لحزم Rollup قبل الكتابة على القرص (يشمل messagingSenderId وكافة المعرّفات الإنتاجية)
      for (const [fileName, output] of Object.entries(bundle)) {
        const text =
          output.type === 'chunk'
            ? output.code
            : typeof output.source === 'string'
              ? output.source
              : Buffer.from(output.source).toString('utf8');
        scanTextForProductionLeakage(fileName, text, forbiddenLiterals);
      }
    },
  };
}

/**
 * F-05 / NEW-02: حارس ما بعد اكتمال البناء داخل Vite (Post-Build Output Scanner)
 * يستخدم كائن hook صريح (order: 'post', sequential: true) للتوافق مع ترتيب Vite/Rollup
 * ويعمل بالتكامل مع الخطوة الحتمية المستقلة في scripts/build-staging.ts بعد خروج عملية VitePWA بالكامل.
 */
function createStagingPostBuildLeakageGuardPlugin(params: {
  isStaging: boolean;
  rootDir: string;
  prodConfig: Readonly<FirebaseRuntimeConfig>;
}): Plugin {
  let resolvedOutDir = path.resolve(params.rootDir, 'dist-staging');

  return {
    name: 'shubbaki-staging-post-build-leakage-guard',
    apply: 'build',
    enforce: 'post',
    configResolved(config) {
      if (params.isStaging) {
        // PC-02: تحقق مستقل وصارم داخل vite.config.ts قبل أي كتابة أو حذف لمنع المسارات الخطرة والـ Symlinks
        resolvedOutDir = assertSafeStagingOutDir(config.build.outDir, params.rootDir);
      } else {
        resolvedOutDir = path.resolve(params.rootDir, config.build.outDir);
      }
    },
    closeBundle: {
      order: 'post',
      sequential: true,
      handler(error?: Error) {
        if (error || !params.isStaging) {
          return;
        }
        try {
          scanOutputDirectoryForProductionLeakage(resolvedOutDir, params.prodConfig);
        } catch (leakErr) {
          // إزالة آمنة ومحصورة للحزمة الملوّثة فوراً كي لا تبقى قابلة للنشر (PC-02)
          safeRemoveStagingOutDir(resolvedOutDir, params.rootDir);
          throw leakErr;
        }
      },
    },
  };
}

export default defineConfig(async ({mode, command, isPreview}) => {
  const rootDir = __dirname;

  // NEW-01: التحقق الصارم من قائمة الأوضاع المسموحة فقط (development / staging / production)
  // يرفض أي وضع غير معروف (مثل dev / stag / local / qa / preview) قبل أي تحميل أو اتصال.
  const validatedMode = assertAllowedAppMode(mode);

  const isPreviewServer = Boolean(isPreview);
  const isDevServer = command === 'serve' && !isPreviewServer;
  const isStaging = validatedMode === 'staging';
  const isDevelopment = validatedMode === 'development';
  const isProduction = validatedMode === 'production';
  const defaultOutDirName = isStaging ? 'dist-staging' : 'dist';

  // دمج متغيرات .env للوضع الحالي مع process.env (بأولوية process.env للاختبارات وCI)
  const fileEnv = loadEnv(validatedMode, rootDir, 'VITE_');
  const mergedViteEnv: Record<string, string | undefined> = {
    ...fileEnv,
  };
  for (const [key, val] of Object.entries(process.env)) {
    if (key.startsWith('VITE_') && val !== undefined) {
      mergedViteEnv[key] = val;
    }
  }

  const prodConfig = readProductionConfigFile(rootDir);
  let prodFingerprintsForDefine: ProductionFingerprintSet | null = null;
  let redirectTarget: 'staging' | 'dev_emulator' | null = null;

  if (isStaging) {
    // الحارس الأساسي لبيئة Staging (Fail-Closed)
    const stagingConfig = extractStagingConfigFromEnv(mergedViteEnv);
    assertStagingIsolatedFromProduction(stagingConfig, prodConfig);
    prodFingerprintsForDefine = buildProductionFingerprints(prodConfig);
    redirectTarget = 'staging';
  } else {
    // F-03: رفض قاطع لأي متغير غير فارغ يبدأ بـ VITE_FIREBASE_ أو VITE_APP_ENV مخالف خارج Staging
    assertNoStagingVarsOutsideStagingMode(mergedViteEnv, validatedMode);

    if (isDevServer && isProduction) {
      // NEW-01: منع الالتفاف على عزل التطوير المحلي عبر تشغيل خادم التطوير (vite serve) بوضع production
      const allowProdInDev = (mergedViteEnv.VITE_ALLOW_PROD_IN_DEV || '').trim() === 'true';
      if (!allowProdInDev) {
        throw new FirebaseEnvironmentConfigError(
          'DEV_PROD_ACCESS_DENIED',
          'تم منع تشغيل خادم التطوير (vite dev) بوضع production تلقائياً (Fail-Closed). استخدم npm run dev مع Firebase Emulator، أو npm run dev:staging، أو npm run preview لمعاينة البناء الجاهز، أو صرّح صراحةً بـ VITE_ALLOW_PROD_IN_DEV="true".'
        );
      }
      console.warn(
        '\n======================================================================\n' +
          '[تحذير أمان — شُبَّاكِي] تم تفعيل VITE_ALLOW_PROD_IN_DEV=true مع خادم التطوير بوضع production.\n' +
          'خادم التطوير المحلي متصل الآن ببيئة الإنتاج الحية!\n' +
          'أي قراءة أو كتابة ستؤثر مباشرة على حسابات وبيانات الإنتاج.\n' +
          '======================================================================\n'
      );
      redirectTarget = null;
    } else if (isDevelopment) {
      // F-01: منع التطوير المحلي من الوصول التلقائي للإنتاج إلا باختيار صريح VITE_ALLOW_PROD_IN_DEV="true"
      const allowProdInDev = (mergedViteEnv.VITE_ALLOW_PROD_IN_DEV || '').trim() === 'true';
      if (allowProdInDev) {
        console.warn(
          '\n======================================================================\n' +
            '[تحذير أمان — شُبَّاكِي] تم تفعيل VITE_ALLOW_PROD_IN_DEV=true صراحةً.\n' +
            'خادم التطوير المحلي (npm run dev) متصل الآن ببيئة الإنتاج الحية!\n' +
            'أي قراءة أو كتابة ستؤثر مباشرة على حسابات وبيانات الإنتاج.\n' +
            '======================================================================\n'
        );
        redirectTarget = null;
      } else {
        // المسار الافتراضي الآمن: التوجيه الإجباري إلى Firebase Emulator المحلي + التحقق من جاهزيته
        const emulatorCfg = extractDevEmulatorConfig(mergedViteEnv);
        const [firestoreReady, authReady] = await Promise.all([
          checkLoopbackPortReachable(emulatorCfg.host, emulatorCfg.firestorePort),
          checkLoopbackPortReachable(emulatorCfg.host, emulatorCfg.authPort),
        ]);

        if (!firestoreReady || !authReady) {
          const missingServices: string[] = [];
          if (!firestoreReady) {
            missingServices.push(`Firestore Emulator (${emulatorCfg.host}:${emulatorCfg.firestorePort})`);
          }
          if (!authReady) {
            missingServices.push(`Auth Emulator (${emulatorCfg.host}:${emulatorCfg.authPort})`);
          }
          throw new FirebaseEnvironmentConfigError(
            'DEV_EMULATOR_NOT_READY',
            `تعذر تشغيل التطوير المحلي (Fail-Closed): المحاكي المحلي غير جاهز (${missingServices.join(' ، ')}). لن يتم الرجوع إلى الإنتاج تلقائياً. شغّل Firebase Emulators أولاً، أو استخدم npm run dev:staging، أو صرّح صراحةً بـ VITE_ALLOW_PROD_IN_DEV=true.`
          );
        }

        redirectTarget = 'dev_emulator';
      }
    }
  }

  let resolvedAssetsOutDir = path.resolve(rootDir, defaultOutDirName);

  return {
    define: {
      __SHUBBAKI_PROD_FINGERPRINTS__: JSON.stringify(prodFingerprintsForDefine),
    },
    plugins: [
      createFirebaseEnvPrePlugin({
        mode: validatedMode,
        rootDir,
        prodConfig,
        redirectTarget,
      }),
      react(),
      tailwindcss(),
      viteSingleFile(),
      VitePWA({
        registerType: 'autoUpdate',
        includeAssets: [
          'favicon.ico',
          'apple-touch-icon.png',
          'pwa-192x192.png',
          'pwa-512x512.png',
          'pwa-maskable-512x512.png',
          'og-shubbaki.jpg',
        ],
        manifest: {
          id: '/',
          name: 'شُبَّاكِي – حاسبة قياسات الشبابيك',
          short_name: 'شُبَّاكِي',
          description:
            'تطبيق سحابي لورش الألمنيوم والشبابيك لحساب مقاسات القص والزجاج بدقة وتصدير PDF وExcel.',
          lang: 'ar',
          dir: 'rtl',
          theme_color: '#0f1626',
          background_color: '#0f1626',
          display: 'standalone',
          orientation: 'any',
          start_url: '/',
          scope: '/',
          categories: ['business', 'productivity', 'utilities'],
          icons: [
            {
              src: 'pwa-192x192.png',
              sizes: '192x192',
              type: 'image/png',
              purpose: 'any',
            },
            {
              src: 'pwa-512x512.png',
              sizes: '512x512',
              type: 'image/png',
              purpose: 'any',
            },
            {
              src: 'pwa-maskable-512x512.png',
              sizes: '512x512',
              type: 'image/png',
              purpose: 'maskable',
            },
          ],
        },
        workbox: {
          maximumFileSizeToCacheInBytes: 12 * 1024 * 1024,
          globPatterns: ['**/*.{js,css,html,ico,png,svg,woff2}'],
          globIgnores: [
            '**/*.mp4',
            '**/og-shubbaki.jpg',
            'src/assets/images/**',
          ],
          cleanupOutdatedCaches: true,
          runtimeCaching: [
            {
              urlPattern: /\.(?:png|jpg|jpeg|svg|gif|webp)$/i,
              handler: 'CacheFirst',
              options: {
                cacheName: 'shubbaki-images-cache',
                expiration: {
                  maxEntries: 40,
                  maxAgeSeconds: 60 * 60 * 24 * 30,
                },
              },
            },
          ],
        },
        devOptions: {
          enabled: true,
          type: 'module',
        },
      }),
      // Copies src/assets into active outDir (supports --outDir overrides cleanly)
      ({
        name: 'copy-unbundled-src-assets',
        apply: 'build',
        configResolved(config) {
          resolvedAssetsOutDir = path.resolve(rootDir, config.build.outDir);
        },
        closeBundle(error?: Error): void {
          if (error) {
            return;
          }
          const srcAssets = path.resolve(rootDir, 'src/assets');
          const distAssets = path.resolve(resolvedAssetsOutDir, 'src/assets');
          if (fs.existsSync(resolvedAssetsOutDir) && fs.existsSync(srcAssets)) {
            fs.cpSync(srcAssets, distAssets, {recursive: true, force: true});
          }
        },
      } satisfies Plugin),
      // F-05: يُنفّذ أخيراً بعد اكتمال VitePWA ونسخ الأصول لفحص كامل مخرجات dist-staging/
      createStagingPostBuildLeakageGuardPlugin({
        isStaging,
        rootDir,
        prodConfig,
      }),
      ({
        name: 'serve-build-workflow',
        configureServer(server) {
          server.middlewares.use((req, res, next) => {
            const rawUrl = req.url || '';
            const [urlPath, query = ''] = rawUrl.split('?');
            if (urlPath === '/build-apk.yml') {
              const wfPath = path.resolve(rootDir, '.github/workflows/build-apk.yml');
              if (fs.existsSync(wfPath)) {
                res.statusCode = 200;
                res.setHeader('Content-Type', 'text/yaml; charset=utf-8');
                res.setHeader('Cache-Control', 'no-cache');
                if (query.includes('download=1')) {
                  res.setHeader('Content-Disposition', 'attachment; filename="build-apk.yml"');
                }
                fs.createReadStream(wfPath).pipe(res);
                return;
              }
            }
            next();
          });
        },
      } satisfies Plugin),
    ],
    resolve: {
      alias: {
        '@': path.resolve(rootDir, '.'),
      },
    },
    build: {
      outDir: defaultOutDirName,
      assetsInlineLimit: 10 * 1024 * 1024,
    },
    server: {
      // HMR is disabled in AI Studio via DISABLE_HMR env var.
      // Do not modify—file watching is disabled to prevent flickering during agent edits.
      hmr: process.env.DISABLE_HMR !== 'true',
      // Disable file watching when DISABLE_HMR is true to save CPU during agent edits.
      watch: process.env.DISABLE_HMR === 'true' ? null : {},
    },
  };
});
