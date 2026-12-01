/**
 * اختبارات آلية شاملة لمنطق الأمان، دورة الاشتراك والتجربة، عزل localStorage لكل مستخدم،
 * فرض حدود الباقات على لقطات المشاريع، والتحقق من بنية الإطلاق المجاني بالكامل (Firebase Spark Plan).
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { Timestamp } from "firebase/firestore";
import { createDefaultState, KEY, PKEY } from "../src/engine/calc";
import {
  cleanupLegacyGlobalKeys,
  getScopedKey,
  loadScopedProjects,
  readScopedRawState,
  saveScopedAppState,
  saveScopedProjects,
} from "../src/saas/storage";
import type { StorageLike } from "../src/saas/storage";
import { assertSnapshotWithinPlanLimits } from "../src/saas/service";
import {
  DEFAULT_PLANS,
  evaluatePendingRequestLocks,
  evaluateTenantAccess,
  getSubscriptionExpiryMs,
  getTrialExpiryMs,
  isAllowedSubscriptionDays,
  isAllowedTrialExtensionDays,
  resolvePlanLimits,
  resolveServerVerifiedStatusCandidates,
} from "../src/saas/types";
import type { ActivationRequestDoc, TenantAccount } from "../src/saas/types";
import type { AppState } from "../src/types";
import {
  MAX_MIGRATION_BATCH_SIZE,
  MigrationOperationError,
  analyzeTenantMigration,
  buildBatchReconciliationDryRun,
  buildMigrationInventory,
  buildMigrationReportJson,
  buildOrphanClearDryRunPlan,
  buildStalePendingPaymentDryRunPlan,
  buildTenantReconciliationPlan,
  isRetryableMigrationErrorCode,
  runSafeMigrationBatch,
  selectRetryableFailedPlans,
  verifyReconciledTenantSnapshot,
} from "../src/saas/migration";

let passed = 0;

function runTest(name: string, fn: () => void) {
  try {
    fn();
    passed++;
    console.log(`✓ ${name}`);
  } catch (err) {
    console.error(`✗ ${name}`);
    throw err;
  }
}

function makeMemoryStorage(): StorageLike & { store: Map<string, string> } {
  const store = new Map<string, string>();
  return {
    store,
    getItem: (k: string) => (store.has(k) ? store.get(k)! : null),
    setItem: (k: string, v: string) => {
      store.set(k, v);
    },
    removeItem: (k: string) => {
      store.delete(k);
    },
  };
}

function makeTenant(overrides: Partial<TenantAccount>): TenantAccount {
  return {
    ownerUid: "u1",
    email: "user@workshop.jo",
    displayName: "ورشة 1",
    workshopName: "ورشة 1",
    phone: "0790000001",
    role: "owner",
    subscriptionStatus: "trialing",
    planId: "trial",
    trialDays: 7,
    activeUntil: null,
    adminNote: "",
    projectCount: 0,
    extraCustomTypesQuota: 0,
    requestLocksReconciled: true,
    createdAt: Timestamp.fromMillis(1_700_000_000_000),
    updatedAt: Timestamp.fromMillis(1_700_000_000_000),
    ...overrides,
  };
}

function makeSnapshot(overrides?: Partial<Omit<AppState, "raw">>): Omit<AppState, "raw"> {
  const { raw: _ignored, ...base } = createDefaultState();
  void _ignored;
  return {
    ...base,
    ...overrides,
  };
}

const DAY_MS = 86_400_000;

runTest("التجربة المجانية 7 أيام فعالة خلال المدة وتُقفل فوراً بعد انتهائها", () => {
  const start = 1_700_000_000_000;
  const tenant = makeTenant({ createdAt: Timestamp.fromMillis(start), trialDays: 7 });

  const day1 = evaluateTenantAccess(tenant, start + 1 * DAY_MS);
  assert.equal(day1.allowed, true);
  assert.equal(day1.state, "trialing");
  assert.equal(day1.daysLeft, 6);
  assert.equal(day1.isExpiringSoon, false);

  const day6 = evaluateTenantAccess(tenant, start + 6 * DAY_MS);
  assert.equal(day6.allowed, true);
  assert.equal(day6.isExpiringSoon, true);

  const day8 = evaluateTenantAccess(tenant, start + 7 * DAY_MS + 1000);
  assert.equal(day8.allowed, false);
  assert.equal(day8.state, "expired");
});

runTest("حالة pending_payment تبقى مقفلة عند انتهاء التجربة حتى تأكيد المدير", () => {
  const start = 1_700_000_000_000;
  const tenant = makeTenant({
    createdAt: Timestamp.fromMillis(start),
    trialDays: 7,
    subscriptionStatus: "pending_payment",
  });

  const stillTrial = evaluateTenantAccess(tenant, start + 3 * DAY_MS);
  assert.equal(stillTrial.allowed, true);
  assert.equal(stillTrial.state, "trialing");
  assert.equal(stillTrial.hasPendingPayment, true);

  const expiredPending = evaluateTenantAccess(tenant, start + 8 * DAY_MS);
  assert.equal(expiredPending.allowed, false);
  assert.equal(expiredPending.state, "pending_payment");
  assert.equal(expiredPending.hasPendingPayment, true);
});

runTest("حصر صلاحية المدير بالمالك الأساسي الموثّق فقط ورفض انتحال الدور أو البريد غير الموثّق", () => {
  const start = 1_700_000_000_000;
  const unverifiedOwner = makeTenant({
    email: "Xtashtoush@gmail.com",
    role: "admin",
    subscriptionStatus: "expired",
    createdAt: Timestamp.fromMillis(start),
  });

  assert.equal(
    evaluateTenantAccess(unverifiedOwner, start + 10 * DAY_MS, { emailVerified: false }).allowed,
    false
  );

  const verifiedOwner = evaluateTenantAccess(unverifiedOwner, start + 10 * DAY_MS, {
    emailVerified: true,
  });
  assert.equal(verifiedOwner.allowed, true);
  assert.equal(verifiedOwner.state, "owner_free");

  // مستخدم عادي يحاول انتحال role: "admin" لا يُمنح صلاحية مدير
  const fakeAdmin = makeTenant({
    email: "attacker@workshop.jo",
    role: "admin",
    subscriptionStatus: "expired",
    createdAt: Timestamp.fromMillis(start),
  });
  assert.equal(
    evaluateTenantAccess(fakeAdmin, start + 10 * DAY_MS, { emailVerified: true }).allowed,
    false
  );
});

runTest("الإيقاف الإداري (suspended) يقفل الحساب فوراً حتى لو كان لديه مدة متبقية", () => {
  const now = 1_700_000_000_000;
  const suspended = makeTenant({
    subscriptionStatus: "suspended",
    activeUntil: Timestamp.fromMillis(now + 30 * DAY_MS),
  });
  const ev = evaluateTenantAccess(suspended, now);
  assert.equal(ev.allowed, false);
  assert.equal(ev.state, "suspended");
});

runTest("عزل localStorage حسب uid ومنع تسرب البيانات بين مستخدمين مختلفين", () => {
  const mem = makeMemoryStorage();

  mem.setItem(KEY, JSON.stringify({ type: "شباك 2.5 نظامي", unit: "m" }));
  mem.setItem(PKEY, JSON.stringify([{ id: "old1", name: "مشروع قديم", updatedAt: "2026-01-01", data: {} }]));

  const rawA = readScopedRawState("uid_A", mem);
  assert.equal(rawA.type, "شباك 2.5 نظامي");
  assert.equal(mem.getItem(KEY), null, "يجب حذف المفتاح العالمي القديم بعد الترحيل");

  const stA = createDefaultState();
  stA.type = "شباك 3 مجاري بدون صندوق";
  saveScopedAppState("uid_A", stA, mem);
  saveScopedProjects("uid_A", [{ id: "pA", name: "ورشة أ", updatedAt: "2026-02-01", data: stA }], mem);

  const rawB = readScopedRawState("uid_B", mem);
  const projsB = loadScopedProjects("uid_B", mem);
  assert.equal(rawB.type, undefined);
  assert.equal(projsB.length, 0);

  assert.equal(loadScopedProjects("uid_A", mem).length, 1);
  assert.ok(mem.getItem(getScopedKey(KEY, "uid_A")));

  cleanupLegacyGlobalKeys(mem);
  assert.equal(mem.getItem(KEY), null);
});

runTest("حدود الباقات الثلاث والتجربة المجانية وحزمة الأنواع الإضافية لآخر باقة فقط", () => {
  const starterPlan = DEFAULT_PLANS.find((p) => p.id === "starter")!;
  const proPlan = DEFAULT_PLANS.find((p) => p.id === "pro")!;
  const businessPlan = DEFAULT_PLANS.find((p) => p.id === "business")!;

  const trialLim = resolvePlanLimits(
    makeTenant({ planId: "trial", subscriptionStatus: "trialing" }),
    null,
    false
  );
  assert.equal(trialLim.maxCustomTypes, 0);
  assert.equal(trialLim.maxCustomFieldsPerType, 2);
  assert.equal(trialLim.allowReorder, true);
  assert.equal(trialLim.allowImportExport, false);
  assert.equal(trialLim.canRequestExtraTypesAddon, false);

  const starterLim = resolvePlanLimits(
    makeTenant({ planId: "starter", subscriptionStatus: "active" }),
    starterPlan,
    false
  );
  assert.equal(starterLim.maxCustomTypes, 0);
  assert.equal(starterLim.maxCustomFieldsPerType, 2);
  assert.equal(starterLim.allowReorder, true);
  assert.equal(starterLim.allowImportExport, false, "الباقة الأولى لا تسمح بالاستيراد أو التصدير");
  assert.equal(starterLim.canRequestExtraTypesAddon, false);

  const proLim = resolvePlanLimits(
    makeTenant({ planId: "pro", subscriptionStatus: "active", extraCustomTypesQuota: 5 }),
    proPlan,
    false
  );
  assert.equal(proLim.maxCustomTypes, 2, "الحزمة الإضافية لا تنطبق على الباقة الثانية");
  assert.equal(proLim.maxCustomFieldsPerType, 5);
  assert.equal(proLim.allowReorder, true);
  assert.equal(proLim.allowImportExport, true, "الباقة الثانية تسمح باستيراد وتصدير الأنواع والقياسات");
  assert.equal(proLim.canRequestExtraTypesAddon, false);

  const bizLim = resolvePlanLimits(
    makeTenant({ planId: "business", subscriptionStatus: "active", extraCustomTypesQuota: 0 }),
    businessPlan,
    false
  );
  assert.equal(bizLim.maxCustomTypes, 5);
  assert.equal(bizLim.maxCustomFieldsPerType, -1);
  assert.equal(bizLim.allowReorder, true);
  assert.equal(bizLim.allowImportExport, true);
  assert.equal(bizLim.canRequestExtraTypesAddon, true);
  assert.equal(bizLim.extraTypesPackSize, 5);
  assert.equal(bizLim.extraTypesPackPriceJod, 10);

  const adminLim = resolvePlanLimits(
    makeTenant({ email: "Xtashtoush@gmail.com", planId: "starter", subscriptionStatus: "active" }),
    starterPlan,
    true
  );
  assert.equal(adminLim.allowImportExport, true);

  const bizWithAddon = resolvePlanLimits(
    makeTenant({ planId: "business", subscriptionStatus: "active", extraCustomTypesQuota: 5 }),
    businessPlan,
    false
  );
  assert.equal(bizWithAddon.maxCustomTypes, 10);
  assert.equal(bizWithAddon.canRequestExtraTypesAddon, false, "عند بلوغ 10 أنواع تُغلق الحزم الإضافية");

  const bizOverCapped = resolvePlanLimits(
    makeTenant({ planId: "business", subscriptionStatus: "active", extraCustomTypesQuota: 50 }),
    businessPlan,
    false
  );
  assert.equal(bizOverCapped.maxCustomTypes, 10, "سقف الإطلاق التجريبي 10 أنواع لا يُتجاوز");
});

runTest("فرض حدود الأنواع والعلاقات فعلياً عند حفظ لقطة المشروع عبر assertSnapshotWithinPlanLimits", () => {
  const starterPlan = DEFAULT_PLANS.find((p) => p.id === "starter")!;
  const proPlan = DEFAULT_PLANS.find((p) => p.id === "pro")!;
  const businessPlan = DEFAULT_PLANS.find((p) => p.id === "business")!;

  const mkType = (n: number) => ({ name: `نوع_${n}` });
  const mkField = (n: number) => ({
    id: `c_${n}`,
    name: `علاقة_${n}`,
    group: "frame",
  });

  // الباقة الأساسية: تسمح بعلاقتين فقط وتمنع أي نوع مخصص
  const starterTenant = makeTenant({ planId: "starter", subscriptionStatus: "active" });
  assert.doesNotThrow(() =>
    assertSnapshotWithinPlanLimits(
      starterTenant,
      starterPlan,
      makeSnapshot({
        utypes: [],
        custom: { "شباك 3 مجاري نظامي": [mkField(1), mkField(2)] },
      })
    )
  );
  assert.throws(() =>
    assertSnapshotWithinPlanLimits(
      starterTenant,
      starterPlan,
      makeSnapshot({ utypes: [mkType(1)] })
    )
  );
  assert.throws(() =>
    assertSnapshotWithinPlanLimits(
      starterTenant,
      starterPlan,
      makeSnapshot({
        utypes: [],
        custom: { "شباك 3 مجاري نظامي": [mkField(1), mkField(2), mkField(3)] },
      })
    )
  );

  // الباقة الاحترافية: تسمح بنوعين و 5 علاقات لكل نوع وتمنع الثالث والسادسة
  const proTenant = makeTenant({ planId: "pro", subscriptionStatus: "active" });
  assert.doesNotThrow(() =>
    assertSnapshotWithinPlanLimits(
      proTenant,
      proPlan,
      makeSnapshot({
        utypes: [mkType(1), mkType(2)],
        custom: {
          "شباك 3 مجاري نظامي": [mkField(1), mkField(2), mkField(3), mkField(4), mkField(5)],
        },
      })
    )
  );
  assert.throws(() =>
    assertSnapshotWithinPlanLimits(
      proTenant,
      proPlan,
      makeSnapshot({ utypes: [mkType(1), mkType(2), mkType(3)] })
    )
  );
  assert.throws(() =>
    assertSnapshotWithinPlanLimits(
      proTenant,
      proPlan,
      makeSnapshot({
        utypes: [],
        custom: {
          "شباك 3 مجاري نظامي": [mkField(1), mkField(2), mkField(3), mkField(4), mkField(5), mkField(6)],
        },
      })
    )
  );

  // باقة الورش والمصانع: 5 أنواع + علاقات مفتوحة، ومع حزمة +5 تصبح 10 أنواع
  const bizTenant = makeTenant({
    planId: "business",
    subscriptionStatus: "active",
    extraCustomTypesQuota: 0,
  });
  assert.doesNotThrow(() =>
    assertSnapshotWithinPlanLimits(
      bizTenant,
      businessPlan,
      makeSnapshot({
        utypes: [mkType(1), mkType(2), mkType(3), mkType(4), mkType(5)],
        custom: {
          "شباك 3 مجاري نظامي": Array.from({ length: 12 }, (_, i) => mkField(i + 1)),
        },
      })
    )
  );
  assert.throws(() =>
    assertSnapshotWithinPlanLimits(
      bizTenant,
      businessPlan,
      makeSnapshot({ utypes: [mkType(1), mkType(2), mkType(3), mkType(4), mkType(5), mkType(6)] })
    )
  );

  const bizPlus = makeTenant({
    planId: "business",
    subscriptionStatus: "active",
    extraCustomTypesQuota: 5,
  });
  assert.doesNotThrow(() =>
    assertSnapshotWithinPlanLimits(
      bizPlus,
      businessPlan,
      makeSnapshot({
        utypes: Array.from({ length: 10 }, (_, i) => mkType(i + 1)),
      })
    )
  );
});

runTest("رفض البنى غير الصالحة في snapshot (utypes ليست قائمة أو custom ليست خريطة) حتى على أعلى باقة", () => {
  const starterPlan = DEFAULT_PLANS.find((p) => p.id === "starter")!;
  const businessPlan = DEFAULT_PLANS.find((p) => p.id === "business")!;
  const starterTenant = makeTenant({ planId: "starter", subscriptionStatus: "active" });
  const bizTenant = makeTenant({ planId: "business", subscriptionStatus: "active" });

  // utypes غائبة (undefined) تُعامل كقائمة فارغة ومسموحة
  const withoutUtypes = makeSnapshot();
  delete (withoutUtypes as unknown as Record<string, unknown>).utypes;
  assert.doesNotThrow(() => assertSnapshotWithinPlanLimits(starterTenant, starterPlan, withoutUtypes));

  // utypes كـ string
  assert.throws(() =>
    assertSnapshotWithinPlanLimits(
      starterTenant,
      starterPlan,
      makeSnapshot({ utypes: "bypass" as unknown as AppState["utypes"] })
    )
  );

  // utypes كـ map (كائن)
  assert.throws(() =>
    assertSnapshotWithinPlanLimits(
      starterTenant,
      starterPlan,
      makeSnapshot({ utypes: { "0": { name: "نوع" } } as unknown as AppState["utypes"] })
    )
  );

  // utypes كـ null
  assert.throws(() =>
    assertSnapshotWithinPlanLimits(
      starterTenant,
      starterPlan,
      makeSnapshot({ utypes: null as unknown as AppState["utypes"] })
    )
  );

  // 10 أنواع صالحة تُقبل و 11 نوعاً تُرفض حتى مع حصة قديمة مرتفعة
  const bizOverQuota = makeTenant({
    planId: "business",
    subscriptionStatus: "active",
    extraCustomTypesQuota: 20,
  });
  assert.doesNotThrow(() =>
    assertSnapshotWithinPlanLimits(
      bizOverQuota,
      businessPlan,
      makeSnapshot({
        utypes: Array.from({ length: 10 }, (_, i) => ({ name: `نوع_${i + 1}` })),
        custom: { "نوع_10": [{ id: "c1", name: "ع1", group: "frame" }] },
      })
    )
  );
  assert.throws(() =>
    assertSnapshotWithinPlanLimits(
      bizOverQuota,
      businessPlan,
      makeSnapshot({
        utypes: Array.from({ length: 11 }, (_, i) => ({ name: `نوع_${i + 1}` })),
      })
    )
  );

  // النوع العاشر ببنية غير صالحة أو بدون name يُرفض
  assert.throws(() =>
    assertSnapshotWithinPlanLimits(
      bizOverQuota,
      businessPlan,
      makeSnapshot({
        utypes: [
          ...Array.from({ length: 9 }, (_, i) => ({ name: `نوع_${i + 1}` })),
          { label: "بدون اسم" } as unknown as { name: string },
        ],
      })
    )
  );

  // عنصر غير صالح داخل قائمة utypes (اسم فارغ أو مسافات)
  assert.throws(() =>
    assertSnapshotWithinPlanLimits(
      bizTenant,
      businessPlan,
      makeSnapshot({ utypes: [{ name: "" }] as unknown as AppState["utypes"] })
    )
  );
  assert.throws(() =>
    assertSnapshotWithinPlanLimits(
      bizTenant,
      businessPlan,
      makeSnapshot({ utypes: [{ name: "   " }] as unknown as AppState["utypes"] })
    )
  );

  // custom ليست map (string / array / null) حتى على باقة الورش والمصانع (maxFields == -1)
  for (const badCustom of ["not-a-map", ["bad"], null, 123]) {
    assert.throws(() =>
      assertSnapshotWithinPlanLimits(
        bizTenant,
        businessPlan,
        makeSnapshot({ custom: badCustom as unknown as AppState["custom"] })
      )
    );
  }

  // مفتاح custom غير معروف يُرفض حتى على باقة Business
  assert.throws(() =>
    assertSnapshotWithinPlanLimits(
      bizTenant,
      businessPlan,
      makeSnapshot({
        utypes: [{ name: "نوع_1" }],
        custom: { "مفتاح_غير_معروف": [{ id: "c1", name: "ع1", group: "frame" }] },
      })
    )
  );

  // قيمة مفتاح داخل custom ليست قائمة (string أو map)
  assert.throws(() =>
    assertSnapshotWithinPlanLimits(
      bizTenant,
      businessPlan,
      makeSnapshot({
        custom: { "شباك 3 مجاري نظامي": "bad-list" } as unknown as AppState["custom"],
      })
    )
  );
  assert.throws(() =>
    assertSnapshotWithinPlanLimits(
      bizTenant,
      businessPlan,
      makeSnapshot({
        custom: { "شباك 3 مجاري نظامي": { a: 1 } } as unknown as AppState["custom"],
      })
    )
  );
});

runTest("التحقق من الالتزام التام بخطة Firebase Spark المجانية وتثبيت التجربة وذرية سجل الإدارة", () => {
  // 1. غياب ملفات الخادم Express نهائياً
  assert.equal(fs.existsSync(path.resolve("server.ts")), false, "يجب حذف server.ts");
  assert.equal(
    fs.existsSync(path.resolve("src/server/security.ts")),
    false,
    "يجب حذف src/server/security.ts"
  );

  // 2. وجود إعدادات Firebase Hosting العادي + محاكي Firestore
  const fbJson = JSON.parse(fs.readFileSync(path.resolve("firebase.json"), "utf8"));
  assert.equal(fbJson.hosting.public, "dist");
  assert.equal(fbJson.firestore.rules, "firestore.rules");
  assert.equal(fbJson.emulators.firestore.port, 8899);
  assert.ok(
    Array.isArray(fbJson.hosting.rewrites) &&
      fbJson.hosting.rewrites.some((r: { source: string; destination: string }) => r.source === "**" && r.destination === "/index.html"),
    "يجب توجيه جميع المسارات إلى /index.html"
  );

  // 3. نظافة package.json من خدمات الخادم أو Blaze ووجود سكربت اختبارات المحاكي
  const pkg = JSON.parse(fs.readFileSync(path.resolve("package.json"), "utf8"));
  const allDeps = { ...(pkg.dependencies || {}), ...(pkg.devDependencies || {}) };
  for (const forbidden of [
    "express",
    "@types/express",
    "dotenv",
    "@google/genai",
    "firebase-functions",
    "firebase-admin",
  ]) {
    assert.equal(forbidden in allDeps, false, `الاعتماد ${forbidden} يجب ألا يوجد في خطة Spark`);
  }
  assert.ok("@firebase/rules-unit-testing" in allDeps, "يجب توفر @firebase/rules-unit-testing");
  assert.ok(String(pkg.scripts.dev).startsWith("vite"), "يجب تشغيل dev عبر Vite SPA فقط");
  assert.ok(String(pkg.scripts["test:rules:emulator"]).includes("emulators:exec"));

  // 4. فحص src/saas/service.ts: صفر onSnapshot، صفر /api/، ذرية adminSavePlan و adminSavePlatformConfig
  const serviceText = fs.readFileSync(path.resolve("src/saas/service.ts"), "utf8");
  assert.equal(serviceText.includes("onSnapshot"), false, "يجب الاستغناء عن onSnapshot لتوفير حصة Spark");
  assert.equal(serviceText.includes("/api/"), false, "لا يجوز الاعتماد على مسارات /api/ خادمية");
  assert.equal(serviceText.includes("no-cors"), false, "يجب إزالة mode: no-cors نهائياً");
  assert.ok(serviceText.includes("runTransaction"), "يجب استخدام المعاملات الذرية");

  const savePlanBlock = serviceText.slice(
    serviceText.indexOf("export async function adminSavePlan"),
    serviceText.indexOf("export async function adminSavePlatformConfig")
  );
  assert.ok(savePlanBlock.includes("runTransaction(db"), "adminSavePlan يجب أن يستخدم معاملة ذرية");
  assert.ok(savePlanBlock.includes('doc(db, "audit_logs", logId)'), "adminSavePlan يجب أن يكتب سجل التدقيق داخل المعاملة");

  const saveCfgBlock = serviceText.slice(
    serviceText.indexOf("export async function adminSavePlatformConfig"),
    serviceText.indexOf("export const PASSWORD_RESET_TTL_MS")
  );
  assert.ok(saveCfgBlock.includes("runTransaction(db"), "adminSavePlatformConfig يجب أن يستخدم معاملة ذرية");
  assert.ok(saveCfgBlock.includes('doc(db, "audit_logs", logId)'), "adminSavePlatformConfig يجب أن يكتب سجل التدقيق داخل المعاملة");
  assert.ok(saveCfgBlock.includes("trialDaysDefault: DEFAULT_TRIAL_DAYS"), "يجب تثبيت مدة التجربة على DEFAULT_TRIAL_DAYS");

  // 5. فحص firestore.rules: رفض utypes غير القائمة و custom غير الخريطة وتثبيت trialDaysDefault == 7
  const rulesText = fs.readFileSync(path.resolve("firestore.rules"), "utf8");
  assert.ok(rulesText.includes("request.auth.token.email_verified == true"));
  assert.ok(rulesText.includes("request.auth.token.email.lower() == 'xtashtoush@gmail.com'"));
  assert.ok(rulesText.includes("function isAdmin() {\n      return isOwnerAdmin();\n    }"));
  assert.ok(rulesText.includes("hasValidUtypesShape"));
  assert.ok(rulesText.includes("projectData.snapshot.utypes.size() <= 10"));
  assert.equal(
    rulesText.includes("projectData.snapshot.utypes.size() <= 210"),
    false,
    "ممنوع السماح بأكثر من 10 أنواع مخصصة في قواعد Firestore"
  );
  assert.ok(rulesText.includes("hasValidCustomMapShape"));
  assert.ok(rulesText.includes("allowedCustomKeys"));
  assert.ok(rulesText.includes("adminExtraQuotaWithinCap"));
  assert.equal(
    rulesText.includes("!(projectData.snapshot.utypes is list)"),
    false,
    "ممنوع السماح بتمرير utypes غير القائمة"
  );
  assert.equal(
    rulesText.includes(": true\n              )"),
    false,
    "ممنوع وجود مسار تجاوز في customFieldsWithinLimit"
  );
  assert.ok(rulesText.includes("data.trialDaysDefault is int && data.trialDaysDefault == 7"));
  assert.ok(rulesText.includes("planAllowsNewProject"));
  assert.ok(rulesText.includes("planAllowsCustomTypes"));
  assert.ok(rulesText.includes("planAllowsCustomFields"));
  assert.ok(rulesText.includes("planAllowsExtraTypesAddon"));
  assert.ok(
    rulesText.includes("isAddonRequest(incoming())") &&
      rulesText.includes("canAcquireAddonLock(get(/databases/$(database)/documents/tenants/$(request.auth.uid)).data)") &&
      rulesText.includes("get(/databases/$(database)/documents/tenants/$(request.auth.uid)).data.subscriptionStatus == 'active'") &&
      rulesText.includes("hasActiveTenantAccess(get(/databases/$(database)/documents/tenants/$(request.auth.uid)).data)"),
    "يجب التحقق من القفل الذري و hasActiveTenantAccess عند طلب extra_types_addon لمنع الحسابات المنتهية أو المكررة"
  );
  assert.ok(rulesText.includes("existing().status == 'pending'"));
  assert.ok(rulesText.includes("match /admins/{adminUid} {\n      allow read, write: if false;\n    }"));
  assert.ok(rulesText.includes("match /expiry_alerts/{alertId} {\n      allow read, write: if false;\n    }"));
  assert.ok(rulesText.includes("match /config_private/{configId} {\n      allow read, write: if false;\n    }"));
  assert.ok(rulesText.includes("allow update: if false;\n      allow delete: if false;"));

  // 6. فحص src/firebase.ts: App Check اختياري بالتطوير وجاهز للإنتاج بدون أسرار
  const firebaseTs = fs.readFileSync(path.resolve("src/firebase.ts"), "utf8");
  assert.ok(firebaseTs.includes("ReCaptchaV3Provider"));
  assert.ok(firebaseTs.includes("VITE_RECAPTCHA_V3_SITE_KEY"));
  assert.ok(firebaseTs.includes("import.meta.env?.DEV"));
  assert.equal(firebaseTs.includes("SECRET"), false, "لا يجوز تخزين أي سر في src/firebase.ts");

  // 7. فحص وجود تقرير مراجعة الحصص القديمة في AdminPanel (قراءة فقط)
  const adminPanelTs = fs.readFileSync(path.resolve("src/saas/AdminPanel.tsx"), "utf8");
  assert.ok(adminPanelTs.includes("legacyQuotaReview"), "يجب عرض تقرير قراءة فقط للحصص القديمة المتجاوزة للسقف");
});

runTest("توقيت الاشتراكات الخادمي: activatedAt + subscriptionDays [30,90,365] وتجاهل activeUntil القديم والتوافق الخلفي", () => {
  const start = 1_750_000_000_000;

  // 1. فحص المدد المسموحة فقط
  assert.equal(isAllowedSubscriptionDays(30), true);
  assert.equal(isAllowedSubscriptionDays(90), true);
  assert.equal(isAllowedSubscriptionDays(365), true);
  for (const invalid of [0, -1, 7, 15, 60, 180, 1000, 30.5, "30", null, undefined]) {
    assert.equal(isAllowedSubscriptionDays(invalid), false, `يجب رفض المدة غير المدعومة: ${String(invalid)}`);
  }

  // 2. اشتراك خادمي 30 يوماً: فعّال خلال المدة، تحذير أقل من 48 ساعة، ومنتهي فور تجاوز activatedAt + 30d
  const srvTenant = makeTenant({
    subscriptionStatus: "active",
    planId: "pro",
    activatedAt: Timestamp.fromMillis(start),
    subscriptionDays: 30,
    activeUntil: null,
  });
  const expiryInfo = getSubscriptionExpiryMs(srvTenant);
  assert.equal(expiryInfo.isServerTimed, true);
  assert.equal(expiryInfo.endMs, start + 30 * DAY_MS);

  const day10 = evaluateTenantAccess(srvTenant, start + 10 * DAY_MS);
  assert.equal(day10.allowed, true);
  assert.equal(day10.state, "active");
  assert.equal(day10.daysLeft, 20);
  assert.equal(day10.isExpiringSoon, false);
  assert.equal(day10.activeUntilMs, start + 30 * DAY_MS);

  const day29 = evaluateTenantAccess(srvTenant, start + 29 * DAY_MS);
  assert.equal(day29.allowed, true);
  assert.equal(day29.isExpiringSoon, true);

  const after30 = evaluateTenantAccess(srvTenant, start + 30 * DAY_MS + 1000);
  assert.equal(after30.allowed, false);
  assert.equal(after30.state, "expired");

  // 3. تجديد 90 يوماً و 365 يوماً
  const srv90 = makeTenant({
    subscriptionStatus: "active",
    planId: "business",
    activatedAt: Timestamp.fromMillis(start),
    subscriptionDays: 90,
    activeUntil: null,
  });
  assert.equal(evaluateTenantAccess(srv90, start + 89 * DAY_MS).allowed, true);
  assert.equal(evaluateTenantAccess(srv90, start + 90 * DAY_MS + 1000).allowed, false);

  const srv365 = makeTenant({
    subscriptionStatus: "active",
    planId: "business",
    activatedAt: Timestamp.fromMillis(start),
    subscriptionDays: 365,
    activeUntil: null,
  });
  assert.equal(evaluateTenantAccess(srv365, start + 364 * DAY_MS).allowed, true);
  assert.equal(evaluateTenantAccess(srv365, start + 365 * DAY_MS + 1000).allowed, false);

  // 4. الحساب المحدّث يتجاهل activeUntil القديم تماماً حتى لو كان في المستقبل
  const conflictTenant = makeTenant({
    subscriptionStatus: "active",
    planId: "business",
    activatedAt: Timestamp.fromMillis(start),
    subscriptionDays: 30,
    activeUntil: Timestamp.fromMillis(start + 500 * DAY_MS),
  });
  assert.equal(getSubscriptionExpiryMs(conflictTenant).endMs, start + 30 * DAY_MS);
  assert.equal(evaluateTenantAccess(conflictTenant, start + 31 * DAY_MS).allowed, false);

  // 5. بنية جزئية غير مكتملة (activatedAt دون subscriptionDays أو العكس) تغلق الحساب ولا ترجع لـ activeUntil
  const halfTenant = makeTenant({
    subscriptionStatus: "active",
    planId: "pro",
    activatedAt: Timestamp.fromMillis(start),
    activeUntil: Timestamp.fromMillis(start + 300 * DAY_MS),
  });
  assert.equal(evaluateTenantAccess(halfTenant, start + 1 * DAY_MS).allowed, false);

  // 6. التوافق الخلفي للحسابات القديمة التي لا تحتوي activatedAt أو subscriptionDays وتعتمد على activeUntil
  const legacyTenant = makeTenant({
    subscriptionStatus: "active",
    planId: "starter",
    activeUntil: Timestamp.fromMillis(start + 30 * DAY_MS),
  });
  assert.equal(getSubscriptionExpiryMs(legacyTenant).isServerTimed, false);
  assert.equal(evaluateTenantAccess(legacyTenant, start + 15 * DAY_MS).allowed, true);
  assert.equal(evaluateTenantAccess(legacyTenant, start + 31 * DAY_MS).allowed, false);

  // 7. الحساب الموقوف (suspended) بحساب خادمي يبقى مقفلاً رغم بقاء مدة
  const suspendedSrv = makeTenant({
    subscriptionStatus: "suspended",
    planId: "pro",
    activatedAt: Timestamp.fromMillis(start),
    subscriptionDays: 30,
    activeUntil: null,
  });
  const suspEv = evaluateTenantAccess(suspendedSrv, start + 5 * DAY_MS);
  assert.equal(suspEv.allowed, false);
  assert.equal(suspEv.state, "suspended");
  assert.equal(suspEv.activeUntilMs, start + 30 * DAY_MS);

  // 8. التحقق الثابت من الكود وقواعد Firestore لضمان عدم الاعتماد على ساعة المتصفح في التفعيل أو التجديد
  const serviceText = fs.readFileSync(path.resolve("src/saas/service.ts"), "utf8");
  const activateBlock = serviceText.slice(
    serviceText.indexOf("export async function adminActivateTenant"),
    serviceText.indexOf("export async function adminGrantExtraTypesQuota")
  );
  assert.equal(
    activateBlock.includes("Timestamp.fromMillis"),
    false,
    "adminActivateTenant يجب ألا يحسب activeUntil عبر Timestamp.fromMillis في المتصفح"
  );
  assert.ok(activateBlock.includes("activatedAt: serverTimestamp()"));
  assert.ok(activateBlock.includes("subscriptionDays: opts.durationDays"));
  assert.ok(activateBlock.includes("activeUntil: null"));

  const reviewBlock = serviceText.slice(
    serviceText.indexOf("export async function adminReviewActivationRequest"),
    serviceText.indexOf("export async function adminSavePlan")
  );
  assert.equal(
    reviewBlock.includes("Timestamp.fromMillis"),
    false,
    "adminReviewActivationRequest يجب ألا يحسب activeUntil عبر Timestamp.fromMillis في المتصفح"
  );
  assert.ok(reviewBlock.includes("activatedAt: serverTimestamp()"));
  assert.ok(reviewBlock.includes("subscriptionDays: durationDays"));
  assert.ok(reviewBlock.includes("activeUntil: null"));

  const rulesText = fs.readFileSync(path.resolve("firestore.rules"), "utf8");
  assert.ok(rulesText.includes("function isValidSubscriptionDays(d) {\n      return d is int && d in [30, 90, 365];\n    }"));
  assert.ok(rulesText.includes("incoming().activatedAt == request.time"));
  assert.ok(rulesText.includes("isValidSubscriptionDays(incoming().subscriptionDays)"));
  assert.ok(rulesText.includes("incoming().activeUntil == null"));
  assert.ok(rulesText.includes("request.time <= tenantData.activatedAt + duration.value(tenantData.subscriptionDays, 'd')"));
  const a2Block = rulesText.slice(
    rulesText.indexOf("// Branch A2:"),
    rulesText.indexOf("function canOwnerChangeSubPtr")
  );
  assert.ok(a2Block.includes("keys.hasOnly(["), "Branch A2 يجب أن يقيّد المفاتيح المعدّلة بـ keys.hasOnly");
  assert.equal(a2Block.includes("'activatedAt'"), false, "Branch A2 يجب ألا يسمح بتعديل activatedAt");
  assert.equal(a2Block.includes("'subscriptionDays'"), false, "Branch A2 يجب ألا يسمح بتعديل subscriptionDays");
});

runTest("توحيد التحقق الزمني في العمليات الإدارية: إلغاء الاعتماد على ساعة جهاز المدير وتمديد التجربة الخادمي", () => {
  const start = 1_760_000_000_000;

  // 1. فحص مدد تمديد التجربة المعتمدة فقط [3, 7, 14, 30]
  for (const okDays of [3, 7, 14, 30]) {
    assert.equal(isAllowedTrialExtensionDays(okDays), true);
  }
  for (const badDays of [0, -7, 1, 5, 10, 45, 60, 365, 3650, 7.5, "7", null, undefined]) {
    assert.equal(isAllowedTrialExtensionDays(badDays), false, `يجب رفض مدة تمديد غير صالحة: ${String(badDays)}`);
  }

  // 2. استنتاج الحالة المرشحة لإعادة التفعيل ورفض طلب الدفع يعتمد على البنية فقط (بمعزل تماماً عن أي ساعة جهاز: +365 يوم أو -365 يوم)
  const paidServerTenant = makeTenant({
    subscriptionStatus: "suspended",
    planId: "pro",
    activatedAt: Timestamp.fromMillis(start),
    subscriptionDays: 30,
    activeUntil: null,
  });
  const paidLegacyTenant = makeTenant({
    subscriptionStatus: "suspended",
    planId: "starter",
    activeUntil: Timestamp.fromMillis(start + 30 * DAY_MS),
  });
  const pureTrialTenant = makeTenant({
    subscriptionStatus: "pending_payment",
    planId: "trial",
    trialDays: 7,
    activeUntil: null,
  });

  // بغض النظر عن اختلاف ساعة جهاز المدير (+365 يوماً أو -365 يوماً)، المرشح البنيوي لا يتأثر إطلاقاً
  const candSrv = resolveServerVerifiedStatusCandidates(paidServerTenant);
  assert.equal(candSrv.primaryStatus, "active");
  assert.equal(candSrv.isPaidAccount, true);

  const candLegacy = resolveServerVerifiedStatusCandidates(paidLegacyTenant);
  assert.equal(candLegacy.primaryStatus, "active");
  assert.equal(candLegacy.isPaidAccount, true);

  const candTrial = resolveServerVerifiedStatusCandidates(pureTrialTenant);
  assert.equal(candTrial.primaryStatus, "trialing");
  assert.equal(candTrial.isPaidAccount, false);

  // 3. تقييم تمديد التجربة الخادمي (trialExtendedAt + trialExtensionDays) مع بقاء trialDays == 7
  const extendedTrial = makeTenant({
    subscriptionStatus: "trialing",
    planId: "trial",
    trialDays: 7,
    createdAt: Timestamp.fromMillis(start - 25 * DAY_MS), // التجربة الأصلية منتهية منذ 18 يوماً
    trialExtendedAt: Timestamp.fromMillis(start),
    trialExtensionDays: 7,
    activeUntil: null,
  });
  const triInfo = getTrialExpiryMs(extendedTrial);
  assert.equal(triInfo.hasExtension, true);
  assert.equal(triInfo.trialEndsAtMs, start + 7 * DAY_MS);

  const extDay3 = evaluateTenantAccess(extendedTrial, start + 3 * DAY_MS);
  assert.equal(extDay3.allowed, true);
  assert.equal(extDay3.state, "trialing");
  assert.equal(extDay3.daysLeft, 4);

  const extDay8 = evaluateTenantAccess(extendedTrial, start + 7 * DAY_MS + 1000);
  assert.equal(extDay8.allowed, false);
  assert.equal(extDay8.state, "expired");

  // تمديد 14 يوماً يعرض أياماً متبقية دقيقة حتى 14 يوماً مع بقاء trialDays == 7
  const extended14 = makeTenant({
    subscriptionStatus: "trialing",
    planId: "trial",
    trialDays: 7,
    createdAt: Timestamp.fromMillis(start - 20 * DAY_MS),
    trialExtendedAt: Timestamp.fromMillis(start),
    trialExtensionDays: 14,
    activeUntil: null,
  });
  assert.equal(evaluateTenantAccess(extended14, start + 1 * DAY_MS).daysLeft, 13);
  assert.equal(evaluateTenantAccess(extended14, start + 14 * DAY_MS + 1000).allowed, false);

  // 4. التحقق الثابت من خلو الدوال الإدارية الثلاث من serverNowMs أو Date.now() لاتخاذ قرارات الصلاحية
  const serviceText = fs.readFileSync(path.resolve("src/saas/service.ts"), "utf8");

  const extendBlock = serviceText.slice(
    serviceText.indexOf("export async function adminExtendTrial"),
    serviceText.indexOf("export async function adminSuspendTenant")
  );
  assert.equal(extendBlock.includes("serverNowMs"), false, "adminExtendTrial يجب ألا يعتمد على serverNowMs");
  assert.equal(extendBlock.includes("Date.now"), false, "adminExtendTrial يجب ألا يعتمد على Date.now()");
  assert.equal(extendBlock.includes("elapsedDays"), false, "adminExtendTrial يجب ألا يحسب elapsedDays من ساعة المتصفح");
  assert.ok(extendBlock.includes("trialExtendedAt: serverTimestamp()"));
  assert.ok(extendBlock.includes("trialExtensionDays: extraDays"));
  assert.ok(extendBlock.includes("hasPaidHistory"), "يجب منع تمديد التجربة للحسابات المدفوعة");

  const reactivateBlock = serviceText.slice(
    serviceText.indexOf("export async function adminReactivateTenant"),
    serviceText.indexOf("export async function adminReviewActivationRequest")
  );
  assert.equal(reactivateBlock.includes("serverNowMs"), false, "adminReactivateTenant يجب ألا يعتمد على serverNowMs");
  assert.equal(reactivateBlock.includes("Date.now"), false, "adminReactivateTenant يجب ألا يعتمد على Date.now()");
  assert.ok(reactivateBlock.includes("resolveServerVerifiedStatusCandidates"));

  const reviewBlock = serviceText.slice(
    serviceText.indexOf("export async function adminReviewActivationRequest"),
    serviceText.indexOf("export async function adminSavePlan")
  );
  assert.equal(reviewBlock.includes("serverNowMs"), false, "adminReviewActivationRequest يجب ألا يعتمد على serverNowMs");
  assert.equal(reviewBlock.includes("Date.now"), false, "adminReviewActivationRequest يجب ألا يعتمد على Date.now()");
  assert.ok(reviewBlock.includes("resolveServerVerifiedStatusCandidates"));

  // 5. التحقق الثابت من AdminPanel.tsx بعدم تمرير serverNowMs للدوال الإدارية
  const adminPanelText = fs.readFileSync(path.resolve("src/saas/AdminPanel.tsx"), "utf8");
  assert.equal(adminPanelText.includes("adminExtendTrial(adminUser, t, days, serverNowMs)"), false);
  assert.equal(adminPanelText.includes("adminReactivateTenant(adminUser, t, serverNowMs)"), false);
  assert.equal(adminPanelText.includes("adminReviewActivationRequest(adminUser, req, decision, duration, serverNowMs)"), false);

  // 6. التحقق الثابت من قواعد Firestore: Branch A1 و A2 و A3 وحماية حقول التوقيت
  const rulesText = fs.readFileSync(path.resolve("firestore.rules"), "utf8");
  assert.ok(rulesText.includes("function isValidTrialExtensionDays(d) {\n      return d is int && d in [3, 7, 14, 30];\n    }"));
  assert.ok(rulesText.includes("function hasValidTrialAccess(tenantData)"));
  assert.ok(rulesText.includes("incoming().trialExtendedAt == request.time"));
  assert.ok(rulesText.includes("isValidTrialExtensionDays(incoming().trialExtensionDays)"));
  const a2BlockTrial = rulesText.slice(
    rulesText.indexOf("// Branch A2:"),
    rulesText.indexOf("function canOwnerChangeSubPtr")
  );
  assert.equal(a2BlockTrial.includes("'trialExtendedAt'"), false, "Branch A2 يجب ألا يسمح بتعديل trialExtendedAt");
  assert.equal(a2BlockTrial.includes("'trialExtensionDays'"), false, "Branch A2 يجب ألا يسمح بتعديل trialExtensionDays");
  assert.ok(
    rulesText.includes("inc.subscriptionStatus == 'expired' && ex.subscriptionStatus in ['suspended', 'pending_payment', 'trialing', 'active']") &&
      rulesText.includes("hasValidPaidSubscription(ex) == (inc.subscriptionStatus == 'active')") &&
      rulesText.includes("hasValidTrialAccess(ex) == (inc.subscriptionStatus == 'trialing')"),
    "يجب منع تحويل أي اشتراك مدفوع صالح أو تجربة صالحة إلى expired في قواعد Firestore"
  );
});

runTest("توافق الحساب المدفوع القديم (activeUntil == null دون activatedAt/subscriptionDays) في حالة pending_payment دون كسر الإغلاق الخادمي", () => {
  const now = 1_760_000_000_000;

  // 1. حساب مدفوع قديم دائم (planId != trial، لا يوجد activatedAt/subscriptionDays، activeUntil == null) في حالة pending_payment
  const legacyPermPending = makeTenant({
    subscriptionStatus: "pending_payment",
    planId: "pro",
    activeUntil: null,
    createdAt: Timestamp.fromMillis(now - 90 * DAY_MS),
  });
  const evalLegacyPending = evaluateTenantAccess(legacyPermPending, now);
  assert.equal(evalLegacyPending.allowed, true, "الحساب المدفوع القديم الدائم في pending_payment يجب أن يبقى فعّالاً");
  assert.equal(evalLegacyPending.state, "active");
  assert.equal(evalLegacyPending.hasPendingPayment, true);
  assert.equal(evalLegacyPending.remainingLabel, "دائم");

  const candLegacyPending = resolveServerVerifiedStatusCandidates(legacyPermPending);
  assert.equal(candLegacyPending.primaryStatus, "active");
  assert.equal(candLegacyPending.isPaidAccount, true);

  // 2. حساب خادمي منتهي (activatedAt + 30d في الماضي، activeUntil == null) في pending_payment يبقى مقفلاً بالكامل
  const serverExpiredPending = makeTenant({
    subscriptionStatus: "pending_payment",
    planId: "pro",
    activatedAt: Timestamp.fromMillis(now - 45 * DAY_MS),
    subscriptionDays: 30,
    activeUntil: null,
    createdAt: Timestamp.fromMillis(now - 90 * DAY_MS),
  });
  const evalSrvExp = evaluateTenantAccess(serverExpiredPending, now);
  assert.equal(evalSrvExp.allowed, false, "الحساب الخادمي المنتهي مع activeUntil == null يجب أن يبقى مقفلاً");
  assert.equal(evalSrvExp.state, "pending_payment");

  // 3. حساب قديم expired مع activeUntil == null يبقى مقفلاً بالكامل
  const legacyExpiredNull = makeTenant({
    subscriptionStatus: "expired",
    planId: "starter",
    activeUntil: null,
    createdAt: Timestamp.fromMillis(now - 90 * DAY_MS),
  });
  const evalLegacyExp = evaluateTenantAccess(legacyExpiredNull, now);
  assert.equal(evalLegacyExp.allowed, false);
  assert.equal(evalLegacyExp.state, "expired");

  // 4. التحقق من قاعدة firestore.rules: شمول pending_payment للحساب القديم الدائم + حارس منع التصعيد من expired -> pending_payment
  const rulesText = fs.readFileSync(path.resolve("firestore.rules"), "utf8");
  assert.ok(
    rulesText.includes("(tenantData.subscriptionStatus in ['active', 'suspended', 'pending_payment'] && tenantData.activeUntil == null)"),
    "hasValidPaidSubscription يجب أن تشمل pending_payment للحسابات المدفوعة القديمة التي activeUntil لديها null"
  );
  assert.ok(
    rulesText.includes("(!hasValidPaidSubscription(incoming()) || hasValidPaidSubscription(existing()))"),
    "يجب وجود حارس منع تصعيد حساب expired إلى pending_payment في قاعدة العميل"
  );
});

runTest("منع تكرار طلبات التفعيل والتجديد وحزم الأنواع الإضافية: أقفال مستقلة، fail-closed، التوافق مع الطلبات القديمة، والتحقق الثابت", () => {
  const makeReq = (overrides: Partial<ActivationRequestDoc>): ActivationRequestDoc => ({
    id: "req_1",
    tenantId: "u1",
    ownerUid: "u1",
    email: "w@workshop.jo",
    workshopName: "ورشة",
    phone: "0790000001",
    planId: "pro",
    billingCycle: "monthly",
    cliqNote: "",
    status: "pending",
    reviewedBy: "",
    createdAt: Timestamp.now(),
    updatedAt: Timestamp.now(),
    ...overrides,
  });

  // 1. مستخدم بدون طلبات معلقة وفي حالة ready -> كلا القفلين مفتوحان
  const openState = evaluatePendingRequestLocks(
    makeTenant({ subscriptionStatus: "active", planId: "business" }),
    [],
    "ready"
  );
  assert.equal(openState.subLocked, false);
  assert.equal(openState.addonLocked, false);

  // 2. طلب اشتراك معلّق يقفل الاشتراك فقط ولا يقفل طلب حزمة الأنواع الإضافية (قفلان مستقلان!)
  const subOnlyLocked = evaluatePendingRequestLocks(
    makeTenant({
      subscriptionStatus: "active",
      planId: "business",
      pendingSubRequestId: "req_sub_1",
    }),
    [makeReq({ id: "req_sub_1", status: "pending" })],
    "ready"
  );
  assert.equal(subOnlyLocked.subLocked, true);
  assert.equal(subOnlyLocked.addonLocked, false, "طلب الاشتراك المعلّق يجب ألا يعطّل طلب حزمة الأنواع الإضافية");
  assert.equal(subOnlyLocked.activePendingSub?.id, "req_sub_1");

  // 3. طلب حزمة أنواع إضافية معلّق يقفل الحزمة فقط ولا يقفل طلب الاشتراك
  const addonOnlyLocked = evaluatePendingRequestLocks(
    makeTenant({
      subscriptionStatus: "active",
      planId: "business",
      pendingAddonRequestId: "addon_1",
    }),
    [makeReq({ id: "addon_1", requestType: "extra_types_addon", status: "pending" })],
    "ready"
  );
  assert.equal(addonOnlyLocked.addonLocked, true);
  assert.equal(addonOnlyLocked.subLocked, false, "طلب الحزمة الإضافية المعلّق يجب ألا يعطّل طلب الاشتراك");
  assert.equal(addonOnlyLocked.activePendingAddon?.id, "addon_1");

  // 4. فشل التحميل (error) أو جاري التحميل (loading) -> fail-closed يقفل النوعين احترازياً
  const errState = evaluatePendingRequestLocks(
    makeTenant({ subscriptionStatus: "trialing" }),
    [],
    "error"
  );
  assert.equal(errState.subLocked, true);
  assert.equal(errState.addonLocked, true);
  assert.equal(errState.hasLoadError, true);

  const loadingState = evaluatePendingRequestLocks(
    makeTenant({ subscriptionStatus: "trialing" }),
    [],
    "loading"
  );
  assert.equal(loadingState.subLocked, true);
  assert.equal(loadingState.addonLocked, true);

  // 5. حالة legacy: مستأجر بحالة pending_payment بلا pendingSubRequestId -> يقفل الاشتراك احترازياً
  const legacyPendingPayment = evaluatePendingRequestLocks(
    makeTenant({ subscriptionStatus: "pending_payment", pendingSubRequestId: "" }),
    [],
    "ready"
  );
  assert.equal(legacyPendingPayment.subLocked, true);

  // 6. حالة legacy: وجود طلب pending في القائمة بدون مؤشر على المستأجر -> يكتشفه ويقفل النوع المطابق فقط
  const legacyUnlinkedSub = evaluatePendingRequestLocks(
    makeTenant({ subscriptionStatus: "active", planId: "business" }),
    [makeReq({ id: "req_old_legacy", status: "pending" })],
    "ready"
  );
  assert.equal(legacyUnlinkedSub.subLocked, true);
  assert.equal(legacyUnlinkedSub.legacyUnlinkedSub?.id, "req_old_legacy");
  assert.equal(legacyUnlinkedSub.addonLocked, false);

  // 7. بعد موافقة/رفض الطلب وفك القفل (أو انتهاء الطلب المشار إليه) -> يُفتح القفل من جديد
  const afterResolved = evaluatePendingRequestLocks(
    makeTenant({ subscriptionStatus: "active", planId: "pro", pendingSubRequestId: "" }),
    [makeReq({ id: "req_done", status: "approved" })],
    "ready"
  );
  assert.equal(afterResolved.subLocked, false);
  assert.equal(afterResolved.addonLocked, false);

  // 8. مؤشر مفقود (dangling pointer) يشير إلى مستند غير موجود في القائمة -> fail-closed يقفل احترازياً
  const danglingPtr = evaluatePendingRequestLocks(
    makeTenant({ subscriptionStatus: "active", pendingSubRequestId: "req_ghost" }),
    [],
    "ready"
  );
  assert.equal(danglingPtr.subLocked, true);

  // 8b. حساب قديم غير مسوّى (requestLocksReconciled !== true) يقفل النوعين احترازياً حتى لو كانت القائمة فارغة والحالة active!
  const unreconciledLegacy = evaluatePendingRequestLocks(
    makeTenant({
      subscriptionStatus: "active",
      planId: "business",
      requestLocksReconciled: false,
    }),
    [],
    "ready"
  );
  assert.equal(unreconciledLegacy.needsLegacyReconciliation, true);
  assert.equal(unreconciledLegacy.subLocked, true);
  assert.equal(unreconciledLegacy.addonLocked, true);

  // 9. التحقق الثابت من قواعد Firestore: بوابة تسوية البيانات القديمة، منع الحذف، مسار المؤشر اليتيم، وتشديد تحديث المالك
  const rulesText = fs.readFileSync(path.resolve("firestore.rules"), "utf8");
  for (const requiredRuleSnippet of [
    "function pendingSubId(tenantData)",
    "function pendingAddonId(tenantData)",
    "function hasReconciledRequestLocks(tenantData)",
    "function requestLocksReconciledUnchanged(inc, ex)",
    "function canAcquireSubLock(tenantData)",
    "function canAcquireAddonLock(tenantData)",
    "function adminCanClearSubLock(inc, ex, tenantId)",
    "function adminCanClearAddonLock(inc, ex, tenantId)",
    "function adminReconcileSubLockValid(inc, ex, tenantId)",
    "function adminReconcileAddonLockValid(inc, ex, tenantId)",
    "hasReconciledRequestLocks(tenantData)",
    "tenantData.subscriptionStatus != 'pending_payment'",
    "pendingSubId(getAfter(/databases/$(database)/documents/tenants/$(request.auth.uid)).data) == requestId",
    "pendingAddonId(getAfter(/databases/$(database)/documents/tenants/$(request.auth.uid)).data) == requestId",
    "pendingSubId(getAfter(/databases/$(database)/documents/tenants/$(existing().tenantId)).data) == ''",
    "pendingAddonId(getAfter(/databases/$(database)/documents/tenants/$(existing().tenantId)).data) == ''",
    "!('pendingSubRequestId' in incoming())",
    "!('pendingAddonRequestId' in incoming())",
    "existing().status != 'pending'",
    "incoming().planId != 'trial'",
    "incoming().planId != 'owner_free'",
  ]) {
    assert.ok(
      rulesText.includes(requiredRuleSnippet),
      `قواعد Firestore يجب أن تحتوي شرط القفل الذري: ${requiredRuleSnippet}`
    );
  }

  // 10. التحقق الثابت من src/saas/service.ts و SubscriptionModal.tsx و firebase-blueprint.json
  const serviceText = fs.readFileSync(path.resolve("src/saas/service.ts"), "utf8");
  assert.ok(serviceText.includes("export async function fetchMyActivationRequestsStrict"));
  assert.ok(serviceText.includes("export async function bindLegacyPendingLockIfNeeded"));
  assert.ok(serviceText.includes("export async function updatePendingActivationRequest"));
  assert.ok(serviceText.includes("export async function adminReviewActivationRequestWithDb"));
  assert.ok(serviceText.includes("export async function adminClearOrphanedRequestLockWithDb"));
  assert.ok(serviceText.includes("export async function adminReconcileTenantRequestLocksWithDb"));
  const submitBlock = serviceText.slice(
    serviceText.indexOf("export async function submitActivationRequest"),
    serviceText.indexOf("async function writeAuditLog")
  );
  assert.ok(submitBlock.includes("fetchMyActivationRequestsStrict(user.uid)"));
  assert.ok(submitBlock.includes("tenant.requestLocksReconciled !== true"));
  assert.ok(submitBlock.includes("pendingSubRequestId: reqId"));
  assert.ok(submitBlock.includes("pendingAddonRequestId: reqId"));

  const reviewBlock = serviceText.slice(
    serviceText.indexOf("export async function adminReviewActivationRequest"),
    serviceText.indexOf("export async function adminSavePlan")
  );
  assert.ok(reviewBlock.includes("prevTenant.pendingSubRequestId === req.id"));
  assert.ok(reviewBlock.includes("prevTenant.pendingAddonRequestId === req.id"));
  assert.ok(reviewBlock.includes("hasOtherActiveLockedSub"));
  assert.ok(reviewBlock.includes("canExitPendingPayment"));
  assert.ok(reviewBlock.includes('pendingSubRequestId: ""'));
  assert.ok(reviewBlock.includes('pendingAddonRequestId: ""'));
  assert.equal(reviewBlock.includes("serverNowMs"), false);
  assert.equal(reviewBlock.includes("Date.now"), false);

  const modalText = fs.readFileSync(path.resolve("src/saas/SubscriptionModal.tsx"), "utf8");
  assert.ok(modalText.includes("subInFlightRef"));
  assert.ok(modalText.includes("addonInFlightRef"));
  assert.ok(modalText.includes("evaluatePendingRequestLocks"));
  assert.ok(modalText.includes("updatePendingActivationRequest"));

  const blueprintText = fs.readFileSync(path.resolve("firebase-blueprint.json"), "utf8");
  assert.ok(blueprintText.includes('"pendingSubRequestId"'));
  assert.ok(blueprintText.includes('"pendingAddonRequestId"'));
  assert.ok(blueprintText.includes('"requestLocksReconciled"'));
});

runTest("جاهزية تسوية الحسابات القديمة (Legacy Migration Engine): الجرد القرائي، Dry Run، حماية المؤشر الحي، حجب المكرر، والتحقق البعدي وJSON", () => {
  const mkReq = (overrides: Partial<ActivationRequestDoc>): ActivationRequestDoc => ({
    id: "req_x",
    tenantId: "t1",
    ownerUid: "t1",
    email: "t1@workshop.jo",
    workshopName: "ورشة",
    phone: "0790000001",
    planId: "pro",
    billingCycle: "monthly",
    cliqNote: "حوالة",
    status: "pending",
    reviewedBy: "",
    createdAt: Timestamp.now(),
    updatedAt: Timestamp.now(),
    ...overrides,
  });

  // 1) حساب قديم بلا طلبات معلقة -> safe_reconcile
  const tZero = makeTenant({ ownerUid: "t_zero", email: "zero@w.jo", requestLocksReconciled: false });
  // 2) حساب قديم بطلب اشتراك واحد -> safe_reconcile ويربط المؤشر
  const tOneSub = makeTenant({ ownerUid: "t_one_sub", email: "sub@w.jo", requestLocksReconciled: false });
  const rOneSub = mkReq({ id: "req_sub_1", tenantId: "t_one_sub", ownerUid: "t_one_sub", email: "sub@w.jo" });
  // 3) حساب قديم بطلب إضافة واحد -> safe_reconcile ويربط مؤشر الإضافة فقط
  const tOneAddon = makeTenant({
    ownerUid: "t_one_addon",
    email: "addon@w.jo",
    planId: "business",
    subscriptionStatus: "active",
    requestLocksReconciled: false,
  });
  const rOneAddon = mkReq({
    id: "req_addon_1",
    tenantId: "t_one_addon",
    ownerUid: "t_one_addon",
    email: "addon@w.jo",
    requestType: "extra_types_addon",
    extraTypesCount: 5,
  });
  // 4) حساب لديه طلبات مكررة -> manual_review_blocked
  const tDup = makeTenant({ ownerUid: "t_dup", email: "dup@w.jo", requestLocksReconciled: false });
  const rDup1 = mkReq({ id: "req_dup_1", tenantId: "t_dup", ownerUid: "t_dup", email: "dup@w.jo" });
  const rDup2 = mkReq({ id: "req_dup_2", tenantId: "t_dup", ownerUid: "t_dup", email: "dup@w.jo" });
  // 5) حساب pending_payment عالق بلا طلب حي -> manual_review_blocked مع خيار معالجة صريح
  const tStalePP = makeTenant({
    ownerUid: "t_stale_pp",
    email: "pp@w.jo",
    subscriptionStatus: "pending_payment",
    requestLocksReconciled: false,
  });
  // 6) حساب مسوّى بمؤشر يتيم -> needs_orphan_clear_only
  const tOrphan = makeTenant({
    ownerUid: "t_orphan",
    email: "orphan@w.jo",
    requestLocksReconciled: true,
    pendingSubRequestId: "req_deleted_doc",
  });
  // 7) حساب بمؤشر حي -> لا يُمسّ مؤشره إطلاقاً
  const tLive = makeTenant({
    ownerUid: "t_live",
    email: "live@w.jo",
    requestLocksReconciled: false,
    pendingSubRequestId: "req_live_1",
  });
  const rLive = mkReq({ id: "req_live_1", tenantId: "t_live", ownerUid: "t_live", email: "live@w.jo" });
  // 8) حساب نظيف ومسوّى بالكامل -> already_clean
  const tClean = makeTenant({ ownerUid: "t_clean", email: "clean@w.jo", requestLocksReconciled: true });

  const inv = buildMigrationInventory(
    [tZero, tOneSub, tOneAddon, tDup, tStalePP, tOrphan, tLive, tClean],
    [rOneSub, rOneAddon, rDup1, rDup2, rLive]
  );

  assert.equal(inv.summary.totalTenants, 8);
  assert.equal(inv.summary.unreconciledCount, 6);
  assert.equal(inv.summary.reconciledCount, 2);
  assert.equal(inv.summary.pendingSubRequestCount, 4);
  assert.equal(inv.summary.pendingAddonRequestCount, 1);
  assert.equal(inv.summary.missingPointerTenantsCount, 3); // tOneSub, tOneAddon, tDup
  assert.equal(inv.summary.orphanedPointerTenantsCount, 1); // tOrphan
  assert.equal(inv.summary.duplicatePendingTenantsCount, 1); // tDup
  assert.equal(inv.summary.pendingPaymentAttentionCount, 1); // tStalePP
  assert.equal(inv.summary.safeReconcileCount, 4); // tZero, tOneSub, tOneAddon, tLive
  assert.equal(inv.summary.needsOrphanClearOnlyCount, 1); // tOrphan
  assert.equal(inv.summary.manualReviewBlockedCount, 2); // tDup, tStalePP
  assert.equal(inv.summary.alreadyCleanCount, 1); // tClean

  // معاينة Dry Run لحساب طلب الاشتراك الواحد
  const planOneSub = buildTenantReconciliationPlan(inv.byTenantId["t_one_sub"]);
  assert.equal(planOneSub.canExecute, true);
  assert.equal(planOneSub.expectedRuleBranch, "A4");
  assert.equal(planOneSub.targetSubRequestId, "req_sub_1");
  assert.equal(planOneSub.targetAddonRequestId, undefined);
  assert.equal(planOneSub.touchesLivePointer, false);

  // معاينة Dry Run لحساب المؤشر الحي -> يبقي المؤشر الحي دون تعديل (targetSubRequestId == undefined)
  const planLive = buildTenantReconciliationPlan(inv.byTenantId["t_live"]);
  assert.equal(planLive.canExecute, true);
  assert.equal(planLive.targetSubRequestId, undefined);
  assert.equal(planLive.touchesLivePointer, false);
  // ومحاولة بناء خطة تحرير مؤشر يتيم على مؤشر حي -> مرفوضة!
  const clearLivePlan = buildOrphanClearDryRunPlan(inv.byTenantId["t_live"], "subscription");
  assert.equal(clearLivePlan.canExecute, false);
  assert.equal(clearLivePlan.actionType, "blocked");
  assert.equal(clearLivePlan.touchesLivePointer, true);

  // حساب الطلبات المكررة -> محجوب كلياً من الفردي ومن الدفعات
  const planDup = buildTenantReconciliationPlan(inv.byTenantId["t_dup"]);
  assert.equal(planDup.canExecute, false);
  assert.equal(planDup.actionType, "blocked");
  const badBatch = buildBatchReconciliationDryRun([inv.byTenantId["t_zero"], inv.byTenantId["t_dup"]]);
  assert.equal(badBatch.valid, false);
  assert.equal(badBatch.blockedPlans.length, 1);

  // حساب pending_payment العالق -> محجوب من A4، ومعاينته لمعالجة الحالة العالقة تشير لفرع A2
  const planPPBlocked = buildTenantReconciliationPlan(inv.byTenantId["t_stale_pp"]);
  assert.equal(planPPBlocked.canExecute, false);
  const planPPResolve = buildStalePendingPaymentDryRunPlan(inv.byTenantId["t_stale_pp"]);
  assert.equal(planPPResolve.canExecute, true);
  assert.equal(planPPResolve.expectedRuleBranch, "A2");

  // معاينة تحرير المؤشر اليتيم لحساب t_orphan -> مسموح عبر فرع A2
  const planOrphan = buildOrphanClearDryRunPlan(inv.byTenantId["t_orphan"], "subscription");
  assert.equal(planOrphan.canExecute, true);
  assert.equal(planOrphan.expectedRuleBranch, "A2");
  assert.equal(planOrphan.targetSubRequestId, "");

  // حد الدفعة الصارم = 10 حسابات (11 حساب مرفوض!)
  assert.equal(MAX_MIGRATION_BATCH_SIZE, 10);
  const elevenItems = Array.from({ length: 11 }, (_, i) =>
    analyzeTenantMigration(
      makeTenant({ ownerUid: `u_${i}`, email: `u_${i}@w.jo`, requestLocksReconciled: false }),
      []
    )
  );
  const batch11 = buildBatchReconciliationDryRun(elevenItems);
  assert.equal(batch11.valid, false);
  assert.equal(batch11.exceededLimit, true);

  // التحقق البعدي النقي
  const vOk = verifyReconciledTenantSnapshot(
    makeTenant({ ownerUid: "t_one_sub", requestLocksReconciled: true, pendingSubRequestId: "req_sub_1" }),
    [rOneSub],
    { auditLogId: "log_123", auditLogExists: true }
  );
  assert.equal(vOk.verified, true);
  assert.equal(vOk.remainingIssues.length, 0);

  const vBad = verifyReconciledTenantSnapshot(
    makeTenant({ ownerUid: "t_one_sub", requestLocksReconciled: true, pendingSubRequestId: "" }),
    [rOneSub],
    { auditLogId: "log_missing", auditLogExists: false }
  );
  assert.equal(vBad.verified, false);
  assert.ok(vBad.remainingIssues.length >= 2);

  // فحص قابلية إعادة المحاولة: أخطاء الأمان والمؤشرات الحية وVERIFICATION_MISMATCH محظورة من الإعادة!
  for (const nonRetryCode of [
    "MANUAL_REVIEW_BLOCKED",
    "DUPLICATE_PENDING_REQUESTS",
    "LIVE_POINTER_PROTECTED",
    "PENDING_PAYMENT_REQUIRES_RESOLUTION",
    "STALE_DRY_RUN_PLAN",
    "INVALID_TARGET_REQUEST",
    "PERMISSION_DENIED",
    "BATCH_LIMIT_EXCEEDED",
    "VERIFICATION_MISMATCH",
  ] as const) {
    assert.equal(isRetryableMigrationErrorCode(nonRetryCode), false, `${nonRetryCode} يجب أن يكون غير قابل للإعادة`);
    const forcedErr = new MigrationOperationError(nonRetryCode, "test", true);
    assert.equal(forcedErr.retryable, false, `MigrationOperationError يجب أن يفرض fail-closed على ${nonRetryCode}`);
  }
  assert.equal(isRetryableMigrationErrorCode("TRANSACTION_FAILED"), true);

  // اختبار سلوكي: مستند قديم تالف يختلف فيه tenantId عن ownerUid -> يحجب التسوية وتحرير المؤشر ومعالجة pending_payment ويفشل التحقق البعدي
  const tCorrupt = makeTenant({
    ownerUid: "t_corrupt",
    email: "corrupt@w.jo",
    pendingSubRequestId: "ghost_ptr_corrupt",
    requestLocksReconciled: false,
  });
  const rCorrupt = mkReq({
    id: "req_corrupt_mismatch",
    tenantId: "t_corrupt",
    ownerUid: "different_owner_uid",
    email: "corrupt@w.jo",
  });
  const corruptAudit = analyzeTenantMigration(tCorrupt, [rCorrupt]);
  assert.equal(corruptAudit.category, "manual_review_blocked");
  assert.equal(corruptAudit.hasCorruptedPendingReq, true);
  assert.equal(buildTenantReconciliationPlan(corruptAudit).canExecute, false);
  assert.equal(buildOrphanClearDryRunPlan(corruptAudit, "subscription").canExecute, false);
  assert.equal(
    verifyReconciledTenantSnapshot(
      makeTenant({ ownerUid: "t_corrupt", requestLocksReconciled: true }),
      [rCorrupt],
      { auditLogId: "log_c", auditLogExists: true }
    ).verified,
    false
  );

  // اختبار سلوكي: manual_review_blocked (طلبات مكررة + مؤشر يتيم) محجوب في buildOrphanClearDryRunPlan
  const tDupOrphan = makeTenant({
    ownerUid: "t_dup_orphan",
    email: "duporph@w.jo",
    pendingSubRequestId: "ghost_dup_ptr",
    requestLocksReconciled: false,
  });
  const dupOrphanAudit = analyzeTenantMigration(tDupOrphan, [
    mkReq({ id: "r_do_1", tenantId: "t_dup_orphan", ownerUid: "t_dup_orphan" }),
    mkReq({ id: "r_do_2", tenantId: "t_dup_orphan", ownerUid: "t_dup_orphan" }),
  ]);
  assert.equal(dupOrphanAudit.category, "manual_review_blocked");
  assert.equal(buildOrphanClearDryRunPlan(dupOrphanAudit, "subscription").canExecute, false);

  // اختبار سلوكي: حساب مسوّى لديه مؤشر يتيم + طلب pending حي غير مربوط -> ممنوع تفريغ المؤشر
  const tRecOrphanLive = makeTenant({
    ownerUid: "t_rec_orphan_live",
    email: "recorph@w.jo",
    pendingSubRequestId: "ghost_rec_ptr",
    requestLocksReconciled: true,
  });
  const recOrphanLiveAudit = analyzeTenantMigration(tRecOrphanLive, [
    mkReq({ id: "r_unlinked_live", tenantId: "t_rec_orphan_live", ownerUid: "t_rec_orphan_live" }),
  ]);
  assert.equal(recOrphanLiveAudit.canClearOrphanSub, false);
  assert.equal(buildOrphanClearDryRunPlan(recOrphanLiveAudit, "subscription").canExecute, false);

  // تصدير JSON
  const jsonStr = buildMigrationReportJson(inv);
  const parsed = JSON.parse(jsonStr);
  assert.equal(parsed.schemaVersion, "shubbaki-legacy-migration-report-v1");
  assert.equal(parsed.maxBatchSize, 10);
  assert.equal(parsed.summary.totalTenants, 8);
  assert.equal(parsed.items.length, 8);

  // التحقق من واجهة AdminPanel.tsx وخلو service.ts من تجاوزات الاختبار العامة
  const adminPanelText = fs.readFileSync(path.resolve("src/saas/AdminPanel.tsx"), "utf8");
  assert.ok(adminPanelText.includes('"migration"'), "يجب وجود تبويب تسوية الحسابات في AdminPanel");
  assert.ok(adminPanelText.includes("dryRunConfirmed"), "يجب وجود تأكيد إداري صريح قبل التنفيذ");
  assert.ok(adminPanelText.includes("handleRequestStopBatch"), "يجب وجود زر إيقاف الدفعة");
  assert.ok(adminPanelText.includes("handlePreviewRetryFailedOnly"), "يجب وجود زر إعادة محاولة الفاشل فقط");
  assert.ok(adminPanelText.includes("handleExportMigrationReportJson"), "يجب وجود تصدير JSON");
  assert.equal(adminPanelText.includes("window.confirm"), false, "يُمنع استخدام window.confirm في iFrame");
  assert.equal(adminPanelText.includes("window.alert"), false, "يُمنع استخدام window.alert في iFrame");

  const serviceText = fs.readFileSync(path.resolve("src/saas/service.ts"), "utf8");
  assert.ok(serviceText.includes("export async function verifyTenantReconciliationWithDb"));
  assert.ok(serviceText.includes("export async function adminResolveStalePendingPaymentWithDb"));
  assert.equal(serviceText.includes("skipPostVerify"), false, "يجب إزالة skipPostVerify بالكامل من واجهات الخدمة");
  assert.equal(serviceText.includes("beforeCommitHook"), false, "يجب إزالة beforeCommitHook من واجهات الخدمة العامة");
});

async function runAsyncMigrationTests() {
  // اختبار منفّذ الدفعات الآمن: حد الـ 10، الإيقاف في المنتصف، منع manual_review_blocked، وإعادة محاولة الفاشل فقط
  const mkPlan = (id: string, blocked = false) => {
    const t = makeTenant({ ownerUid: id, email: `${id}@w.jo`, requestLocksReconciled: false });
    const reqs: ActivationRequestDoc[] = blocked
      ? [
          {
            id: `${id}_r1`,
            tenantId: id,
            ownerUid: id,
            email: t.email,
            workshopName: "ورشة",
            phone: "",
            planId: "pro",
            billingCycle: "monthly",
            cliqNote: "",
            status: "pending",
            reviewedBy: "",
            createdAt: Timestamp.now(),
            updatedAt: Timestamp.now(),
          },
          {
            id: `${id}_r2`,
            tenantId: id,
            ownerUid: id,
            email: t.email,
            workshopName: "ورشة",
            phone: "",
            planId: "pro",
            billingCycle: "monthly",
            cliqNote: "",
            status: "pending",
            reviewedBy: "",
            createdAt: Timestamp.now(),
            updatedAt: Timestamp.now(),
          },
        ]
      : [];
    return buildTenantReconciliationPlan(analyzeTenantMigration(t, reqs));
  };

  // 1) رفض 11 حساباً بـ BATCH_LIMIT_EXCEEDED
  let exceededErr: unknown = null;
  try {
    await runSafeMigrationBatch({
      plans: Array.from({ length: 11 }, (_, i) => mkPlan(`cap_${i}`)),
      executeOne: async () => {
        throw new Error("should never run");
      },
    });
  } catch (e) {
    exceededErr = e;
  }
  assert.ok(exceededErr instanceof MigrationOperationError);
  assert.equal(exceededErr.code, "BATCH_LIMIT_EXCEEDED");

  // 2) إيقاف الدفعة في المنتصف: يكمل العنصر الجاري ويوقف ما بعده دون البدء فيه
  let stopNow = false;
  const executedOrder: string[] = [];
  const stopBatch = await runSafeMigrationBatch({
    plans: [mkPlan("s1"), mkPlan("s2"), mkPlan("s3"), mkPlan("s4")],
    shouldStop: () => stopNow,
    executeOne: async (p) => {
      executedOrder.push(p.tenantId);
      if (p.tenantId === "s2") stopNow = true;
      return {
        tenantId: p.tenantId,
        workshopName: p.workshopName,
        email: p.email,
        status: "succeeded",
        actionType: "reconcile",
        auditLogId: `log_${p.tenantId}`,
        beforeState: "{}",
        afterState: "{}",
        message: "ok",
        errorCode: null,
        retryable: false,
        verification: null,
        executedAtIso: new Date().toISOString(),
      };
    },
  });
  assert.deepEqual(executedOrder, ["s1", "s2"]);
  assert.equal(stopBatch.stoppedByAdmin, true);
  assert.equal(stopBatch.succeededCount, 2);
  assert.equal(stopBatch.stoppedCount, 2);

  // 3) منع manual_review_blocked + إعادة محاولة الفاشل القابل للإعادة فقط (دون succeeded/skipped ودون LIVE_POINTER_PROTECTED)
  const mixedPlans = [
    mkPlan("m_ok"),
    mkPlan("m_skip"),
    mkPlan("m_blocked", true),
    mkPlan("m_transient"),
    mkPlan("m_live_err"),
  ];
  const mixedBatch = await runSafeMigrationBatch({
    plans: mixedPlans,
    executeOne: async (p) => {
      if (p.tenantId === "m_blocked") {
        throw new Error("manual_review_blocked must never reach executeOne");
      }
      if (p.tenantId === "m_transient") {
        throw new MigrationOperationError("TRANSACTION_FAILED", "فشل مؤقت", true);
      }
      if (p.tenantId === "m_live_err") {
        throw new MigrationOperationError("LIVE_POINTER_PROTECTED", "مؤشر حي محمي", false);
      }
      return {
        tenantId: p.tenantId,
        workshopName: p.workshopName,
        email: p.email,
        status: p.tenantId === "m_skip" ? "skipped" : "succeeded",
        actionType: p.tenantId === "m_skip" ? "noop" : "reconcile",
        auditLogId: p.tenantId === "m_skip" ? null : `log_${p.tenantId}`,
        beforeState: "{}",
        afterState: "{}",
        message: "done",
        errorCode: null,
        retryable: false,
        verification: null,
        executedAtIso: new Date().toISOString(),
      };
    },
  });

  assert.equal(mixedBatch.succeededCount, 1);
  assert.equal(mixedBatch.skippedCount, 2); // m_skip + m_blocked
  assert.equal(mixedBatch.failedCount, 2); // m_transient + m_live_err

  const freshInv = buildMigrationInventory(
    [
      makeTenant({ ownerUid: "m_ok", email: "m_ok@w.jo", requestLocksReconciled: true }),
      makeTenant({ ownerUid: "m_skip", email: "m_skip@w.jo", requestLocksReconciled: true }),
      makeTenant({ ownerUid: "m_blocked", email: "m_blocked@w.jo", requestLocksReconciled: false }),
      makeTenant({ ownerUid: "m_transient", email: "m_transient@w.jo", requestLocksReconciled: false }),
      makeTenant({ ownerUid: "m_live_err", email: "m_live_err@w.jo", requestLocksReconciled: false }),
    ],
    []
  );
  const retrySelection = selectRetryableFailedPlans(mixedBatch.results, freshInv);
  assert.deepEqual(
    retrySelection.retryPlans.map((p) => p.tenantId),
    ["m_transient"],
    "إعادة المحاولة يجب أن تشمل الفاشل القابل للإعادة فقط دون succeeded أو skipped أو الأخطاء المحمية"
  );
  assert.deepEqual(
    retrySelection.blockedFromRetry.map((r) => r.tenantId),
    ["m_live_err"],
    "LIVE_POINTER_PROTECTED يجب أن يُمنع من إعادة المحاولة"
  );
  assert.equal(retrySelection.preservedResults.length, 3); // m_ok, m_skip, m_blocked

  // 4) استبعاد VERIFICATION_MISMATCH من إعادة المحاولة + حفظ نوع العملية الأصلية (clear_orphan_sub/addon وresolve_stale_pending_payment دون تحويل إلى A4)
  const retryActionInv = buildMigrationInventory(
    [
      makeTenant({
        ownerUid: "rt_orphan_sub",
        email: "rt_os@w.jo",
        requestLocksReconciled: true,
        pendingSubRequestId: "ghost_sub_1",
      }),
      makeTenant({
        ownerUid: "rt_orphan_addon",
        email: "rt_oa@w.jo",
        requestLocksReconciled: true,
        pendingAddonRequestId: "ghost_addon_1",
      }),
      makeTenant({
        ownerUid: "rt_stale_pp",
        email: "rt_pp@w.jo",
        subscriptionStatus: "pending_payment",
        requestLocksReconciled: false,
      }),
      makeTenant({
        ownerUid: "rt_verify_mismatch",
        email: "rt_vm@w.jo",
        requestLocksReconciled: false,
      }),
    ],
    []
  );
  const prevMixedActions = [
    {
      tenantId: "rt_orphan_sub",
      workshopName: "ورشة 1",
      email: "rt_os@w.jo",
      status: "failed" as const,
      actionType: "clear_orphan_sub" as const,
      auditLogId: null,
      beforeState: "",
      afterState: "",
      message: "فشل مؤقت",
      errorCode: "TRANSACTION_FAILED" as const,
      retryable: true,
      verification: null,
      executedAtIso: new Date().toISOString(),
    },
    {
      tenantId: "rt_orphan_addon",
      workshopName: "ورشة 2",
      email: "rt_oa@w.jo",
      status: "failed" as const,
      actionType: "clear_orphan_addon" as const,
      auditLogId: null,
      beforeState: "",
      afterState: "",
      message: "فشل مؤقت",
      errorCode: "TRANSACTION_FAILED" as const,
      retryable: true,
      verification: null,
      executedAtIso: new Date().toISOString(),
    },
    {
      tenantId: "rt_stale_pp",
      workshopName: "ورشة 3",
      email: "rt_pp@w.jo",
      status: "failed" as const,
      actionType: "resolve_stale_pending_payment" as const,
      auditLogId: null,
      beforeState: "",
      afterState: "",
      message: "فشل مؤقت",
      errorCode: "TRANSACTION_FAILED" as const,
      retryable: true,
      verification: null,
      executedAtIso: new Date().toISOString(),
    },
    {
      tenantId: "rt_verify_mismatch",
      workshopName: "ورشة 4",
      email: "rt_vm@w.jo",
      status: "failed" as const,
      actionType: "reconcile" as const,
      auditLogId: "log_already_committed",
      beforeState: "{}",
      afterState: "{}",
      message: "فشل التحقق البعدي بعد الاعتماد",
      errorCode: "VERIFICATION_MISMATCH" as const,
      retryable: true, // حتى لو مُرّر true، يجب استبعاده!
      verification: null,
      executedAtIso: new Date().toISOString(),
    },
  ];
  const retryActionPick = selectRetryableFailedPlans(prevMixedActions, retryActionInv);
  assert.equal(retryActionPick.retryPlans.length, 3);
  assert.equal(retryActionPick.retryPlans[0].actionType, "clear_orphan_sub");
  assert.equal(retryActionPick.retryPlans[0].expectedRuleBranch, "A2");
  assert.equal(retryActionPick.retryPlans[1].actionType, "clear_orphan_addon");
  assert.equal(retryActionPick.retryPlans[1].expectedRuleBranch, "A2");
  assert.equal(retryActionPick.retryPlans[2].actionType, "resolve_stale_pending_payment");
  assert.equal(retryActionPick.retryPlans[2].expectedRuleBranch, "A2");
  assert.deepEqual(
    retryActionPick.blockedFromRetry.map((r) => r.tenantId),
    ["rt_verify_mismatch"],
    "VERIFICATION_MISMATCH يجب استبعاده نهائياً من إعادة المحاولة"
  );

  // 5) رفض أكثر من 10 خطط داخل selectRetryableFailedPlans نفسها برمز BATCH_LIMIT_EXCEEDED
  const elevenTenants = Array.from({ length: 11 }, (_, i) =>
    makeTenant({ ownerUid: `rt_cap_${i}`, email: `rt_cap_${i}@w.jo`, requestLocksReconciled: false })
  );
  const elevenInv = buildMigrationInventory(elevenTenants, []);
  const elevenFailedResults = elevenTenants.map((t) => ({
    tenantId: t.ownerUid,
    workshopName: t.workshopName,
    email: t.email,
    status: "failed" as const,
    actionType: "reconcile" as const,
    auditLogId: null,
    beforeState: "",
    afterState: "",
    message: "فشل مؤقت",
    errorCode: "TRANSACTION_FAILED" as const,
    retryable: true,
    verification: null,
    executedAtIso: new Date().toISOString(),
  }));
  let retryCapErr: unknown = null;
  try {
    selectRetryableFailedPlans(elevenFailedResults, elevenInv);
  } catch (e) {
    retryCapErr = e;
  }
  assert.ok(retryCapErr instanceof MigrationOperationError);
  assert.equal(retryCapErr.code, "BATCH_LIMIT_EXCEEDED");

  passed++;
  console.log("✓ اختبارات منفّذ الدفعات الآمن (حد 10، إيقاف الدفعة، منع manual_review_blocked، إعادة محاولة الفاشل فقط، حفظ actionType، استبعاد VERIFICATION_MISMATCH)");
  console.log(`\nاكتملت جميع اختبارات الأمان والاشتراكات وخطة Spark بنجاح (${passed}/${passed}).`);
}

runAsyncMigrationTests().catch((err) => {
  console.error("فشل اختبار محرك تسوية الحسابات القديمة:", err);
  process.exit(1);
});
