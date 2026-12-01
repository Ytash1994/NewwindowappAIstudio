/**
 * اختبارات قواعد أمان Firestore الحقيقية عبر Firebase Emulator (@firebase/rules-unit-testing).
 *
 * التشغيل الموصى به (يتطلب Java 17+ ومثبت Firebase CLI):
 *   npm run test:rules:emulator
 *
 * أو عند تشغيل محاكي Firestore مسبقاً على المنفذ 8899:
 *   FIRESTORE_EMULATOR_HOST=127.0.0.1:8899 npm run test:rules:direct
 */
import fs from "node:fs";
import path from "node:path";
import {
  assertFails,
  assertSucceeds,
  initializeTestEnvironment,
  type RulesTestEnvironment,
} from "@firebase/rules-unit-testing";
import {
  Timestamp,
  collection,
  deleteDoc,
  deleteField,
  doc,
  getDoc,
  getDocs,
  query,
  runTransaction,
  serverTimestamp,
  setDoc,
  updateDoc,
  where,
  type Firestore,
} from "firebase/firestore";
import {
  __setMigrationTestHooksForNodeTestsOnly,
  adminClearOrphanedRequestLockWithDb,
  adminReconcileTenantRequestLocksWithDb,
  adminResolveStalePendingPaymentWithDb,
  adminReviewActivationRequestWithDb,
  fetchTenantActivationRequestsWithDb,
  verifyTenantReconciliationWithDb,
} from "../src/saas/service";
import {
  MAX_MIGRATION_BATCH_SIZE,
  MigrationOperationError,
  buildBatchReconciliationDryRun,
  buildMigrationInventory,
  buildOrphanClearDryRunPlan,
  buildTenantReconciliationPlan,
  runSafeMigrationBatch,
  selectRetryableFailedPlans,
} from "../src/saas/migration";
import type { ActivationRequestDoc, TenantAccount } from "../src/saas/types";

const OWNER_EMAIL = "xtashtoush@gmail.com";
const OWNER_UID = "owner_admin_uid";
const PROJECT_ID = "demo-window-calc-spark";
const DAY_MS = 86_400_000;

const BUILTIN_TYPE = "شباك 3 مجاري نظامي";

function parseEmulatorHost(): { host: string; port: number } {
  const raw = process.env.FIRESTORE_EMULATOR_HOST || "127.0.0.1:8899";
  const [host, portStr] = raw.split(":");
  const port = Number(portStr) || 8899;
  return { host: host || "127.0.0.1", port };
}

function asDb(ctx: { firestore(): unknown }): Firestore {
  return ctx.firestore() as unknown as Firestore;
}

function makePlanDoc(
  id: string,
  opts: {
    name: string;
    maxProjects: number;
    maxCustomTypes: number;
    maxCustomFieldsPerType: number;
    allowExtraTypesAddon: boolean;
    sortOrder: number;
  }
) {
  return {
    id,
    name: opts.name,
    priceLabel: "10 دينار / شهرياً",
    priceMonthlyJod: 10,
    maxProjects: opts.maxProjects,
    allowExport: true,
    allowCustomTypes: opts.maxCustomTypes !== 0,
    maxCustomTypes: opts.maxCustomTypes,
    maxCustomFieldsPerType: opts.maxCustomFieldsPerType,
    allowExtraTypesAddon: opts.allowExtraTypesAddon,
    extraTypesPackSize: opts.allowExtraTypesAddon ? 5 : 0,
    extraTypesPackPriceJod: opts.allowExtraTypesAddon ? 10 : 0,
    active: true,
    sortOrder: opts.sortOrder,
    features: ["ميزة 1"],
    updatedAt: Timestamp.now(),
  };
}

function makeSeedTenant(
  uid: string,
  email: string,
  overrides: Record<string, unknown> = {}
) {
  const now = Timestamp.now();
  return {
    ownerUid: uid,
    email,
    displayName: "ورشة اختبار",
    workshopName: "ورشة اختبار",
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
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

function makeLegacySeedTenant(
  uid: string,
  email: string,
  overrides: Record<string, unknown> = {}
) {
  const base = makeSeedTenant(uid, email, overrides) as Record<string, unknown>;
  delete base.requestLocksReconciled;
  return base;
}

function makeProjectDoc(
  ownerUid: string,
  snapshot: Record<string, unknown>,
  ts: unknown = serverTimestamp()
) {
  return {
    ownerUid,
    name: "مشروع اختبار",
    windowType: BUILTIN_TYPE,
    unit: "cm",
    windowCount: 2,
    snapshot,
    createdAt: ts,
    updatedAt: ts,
  };
}

function makeUtypes(count: number) {
  return Array.from({ length: count }, (_, i) => ({ name: `نوع_مخصص_${i + 1}` }));
}

function makeFields(count: number) {
  return Array.from({ length: count }, (_, i) => ({
    id: `c_${i + 1}`,
    name: `علاقة_${i + 1}`,
    group: "frame",
  }));
}

async function seedBaseFixtures(testEnv: RulesTestEnvironment): Promise<void> {
  const nowMs = Date.now();
  const future30d = Timestamp.fromMillis(nowMs + 30 * DAY_MS);
  const past8d = Timestamp.fromMillis(nowMs - 8 * DAY_MS);

  await testEnv.withSecurityRulesDisabled(async (ctx) => {
    const db = asDb(ctx);

    await setDoc(doc(db, "config", "platform"), {
      whatsappPhone: "0798904182",
      cliqAlias: "WINDOWCALC",
      cliqBankName: "بنك تجريبي",
      cliqHolderName: "مالك المنصة",
      trialDaysDefault: 7,
      supportNote: "أرسل الإيصال عبر واتساب",
      updatedBy: OWNER_UID,
      updatedAt: Timestamp.now(),
    });

    await setDoc(
      doc(db, "plans", "starter"),
      makePlanDoc("starter", {
        name: "الباقة الأساسية",
        maxProjects: 25,
        maxCustomTypes: 0,
        maxCustomFieldsPerType: 2,
        allowExtraTypesAddon: false,
        sortOrder: 1,
      })
    );
    await setDoc(
      doc(db, "plans", "pro"),
      makePlanDoc("pro", {
        name: "الباقة الاحترافية",
        maxProjects: 200,
        maxCustomTypes: 2,
        maxCustomFieldsPerType: 5,
        allowExtraTypesAddon: false,
        sortOrder: 2,
      })
    );
    await setDoc(
      doc(db, "plans", "business"),
      makePlanDoc("business", {
        name: "باقة الورش والمصانع",
        maxProjects: -1,
        maxCustomTypes: 5,
        maxCustomFieldsPerType: -1,
        allowExtraTypesAddon: true,
        sortOrder: 3,
      })
    );

    // ورش متنوعة للاختبار
    await setDoc(
      doc(db, "tenants", "trial_ok"),
      makeSeedTenant("trial_ok", "trial_ok@workshop.jo", {
        subscriptionStatus: "trialing",
        planId: "trial",
        trialDays: 7,
        projectCount: 0,
      })
    );
    await setDoc(
      doc(db, "tenants", "trial_full"),
      makeSeedTenant("trial_full", "trial_full@workshop.jo", {
        subscriptionStatus: "trialing",
        planId: "trial",
        trialDays: 7,
        projectCount: 25,
      })
    );
    await setDoc(
      doc(db, "tenants", "trial_expired"),
      makeSeedTenant("trial_expired", "trial_expired@workshop.jo", {
        subscriptionStatus: "trialing",
        planId: "trial",
        trialDays: 7,
        createdAt: past8d,
        updatedAt: past8d,
        projectCount: 1,
      })
    );
    await setDoc(
      doc(db, "tenants", "pending_expired"),
      makeLegacySeedTenant("pending_expired", "pending_expired@workshop.jo", {
        subscriptionStatus: "pending_payment",
        planId: "trial",
        trialDays: 7,
        createdAt: past8d,
        updatedAt: past8d,
        projectCount: 1,
      })
    );
    await setDoc(
      doc(db, "tenants", "starter_user"),
      makeSeedTenant("starter_user", "starter@workshop.jo", {
        subscriptionStatus: "active",
        planId: "starter",
        activeUntil: future30d,
        projectCount: 1,
      })
    );
    await setDoc(
      doc(db, "tenants", "pro_user"),
      makeSeedTenant("pro_user", "pro@workshop.jo", {
        subscriptionStatus: "active",
        planId: "pro",
        activeUntil: future30d,
        extraCustomTypesQuota: 5, // يجب تجاهلها لأن pro لا تسمح بالحزمة الإضافية
        projectCount: 1,
      })
    );
    await setDoc(
      doc(db, "tenants", "biz_user"),
      makeSeedTenant("biz_user", "biz@workshop.jo", {
        subscriptionStatus: "active",
        planId: "business",
        activeUntil: future30d,
        extraCustomTypesQuota: 0,
        projectCount: 1,
      })
    );
    await setDoc(
      doc(db, "tenants", "biz_plus_user"),
      makeSeedTenant("biz_plus_user", "biz_plus@workshop.jo", {
        subscriptionStatus: "active",
        planId: "business",
        activeUntil: future30d,
        extraCustomTypesQuota: 5,
        projectCount: 1,
      })
    );
    await setDoc(
      doc(db, "tenants", "biz_legacy_high_quota"),
      makeSeedTenant("biz_legacy_high_quota", "biz_legacy@workshop.jo", {
        subscriptionStatus: "active",
        planId: "business",
        activeUntil: future30d,
        extraCustomTypesQuota: 20, // محاكاة حساب قديم بحصة مرتفعة للتحقق من سقف الـ 10 أنواع
        projectCount: 1,
      })
    );
    await setDoc(
      doc(db, "tenants", "biz_expired_active"),
      makeSeedTenant("biz_expired_active", "biz_expired@workshop.jo", {
        subscriptionStatus: "active",
        planId: "business",
        activeUntil: past8d, // اشتراك منتهي الصلاحية فعلياً رغم بقاء النص active
        extraCustomTypesQuota: 0,
        projectCount: 1,
      })
    );

    // مشاريع أولية للتحديث واختبارات العزل
    for (const uid of [
      "trial_expired",
      "pending_expired",
      "starter_user",
      "pro_user",
      "biz_user",
      "biz_plus_user",
      "biz_legacy_high_quota",
    ]) {
      await setDoc(
        doc(db, "tenants", uid, "projects", "proj_existing"),
        makeProjectDoc(uid, { utypes: [], custom: {} }, Timestamp.now())
      );
    }

    // طلب تفعيل CliQ معلق لاختبار الموافقة لمرة واحدة فقط
    await setDoc(doc(db, "activation_requests", "req_pending_1"), {
      tenantId: "trial_expired",
      ownerUid: "trial_expired",
      email: "trial_expired@workshop.jo",
      workshopName: "ورشة اختبار",
      phone: "0790000001",
      planId: "pro",
      billingCycle: "monthly",
      cliqNote: "حوالة رقم 12345",
      status: "pending",
      reviewedBy: "",
      createdAt: Timestamp.now(),
      updatedAt: Timestamp.now(),
    });

    // سجل تدقيق أولي لاختبار عدم القابلية للتعديل أو الحذف
    await setDoc(doc(db, "audit_logs", "log_seed_1"), {
      actorUid: OWNER_UID,
      actorEmail: OWNER_EMAIL,
      action: "seed",
      targetTenantId: "platform",
      details: "تهيئة أولية",
      beforeState: "",
      afterState: "",
      createdAt: Timestamp.now(),
    });
  });
}

async function main() {
  const rulesPath = path.resolve("firestore.rules");
  const rules = fs.readFileSync(rulesPath, "utf8");
  const { host, port } = parseEmulatorHost();

  const testEnv = await initializeTestEnvironment({
    projectId: PROJECT_ID,
    firestore: { rules, host, port },
  });

  let passed = 0;

  async function runCase(name: string, fn: () => Promise<void>) {
    await testEnv.clearFirestore();
    await seedBaseFixtures(testEnv);
    try {
      await fn();
      passed++;
      console.log(`✓ ${name}`);
    } catch (err) {
      console.error(`✗ ${name}`);
      throw err;
    }
  }

  try {
    // 1. مستخدم غير موثق البريد
    await runCase("رفض جميع عمليات المستخدم غير الموثّق (email_verified: false)", async () => {
      const unverified = testEnv.authenticatedContext("unv_1", {
        email: "unv@workshop.jo",
        email_verified: false,
      });
      const db = asDb(unverified);

      await assertFails(getDoc(doc(db, "config", "platform")));
      await assertFails(
        setDoc(doc(db, "tenants", "unv_1"), {
          ownerUid: "unv_1",
          email: "unv@workshop.jo",
          displayName: "ورشة",
          workshopName: "ورشة",
          phone: "0790000001",
          role: "owner",
          subscriptionStatus: "trialing",
          planId: "trial",
          trialDays: 7,
          activeUntil: null,
          adminNote: "",
          projectCount: 0,
          extraCustomTypesQuota: 0,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        })
      );
      await assertFails(
        setDoc(
          doc(db, "tenants", "unv_1", "projects", "p1"),
          makeProjectDoc("unv_1", {})
        )
      );
    });

    // 2. تسجيل جديد صالح + رفض التفعيل الذاتي وتغيير مدة التجربة والترقية لمدير
    await runCase("منع المستخدم من تفعيل اشتراكه بنفسه أو تغيير trialDays أو انتحال دور admin", async () => {
      const u = testEnv.authenticatedContext("new_user", {
        email: "new@workshop.jo",
        email_verified: true,
      });
      const db = asDb(u);

      // محاولة تفعيل ذاتي عند الإنشاء
      await assertFails(
        setDoc(doc(db, "tenants", "new_user"), {
          ownerUid: "new_user",
          email: "new@workshop.jo",
          displayName: "ورشة",
          workshopName: "ورشة",
          phone: "",
          role: "owner",
          subscriptionStatus: "active",
          planId: "business",
          trialDays: 7,
          activeUntil: null,
          adminNote: "",
          projectCount: 0,
          extraCustomTypesQuota: 0,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        })
      );

      // محاولة تعيين مدة تجربة مختلفة عن 7 أيام
      await assertFails(
        setDoc(doc(db, "tenants", "new_user"), {
          ownerUid: "new_user",
          email: "new@workshop.jo",
          displayName: "ورشة",
          workshopName: "ورشة",
          phone: "",
          role: "owner",
          subscriptionStatus: "trialing",
          planId: "trial",
          trialDays: 30,
          activeUntil: null,
          adminNote: "",
          projectCount: 0,
          extraCustomTypesQuota: 0,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        })
      );

      // محاولة انتحال دور admin
      await assertFails(
        setDoc(doc(db, "tenants", "new_user"), {
          ownerUid: "new_user",
          email: "new@workshop.jo",
          displayName: "ورشة",
          workshopName: "ورشة",
          phone: "",
          role: "admin",
          subscriptionStatus: "active",
          planId: "owner_free",
          trialDays: 0,
          activeUntil: null,
          adminNote: "",
          projectCount: 0,
          extraCustomTypesQuota: 0,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        })
      );

      // إنشاء سليم لتجربة 7 أيام ينجح
      await assertSucceeds(
        setDoc(doc(db, "tenants", "new_user"), {
          ownerUid: "new_user",
          email: "new@workshop.jo",
          displayName: "ورشة جديدة",
          workshopName: "ورشة جديدة",
          phone: "0791111111",
          role: "owner",
          subscriptionStatus: "trialing",
          planId: "trial",
          trialDays: 7,
          activeUntil: null,
          adminNote: "",
          projectCount: 0,
          extraCustomTypesQuota: 0,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        })
      );

      // محاولة الترقية الذاتية بعد الإنشاء
      await assertFails(
        updateDoc(doc(db, "tenants", "new_user"), {
          subscriptionStatus: "active",
          planId: "business",
          updatedAt: serverTimestamp(),
        })
      );

      // محاولة تعديل trialDays بعد الإنشاء
      await assertFails(
        updateDoc(doc(db, "tenants", "new_user"), {
          trialDays: 90,
          updatedAt: serverTimestamp(),
        })
      );
    });

    // 3. الوصول إلى ورشة أخرى (عزل كامل بين المستأجرين)
    await runCase("منع الوصول إلى بيانات أو مشاريع ورشة أخرى (Cross-Tenant Isolation)", async () => {
      const starterCtx = testEnv.authenticatedContext("starter_user", {
        email: "starter@workshop.jo",
        email_verified: true,
      });
      const db = asDb(starterCtx);

      await assertFails(getDoc(doc(db, "tenants", "pro_user")));
      await assertFails(getDoc(doc(db, "tenants", "pro_user", "projects", "proj_existing")));
      await assertFails(
        getDocs(
          query(
            collection(db, "tenants", "pro_user", "projects"),
            where("ownerUid", "==", "pro_user")
          )
        )
      );
      await assertFails(
        updateDoc(doc(db, "tenants", "pro_user", "projects", "proj_existing"), {
          name: "اختراق",
          updatedAt: serverTimestamp(),
        })
      );
      await assertFails(deleteDoc(doc(db, "tenants", "pro_user", "projects", "proj_existing")));
    });

    // 4. مستخدم انتهت تجربته (trialing و pending_payment)
    await runCase("قفل المشاريع للمستخدم المنتهية تجربته (بما فيها pending_payment) مع قفل ذري لطلب كليك ومنع التكرار على pending_payment القديم", async () => {
      for (const [uid, email] of [
        ["trial_expired", "trial_expired@workshop.jo"],
        ["pending_expired", "pending_expired@workshop.jo"],
      ] as const) {
        const ctx = testEnv.authenticatedContext(uid, { email, email_verified: true });
        const db = asDb(ctx);

        await assertFails(getDoc(doc(db, "tenants", uid, "projects", "proj_existing")));
        await assertFails(
          updateDoc(doc(db, "tenants", uid, "projects", "proj_existing"), {
            name: "بعد الانتهاء",
            updatedAt: serverTimestamp(),
          })
        );
        await assertFails(deleteDoc(doc(db, "tenants", uid, "projects", "proj_existing")));
      }

      // 1) إنشاء طلب مفرد بدون قفل ذري على tenants/{uid} -> مرفوض
      const trialExpDb = asDb(
        testEnv.authenticatedContext("trial_expired", {
          email: "trial_expired@workshop.jo",
          email_verified: true,
        })
      );
      await assertFails(
        setDoc(doc(trialExpDb, "activation_requests", "req_standalone_denied"), {
          tenantId: "trial_expired",
          ownerUid: "trial_expired",
          email: "trial_expired@workshop.jo",
          workshopName: "ورشة اختبار",
          phone: "0790000001",
          planId: "starter",
          billingCycle: "monthly",
          cliqNote: "بدون قفل",
          status: "pending",
          reviewedBy: "",
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        })
      );

      // 2) trial_expired يُنشئ طلب كليك ذرياً مع ربط pendingSubRequestId وتحويله إلى pending_payment -> قبول
      await assertSucceeds(
        runTransaction(trialExpDb, async (tx) => {
          tx.set(doc(trialExpDb, "activation_requests", "req_new_trial_expired"), {
            tenantId: "trial_expired",
            ownerUid: "trial_expired",
            email: "trial_expired@workshop.jo",
            workshopName: "ورشة اختبار",
            phone: "0790000001",
            planId: "starter",
            billingCycle: "monthly",
            cliqNote: "تحويل كليك",
            status: "pending",
            reviewedBy: "",
            createdAt: serverTimestamp(),
            updatedAt: serverTimestamp(),
          });
          tx.update(doc(trialExpDb, "tenants", "trial_expired"), {
            subscriptionStatus: "pending_payment",
            pendingSubRequestId: "req_new_trial_expired",
            updatedAt: serverTimestamp(),
          });
        })
      );

      // 3) pending_expired (حالة قديمة pending_payment بلا مؤشر) يُرفض له إنشاء طلب جديد (fail-closed)
      const pendExpDb = asDb(
        testEnv.authenticatedContext("pending_expired", {
          email: "pending_expired@workshop.jo",
          email_verified: true,
        })
      );
      await assertFails(
        runTransaction(pendExpDb, async (tx) => {
          tx.set(doc(pendExpDb, "activation_requests", "req_dup_legacy_pending"), {
            tenantId: "pending_expired",
            ownerUid: "pending_expired",
            email: "pending_expired@workshop.jo",
            workshopName: "ورشة اختبار",
            phone: "0790000001",
            planId: "starter",
            billingCycle: "monthly",
            cliqNote: "محاولة تكرار",
            status: "pending",
            reviewedBy: "",
            createdAt: serverTimestamp(),
            updatedAt: serverTimestamp(),
          });
          tx.update(doc(pendExpDb, "tenants", "pending_expired"), {
            subscriptionStatus: "pending_payment",
            pendingSubRequestId: "req_dup_legacy_pending",
            updatedAt: serverTimestamp(),
          });
        })
      );
    });

    // 5. تجاوز حد المشاريع maxProjects وعداد projectCount الذري
    await runCase("فرض حد maxProjects (25 للتجربة) ومنع إنشاء مشروع بدون زيادة projectCount أو إنقاصه زيفاً", async () => {
      // مستخدم عند الحد الأقصى 25 مشروع
      const fullCtx = testEnv.authenticatedContext("trial_full", {
        email: "trial_full@workshop.jo",
        email_verified: true,
      });
      const fullDb = asDb(fullCtx);

      await assertFails(
        runTransaction(fullDb, async (tx) => {
          const tRef = doc(fullDb, "tenants", "trial_full");
          const pRef = doc(fullDb, "tenants", "trial_full", "projects", "pj_26");
          tx.set(pRef, makeProjectDoc("trial_full", { utypes: [], custom: {} }));
          tx.update(tRef, {
            projectCount: 26,
            lastProjectActionId: "pj_26",
            updatedAt: serverTimestamp(),
          });
        })
      );

      // مستخدم سليم يحاول إنشاء مشروع بدون زيادة العداد ذرياً
      const okCtx = testEnv.authenticatedContext("trial_ok", {
        email: "trial_ok@workshop.jo",
        email_verified: true,
      });
      const okDb = asDb(okCtx);

      await assertFails(
        setDoc(
          doc(okDb, "tenants", "trial_ok", "projects", "pj_no_counter"),
          makeProjectDoc("trial_ok", { utypes: [], custom: {} })
        )
      );

      // إنشاء مشروع ذري سليم ينجح
      await assertSucceeds(
        runTransaction(okDb, async (tx) => {
          const tRef = doc(okDb, "tenants", "trial_ok");
          const pRef = doc(okDb, "tenants", "trial_ok", "projects", "pj_valid_1");
          tx.set(pRef, makeProjectDoc("trial_ok", { utypes: [], custom: {} }));
          tx.update(tRef, {
            projectCount: 1,
            lastProjectActionId: "pj_valid_1",
            updatedAt: serverTimestamp(),
          });
        })
      );

      // محاولة إنقاص projectCount دون حذف مشروع حقيقي تُرفض
      await assertFails(
        updateDoc(doc(okDb, "tenants", "trial_ok"), {
          projectCount: 0,
          lastProjectActionId: "fake_id",
          updatedAt: serverTimestamp(),
        })
      );
    });

    // 6. إصلاح تجاوز حدود الأنواع المخصصة (سقف 10 أنواع وفحص جميع العناصر 0..9)
    await runCase("سقف 10 أنواع مخصصة: 10 صالحة قبول، 11 رفض، النوع العاشر غير صالح رفض، وبدون name رفض", async () => {
      const starterDb = asDb(
        testEnv.authenticatedContext("starter_user", {
          email: "starter@workshop.jo",
          email_verified: true,
        })
      );
      const proDb = asDb(
        testEnv.authenticatedContext("pro_user", {
          email: "pro@workshop.jo",
          email_verified: true,
        })
      );
      const bizDb = asDb(
        testEnv.authenticatedContext("biz_user", {
          email: "biz@workshop.jo",
          email_verified: true,
        })
      );
      const bizPlusDb = asDb(
        testEnv.authenticatedContext("biz_plus_user", {
          email: "biz_plus@workshop.jo",
          email_verified: true,
        })
      );
      const bizLegacyHighDb = asDb(
        testEnv.authenticatedContext("biz_legacy_high_quota", {
          email: "biz_legacy@workshop.jo",
          email_verified: true,
        })
      );

      const updateSnap = (db: Firestore, uid: string, snapshot: Record<string, unknown>) =>
        updateDoc(doc(db, "tenants", uid, "projects", "proj_existing"), {
          snapshot,
          updatedAt: serverTimestamp(),
        });

      // utypes غير موجودة -> تُعامل كقائمة فارغة وتنجح على starter
      await assertSucceeds(updateSnap(starterDb, "starter_user", { custom: {} }));

      // utypes كـ string / map / null -> مرفوضة دائماً (بما فيها باقة Business)
      await assertFails(updateSnap(starterDb, "starter_user", { utypes: "bypass" }));
      await assertFails(updateSnap(bizDb, "biz_user", { utypes: "bypass" }));
      await assertFails(
        updateSnap(starterDb, "starter_user", { utypes: { "0": { name: "نوع" } } })
      );
      await assertFails(updateSnap(starterDb, "starter_user", { utypes: null }));

      // نوع إضافي لا يملك name -> رفض
      await assertFails(updateSnap(proDb, "pro_user", { utypes: [{ title: "بدون اسم" }] }));
      await assertFails(updateSnap(bizDb, "biz_user", { utypes: [{}] }));

      // اسم فارغ أو مسافات فقط أو عنصر ليس map -> رفض
      await assertFails(updateSnap(proDb, "pro_user", { utypes: [123] }));
      await assertFails(updateSnap(proDb, "pro_user", { utypes: [{ name: "" }] }));
      await assertFails(updateSnap(proDb, "pro_user", { utypes: [{ name: "   " }] }));

      // starter (حد 0) يرفض نوعاً واحداً
      await assertFails(updateSnap(starterDb, "starter_user", { utypes: makeUtypes(1) }));

      // pro (حد 2 حتى لو وُجد extraCustomTypesQuota) يقبل 2 ويرفض 3
      await assertSucceeds(updateSnap(proDb, "pro_user", { utypes: makeUtypes(2) }));
      await assertFails(updateSnap(proDb, "pro_user", { utypes: makeUtypes(3) }));

      // business (حد 5 بدون حزمة إضافية) يقبل 5 ويرفض 6
      await assertSucceeds(updateSnap(bizDb, "biz_user", { utypes: makeUtypes(5) }));
      await assertFails(updateSnap(bizDb, "biz_user", { utypes: makeUtypes(6) }));

      // 10 أنواع صالحة على business مع حزمة +5: قبول
      await assertSucceeds(updateSnap(bizPlusDb, "biz_plus_user", { utypes: makeUtypes(10) }));

      // 11 نوعاً: رفض على biz_plus_user وحتى على biz_legacy_high_quota (حصة قديمة 20)
      await assertFails(updateSnap(bizPlusDb, "biz_plus_user", { utypes: makeUtypes(11) }));
      await assertFails(
        updateSnap(bizLegacyHighDb, "biz_legacy_high_quota", { utypes: makeUtypes(11) })
      );

      // النوع العاشر (الفهرس 9) ببنية غير صالحة أو بدون name: رفض
      await assertFails(
        updateSnap(bizPlusDb, "biz_plus_user", {
          utypes: [...makeUtypes(9), "invalid_10th_item"],
        })
      );
      await assertFails(
        updateSnap(bizPlusDb, "biz_plus_user", {
          utypes: [...makeUtypes(9), { label: "بدون حقل name" }],
        })
      );
      await assertFails(
        updateSnap(bizPlusDb, "biz_plus_user", {
          utypes: [...makeUtypes(9), { name: "   " }],
        })
      );
    });

    // 7. إصلاح customFieldsWithinLimit ومحاولة تجاوز الحماية باستخدام باقة Business
    await runCase("رفض مفاتيح custom غير المعروفة والقيم غير list (string/map) وتجاوز العلاقات ومحاولات تجاوز Business", async () => {
      const starterDb = asDb(
        testEnv.authenticatedContext("starter_user", {
          email: "starter@workshop.jo",
          email_verified: true,
        })
      );
      const proDb = asDb(
        testEnv.authenticatedContext("pro_user", {
          email: "pro@workshop.jo",
          email_verified: true,
        })
      );
      const bizDb = asDb(
        testEnv.authenticatedContext("biz_user", {
          email: "biz@workshop.jo",
          email_verified: true,
        })
      );
      const bizPlusDb = asDb(
        testEnv.authenticatedContext("biz_plus_user", {
          email: "biz_plus@workshop.jo",
          email_verified: true,
        })
      );

      const updateSnap = (db: Firestore, uid: string, snapshot: Record<string, unknown>) =>
        updateDoc(doc(db, "tenants", uid, "projects", "proj_existing"), {
          snapshot,
          updatedAt: serverTimestamp(),
        });

      // custom ليست map (string / list / null / int) -> رفض حتى على باقة Business
      for (const badCustom of ["not-a-map", ["bad"], null, 42]) {
        await assertFails(updateSnap(starterDb, "starter_user", { custom: badCustom }));
        await assertFails(updateSnap(bizDb, "biz_user", { custom: badCustom }));
      }

      // مفتاح custom بقيمة string -> رفض (على starter و pro و business)
      await assertFails(
        updateSnap(starterDb, "starter_user", {
          custom: { [BUILTIN_TYPE]: "not-a-list" },
        })
      );
      await assertFails(
        updateSnap(bizDb, "biz_user", {
          custom: { [BUILTIN_TYPE]: "string-bypass-on-business" },
        })
      );

      // مفتاح custom بقيمة map -> رفض (على starter و pro و business)
      await assertFails(
        updateSnap(proDb, "pro_user", {
          custom: { [BUILTIN_TYPE]: { count: 99 } },
        })
      );
      await assertFails(
        updateSnap(bizDb, "biz_user", {
          custom: { [BUILTIN_TYPE]: { hacked: true } },
        })
      );

      // مفتاح custom غير معروف -> رفض على starter و pro وحتى على business مع 10 أنواع
      await assertFails(
        updateSnap(starterDb, "starter_user", {
          custom: { "مفتاح_غير_معروف": makeFields(1) },
        })
      );
      await assertFails(
        updateSnap(bizPlusDb, "biz_plus_user", {
          utypes: makeUtypes(10),
          custom: { "مفتاح_مجهول_على_بزنس": makeFields(1) },
        })
      );

      // تجاوز عدد العلاقات المسموح: starter (حد 2) يقبل 2 ويرفض 3
      await assertSucceeds(
        updateSnap(starterDb, "starter_user", {
          custom: { [BUILTIN_TYPE]: makeFields(2) },
        })
      );
      await assertFails(
        updateSnap(starterDb, "starter_user", {
          custom: { [BUILTIN_TYPE]: makeFields(3) },
        })
      );

      // تجاوز عدد العلاقات المسموح: pro (حد 5) يقبل 5 ويرفض 6 على الأساسي والمخصص
      await assertSucceeds(
        updateSnap(proDb, "pro_user", {
          utypes: makeUtypes(2),
          custom: {
            [BUILTIN_TYPE]: makeFields(5),
            "نوع_مخصص_1": makeFields(5),
          },
        })
      );
      await assertFails(
        updateSnap(proDb, "pro_user", {
          custom: { [BUILTIN_TYPE]: makeFields(6) },
        })
      );
      await assertFails(
        updateSnap(proDb, "pro_user", {
          utypes: makeUtypes(2),
          custom: { "نوع_مخصص_1": makeFields(6) },
        })
      );

      // باقة Business صالحة: 10 أنواع صالحة + علاقات على النوع العاشر والأساسي -> قبول
      await assertSucceeds(
        updateSnap(bizPlusDb, "biz_plus_user", {
          utypes: makeUtypes(10),
          custom: {
            [BUILTIN_TYPE]: makeFields(12),
            "نوع_مخصص_10": makeFields(8),
          },
        })
      );

      // محاولة تجاوز الحماية على Business بوضع قيمة غير list داخل النوع العاشر -> رفض
      await assertFails(
        updateSnap(bizPlusDb, "biz_plus_user", {
          utypes: makeUtypes(10),
          custom: {
            "نوع_مخصص_10": "not-a-list",
          },
        })
      );
    });

    // 7ب. مراجعة سقف extraCustomTypesQuota (لا يتجاوز المجموع 10 أبداً)
    await runCase("منع منح أو طلب حصة extraCustomTypesQuota تجعل إجمالي الأنواع المخصصة يتجاوز 10", async () => {
      const adminDb = asDb(
        testEnv.authenticatedContext(OWNER_UID, {
          email: OWNER_EMAIL,
          email_verified: true,
        })
      );
      const bizDb = asDb(
        testEnv.authenticatedContext("biz_user", {
          email: "biz@workshop.jo",
          email_verified: true,
        })
      );
      const bizPlusDb = asDb(
        testEnv.authenticatedContext("biz_plus_user", {
          email: "biz_plus@workshop.jo",
          email_verified: true,
        })
      );

      // Business (base=5, extra=0) يطلب +5 (المجموع 10) بدون قفل ذري -> رفض، ومع قفل pendingAddonRequestId ذرياً -> قبول
      await assertFails(
        setDoc(doc(bizDb, "activation_requests", "req_addon_standalone_denied"), {
          tenantId: "biz_user",
          ownerUid: "biz_user",
          email: "biz@workshop.jo",
          workshopName: "ورشة اختبار",
          phone: "0790000001",
          planId: "business",
          billingCycle: "monthly",
          cliqNote: "بدون قفل ذري",
          status: "pending",
          reviewedBy: "",
          requestType: "extra_types_addon",
          extraTypesCount: 5,
          addonPriceJod: 10,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        })
      );

      await assertSucceeds(
        runTransaction(bizDb, async (tx) => {
          tx.set(doc(bizDb, "activation_requests", "req_addon_ok"), {
            tenantId: "biz_user",
            ownerUid: "biz_user",
            email: "biz@workshop.jo",
            workshopName: "ورشة اختبار",
            phone: "0790000001",
            planId: "business",
            billingCycle: "monthly",
            cliqNote: "حزمة إضافية",
            status: "pending",
            reviewedBy: "",
            requestType: "extra_types_addon",
            extraTypesCount: 5,
            addonPriceJod: 10,
            createdAt: serverTimestamp(),
            updatedAt: serverTimestamp(),
          });
          tx.update(doc(bizDb, "tenants", "biz_user"), {
            pendingAddonRequestId: "req_addon_ok",
            updatedAt: serverTimestamp(),
          });
        })
      );

      // Business Plus (base=5, extra=5 = 10 بالفعل) يطلب +5 إضافية (المجموع 15 > 10) حتى مع قفل ذري -> رفض
      await assertFails(
        runTransaction(bizPlusDb, async (tx) => {
          tx.set(doc(bizPlusDb, "activation_requests", "req_addon_over10"), {
            tenantId: "biz_plus_user",
            ownerUid: "biz_plus_user",
            email: "biz_plus@workshop.jo",
            workshopName: "ورشة اختبار",
            phone: "0790000001",
            planId: "business",
            billingCycle: "monthly",
            cliqNote: "محاولة تجاوز 10",
            status: "pending",
            reviewedBy: "",
            requestType: "extra_types_addon",
            extraTypesCount: 5,
            addonPriceJod: 10,
            createdAt: serverTimestamp(),
            updatedAt: serverTimestamp(),
          });
          tx.update(doc(bizPlusDb, "tenants", "biz_plus_user"), {
            pendingAddonRequestId: "req_addon_over10",
            updatedAt: serverTimestamp(),
          });
        })
      );

      // المدير يمنح biz_user (base=5, extra=0 -> 5) المجموع 10 -> قبول
      await assertSucceeds(
        updateDoc(doc(adminDb, "tenants", "biz_user"), {
          extraCustomTypesQuota: 5,
          updatedAt: serverTimestamp(),
        })
      );

      // المدير يحاول منح biz_plus_user (base=5, extra=5 -> 10) المجموع 15 > 10 -> رفض
      await assertFails(
        updateDoc(doc(adminDb, "tenants", "biz_plus_user"), {
          extraCustomTypesQuota: 10,
          updatedAt: serverTimestamp(),
        })
      );

      // المدير يحاول منح pro_user (لا تسمح بحزمة إضافية) حصة إضافية -> رفض
      await assertFails(
        updateDoc(doc(adminDb, "tenants", "pro_user"), {
          extraCustomTypesQuota: 3,
          updatedAt: serverTimestamp(),
        })
      );

      // مشترك Business منتهي الصلاحية فعلياً (activeUntil في الماضي) يحاول طلب حزمة إضافية -> رفض
      const bizExpiredDb = asDb(
        testEnv.authenticatedContext("biz_expired_active", {
          email: "biz_expired@workshop.jo",
          email_verified: true,
        })
      );
      await assertFails(
        setDoc(doc(bizExpiredDb, "activation_requests", "req_addon_expired"), {
          tenantId: "biz_expired_active",
          ownerUid: "biz_expired_active",
          email: "biz_expired@workshop.jo",
          workshopName: "ورشة اختبار",
          phone: "0790000001",
          planId: "business",
          billingCycle: "monthly",
          cliqNote: "محاولة بعد الانتهاء",
          status: "pending",
          reviewedBy: "",
          requestType: "extra_types_addon",
          extraTypesCount: 5,
          addonPriceJod: 10,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        })
      );
    });

    // 8. مستخدم عادي يحاول تعديل plans أو config
    await runCase("رفض تعديل المستخدم العادي لمجموعات plans أو config/platform", async () => {
      const userDb = asDb(
        testEnv.authenticatedContext("starter_user", {
          email: "starter@workshop.jo",
          email_verified: true,
        })
      );

      await assertFails(
        updateDoc(doc(userDb, "plans", "starter"), {
          maxProjects: -1,
          updatedAt: serverTimestamp(),
        })
      );
      await assertFails(deleteDoc(doc(userDb, "plans", "starter")));
      await assertFails(
        updateDoc(doc(userDb, "config", "platform"), {
          whatsappPhone: "0799999999",
          updatedBy: "starter_user",
          updatedAt: serverTimestamp(),
        })
      );
    });

    // 9. حماية audit_logs وذرية adminSavePlan و adminSavePlatformConfig وتثبيت trialDaysDefault == 7
    await runCase("حماية audit_logs وتثبيت trialDaysDefault == 7 ونجاح معاملات المدير الذرية", async () => {
      const userDb = asDb(
        testEnv.authenticatedContext("starter_user", {
          email: "starter@workshop.jo",
          email_verified: true,
        })
      );
      const adminDb = asDb(
        testEnv.authenticatedContext(OWNER_UID, {
          email: OWNER_EMAIL,
          email_verified: true,
        })
      );

      // المستخدم العادي ممنوع من قراءة أو كتابة audit_logs
      await assertFails(getDoc(doc(userDb, "audit_logs", "log_seed_1")));
      await assertFails(
        setDoc(doc(userDb, "audit_logs", "log_user_fake"), {
          actorUid: "starter_user",
          actorEmail: "starter@workshop.jo",
          action: "fake",
          targetTenantId: "starter_user",
          details: "fake",
          createdAt: serverTimestamp(),
        })
      );

      // حتى المدير ممنوع من تعديل أو حذف audit_logs
      await assertFails(
        updateDoc(doc(adminDb, "audit_logs", "log_seed_1"), { details: "معدل" })
      );
      await assertFails(deleteDoc(doc(adminDb, "audit_logs", "log_seed_1")));

      // المدير ممنوع من تغيير trialDaysDefault إلى أي قيمة غير 7
      await assertFails(
        updateDoc(doc(adminDb, "config", "platform"), {
          trialDaysDefault: 14,
          updatedBy: OWNER_UID,
          updatedAt: serverTimestamp(),
        })
      );

      // معاملة ذرية للمدير: تحديث config/platform (مع trialDaysDefault == 7) + كتابة audit_logs معاً
      await assertSucceeds(
        runTransaction(adminDb, async (tx) => {
          const cfgRef = doc(adminDb, "config", "platform");
          await tx.get(cfgRef);
          tx.set(cfgRef, {
            whatsappPhone: "0798904182",
            cliqAlias: "NEWALIAS",
            cliqBankName: "بنك محدث",
            cliqHolderName: "مالك المنصة",
            trialDaysDefault: 7,
            supportNote: "ملاحظة محدثة",
            updatedBy: OWNER_UID,
            updatedAt: serverTimestamp(),
          });
          tx.set(doc(adminDb, "audit_logs", "log_cfg_atomic"), {
            actorUid: OWNER_UID,
            actorEmail: OWNER_EMAIL,
            action: "update_platform_config",
            targetTenantId: "platform",
            details: "تحديث ذري للإعدادات",
            beforeState: "{}",
            afterState: "{}",
            createdAt: serverTimestamp(),
          });
        })
      );

      // معاملة ذرية للمدير: تحديث plans/starter + كتابة audit_logs معاً
      await assertSucceeds(
        runTransaction(adminDb, async (tx) => {
          const planRef = doc(adminDb, "plans", "starter");
          await tx.get(planRef);
          tx.set(planRef, {
            ...makePlanDoc("starter", {
              name: "الباقة الأساسية المحدثة",
              maxProjects: 30,
              maxCustomTypes: 0,
              maxCustomFieldsPerType: 2,
              allowExtraTypesAddon: false,
              sortOrder: 1,
            }),
            updatedAt: serverTimestamp(),
          });
          tx.set(doc(adminDb, "audit_logs", "log_plan_atomic"), {
            actorUid: OWNER_UID,
            actorEmail: OWNER_EMAIL,
            action: "save_plan",
            targetTenantId: "starter",
            details: "تحديث ذري للباقة",
            beforeState: "{}",
            afterState: "{}",
            createdAt: serverTimestamp(),
          });
        })
      );
    });

    // 10. اعتماد طلب CliQ لمرة واحدة فقط ومنع الموافقة المزدوجة
    await runCase("اعتماد طلب كليك لمرة واحدة فقط داخل معاملة ذرية ورفض الاعتماد المزدوج", async () => {
      const adminDb = asDb(
        testEnv.authenticatedContext(OWNER_UID, {
          email: OWNER_EMAIL,
          email_verified: true,
        })
      );
      const reqRef = doc(adminDb, "activation_requests", "req_pending_1");
      const tenantRef = doc(adminDb, "tenants", "trial_expired");

      // الموافقة الأولى تنجح
      await assertSucceeds(
        runTransaction(adminDb, async (tx) => {
          const rSnap = await tx.get(reqRef);
          if (!rSnap.exists()) throw new Error("missing req");
          tx.update(reqRef, {
            status: "approved",
            reviewedBy: OWNER_UID,
            updatedAt: serverTimestamp(),
          });
          tx.update(tenantRef, {
            subscriptionStatus: "active",
            planId: "pro",
            activatedAt: serverTimestamp(),
            subscriptionDays: 30,
            activeUntil: null,
            extraCustomTypesQuota: 0,
            adminNote: "تأكيد كليك",
            updatedAt: serverTimestamp(),
          });
          tx.set(doc(adminDb, "audit_logs", "log_approve_1"), {
            actorUid: OWNER_UID,
            actorEmail: OWNER_EMAIL,
            action: "approve_payment_request",
            targetTenantId: "trial_expired",
            details: "تأكيد دفع",
            beforeState: "{}",
            afterState: "{}",
            createdAt: serverTimestamp(),
          });
        })
      );

      // المحاولة الثانية على نفس الطلب (سواء موافقة أو رفض) تُرفض من قواعد Firestore
      await assertFails(
        updateDoc(reqRef, {
          status: "approved",
          reviewedBy: OWNER_UID,
          updatedAt: serverTimestamp(),
        })
      );
      await assertFails(
        updateDoc(reqRef, {
          status: "rejected",
          reviewedBy: OWNER_UID,
          updatedAt: serverTimestamp(),
        })
      );
    });

    // 11. رفض المالك غير الموثق والمجموعات المعطلة في خطة Spark
    await runCase("رفض بريد المالك غير الموثق وإغلاق المجموعات المعطلة (admins / config_private / expiry_alerts)", async () => {
      const unverifiedAdminDb = asDb(
        testEnv.authenticatedContext(OWNER_UID, {
          email: OWNER_EMAIL,
          email_verified: false,
        })
      );
      const adminDb = asDb(
        testEnv.authenticatedContext(OWNER_UID, {
          email: OWNER_EMAIL,
          email_verified: true,
        })
      );

      await assertFails(getDocs(collection(unverifiedAdminDb, "tenants")));
      await assertFails(setDoc(doc(adminDb, "admins", "other_uid"), { email: "x@y.com" }));
      await assertFails(setDoc(doc(adminDb, "config_private", "secrets"), { token: "x" }));
      await assertFails(setDoc(doc(adminDb, "expiry_alerts", "a1"), { uid: "u1" }));
    });

    // 12. تفعيل جديد بتوقيت الخادم ورفض أي activatedAt من العميل أو subscriptionDays غير مدعومة
    await runCase("توقيت الاشتراكات الخادمي: قبول serverTimestamp + [30,90,365] ورفض أي توقيت عميل أو مدة غير مدعومة", async () => {
      const adminDb = asDb(
        testEnv.authenticatedContext(OWNER_UID, {
          email: OWNER_EMAIL,
          email_verified: true,
        })
      );
      const tenantRef = doc(adminDb, "tenants", "trial_expired");
      const nowMs = Date.now();

      // 1) رفض إرسال activatedAt بقيمة Timestamp عشوائية من العميل (حتى لو قريبة من الآن)
      await assertFails(
        updateDoc(tenantRef, {
          subscriptionStatus: "active",
          planId: "starter",
          activatedAt: Timestamp.fromMillis(nowMs),
          subscriptionDays: 30,
          activeUntil: null,
          extraCustomTypesQuota: 0,
          adminNote: "توقيت عميل عشوائي",
          updatedAt: serverTimestamp(),
        })
      );

      // 2) رفض إرسال activatedAt بتاريخ مستقبلي (+10 أيام)
      await assertFails(
        updateDoc(tenantRef, {
          subscriptionStatus: "active",
          planId: "starter",
          activatedAt: Timestamp.fromMillis(nowMs + 10 * DAY_MS),
          subscriptionDays: 30,
          activeUntil: null,
          extraCustomTypesQuota: 0,
          adminNote: "تاريخ مستقبلي",
          updatedAt: serverTimestamp(),
        })
      );

      // 3) رفض إرسال activatedAt بتاريخ قديم (-5 أيام)
      await assertFails(
        updateDoc(tenantRef, {
          subscriptionStatus: "active",
          planId: "starter",
          activatedAt: Timestamp.fromMillis(nowMs - 5 * DAY_MS),
          subscriptionDays: 30,
          activeUntil: null,
          extraCustomTypesQuota: 0,
          adminNote: "تاريخ قديم",
          updatedAt: serverTimestamp(),
        })
      );

      // 4) رفض أي subscriptionDays غير مدعومة (15، 60، 1000، 0، -1، نص، كسر، null)
      for (const badDays of [15, 60, 1000, 0, -1, 30.5, "30", null]) {
        await assertFails(
          updateDoc(tenantRef, {
            subscriptionStatus: "active",
            planId: "starter",
            activatedAt: serverTimestamp(),
            subscriptionDays: badDays as unknown as number,
            activeUntil: null,
            extraCustomTypesQuota: 0,
            adminNote: "مدة غير صالحة",
            updatedAt: serverTimestamp(),
          })
        );
      }

      // 5) رفض تمرير activeUntil غير null مع التفعيل الجديد
      await assertFails(
        updateDoc(tenantRef, {
          subscriptionStatus: "active",
          planId: "starter",
          activatedAt: serverTimestamp(),
          subscriptionDays: 30,
          activeUntil: Timestamp.fromMillis(nowMs + 365 * DAY_MS),
          extraCustomTypesQuota: 0,
          adminNote: "محاولة تمرير activeUntil",
          updatedAt: serverTimestamp(),
        })
      );

      // 6) رفض تحويل الحالة إلى active بدون activatedAt == request.time
      await assertFails(
        updateDoc(tenantRef, {
          subscriptionStatus: "active",
          adminNote: "تفعيل بدون وقت خادم",
          updatedAt: serverTimestamp(),
        })
      );

      // 7) تفعيل جديد صالح (serverTimestamp + 30 يوم + activeUntil: null) ينجح
      await assertSucceeds(
        updateDoc(tenantRef, {
          subscriptionStatus: "active",
          planId: "pro",
          activatedAt: serverTimestamp(),
          subscriptionDays: 30,
          activeUntil: null,
          extraCustomTypesQuota: 0,
          adminNote: "تفعيل 30 يوم",
          updatedAt: serverTimestamp(),
        })
      );

      // التحقق أن الحساب المفعّل يستطيع قراءة وتعديل مشاريعه فوراً
      const userDb = asDb(
        testEnv.authenticatedContext("trial_expired", {
          email: "trial_expired@workshop.jo",
          email_verified: true,
        })
      );
      await assertSucceeds(getDoc(doc(userDb, "tenants", "trial_expired", "projects", "proj_existing")));

      // 8) تجديد صالح من المدير إلى 90 يوماً ثم 365 يوماً ينجح
      await assertSucceeds(
        updateDoc(tenantRef, {
          subscriptionStatus: "active",
          planId: "business",
          activatedAt: serverTimestamp(),
          subscriptionDays: 90,
          activeUntil: null,
          extraCustomTypesQuota: 0,
          adminNote: "تجديد 90 يوم",
          updatedAt: serverTimestamp(),
        })
      );
      await assertSucceeds(
        updateDoc(tenantRef, {
          subscriptionStatus: "active",
          planId: "business",
          activatedAt: serverTimestamp(),
          subscriptionDays: 365,
          activeUntil: null,
          extraCustomTypesQuota: 0,
          adminNote: "تجديد سنوي",
          updatedAt: serverTimestamp(),
        })
      );
    });

    // 13. منع العميل من تمديد اشتراكه أو تعديل activatedAt أو subscriptionDays أو activeUntil
    await runCase("منع العميل من تعديل activatedAt أو subscriptionDays أو activeUntil أو تمديد اشتراكه", async () => {
      const adminDb = asDb(
        testEnv.authenticatedContext(OWNER_UID, {
          email: OWNER_EMAIL,
          email_verified: true,
        })
      );
      // تفعيل حساب starter بتوقيت الخادم أولاً
      await assertSucceeds(
        updateDoc(doc(adminDb, "tenants", "trial_ok"), {
          subscriptionStatus: "active",
          planId: "starter",
          activatedAt: serverTimestamp(),
          subscriptionDays: 30,
          activeUntil: null,
          extraCustomTypesQuota: 0,
          adminNote: "تفعيل",
          updatedAt: serverTimestamp(),
        })
      );

      const userDb = asDb(
        testEnv.authenticatedContext("trial_ok", {
          email: "trial_ok@workshop.jo",
          email_verified: true,
        })
      );
      const ownRef = doc(userDb, "tenants", "trial_ok");

      // العميل يحاول تعديل subscriptionDays من 30 إلى 365 -> رفض
      await assertFails(
        updateDoc(ownRef, {
          subscriptionDays: 365,
          updatedAt: serverTimestamp(),
        })
      );

      // العميل يحاول تعديل activatedAt (سواء serverTimestamp أو تاريخ مستقبلي) -> رفض
      await assertFails(
        updateDoc(ownRef, {
          activatedAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        })
      );
      await assertFails(
        updateDoc(ownRef, {
          activatedAt: Timestamp.fromMillis(Date.now() + 90 * DAY_MS),
          updatedAt: serverTimestamp(),
        })
      );

      // العميل يحاول كتابة activeUntil مستقبلي -> رفض
      await assertFails(
        updateDoc(ownRef, {
          activeUntil: Timestamp.fromMillis(Date.now() + 365 * DAY_MS),
          updatedAt: serverTimestamp(),
        })
      );

      // العميل يحاول تعديل ملفه الشخصي (workshopName) بشكل طبيعي -> قبول
      await assertSucceeds(
        updateDoc(ownRef, {
          workshopName: "ورشة محدثة",
          updatedAt: serverTimestamp(),
        })
      );
    });

    // 14. انتهاء الاشتراك عند تجاوز activatedAt + subscriptionDays وحدود التوقيت ومنع extra_types_addon بعد الانتهاء
    await runCase("انتهاء الاشتراك الخادمي بدقة بعد activatedAt + subscriptionDays ومنع المشاريع وحزم الأنواع الإضافية", async () => {
      const nowMs = Date.now();
      await testEnv.withSecurityRulesDisabled(async (ctx) => {
        const db = asDb(ctx);
        // حساب قبل الانتهاء بقليل (مفعّل قبل 30 يوماً إلا 10 دقائق) -> ما زال فعّالاً
        await setDoc(
          doc(db, "tenants", "srv_almost_exp"),
          makeSeedTenant("srv_almost_exp", "srv_almost@workshop.jo", {
            subscriptionStatus: "active",
            planId: "business",
            activatedAt: Timestamp.fromMillis(nowMs - 30 * DAY_MS + 10 * 60 * 1000),
            subscriptionDays: 30,
            activeUntil: null,
            projectCount: 1,
          })
        );
        await setDoc(
          doc(db, "tenants", "srv_almost_exp", "projects", "p1"),
          makeProjectDoc("srv_almost_exp", { utypes: [], custom: {} }, Timestamp.now())
        );

        // حساب بعد الانتهاء مباشرة (مفعّل قبل 30 يوماً و 10 دقائق) -> منتهي ومقفل
        await setDoc(
          doc(db, "tenants", "srv_expired"),
          makeSeedTenant("srv_expired", "srv_expired@workshop.jo", {
            subscriptionStatus: "active",
            planId: "business",
            activatedAt: Timestamp.fromMillis(nowMs - 30 * DAY_MS - 10 * 60 * 1000),
            subscriptionDays: 30,
            activeUntil: null,
            projectCount: 1,
          })
        );
        await setDoc(
          doc(db, "tenants", "srv_expired", "projects", "p1"),
          makeProjectDoc("srv_expired", { utypes: [], custom: {} }, Timestamp.now())
        );
      });

      const almostDb = asDb(
        testEnv.authenticatedContext("srv_almost_exp", {
          email: "srv_almost@workshop.jo",
          email_verified: true,
        })
      );
      await assertSucceeds(getDoc(doc(almostDb, "tenants", "srv_almost_exp", "projects", "p1")));
      await assertSucceeds(
        updateDoc(doc(almostDb, "tenants", "srv_almost_exp", "projects", "p1"), {
          name: "مشروع قبل الانتهاء",
          updatedAt: serverTimestamp(),
        })
      );

      const expiredDb = asDb(
        testEnv.authenticatedContext("srv_expired", {
          email: "srv_expired@workshop.jo",
          email_verified: true,
        })
      );
      // قراءة وتعديل وحذف المشاريع مرفوضة فور تجاوز activatedAt + 30d
      await assertFails(getDoc(doc(expiredDb, "tenants", "srv_expired", "projects", "p1")));
      await assertFails(
        updateDoc(doc(expiredDb, "tenants", "srv_expired", "projects", "p1"), {
          name: "بعد الانتهاء",
          updatedAt: serverTimestamp(),
        })
      );
      await assertFails(deleteDoc(doc(expiredDb, "tenants", "srv_expired", "projects", "p1")));

      // طلب حزمة extra_types_addon للحساب الخادمي المنتهي -> مرفوض
      await assertFails(
        setDoc(doc(expiredDb, "activation_requests", "req_addon_srv_expired"), {
          tenantId: "srv_expired",
          ownerUid: "srv_expired",
          email: "srv_expired@workshop.jo",
          workshopName: "ورشة اختبار",
          phone: "0790000001",
          planId: "business",
          billingCycle: "monthly",
          cliqNote: "حزمة بعد انتهاء الاشتراك",
          status: "pending",
          reviewedBy: "",
          requestType: "extra_types_addon",
          extraTypesCount: 5,
          addonPriceJod: 10,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        })
      );
    });

    // 15. التوافق الخلفي للحسابات القديمة (activeUntil) ومنع الحسابات المحدّثة من التجاوز عبر activeUntil
    await runCase("استمرار عمل الحسابات القديمة بـ activeUntil ومنع أي تجاوز عبر activeUntil في الحسابات الجديدة أو المحدّثة", async () => {
      const nowMs = Date.now();
      const adminDb = asDb(
        testEnv.authenticatedContext(OWNER_UID, {
          email: OWNER_EMAIL,
          email_verified: true,
        })
      );

      // الحساب القديم starter_user (يملك activeUntil دون activatedAt/subscriptionDays) يعمل بشكل طبيعي
      const legacyDb = asDb(
        testEnv.authenticatedContext("starter_user", {
          email: "starter@workshop.jo",
          email_verified: true,
        })
      );
      await assertSucceeds(getDoc(doc(legacyDb, "tenants", "starter_user", "projects", "proj_existing")));
      await assertSucceeds(
        updateDoc(doc(legacyDb, "tenants", "starter_user"), {
          workshopName: "ورشة قديمة فعّالة",
          updatedAt: serverTimestamp(),
        })
      );

      // ممنوع حتى على المدير تعديل activeUntil القديم مباشرة دون الانتقال للآلية الخادمية
      await assertFails(
        updateDoc(doc(adminDb, "tenants", "starter_user"), {
          activeUntil: Timestamp.fromMillis(nowMs + 500 * DAY_MS),
          updatedAt: serverTimestamp(),
        })
      );

      // عند تجديد الحساب القديم يتحول نظيفاً للآلية الخادمية (activeUntil: null + activatedAt + subscriptionDays)
      await assertSucceeds(
        updateDoc(doc(adminDb, "tenants", "starter_user"), {
          subscriptionStatus: "active",
          planId: "pro",
          activatedAt: serverTimestamp(),
          subscriptionDays: 30,
          activeUntil: null,
          extraCustomTypesQuota: 0,
          adminNote: "ترحيل تلقائي عند التجديد",
          updatedAt: serverTimestamp(),
        })
      );

      // ممنوع حذف activatedAt أو subscriptionDays للعودة إلى activeUntil القديم
      await assertFails(
        updateDoc(doc(adminDb, "tenants", "starter_user"), {
          activatedAt: deleteField(),
          subscriptionDays: deleteField(),
          activeUntil: Timestamp.fromMillis(nowMs + 365 * DAY_MS),
          updatedAt: serverTimestamp(),
        })
      );

      // حتى لو وُجد مستند متضارب في قاعدة البيانات (activatedAt منتهي + activeUntil مستقبلي): القواعد تتجاهل activeUntil وتقفل الحساب!
      await testEnv.withSecurityRulesDisabled(async (ctx) => {
        const db = asDb(ctx);
        await setDoc(
          doc(db, "tenants", "conflict_bypass"),
          makeSeedTenant("conflict_bypass", "conflict@workshop.jo", {
            subscriptionStatus: "active",
            planId: "business",
            activatedAt: Timestamp.fromMillis(nowMs - 40 * DAY_MS),
            subscriptionDays: 30,
            activeUntil: Timestamp.fromMillis(nowMs + 365 * DAY_MS), // حقل قديم مستقبلي يجب تجاهله
            projectCount: 1,
          })
        );
        await setDoc(
          doc(db, "tenants", "conflict_bypass", "projects", "p1"),
          makeProjectDoc("conflict_bypass", { utypes: [], custom: {} }, Timestamp.now())
        );
      });

      const conflictDb = asDb(
        testEnv.authenticatedContext("conflict_bypass", {
          email: "conflict@workshop.jo",
          email_verified: true,
        })
      );
      await assertFails(getDoc(doc(conflictDb, "tenants", "conflict_bypass", "projects", "p1")));
    });

    // 16. استمرار منع suspended وحماية إعادة التفعيل الإداري والتجربة المجانية 7 أيام
    await runCase("قفل الحساب الموقوف (suspended) ومنع إعادة تفعيله إلى active إن كان منتهياً + استمرار التجربة 7 أيام", async () => {
      const nowMs = Date.now();
      const adminDb = asDb(
        testEnv.authenticatedContext(OWNER_UID, {
          email: OWNER_EMAIL,
          email_verified: true,
        })
      );

      await testEnv.withSecurityRulesDisabled(async (ctx) => {
        const db = asDb(ctx);
        // حساب موقوف لديه مدة خادمية متبقية
        await setDoc(
          doc(db, "tenants", "susp_valid"),
          makeSeedTenant("susp_valid", "susp_valid@workshop.jo", {
            subscriptionStatus: "suspended",
            planId: "pro",
            activatedAt: Timestamp.fromMillis(nowMs - 5 * DAY_MS),
            subscriptionDays: 30,
            activeUntil: null,
            projectCount: 1,
          })
        );
        await setDoc(
          doc(db, "tenants", "susp_valid", "projects", "p1"),
          makeProjectDoc("susp_valid", { utypes: [], custom: {} }, Timestamp.now())
        );

        // حساب موقوف انتهت مدته الخادمية
        await setDoc(
          doc(db, "tenants", "susp_expired"),
          makeSeedTenant("susp_expired", "susp_expired@workshop.jo", {
            subscriptionStatus: "suspended",
            planId: "pro",
            activatedAt: Timestamp.fromMillis(nowMs - 40 * DAY_MS),
            subscriptionDays: 30,
            activeUntil: null,
            projectCount: 1,
          })
        );

        // حساب تجربة موقوف
        await setDoc(
          doc(db, "tenants", "susp_trial"),
          makeSeedTenant("susp_trial", "susp_trial@workshop.jo", {
            subscriptionStatus: "suspended",
            planId: "trial",
            trialDays: 7,
            activeUntil: null,
          })
        );
      });

      // الحساب الموقوف ممنوع من الوصول لمشاريعه حتى لو كانت مدته لم تنته
      const suspValidDb = asDb(
        testEnv.authenticatedContext("susp_valid", {
          email: "susp_valid@workshop.jo",
          email_verified: true,
        })
      );
      await assertFails(getDoc(doc(suspValidDb, "tenants", "susp_valid", "projects", "p1")));

      // المدير يستطيع إعادة تفعيل الموقوف الذي ما زالت له مدة متبقية دون المساس بـ activatedAt/subscriptionDays
      await assertSucceeds(
        updateDoc(doc(adminDb, "tenants", "susp_valid"), {
          subscriptionStatus: "active",
          adminNote: "إعادة تفعيل",
          updatedAt: serverTimestamp(),
        })
      );
      await assertSucceeds(getDoc(doc(suspValidDb, "tenants", "susp_valid", "projects", "p1")));

      // المدير ممنوع من إعادة تفعيل حساب موقوف منتهي الصلاحية إلى active بدون تجديد خادمي جديد
      await assertFails(
        updateDoc(doc(adminDb, "tenants", "susp_expired"), {
          subscriptionStatus: "active",
          adminNote: "محاولة إعادة تفعيل منتهي",
          updatedAt: serverTimestamp(),
        })
      );

      // المدير ممنوع من تحويل حساب تجربة موقوف إلى active عبر إعادة التفعيل دون تجديد حقيقي
      await assertFails(
        updateDoc(doc(adminDb, "tenants", "susp_trial"), {
          subscriptionStatus: "active",
          adminNote: "محاولة ترقية تجربة",
          updatedAt: serverTimestamp(),
        })
      );

      // التجربة المجانية 7 أيام ما زالت تعمل كما هي (إنشاء مشروع داخل المدة)
      const trialDb = asDb(
        testEnv.authenticatedContext("trial_ok", {
          email: "trial_ok@workshop.jo",
          email_verified: true,
        })
      );
      await assertSucceeds(
        runTransaction(trialDb, async (tx) => {
          const tRef = doc(trialDb, "tenants", "trial_ok");
          const pRef = doc(trialDb, "tenants", "trial_ok", "projects", "pj_trial_check");
          tx.set(pRef, makeProjectDoc("trial_ok", { utypes: [], custom: {} }));
          tx.update(tRef, {
            projectCount: 1,
            lastProjectActionId: "pj_trial_check",
            updatedAt: serverTimestamp(),
          });
        })
      );
    });

    // 17. إعادة التفعيل الإداري بتوقيت الخادم فقط: حساب مدفوع صالح، قديم activeUntil، ومنع تحويل صالح إلى expired
    await runCase("إعادة التفعيل الإداري (adminReactivateTenant) بتوقيت الخادم فقط ومنع تحويل اشتراك صالح إلى expired", async () => {
      const nowMs = Date.now();
      const adminDb = asDb(
        testEnv.authenticatedContext(OWNER_UID, {
          email: OWNER_EMAIL,
          email_verified: true,
        })
      );

      await testEnv.withSecurityRulesDisabled(async (ctx) => {
        const db = asDb(ctx);
        // 1) حساب مدفوع خادمي موقوف وما زال صالحاً
        await setDoc(
          doc(db, "tenants", "susp_srv_valid"),
          makeSeedTenant("susp_srv_valid", "susp_srv_valid@workshop.jo", {
            subscriptionStatus: "suspended",
            planId: "pro",
            activatedAt: Timestamp.fromMillis(nowMs - 5 * DAY_MS),
            subscriptionDays: 30,
            activeUntil: null,
            projectCount: 1,
          })
        );
        await setDoc(
          doc(db, "tenants", "susp_srv_valid", "projects", "p1"),
          makeProjectDoc("susp_srv_valid", { utypes: [], custom: {} }, Timestamp.now())
        );

        // 2) حساب قديم (activeUntil) موقوف وما زال صالحاً
        await setDoc(
          doc(db, "tenants", "susp_legacy_valid"),
          makeSeedTenant("susp_legacy_valid", "susp_legacy_valid@workshop.jo", {
            subscriptionStatus: "suspended",
            planId: "starter",
            activeUntil: Timestamp.fromMillis(nowMs + 20 * DAY_MS),
            projectCount: 1,
          })
        );
        await setDoc(
          doc(db, "tenants", "susp_legacy_valid", "projects", "p1"),
          makeProjectDoc("susp_legacy_valid", { utypes: [], custom: {} }, Timestamp.now())
        );

        // 3) حساب قديم (activeUntil) موقوف ومنتهي الصلاحية
        await setDoc(
          doc(db, "tenants", "susp_legacy_expired"),
          makeSeedTenant("susp_legacy_expired", "susp_legacy_expired@workshop.jo", {
            subscriptionStatus: "suspended",
            planId: "starter",
            activeUntil: Timestamp.fromMillis(nowMs - 5 * DAY_MS),
            projectCount: 1,
          })
        );

        // 4) حساب تجربة موقوف وما زال ضمن الـ 7 أيام
        await setDoc(
          doc(db, "tenants", "susp_trial_valid"),
          makeSeedTenant("susp_trial_valid", "susp_trial_valid@workshop.jo", {
            subscriptionStatus: "suspended",
            planId: "trial",
            trialDays: 7,
            activeUntil: null,
            createdAt: Timestamp.fromMillis(nowMs - 2 * DAY_MS),
          })
        );

        // 5) حساب تجربة موقوف وانتهت تجربته
        await setDoc(
          doc(db, "tenants", "susp_trial_expired"),
          makeSeedTenant("susp_trial_expired", "susp_trial_expired@workshop.jo", {
            subscriptionStatus: "suspended",
            planId: "trial",
            trialDays: 7,
            activeUntil: null,
            createdAt: Timestamp.fromMillis(nowMs - 15 * DAY_MS),
          })
        );
      });

      // محاكاة خطأ ساعة جهاز متقدمة (+365 يوم): محاولة تحويل اشتراك مدفوع صالح إلى expired -> مرفوضة من القواعد!
      await assertFails(
        updateDoc(doc(adminDb, "tenants", "susp_srv_valid"), {
          subscriptionStatus: "expired",
          adminNote: "خطأ ساعة متقدمة",
          updatedAt: serverTimestamp(),
        })
      );
      await assertFails(
        updateDoc(doc(adminDb, "tenants", "starter_user"), {
          subscriptionStatus: "expired",
          adminNote: "محاولة إنهاء اشتراك قديم صالح",
          updatedAt: serverTimestamp(),
        })
      );

      // إعادة تفعيل الحساب المدفوع الخادمي الصالح إلى active (دون تعديل activatedAt أو subscriptionDays) -> نجاح
      await assertSucceeds(
        updateDoc(doc(adminDb, "tenants", "susp_srv_valid"), {
          subscriptionStatus: "active",
          adminNote: "إعادة تفعيل",
          updatedAt: serverTimestamp(),
        })
      );

      // إعادة تفعيل الحساب القديم الصالح (activeUntil) إلى active -> نجاح
      await assertSucceeds(
        updateDoc(doc(adminDb, "tenants", "susp_legacy_valid"), {
          subscriptionStatus: "active",
          adminNote: "إعادة تفعيل قديم",
          updatedAt: serverTimestamp(),
        })
      );
      const legacyUserDb = asDb(
        testEnv.authenticatedContext("susp_legacy_valid", {
          email: "susp_legacy_valid@workshop.jo",
          email_verified: true,
        })
      );
      await assertSucceeds(getDoc(doc(legacyUserDb, "tenants", "susp_legacy_valid", "projects", "p1")));

      // رفض إعادة تفعيل الحساب القديم المنتهي إلى active
      await assertFails(
        updateDoc(doc(adminDb, "tenants", "susp_legacy_expired"), {
          subscriptionStatus: "active",
          adminNote: "محاولة إعادة تفعيل قديم منتهي",
          updatedAt: serverTimestamp(),
        })
      );

      // إعادة تفعيل حساب تجربة ما زال ضمن الـ 7 أيام إلى trialing -> نجاح، والمنتهي -> رفض
      await assertSucceeds(
        updateDoc(doc(adminDb, "tenants", "susp_trial_valid"), {
          subscriptionStatus: "trialing",
          adminNote: "إعادة تفعيل تجربة صالحة",
          updatedAt: serverTimestamp(),
        })
      );
      await assertFails(
        updateDoc(doc(adminDb, "tenants", "susp_trial_expired"), {
          subscriptionStatus: "trialing",
          adminNote: "محاولة إعادة تفعيل تجربة منتهية",
          updatedAt: serverTimestamp(),
        })
      );
    });

    // 18. رفض طلب الدفع (adminReviewActivationRequest): استعادة الحالة بتوقيت الخادم وعدم المساس بـ activatedAt
    await runCase("رفض طلب الدفع بتوقيت الخادم: حماية المدفوع الصالح والتجربة الصالحة ومنع إعادة المنتهي إلى trialing", async () => {
      const nowMs = Date.now();
      const origActivatedAt = Timestamp.fromMillis(nowMs - 4 * DAY_MS);
      const adminDb = asDb(
        testEnv.authenticatedContext(OWNER_UID, {
          email: OWNER_EMAIL,
          email_verified: true,
        })
      );

      await testEnv.withSecurityRulesDisabled(async (ctx) => {
        const db = asDb(ctx);
        // 1) حساب مدفوع صالح في حالة pending_payment
        await setDoc(
          doc(db, "tenants", "pend_paid_valid"),
          makeSeedTenant("pend_paid_valid", "pend_paid@workshop.jo", {
            subscriptionStatus: "pending_payment",
            planId: "pro",
            activatedAt: origActivatedAt,
            subscriptionDays: 30,
            activeUntil: null,
          })
        );
        // 2) حساب تجربة صالحة في حالة pending_payment
        await setDoc(
          doc(db, "tenants", "pend_trial_valid"),
          makeSeedTenant("pend_trial_valid", "pend_trial_valid@workshop.jo", {
            subscriptionStatus: "pending_payment",
            planId: "trial",
            trialDays: 7,
            activeUntil: null,
            createdAt: Timestamp.fromMillis(nowMs - 2 * DAY_MS),
          })
        );
        // 3) حساب تجربة منتهية في حالة pending_payment (pending_expired موجود مسبقاً)
        // طلبات الدفع المقابلة
        for (const [reqId, uid, email] of [
          ["req_rej_paid", "pend_paid_valid", "pend_paid@workshop.jo"],
          ["req_rej_trial_valid", "pend_trial_valid", "pend_trial_valid@workshop.jo"],
          ["req_rej_trial_exp", "pending_expired", "pending_expired@workshop.jo"],
        ] as const) {
          await setDoc(doc(db, "activation_requests", reqId), {
            tenantId: uid,
            ownerUid: uid,
            email,
            workshopName: "ورشة اختبار",
            phone: "0790000001",
            planId: "pro",
            billingCycle: "monthly",
            cliqNote: "حوالة",
            status: "pending",
            reviewedBy: "",
            createdAt: Timestamp.now(),
            updatedAt: Timestamp.now(),
          });
        }
      });

      // أ) حساب مدفوع صالح في pending_payment: ممنوع تحويله إلى expired عند الرفض، وممنوع تعديل activatedAt
      await assertFails(
        updateDoc(doc(adminDb, "tenants", "pend_paid_valid"), {
          subscriptionStatus: "expired",
          adminNote: "رفض خاطئ بسبب ساعة متقدمة",
          updatedAt: serverTimestamp(),
        })
      );
      await assertFails(
        updateDoc(doc(adminDb, "tenants", "pend_paid_valid"), {
          subscriptionStatus: "active",
          activatedAt: Timestamp.fromMillis(nowMs - 10 * DAY_MS),
          adminNote: "محاولة تغيير activatedAt عند الرفض",
          updatedAt: serverTimestamp(),
        })
      );
      // رفض الطلب واستعادة الحساب المدفوع الصالح إلى active دون مساس بـ activatedAt -> نجاح
      await assertSucceeds(
        runTransaction(adminDb, async (tx) => {
          tx.update(doc(adminDb, "activation_requests", "req_rej_paid"), {
            status: "rejected",
            reviewedBy: OWNER_UID,
            updatedAt: serverTimestamp(),
          });
          tx.update(doc(adminDb, "tenants", "pend_paid_valid"), {
            subscriptionStatus: "active",
            adminNote: "تم رفض طلب الدفع",
            updatedAt: serverTimestamp(),
          });
        })
      );
      const afterPaid = await assertSucceeds(getDoc(doc(adminDb, "tenants", "pend_paid_valid")));
      if (afterPaid.data()?.activatedAt?.toMillis() !== origActivatedAt.toMillis()) {
        throw new Error("تغيّر activatedAt بشكل غير مصرح به عند رفض طلب الدفع");
      }

      // ب) حساب تجربة صالحة في pending_payment: ممنوع تحويله إلى expired (ساعة متقدمة)، ويُسمح بإعادته إلى trialing
      await assertFails(
        updateDoc(doc(adminDb, "tenants", "pend_trial_valid"), {
          subscriptionStatus: "expired",
          adminNote: "خطأ ساعة متقدمة",
          updatedAt: serverTimestamp(),
        })
      );
      await assertSucceeds(
        runTransaction(adminDb, async (tx) => {
          tx.update(doc(adminDb, "activation_requests", "req_rej_trial_valid"), {
            status: "rejected",
            reviewedBy: OWNER_UID,
            updatedAt: serverTimestamp(),
          });
          tx.update(doc(adminDb, "tenants", "pend_trial_valid"), {
            subscriptionStatus: "trialing",
            adminNote: "رفض طلب الدفع مع بقاء التجربة",
            updatedAt: serverTimestamp(),
          });
        })
      );

      // ج) حساب تجربة منتهية في pending_payment: ممنوع إعادته إلى trialing (ساعة متأخرة)، ويُسمح فقط بضبطه إلى expired
      await assertFails(
        updateDoc(doc(adminDb, "tenants", "pending_expired"), {
          subscriptionStatus: "trialing",
          adminNote: "خطأ ساعة متأخرة",
          updatedAt: serverTimestamp(),
        })
      );
      await assertSucceeds(
        runTransaction(adminDb, async (tx) => {
          tx.update(doc(adminDb, "activation_requests", "req_rej_trial_exp"), {
            status: "rejected",
            reviewedBy: OWNER_UID,
            updatedAt: serverTimestamp(),
          });
          tx.update(doc(adminDb, "tenants", "pending_expired"), {
            subscriptionStatus: "expired",
            adminNote: "رفض طلب الدفع بعد انتهاء التجربة",
            updatedAt: serverTimestamp(),
          });
        })
      );
    });

    // 19. تمديد التجربة الإداري (Branch A3): توقيت خادمي صارم، منع المدفوع/الموقوف، وحماية trialDays
    await runCase("تمديد التجربة الإداري بتوقيت الخادم (trialExtendedAt == request.time) ومنع المدفوع والموقوف وتعديل trialDays", async () => {
      const nowMs = Date.now();
      const adminDb = asDb(
        testEnv.authenticatedContext(OWNER_UID, {
          email: OWNER_EMAIL,
          email_verified: true,
        })
      );

      await testEnv.withSecurityRulesDisabled(async (ctx) => {
        const db = asDb(ctx);
        // حساب موقوف على خطة تجربة
        await setDoc(
          doc(db, "tenants", "susp_trial_no_ext"),
          makeSeedTenant("susp_trial_no_ext", "susp_t@workshop.jo", {
            subscriptionStatus: "suspended",
            planId: "trial",
            trialDays: 7,
            activeUntil: null,
          })
        );
        // حساب مدفوع منتهي (خادمي)
        await setDoc(
          doc(db, "tenants", "paid_exp_no_ext"),
          makeSeedTenant("paid_exp_no_ext", "paid_exp@workshop.jo", {
            subscriptionStatus: "active",
            planId: "pro",
            activatedAt: Timestamp.fromMillis(nowMs - 40 * DAY_MS),
            subscriptionDays: 30,
            activeUntil: null,
          })
        );
        // حساب تجربة ممددة منتهية فعلياً (ممددة قبل 10 أيام لمدة 7 أيام)
        await setDoc(
          doc(db, "tenants", "trial_ext_expired"),
          makeSeedTenant("trial_ext_expired", "trial_ext_exp@workshop.jo", {
            subscriptionStatus: "trialing",
            planId: "trial",
            trialDays: 7,
            createdAt: Timestamp.fromMillis(nowMs - 30 * DAY_MS),
            trialExtendedAt: Timestamp.fromMillis(nowMs - 10 * DAY_MS),
            trialExtensionDays: 7,
            activeUntil: null,
            projectCount: 1,
          })
        );
        await setDoc(
          doc(db, "tenants", "trial_ext_expired", "projects", "p1"),
          makeProjectDoc("trial_ext_expired", { utypes: [], custom: {} }, Timestamp.now())
        );
      });

      // 1) رفض تعديل trialDays مباشرة (الحفاظ على قاعدة الـ 7 أيام الأصلية)
      await assertFails(
        updateDoc(doc(adminDb, "tenants", "trial_expired"), {
          subscriptionStatus: "trialing",
          trialDays: 30,
          adminNote: "محاولة تغيير trialDays",
          updatedAt: serverTimestamp(),
        })
      );

      // 2) رفض تمديد تجربة حساب مدفوع (سواء خادمي منتهي أو قديم activeUntil منتهي أو فعال)
      await assertFails(
        updateDoc(doc(adminDb, "tenants", "paid_exp_no_ext"), {
          subscriptionStatus: "trialing",
          trialExtendedAt: serverTimestamp(),
          trialExtensionDays: 7,
          adminNote: "محاولة تمديد مدفوع",
          updatedAt: serverTimestamp(),
        })
      );
      await assertFails(
        updateDoc(doc(adminDb, "tenants", "biz_expired_active"), {
          subscriptionStatus: "trialing",
          trialExtendedAt: serverTimestamp(),
          trialExtensionDays: 7,
          adminNote: "محاولة تمديد قديم مدفوع",
          updatedAt: serverTimestamp(),
        })
      );

      // 3) رفض تمديد تجربة حساب موقوف إدارياً (suspended)
      await assertFails(
        updateDoc(doc(adminDb, "tenants", "susp_trial_no_ext"), {
          subscriptionStatus: "trialing",
          trialExtendedAt: serverTimestamp(),
          trialExtensionDays: 7,
          adminNote: "محاولة فتح موقوف",
          updatedAt: serverTimestamp(),
        })
      );

      // 4) رفض trialExtendedAt بتوقيت عميل (مستقبلي أو ماضٍ أو عشوائي)
      await assertFails(
        updateDoc(doc(adminDb, "tenants", "trial_expired"), {
          subscriptionStatus: "trialing",
          trialExtendedAt: Timestamp.fromMillis(nowMs + 30 * DAY_MS),
          trialExtensionDays: 7,
          adminNote: "توقيت مستقبلي",
          updatedAt: serverTimestamp(),
        })
      );
      await assertFails(
        updateDoc(doc(adminDb, "tenants", "trial_expired"), {
          subscriptionStatus: "trialing",
          trialExtendedAt: Timestamp.fromMillis(nowMs - 2 * DAY_MS),
          trialExtensionDays: 7,
          adminNote: "توقيت قديم",
          updatedAt: serverTimestamp(),
        })
      );

      // 5) رفض مدد تمديد غير معتمدة (1، 10، 60، 365، 0، -5، نص)
      for (const badExtDays of [1, 10, 60, 365, 0, -5, "7"]) {
        await assertFails(
          updateDoc(doc(adminDb, "tenants", "trial_expired"), {
            subscriptionStatus: "trialing",
            trialExtendedAt: serverTimestamp(),
            trialExtensionDays: badExtDays as unknown as number,
            adminNote: "مدة غير مدعومة",
            updatedAt: serverTimestamp(),
          })
        );
      }

      // 6) تمديد إداري صالح بتوقيت الخادم (+7 أيام) لحساب تجربة صرف -> نجاح وفتح وصول المشاريع مع بقاء trialDays == 7
      await assertSucceeds(
        updateDoc(doc(adminDb, "tenants", "trial_expired"), {
          subscriptionStatus: "trialing",
          trialExtendedAt: serverTimestamp(),
          trialExtensionDays: 7,
          adminNote: "تمديد التجربة +7 يوم (بتوقيت الخادم)",
          updatedAt: serverTimestamp(),
        })
      );
      const trialUserDb = asDb(
        testEnv.authenticatedContext("trial_expired", {
          email: "trial_expired@workshop.jo",
          email_verified: true,
        })
      );
      await assertSucceeds(getDoc(doc(trialUserDb, "tenants", "trial_expired", "projects", "proj_existing")));

      // 7) حساب انتهت مدة تمديده (trialExtendedAt + 7d في الماضي) يُقفل فوراً من القواعد
      const extExpUserDb = asDb(
        testEnv.authenticatedContext("trial_ext_expired", {
          email: "trial_ext_exp@workshop.jo",
          email_verified: true,
        })
      );
      await assertFails(getDoc(doc(extExpUserDb, "tenants", "trial_ext_expired", "projects", "p1")));
    });

    // 20. منع العميل العادي من تعديل أو حقن حقول توقيت التجربة (trialExtendedAt / trialExtensionDays / trialDays)
    await runCase("منع العميل العادي من تعديل أو حقن trialExtendedAt أو trialExtensionDays أو trialDays", async () => {
      const u = testEnv.authenticatedContext("new_trial_attacker", {
        email: "attacker_trial@workshop.jo",
        email_verified: true,
      });
      const db = asDb(u);

      // رفض حقن trialExtendedAt و trialExtensionDays عند إنشاء الحساب
      await assertFails(
        setDoc(doc(db, "tenants", "new_trial_attacker"), {
          ownerUid: "new_trial_attacker",
          email: "attacker_trial@workshop.jo",
          displayName: "ورشة",
          workshopName: "ورشة",
          phone: "",
          role: "owner",
          subscriptionStatus: "trialing",
          planId: "trial",
          trialDays: 7,
          trialExtendedAt: serverTimestamp(),
          trialExtensionDays: 30,
          activeUntil: null,
          adminNote: "",
          projectCount: 0,
          extraCustomTypesQuota: 0,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        })
      );

      // رفض تعديل حقول توقيت التجربة من العميل على حساب قائم
      const existingTrialDb = asDb(
        testEnv.authenticatedContext("trial_expired", {
          email: "trial_expired@workshop.jo",
          email_verified: true,
        })
      );
      await assertFails(
        updateDoc(doc(existingTrialDb, "tenants", "trial_expired"), {
          trialExtendedAt: serverTimestamp(),
          trialExtensionDays: 30,
          updatedAt: serverTimestamp(),
        })
      );
      await assertFails(
        updateDoc(doc(existingTrialDb, "tenants", "trial_expired"), {
          trialDays: 365,
          updatedAt: serverTimestamp(),
        })
      );
    });

    // 21. توافق الحسابات المدفوعة القديمة (activeUntil == null دون activatedAt/subscriptionDays) في حالة pending_payment ومنع التصعيد من expired
    await runCase("توافق الحساب المدفوع القديم (activeUntil == null) في حالة pending_payment عند رفض الدفع وإعادة التفعيل مع منع تصعيد expired", async () => {
      const nowMs = Date.now();
      const adminDb = asDb(
        testEnv.authenticatedContext(OWNER_UID, {
          email: OWNER_EMAIL,
          email_verified: true,
        })
      );

      await testEnv.withSecurityRulesDisabled(async (ctx) => {
        const db = asDb(ctx);
        // 1) حساب مدفوع قديم دائم (activeUntil == null، بدون activatedAt و subscriptionDays) في حالة pending_payment
        await setDoc(
          doc(db, "tenants", "legacy_perm_pending"),
          makeSeedTenant("legacy_perm_pending", "legacy_perm@workshop.jo", {
            subscriptionStatus: "pending_payment",
            planId: "pro",
            activeUntil: null,
            createdAt: Timestamp.fromMillis(nowMs - 90 * DAY_MS),
            projectCount: 1,
          })
        );
        await setDoc(
          doc(db, "tenants", "legacy_perm_pending", "projects", "p1"),
          makeProjectDoc("legacy_perm_pending", { utypes: [], custom: {} }, Timestamp.now())
        );
        await setDoc(doc(db, "activation_requests", "req_legacy_perm_rej"), {
          tenantId: "legacy_perm_pending",
          ownerUid: "legacy_perm_pending",
          email: "legacy_perm@workshop.jo",
          workshopName: "ورشة قديمة",
          phone: "0790000001",
          planId: "business",
          billingCycle: "yearly",
          cliqNote: "طلب ترقية",
          status: "pending",
          reviewedBy: "",
          createdAt: Timestamp.now(),
          updatedAt: Timestamp.now(),
        });

        // 2) حساب مدفوع قديم انتهى فعلياً (subscriptionStatus == 'expired' مع activeUntil == null) لاختبار منع التصعيد
        await setDoc(
          doc(db, "tenants", "legacy_null_expired"),
          makeSeedTenant("legacy_null_expired", "legacy_null_exp@workshop.jo", {
            subscriptionStatus: "expired",
            planId: "starter",
            activeUntil: null,
            createdAt: Timestamp.fromMillis(nowMs - 90 * DAY_MS),
            projectCount: 1,
          })
        );
        await setDoc(
          doc(db, "tenants", "legacy_null_expired", "projects", "p1"),
          makeProjectDoc("legacy_null_expired", { utypes: [], custom: {} }, Timestamp.now())
        );

        // 3) حساب مدفوع خادمي منتهٍ (activatedAt + 30d في الماضي، activeUntil == null) في حالة pending_payment
        await setDoc(
          doc(db, "tenants", "srv_exp_pending"),
          makeSeedTenant("srv_exp_pending", "srv_exp_pending@workshop.jo", {
            subscriptionStatus: "pending_payment",
            planId: "pro",
            activatedAt: Timestamp.fromMillis(nowMs - 45 * DAY_MS),
            subscriptionDays: 30,
            activeUntil: null,
            projectCount: 1,
          })
        );
        await setDoc(
          doc(db, "tenants", "srv_exp_pending", "projects", "p1"),
          makeProjectDoc("srv_exp_pending", { utypes: [], custom: {} }, Timestamp.now())
        );
        await setDoc(doc(db, "activation_requests", "req_srv_exp_rej"), {
          tenantId: "srv_exp_pending",
          ownerUid: "srv_exp_pending",
          email: "srv_exp_pending@workshop.jo",
          workshopName: "ورشة خادمية منتهية",
          phone: "0790000001",
          planId: "pro",
          billingCycle: "monthly",
          cliqNote: "تجديد",
          status: "pending",
          reviewedBy: "",
          createdAt: Timestamp.now(),
          updatedAt: Timestamp.now(),
        });
      });

      const legacyPermDb = asDb(
        testEnv.authenticatedContext("legacy_perm_pending", {
          email: "legacy_perm@workshop.jo",
          email_verified: true,
        })
      );

      // أ) الحساب القديم الدائم في حالة pending_payment يحتفظ بصلاحية الوصول لمشاريعه
      await assertSucceeds(getDoc(doc(legacyPermDb, "tenants", "legacy_perm_pending", "projects", "p1")));

      // ب) ممنوع تحويل هذا الحساب إلى expired عند رفض طلب الدفع (حتى لو أخطأت الواجهة أو ساعة الجهاز)
      await assertFails(
        updateDoc(doc(adminDb, "tenants", "legacy_perm_pending"), {
          subscriptionStatus: "expired",
          adminNote: "محاولة إنهاء حساب قديم دائم بالخطأ",
          updatedAt: serverTimestamp(),
        })
      );

      // ج) رفض طلب الدفع يعيد الحساب إلى active داخل معاملة ذرية دون المساس ببنية الاشتراك
      await assertSucceeds(
        runTransaction(adminDb, async (tx) => {
          tx.update(doc(adminDb, "activation_requests", "req_legacy_perm_rej"), {
            status: "rejected",
            reviewedBy: OWNER_UID,
            updatedAt: serverTimestamp(),
          });
          tx.update(doc(adminDb, "tenants", "legacy_perm_pending"), {
            subscriptionStatus: "active",
            adminNote: "تم رفض طلب الدفع",
            updatedAt: serverTimestamp(),
          });
        })
      );
      const afterRej = await assertSucceeds(getDoc(doc(adminDb, "tenants", "legacy_perm_pending")));
      if (
        afterRej.data()?.subscriptionStatus !== "active" ||
        afterRej.data()?.activeUntil !== null ||
        "activatedAt" in (afterRej.data() || {}) ||
        "subscriptionDays" in (afterRej.data() || {})
      ) {
        throw new Error("فشل الحفاظ على حالة وبنية الحساب المدفوع القديم بعد رفض طلب الدفع");
      }
      await assertSucceeds(getDoc(doc(legacyPermDb, "tenants", "legacy_perm_pending", "projects", "p1")));

      // د) إيقاف الحساب القديم الدائم ثم إعادة تفعيله إلى active يعمل بنجاح
      await assertSucceeds(
        updateDoc(doc(adminDb, "tenants", "legacy_perm_pending"), {
          subscriptionStatus: "suspended",
          adminNote: "إيقاف مؤقت",
          updatedAt: serverTimestamp(),
        })
      );
      await assertFails(getDoc(doc(legacyPermDb, "tenants", "legacy_perm_pending", "projects", "p1")));
      await assertSucceeds(
        updateDoc(doc(adminDb, "tenants", "legacy_perm_pending"), {
          subscriptionStatus: "active",
          adminNote: "إعادة تفعيل",
          updatedAt: serverTimestamp(),
        })
      );
      await assertSucceeds(getDoc(doc(legacyPermDb, "tenants", "legacy_perm_pending", "projects", "p1")));

      // هـ) حماية منع التصعيد: حساب expired مع activeUntil == null ممنوع من الوصول وممنوع من تحويل نفسه إلى pending_payment
      const legacyNullExpDb = asDb(
        testEnv.authenticatedContext("legacy_null_expired", {
          email: "legacy_null_exp@workshop.jo",
          email_verified: true,
        })
      );
      await assertFails(getDoc(doc(legacyNullExpDb, "tenants", "legacy_null_expired", "projects", "p1")));
      await assertFails(
        updateDoc(doc(legacyNullExpDb, "tenants", "legacy_null_expired"), {
          subscriptionStatus: "pending_payment",
          updatedAt: serverTimestamp(),
        })
      );

      // و) الحساب الخادمي المنتهي (activatedAt + 30d في الماضي، activeUntil == null) في pending_payment يبقى مقفلاً ولا يعود إلى active
      const srvExpDb = asDb(
        testEnv.authenticatedContext("srv_exp_pending", {
          email: "srv_exp_pending@workshop.jo",
          email_verified: true,
        })
      );
      await assertFails(getDoc(doc(srvExpDb, "tenants", "srv_exp_pending", "projects", "p1")));
      await assertFails(
        updateDoc(doc(adminDb, "tenants", "srv_exp_pending"), {
          subscriptionStatus: "active",
          adminNote: "محاولة إعادة تفعيل خادمي منتهي",
          updatedAt: serverTimestamp(),
        })
      );
      await assertSucceeds(
        runTransaction(adminDb, async (tx) => {
          tx.update(doc(adminDb, "activation_requests", "req_srv_exp_rej"), {
            status: "rejected",
            reviewedBy: OWNER_UID,
            updatedAt: serverTimestamp(),
          });
          tx.update(doc(adminDb, "tenants", "srv_exp_pending"), {
            subscriptionStatus: "expired",
            adminNote: "رفض طلب تجديد لحساب خادمي منتهي",
            updatedAt: serverTimestamp(),
          });
        })
      );
    });

    // 22. منع تكرار طلبات التفعيل والاشتراك وحزم الأنواع الإضافية وتسوية البيانات القديمة ومنع القفل الدائم (جميع السيناريوهات)
    await runCase("منع تكرار طلبات التفعيل والتجديد والإضافات ذرياً + بوابة تسوية البيانات القديمة + منع القفل الدائم + fallback (اختبارات قواعد فعلية)", async () => {
      const nowMs = Date.now();
      const adminActor = { uid: OWNER_UID, email: OWNER_EMAIL, emailVerified: true };
      const adminDb = asDb(
        testEnv.authenticatedContext(OWNER_UID, {
          email: OWNER_EMAIL,
          email_verified: true,
        })
      );

      const makeSubReqPayload = (uid: string, email: string, note = "حوالة كليك") => ({
        tenantId: uid,
        ownerUid: uid,
        email,
        workshopName: "ورشة اختبار",
        phone: "0790000001",
        planId: "pro",
        billingCycle: "monthly",
        cliqNote: note,
        status: "pending",
        reviewedBy: "",
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });

      const makeAddonReqPayload = (uid: string, email: string, note = "حزمة إضافية") => ({
        tenantId: uid,
        ownerUid: uid,
        email,
        workshopName: "ورشة اختبار",
        phone: "0790000001",
        planId: "business",
        billingCycle: "monthly",
        cliqNote: note,
        status: "pending",
        reviewedBy: "",
        requestType: "extra_types_addon",
        extraTypesCount: 5,
        addonPriceJod: 10,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });

      await testEnv.withSecurityRulesDisabled(async (ctx) => {
        const db = asDb(ctx);
        // مستخدم 1: تجربة سارية مسوّاة لاختبار الإنشاء والتكرار والقبول والرفض وتحديث المالك
        await setDoc(
          doc(db, "tenants", "dup_sub_u"),
          makeSeedTenant("dup_sub_u", "dup_sub@workshop.jo", {
            subscriptionStatus: "trialing",
            planId: "trial",
            trialDays: 7,
            activeUntil: null,
            createdAt: Timestamp.fromMillis(nowMs - 1 * DAY_MS),
          })
        );
        // مستخدم 2: لاختبار معاملتين متزامنتين حقيقيتين (Promise.allSettled) بدون أي حارس JS
        await setDoc(
          doc(db, "tenants", "dup_conc_u"),
          makeSeedTenant("dup_conc_u", "dup_conc@workshop.jo", {
            subscriptionStatus: "trialing",
            planId: "trial",
            trialDays: 7,
            activeUntil: null,
            createdAt: Timestamp.fromMillis(nowMs - 1 * DAY_MS),
          })
        );
        // مستخدم 3: مشترك business فعّال مسوّى لاختبار استقلالية قفل الاشتراك عن قفل الحزمة الإضافية
        await setDoc(
          doc(db, "tenants", "dup_biz_u"),
          makeSeedTenant("dup_biz_u", "dup_biz@workshop.jo", {
            subscriptionStatus: "active",
            planId: "business",
            activatedAt: Timestamp.fromMillis(nowMs - 2 * DAY_MS),
            subscriptionDays: 30,
            activeUntil: null,
            extraCustomTypesQuota: 0,
          })
        );
        // مستخدم 4: حالة legacy غير مسوّاة لديها طلبا اشتراك قديمان pending بدون مؤشرات
        await setDoc(
          doc(db, "tenants", "dup_legacy_two_sub_u"),
          makeLegacySeedTenant("dup_legacy_two_sub_u", "dup_legacy_sub@workshop.jo", {
            subscriptionStatus: "pending_payment",
            planId: "trial",
            trialDays: 7,
            activeUntil: null,
            createdAt: Timestamp.fromMillis(nowMs - 2 * DAY_MS),
          })
        );
        await setDoc(doc(db, "activation_requests", "req_legacy_sub_1"), {
          tenantId: "dup_legacy_two_sub_u",
          ownerUid: "dup_legacy_two_sub_u",
          email: "dup_legacy_sub@workshop.jo",
          workshopName: "ورشة قديمة",
          phone: "0790000001",
          planId: "pro",
          billingCycle: "monthly",
          cliqNote: "طلب قديم 1 بلا مؤشر",
          status: "pending",
          reviewedBy: "",
          createdAt: Timestamp.fromMillis(nowMs - 7200_000),
          updatedAt: Timestamp.fromMillis(nowMs - 7200_000),
        });
        await setDoc(doc(db, "activation_requests", "req_legacy_sub_2"), {
          tenantId: "dup_legacy_two_sub_u",
          ownerUid: "dup_legacy_two_sub_u",
          email: "dup_legacy_sub@workshop.jo",
          workshopName: "ورشة قديمة",
          phone: "0790000001",
          planId: "business",
          billingCycle: "monthly",
          cliqNote: "طلب قديم 2 بلا مؤشر",
          status: "pending",
          reviewedBy: "",
          createdAt: Timestamp.fromMillis(nowMs - 3600_000),
          updatedAt: Timestamp.fromMillis(nowMs - 3600_000),
        });

        // مستخدم 5: حالة legacy غير مسوّاة على business فعّال ولديها طلبا extra_types_addon قديمان pending بدون مؤشرات
        await setDoc(
          doc(db, "tenants", "dup_legacy_two_addon_u"),
          makeLegacySeedTenant("dup_legacy_two_addon_u", "dup_legacy_addon@workshop.jo", {
            subscriptionStatus: "active",
            planId: "business",
            activatedAt: Timestamp.fromMillis(nowMs - 2 * DAY_MS),
            subscriptionDays: 30,
            activeUntil: null,
            extraCustomTypesQuota: 0,
          })
        );
        await setDoc(doc(db, "activation_requests", "req_legacy_addon_1"), {
          tenantId: "dup_legacy_two_addon_u",
          ownerUid: "dup_legacy_two_addon_u",
          email: "dup_legacy_addon@workshop.jo",
          workshopName: "ورشة إضافات قديمة",
          phone: "0790000001",
          planId: "business",
          billingCycle: "monthly",
          cliqNote: "إضافة قديمة 1",
          status: "pending",
          reviewedBy: "",
          requestType: "extra_types_addon",
          extraTypesCount: 5,
          addonPriceJod: 10,
          createdAt: Timestamp.fromMillis(nowMs - 7200_000),
          updatedAt: Timestamp.fromMillis(nowMs - 7200_000),
        });
        await setDoc(doc(db, "activation_requests", "req_legacy_addon_2"), {
          tenantId: "dup_legacy_two_addon_u",
          ownerUid: "dup_legacy_two_addon_u",
          email: "dup_legacy_addon@workshop.jo",
          workshopName: "ورشة إضافات قديمة",
          phone: "0790000001",
          planId: "business",
          billingCycle: "monthly",
          cliqNote: "إضافة قديمة 2",
          status: "pending",
          reviewedBy: "",
          requestType: "extra_types_addon",
          extraTypesCount: 5,
          addonPriceJod: 10,
          createdAt: Timestamp.fromMillis(nowMs - 3600_000),
          updatedAt: Timestamp.fromMillis(nowMs - 3600_000),
        });

        // مستخدم 6: لديه طلبان (قديم غير مربوط + حالي مربوط بالمؤشر) لاختبار عدم مسح المؤشر أو تغيير pending_payment
        await setDoc(
          doc(db, "tenants", "dup_other_lock_u"),
          makeSeedTenant("dup_other_lock_u", "dup_other@workshop.jo", {
            subscriptionStatus: "pending_payment",
            planId: "trial",
            trialDays: 7,
            activeUntil: null,
            pendingSubRequestId: "req_lock_current",
            createdAt: Timestamp.fromMillis(nowMs - 2 * DAY_MS),
          })
        );
        await setDoc(doc(db, "activation_requests", "req_lock_older"), {
          tenantId: "dup_other_lock_u",
          ownerUid: "dup_other_lock_u",
          email: "dup_other@workshop.jo",
          workshopName: "ورشة اختبار",
          phone: "0790000001",
          planId: "starter",
          billingCycle: "monthly",
          cliqNote: "طلب أقدم",
          status: "pending",
          reviewedBy: "",
          createdAt: Timestamp.fromMillis(nowMs - 3600_000),
          updatedAt: Timestamp.fromMillis(nowMs - 3600_000),
        });
        await setDoc(doc(db, "activation_requests", "req_lock_current"), {
          tenantId: "dup_other_lock_u",
          ownerUid: "dup_other_lock_u",
          email: "dup_other@workshop.jo",
          workshopName: "ورشة اختبار",
          phone: "0790000001",
          planId: "pro",
          billingCycle: "monthly",
          cliqNote: "الطلب المربوط حالياً",
          status: "pending",
          reviewedBy: "",
          createdAt: Timestamp.now(),
          updatedAt: Timestamp.now(),
        });

        // مستخدم 7: تجربة منتهية بحالة pending_payment وطلب مربوط لاختبار مسار fallback في adminReviewActivationRequestWithDb
        await setDoc(
          doc(db, "tenants", "dup_fallback_u"),
          makeSeedTenant("dup_fallback_u", "dup_fallback@workshop.jo", {
            subscriptionStatus: "pending_payment",
            planId: "trial",
            trialDays: 7,
            activeUntil: null,
            pendingSubRequestId: "req_fallback_exp",
            createdAt: Timestamp.fromMillis(nowMs - 10 * DAY_MS),
          })
        );
        await setDoc(doc(db, "activation_requests", "req_fallback_exp"), {
          tenantId: "dup_fallback_u",
          ownerUid: "dup_fallback_u",
          email: "dup_fallback@workshop.jo",
          workshopName: "ورشة منتهية",
          phone: "0790000001",
          planId: "starter",
          billingCycle: "monthly",
          cliqNote: "حوالة مرفوضة",
          status: "pending",
          reviewedBy: "",
          createdAt: Timestamp.now(),
          updatedAt: Timestamp.now(),
        });

        // مستخدم 8: مؤشر يتيم يشير إلى مستند طلب مفقود (لم يعد موجوداً في activation_requests)
        await setDoc(
          doc(db, "tenants", "dup_orphan_u"),
          makeSeedTenant("dup_orphan_u", "dup_orphan@workshop.jo", {
            subscriptionStatus: "active",
            planId: "business",
            activatedAt: Timestamp.fromMillis(nowMs - 2 * DAY_MS),
            subscriptionDays: 30,
            activeUntil: null,
            pendingSubRequestId: "req_ghost_missing_sub",
            pendingAddonRequestId: "req_ghost_missing_addon",
          })
        );
      });

      const dupSubDb = asDb(
        testEnv.authenticatedContext("dup_sub_u", {
          email: "dup_sub@workshop.jo",
          email_verified: true,
        })
      );
      const dupConcDb = asDb(
        testEnv.authenticatedContext("dup_conc_u", {
          email: "dup_conc@workshop.jo",
          email_verified: true,
        })
      );
      const dupBizDb = asDb(
        testEnv.authenticatedContext("dup_biz_u", {
          email: "dup_biz@workshop.jo",
          email_verified: true,
        })
      );
      const dupLegacySubDb = asDb(
        testEnv.authenticatedContext("dup_legacy_two_sub_u", {
          email: "dup_legacy_sub@workshop.jo",
          email_verified: true,
        })
      );
      const dupLegacyAddonDb = asDb(
        testEnv.authenticatedContext("dup_legacy_two_addon_u", {
          email: "dup_legacy_addon@workshop.jo",
          email_verified: true,
        })
      );
      const dupOrphanDb = asDb(
        testEnv.authenticatedContext("dup_orphan_u", {
          email: "dup_orphan@workshop.jo",
          email_verified: true,
        })
      );

      // [1] إنشاء طلب اشتراك أول ذرياً -> نجاح
      await assertSucceeds(
        runTransaction(dupSubDb, async (tx) => {
          tx.set(doc(dupSubDb, "activation_requests", "req_dup_sub_1"), makeSubReqPayload("dup_sub_u", "dup_sub@workshop.jo"));
          tx.update(doc(dupSubDb, "tenants", "dup_sub_u"), {
            subscriptionStatus: "pending_payment",
            pendingSubRequestId: "req_dup_sub_1",
            updatedAt: serverTimestamp(),
          });
        })
      );

      // [2] & [3] رفض إنشاء طلب اشتراك ثانٍ أثناء وجود pending
      for (const reqId of ["req_dup_sub_2", "req_dup_sub_3"]) {
        await assertFails(
          runTransaction(dupSubDb, async (tx) => {
            tx.set(doc(dupSubDb, "activation_requests", reqId), makeSubReqPayload("dup_sub_u", "dup_sub@workshop.jo", "محاولة مكررة"));
            tx.update(doc(dupSubDb, "tenants", "dup_sub_u"), {
              subscriptionStatus: "pending_payment",
              pendingSubRequestId: reqId,
              updatedAt: serverTimestamp(),
            });
          })
        );
      }

      // [4] اختبار تزامن فعلي بـ Promise.allSettled بدون أي شرط JS يمنع المعاملة الخاسرة من الوصول لقواعد Firestore!
      const concResults = await Promise.allSettled([
        runTransaction(dupConcDb, async (tx) => {
          await tx.get(doc(dupConcDb, "tenants", "dup_conc_u"));
          tx.set(doc(dupConcDb, "activation_requests", "req_conc_a"), makeSubReqPayload("dup_conc_u", "dup_conc@workshop.jo", "A"));
          tx.update(doc(dupConcDb, "tenants", "dup_conc_u"), {
            subscriptionStatus: "pending_payment",
            pendingSubRequestId: "req_conc_a",
            updatedAt: serverTimestamp(),
          });
        }),
        runTransaction(dupConcDb, async (tx) => {
          await tx.get(doc(dupConcDb, "tenants", "dup_conc_u"));
          tx.set(doc(dupConcDb, "activation_requests", "req_conc_b"), makeSubReqPayload("dup_conc_u", "dup_conc@workshop.jo", "B"));
          tx.update(doc(dupConcDb, "tenants", "dup_conc_u"), {
            subscriptionStatus: "pending_payment",
            pendingSubRequestId: "req_conc_b",
            updatedAt: serverTimestamp(),
          });
        }),
      ]);
      const concSuccessCount = concResults.filter((r) => r.status === "fulfilled").length;
      const concRejected = concResults.filter((r): r is PromiseRejectedResult => r.status === "rejected");
      if (concSuccessCount !== 1 || concRejected.length !== 1) {
        throw new Error(`توقع نجاح معاملة واحدة فقط وفشل الثانية عبر قواعد Firestore، لكن: نجح=${concSuccessCount}, فشل=${concRejected.length}`);
      }

      // [5] استقلالية القفلين: مشترك business فعّال ينشئ طلب تجديد اشتراك + طلب حزمة أنواع إضافية -> كلاهما ينجح!
      await assertSucceeds(
        runTransaction(dupBizDb, async (tx) => {
          tx.set(doc(dupBizDb, "activation_requests", "req_biz_renew_1"), makeSubReqPayload("dup_biz_u", "dup_biz@workshop.jo", "تجديد مبكر"));
          tx.update(doc(dupBizDb, "tenants", "dup_biz_u"), {
            pendingSubRequestId: "req_biz_renew_1",
            updatedAt: serverTimestamp(),
          });
        })
      );
      await assertSucceeds(
        runTransaction(dupBizDb, async (tx) => {
          tx.set(doc(dupBizDb, "activation_requests", "req_biz_addon_1"), makeAddonReqPayload("dup_biz_u", "dup_biz@workshop.jo", "حزمة أولى"));
          tx.update(doc(dupBizDb, "tenants", "dup_biz_u"), {
            pendingAddonRequestId: "req_biz_addon_1",
            updatedAt: serverTimestamp(),
          });
        })
      );

      // [6] رفض طلب حزمة أنواع إضافية ثانٍ أثناء وجود pendingAddonRequestId معلّق
      await assertFails(
        runTransaction(dupBizDb, async (tx) => {
          tx.set(doc(dupBizDb, "activation_requests", "req_biz_addon_2"), makeAddonReqPayload("dup_biz_u", "dup_biz@workshop.jo", "حزمة مكررة"));
          tx.update(doc(dupBizDb, "tenants", "dup_biz_u"), {
            pendingAddonRequestId: "req_biz_addon_2",
            updatedAt: serverTimestamp(),
          });
        })
      );

      // [6b] منع حذف أي طلب pending مربوط بمؤشر (أو غير مربوط) حتى من حساب المدير!
      await assertFails(deleteDoc(doc(adminDb, "activation_requests", "req_dup_sub_1")));
      await assertFails(deleteDoc(doc(adminDb, "activation_requests", "req_biz_addon_1")));
      await assertFails(deleteDoc(doc(adminDb, "activation_requests", "req_lock_older")));

      // [6c] تشديد تحديث المالك لطلبه المعلّق:
      // رفض planId=trial أو owner_free أو باقة غير موجودة على طلب اشتراك، ورفض تغيير planId/billingCycle على طلب extra_types_addon
      await assertFails(
        updateDoc(doc(dupSubDb, "activation_requests", "req_dup_sub_1"), {
          planId: "trial",
          updatedAt: serverTimestamp(),
        })
      );
      await assertFails(
        updateDoc(doc(dupSubDb, "activation_requests", "req_dup_sub_1"), {
          planId: "owner_free",
          updatedAt: serverTimestamp(),
        })
      );
      await assertFails(
        updateDoc(doc(dupSubDb, "activation_requests", "req_dup_sub_1"), {
          planId: "nonexistent_plan",
          updatedAt: serverTimestamp(),
        })
      );
      await assertFails(
        updateDoc(doc(dupBizDb, "activation_requests", "req_biz_addon_1"), {
          planId: "starter",
          updatedAt: serverTimestamp(),
        })
      );
      await assertFails(
        updateDoc(doc(dupBizDb, "activation_requests", "req_biz_addon_1"), {
          billingCycle: "yearly",
          updatedAt: serverTimestamp(),
        })
      );
      // السماح بتعديل cliqNote و phone على طلب الإضافة، وتعديل cliqNote و planId لباقة مدفوعة فعّالة على طلب الاشتراك
      await assertSucceeds(
        updateDoc(doc(dupBizDb, "activation_requests", "req_biz_addon_1"), {
          cliqNote: "مرجع كليك محدث للإضافة",
          phone: "0790000099",
          updatedAt: serverTimestamp(),
        })
      );
      await assertSucceeds(
        updateDoc(doc(dupSubDb, "activation_requests", "req_dup_sub_1"), {
          cliqNote: "مرجع كليك محدث للاشتراك",
          planId: "business",
          updatedAt: serverTimestamp(),
        })
      );

      // [7] فك قفل pendingSubRequestId ذرياً عند موافقة المدير (مع رفض نسيان الفك) ثم السماح بطلب تجديد جديد لاحقاً
      await assertFails(
        runTransaction(adminDb, async (tx) => {
          tx.update(doc(adminDb, "activation_requests", "req_dup_sub_1"), {
            status: "approved",
            reviewedBy: OWNER_UID,
            updatedAt: serverTimestamp(),
          });
          tx.update(doc(adminDb, "tenants", "dup_sub_u"), {
            subscriptionStatus: "active",
            planId: "business",
            activatedAt: serverTimestamp(),
            subscriptionDays: 30,
            activeUntil: null,
            extraCustomTypesQuota: 0,
            adminNote: "بدون فك القفل",
            updatedAt: serverTimestamp(),
          });
        })
      );
      await assertSucceeds(
        runTransaction(adminDb, async (tx) => {
          tx.update(doc(adminDb, "activation_requests", "req_dup_sub_1"), {
            status: "approved",
            reviewedBy: OWNER_UID,
            updatedAt: serverTimestamp(),
          });
          tx.update(doc(adminDb, "tenants", "dup_sub_u"), {
            subscriptionStatus: "active",
            planId: "business",
            activatedAt: serverTimestamp(),
            subscriptionDays: 30,
            activeUntil: null,
            extraCustomTypesQuota: 0,
            pendingSubRequestId: "",
            adminNote: "تأكيد دفع #1",
            updatedAt: serverTimestamp(),
          });
          tx.set(doc(adminDb, "audit_logs", "log_dup_approve_1"), {
            actorUid: OWNER_UID,
            actorEmail: OWNER_EMAIL,
            action: "approve_payment_request",
            targetTenantId: "dup_sub_u",
            details: "موافقة وفك القفل",
            beforeState: "",
            afterState: "",
            createdAt: serverTimestamp(),
          });
        })
      );
      // بعد الموافقة وفك المؤشر: يُسمح للمدير بحذف الطلب المنتهي (ولم يعد مربوطاً بأي مؤشر)
      await assertSucceeds(deleteDoc(doc(adminDb, "activation_requests", "req_dup_sub_1")));

      // بعد فك القفل: يمكن للمستخدم إنشاء طلب تجديد جديد
      await assertSucceeds(
        runTransaction(dupSubDb, async (tx) => {
          tx.set(doc(dupSubDb, "activation_requests", "req_dup_sub_renew"), makeSubReqPayload("dup_sub_u", "dup_sub@workshop.jo", "تجديد"));
          tx.update(doc(dupSubDb, "tenants", "dup_sub_u"), {
            pendingSubRequestId: "req_dup_sub_renew",
            updatedAt: serverTimestamp(),
          });
        })
      );

      // [8] فك قفل pendingSubRequestId ذرياً عند رفض المدير (لطلب التجديد المبكر) ثم السماح بطلب جديد
      await assertSucceeds(
        runTransaction(adminDb, async (tx) => {
          tx.update(doc(adminDb, "activation_requests", "req_dup_sub_renew"), {
            status: "rejected",
            reviewedBy: OWNER_UID,
            updatedAt: serverTimestamp(),
          });
          tx.update(doc(adminDb, "tenants", "dup_sub_u"), {
            pendingSubRequestId: "",
            adminNote: "رفض طلب التجديد",
            updatedAt: serverTimestamp(),
          });
        })
      );
      await assertSucceeds(
        runTransaction(dupSubDb, async (tx) => {
          tx.set(doc(dupSubDb, "activation_requests", "req_dup_sub_after_rej"), makeSubReqPayload("dup_sub_u", "dup_sub@workshop.jo", "بعد الرفض"));
          tx.update(doc(dupSubDb, "tenants", "dup_sub_u"), {
            pendingSubRequestId: "req_dup_sub_after_rej",
            updatedAt: serverTimestamp(),
          });
        })
      );

      // [9] فك قفل pendingAddonRequestId عند الرفض ثم إعادة الطلب وفكه عند الموافقة (مع بقاء pendingSubRequestId على dup_biz_u دون مساس!)
      await assertSucceeds(
        runTransaction(adminDb, async (tx) => {
          tx.update(doc(adminDb, "activation_requests", "req_biz_addon_1"), {
            status: "rejected",
            reviewedBy: OWNER_UID,
            updatedAt: serverTimestamp(),
          });
          tx.update(doc(adminDb, "tenants", "dup_biz_u"), {
            pendingAddonRequestId: "",
            adminNote: "رفض الحزمة الأولى",
            updatedAt: serverTimestamp(),
          });
        })
      );
      const bizAfterAddonRej = await assertSucceeds(getDoc(doc(adminDb, "tenants", "dup_biz_u")));
      if (bizAfterAddonRej.data()?.pendingSubRequestId !== "req_biz_renew_1") {
        throw new Error("لا يجوز مسح pendingSubRequestId عند رفض طلب الحزمة الإضافية");
      }
      await assertSucceeds(
        runTransaction(dupBizDb, async (tx) => {
          tx.set(doc(dupBizDb, "activation_requests", "req_biz_addon_ok2"), makeAddonReqPayload("dup_biz_u", "dup_biz@workshop.jo", "حزمة مقبولة"));
          tx.update(doc(dupBizDb, "tenants", "dup_biz_u"), {
            pendingAddonRequestId: "req_biz_addon_ok2",
            updatedAt: serverTimestamp(),
          });
        })
      );
      await assertSucceeds(
        runTransaction(adminDb, async (tx) => {
          tx.update(doc(adminDb, "activation_requests", "req_biz_addon_ok2"), {
            status: "approved",
            reviewedBy: OWNER_UID,
            updatedAt: serverTimestamp(),
          });
          tx.update(doc(adminDb, "tenants", "dup_biz_u"), {
            extraCustomTypesQuota: 5,
            pendingAddonRequestId: "",
            adminNote: "تأكيد الحزمة",
            updatedAt: serverTimestamp(),
          });
        })
      );

      // [10] رفض طلب قديم غير مربوط مع وجود طلب أحدث مربوط (req_lock_current):
      // أ) قواعد Firestore ترفض مسح مؤشر الطلب الحالي أو إخراج الحساب من pending_payment ما دام req_lock_current ما زال pending!
      await assertFails(
        runTransaction(adminDb, async (tx) => {
          tx.update(doc(adminDb, "activation_requests", "req_lock_older"), {
            status: "rejected",
            reviewedBy: OWNER_UID,
            updatedAt: serverTimestamp(),
          });
          tx.update(doc(adminDb, "tenants", "dup_other_lock_u"), {
            pendingSubRequestId: "",
            adminNote: "محاولة مسح مؤشر طلب آخر",
            updatedAt: serverTimestamp(),
          });
        })
      );
      await assertFails(
        runTransaction(adminDb, async (tx) => {
          tx.update(doc(adminDb, "activation_requests", "req_lock_older"), {
            status: "rejected",
            reviewedBy: OWNER_UID,
            updatedAt: serverTimestamp(),
          });
          tx.update(doc(adminDb, "tenants", "dup_other_lock_u"), {
            subscriptionStatus: "trialing",
            adminNote: "محاولة إخراج pending_payment بينما الطلب الأحدث ما زال pending",
            updatedAt: serverTimestamp(),
          });
        })
      );
      // ب) استدعاء adminReviewActivationRequestWithDb الفعلي لرفض req_lock_older:
      // ينجح ويُبقي subscriptionStatus == "pending_payment" و pendingSubRequestId == "req_lock_current"!
      const olderReqDoc: ActivationRequestDoc = {
        id: "req_lock_older",
        tenantId: "dup_other_lock_u",
        ownerUid: "dup_other_lock_u",
        email: "dup_other@workshop.jo",
        workshopName: "ورشة اختبار",
        phone: "0790000001",
        planId: "starter",
        billingCycle: "monthly",
        cliqNote: "طلب أقدم",
        status: "pending",
        reviewedBy: "",
        createdAt: null,
        updatedAt: null,
      };
      await assertSucceeds(adminReviewActivationRequestWithDb(adminDb, adminActor, olderReqDoc, "rejected", 30));
      const otherLockSnap = await assertSucceeds(getDoc(doc(adminDb, "tenants", "dup_other_lock_u")));
      const olderAfterSnap = await assertSucceeds(getDoc(doc(adminDb, "activation_requests", "req_lock_older")));
      if (
        olderAfterSnap.data()?.status !== "rejected" ||
        otherLockSnap.data()?.pendingSubRequestId !== "req_lock_current" ||
        otherLockSnap.data()?.subscriptionStatus !== "pending_payment"
      ) {
        throw new Error(
          `فشل الحفاظ على pending_payment أو المؤشر الحالي: status=${otherLockSnap.data()?.subscriptionStatus}, ptr=${otherLockSnap.data()?.pendingSubRequestId}`
        );
      }

      // [10b] اختبار مسار fallback الحقيقي في adminReviewActivationRequestWithDb (تجربة منتهية في pending_payment):
      const fallbackReqDoc: ActivationRequestDoc = {
        id: "req_fallback_exp",
        tenantId: "dup_fallback_u",
        ownerUid: "dup_fallback_u",
        email: "dup_fallback@workshop.jo",
        workshopName: "ورشة منتهية",
        phone: "0790000001",
        planId: "starter",
        billingCycle: "monthly",
        cliqNote: "حوالة مرفوضة",
        status: "pending",
        reviewedBy: "",
        createdAt: null,
        updatedAt: null,
      };
      await assertSucceeds(adminReviewActivationRequestWithDb(adminDb, adminActor, fallbackReqDoc, "rejected", 30));
      const fbTenantSnap = await assertSucceeds(getDoc(doc(adminDb, "tenants", "dup_fallback_u")));
      const fbReqSnap = await assertSucceeds(getDoc(doc(adminDb, "activation_requests", "req_fallback_exp")));
      if (
        fbReqSnap.data()?.status !== "rejected" ||
        fbTenantSnap.data()?.subscriptionStatus !== "expired" ||
        fbTenantSnap.data()?.pendingSubRequestId !== ""
      ) {
        throw new Error(
          `فشل مسار fallback في adminReviewActivationRequestWithDb: req=${fbReqSnap.data()?.status}, tenantStatus=${fbTenantSnap.data()?.subscriptionStatus}, ptr=${fbTenantSnap.data()?.pendingSubRequestId}`
        );
      }

      // [11] رفض تعديل المستخدم لـ pendingSubRequestId / pendingAddonRequestId / requestLocksReconciled أو تصعيد planId/role
      await assertFails(
        updateDoc(doc(dupSubDb, "tenants", "dup_sub_u"), {
          pendingSubRequestId: "",
          updatedAt: serverTimestamp(),
        })
      );
      await assertFails(
        updateDoc(doc(dupBizDb, "tenants", "dup_biz_u"), {
          pendingAddonRequestId: "forged_id",
          updatedAt: serverTimestamp(),
        })
      );
      await assertFails(
        updateDoc(doc(dupSubDb, "tenants", "dup_sub_u"), {
          pendingSubRequestId: "req_dup_sub_after_rej",
          role: "admin",
          planId: "business",
          updatedAt: serverTimestamp(),
        })
      );
      await assertFails(
        updateDoc(doc(dupLegacySubDb, "tenants", "dup_legacy_two_sub_u"), {
          requestLocksReconciled: true,
          updatedAt: serverTimestamp(),
        })
      );
      await assertFails(
        updateDoc(doc(dupLegacyAddonDb, "tenants", "dup_legacy_two_addon_u"), {
          requestLocksReconciled: true,
          updatedAt: serverTimestamp(),
        })
      );

      // [12] رفض تغيير المستخدم لحالة طلبه إلى approved أو rejected
      await assertFails(
        updateDoc(doc(dupSubDb, "activation_requests", "req_dup_sub_after_rej"), {
          status: "approved",
          updatedAt: serverTimestamp(),
        })
      );
      await assertFails(
        updateDoc(doc(dupSubDb, "activation_requests", "req_dup_sub_after_rej"), {
          status: "rejected",
          updatedAt: serverTimestamp(),
        })
      );

      // [13] رفض إنشاء طلب بمؤشر لا يطابق requestId أو ربط نوع بمؤشر النوع الآخر
      await assertFails(
        runTransaction(dupBizDb, async (tx) => {
          tx.set(doc(dupBizDb, "activation_requests", "req_mismatch_1"), makeAddonReqPayload("dup_biz_u", "dup_biz@workshop.jo"));
          tx.update(doc(dupBizDb, "tenants", "dup_biz_u"), {
            pendingAddonRequestId: "req_mismatch_OTHER",
            updatedAt: serverTimestamp(),
          });
        })
      );
      await assertFails(
        runTransaction(dupBizDb, async (tx) => {
          tx.set(doc(dupBizDb, "activation_requests", "req_crosstype_1"), makeAddonReqPayload("dup_biz_u", "dup_biz@workshop.jo"));
          tx.update(doc(dupBizDb, "tenants", "dup_biz_u"), {
            pendingSubRequestId: "req_crosstype_1",
            updatedAt: serverTimestamp(),
          });
        })
      );

      // [14] سيناريو طلبا اشتراك قديمان pending دون مؤشرات + T-BindLegacy (رفض الاستبدال من req_1 إلى req_2!) + رفض طلب ثالث حتى بعد البتّ في أحدهما أو تمديد التجربة A3!
      // أ) قبل التسوية: رفض إنشاء طلب ثالث مباشرة
      await assertFails(
        runTransaction(dupLegacySubDb, async (tx) => {
          tx.set(doc(dupLegacySubDb, "activation_requests", "req_legacy_sub_3_a"), makeSubReqPayload("dup_legacy_two_sub_u", "dup_legacy_sub@workshop.jo"));
          tx.update(doc(dupLegacySubDb, "tenants", "dup_legacy_two_sub_u"), {
            subscriptionStatus: "pending_payment",
            pendingSubRequestId: "req_legacy_sub_3_a",
            updatedAt: serverTimestamp(),
          });
        })
      );
      // ب) ربط رتيب آمن للطلب القديم الأول req_legacy_sub_1 -> نجاح
      await assertSucceeds(
        updateDoc(doc(dupLegacySubDb, "tenants", "dup_legacy_two_sub_u"), {
          pendingSubRequestId: "req_legacy_sub_1",
          updatedAt: serverTimestamp(),
        })
      );
      // ج) رفض مسح المؤشر إلى "" ورفض استبداله بطلب قديم ثانٍ req_legacy_sub_2!
      await assertFails(
        updateDoc(doc(dupLegacySubDb, "tenants", "dup_legacy_two_sub_u"), {
          pendingSubRequestId: "",
          updatedAt: serverTimestamp(),
        })
      );
      await assertFails(
        updateDoc(doc(dupLegacySubDb, "tenants", "dup_legacy_two_sub_u"), {
          pendingSubRequestId: "req_legacy_sub_2",
          updatedAt: serverTimestamp(),
        })
      );
      // د) يرفض المدير req_legacy_sub_1 (فيُفرَّغ pendingSubRequestId وتتحول الحالة من pending_payment إلى trialing)
      //    أو يمدّد التجربة عبر A3 -> رغم تغير subscriptionStatus، يظل إنشاء طلب ثالث مرفوضاً بالكامل من Security Rules لأن requestLocksReconciled !== true!
      await assertSucceeds(
        runTransaction(adminDb, async (tx) => {
          tx.update(doc(adminDb, "activation_requests", "req_legacy_sub_1"), {
            status: "rejected",
            reviewedBy: OWNER_UID,
            updatedAt: serverTimestamp(),
          });
          tx.update(doc(adminDb, "tenants", "dup_legacy_two_sub_u"), {
            subscriptionStatus: "trialing",
            pendingSubRequestId: "",
            adminNote: "رفض الطلب القديم 1",
            updatedAt: serverTimestamp(),
          });
        })
      );
      await assertFails(
        runTransaction(dupLegacySubDb, async (tx) => {
          tx.set(doc(dupLegacySubDb, "activation_requests", "req_legacy_sub_3_after_rej"), makeSubReqPayload("dup_legacy_two_sub_u", "dup_legacy_sub@workshop.jo"));
          tx.update(doc(dupLegacySubDb, "tenants", "dup_legacy_two_sub_u"), {
            subscriptionStatus: "pending_payment",
            pendingSubRequestId: "req_legacy_sub_3_after_rej",
            updatedAt: serverTimestamp(),
          });
        })
      );
      // هـ) حتى بعد موافقة المدير (A1) على req_legacy_sub_1 (أو تمديد التجربة A3) لا تُفتح الثغرة للحساب غير المسوّى!
      await assertSucceeds(
        updateDoc(doc(adminDb, "tenants", "dup_legacy_two_sub_u"), {
          subscriptionStatus: "trialing",
          trialExtendedAt: serverTimestamp(),
          trialExtensionDays: 7,
          adminNote: "تمديد تجربة لحساب غير مسوّى",
          updatedAt: serverTimestamp(),
        })
      );
      await assertFails(
        runTransaction(dupLegacySubDb, async (tx) => {
          tx.set(doc(dupLegacySubDb, "activation_requests", "req_legacy_sub_3_after_a3"), makeSubReqPayload("dup_legacy_two_sub_u", "dup_legacy_sub@workshop.jo"));
          tx.update(doc(dupLegacySubDb, "tenants", "dup_legacy_two_sub_u"), {
            subscriptionStatus: "pending_payment",
            pendingSubRequestId: "req_legacy_sub_3_after_a3",
            updatedAt: serverTimestamp(),
          });
        })
      );
      // و) تسوية المدير عبر الفرع A4 (مع ربط الطلب القديم الثاني الباقي req_legacy_sub_2) -> يظل الطلب الثالث مرفوضاً حتى يُبتّ في الثاني!
      await assertSucceeds(
        adminReconcileTenantRequestLocksWithDb(adminDb, adminActor, "dup_legacy_two_sub_u", {
          bindSubRequestId: "req_legacy_sub_2",
          note: "تسوية وربط الطلب القديم الثاني",
        })
      );
      await assertFails(
        runTransaction(dupLegacySubDb, async (tx) => {
          tx.set(doc(dupLegacySubDb, "activation_requests", "req_legacy_sub_3_still_locked"), makeSubReqPayload("dup_legacy_two_sub_u", "dup_legacy_sub@workshop.jo"));
          tx.update(doc(dupLegacySubDb, "tenants", "dup_legacy_two_sub_u"), {
            subscriptionStatus: "pending_payment",
            pendingSubRequestId: "req_legacy_sub_3_still_locked",
            updatedAt: serverTimestamp(),
          });
        })
      );

      // [14b] سيناريو طلبا extra_types_addon قديمان pending دون مؤشرات:
      // أ) محاولة إنشاء طلب إضافة ثالث باستدعاء SDK مباشر -> مرفوضة تماماً من Security Rules (بوابة requestLocksReconciled)!
      await assertFails(
        runTransaction(dupLegacyAddonDb, async (tx) => {
          tx.set(doc(dupLegacyAddonDb, "activation_requests", "req_legacy_addon_3_direct"), makeAddonReqPayload("dup_legacy_two_addon_u", "dup_legacy_addon@workshop.jo"));
          tx.update(doc(dupLegacyAddonDb, "tenants", "dup_legacy_two_addon_u"), {
            pendingAddonRequestId: "req_legacy_addon_3_direct",
            updatedAt: serverTimestamp(),
          });
        })
      );
      // ب) ربط رتيب آمن لطلب الإضافة القديم الأول req_legacy_addon_1 -> نجاح، ثم رفض استبداله بـ req_legacy_addon_2 أو مسحه!
      await assertSucceeds(
        updateDoc(doc(dupLegacyAddonDb, "tenants", "dup_legacy_two_addon_u"), {
          pendingAddonRequestId: "req_legacy_addon_1",
          updatedAt: serverTimestamp(),
        })
      );
      await assertFails(
        updateDoc(doc(dupLegacyAddonDb, "tenants", "dup_legacy_two_addon_u"), {
          pendingAddonRequestId: "req_legacy_addon_2",
          updatedAt: serverTimestamp(),
        })
      );
      await assertFails(
        updateDoc(doc(dupLegacyAddonDb, "tenants", "dup_legacy_two_addon_u"), {
          pendingAddonRequestId: "",
          updatedAt: serverTimestamp(),
        })
      );
      // ج) حتى بعد رفض المدير للطلب الأول req_legacy_addon_1، يبقى إنشاء طلب إضافة ثالث مرفوضاً قبل تسوية الحساب!
      await assertSucceeds(
        runTransaction(adminDb, async (tx) => {
          tx.update(doc(adminDb, "activation_requests", "req_legacy_addon_1"), {
            status: "rejected",
            reviewedBy: OWNER_UID,
            updatedAt: serverTimestamp(),
          });
          tx.update(doc(adminDb, "tenants", "dup_legacy_two_addon_u"), {
            pendingAddonRequestId: "",
            adminNote: "رفض الإضافة القديمة 1",
            updatedAt: serverTimestamp(),
          });
        })
      );
      await assertFails(
        runTransaction(dupLegacyAddonDb, async (tx) => {
          tx.set(doc(dupLegacyAddonDb, "activation_requests", "req_legacy_addon_3_after_rej"), makeAddonReqPayload("dup_legacy_two_addon_u", "dup_legacy_addon@workshop.jo"));
          tx.update(doc(dupLegacyAddonDb, "tenants", "dup_legacy_two_addon_u"), {
            pendingAddonRequestId: "req_legacy_addon_3_after_rej",
            updatedAt: serverTimestamp(),
          });
        })
      );

      // [15] المؤشر اليتيم (مستند طلب مفقود):
      // أ) منع المستخدم من فك المؤشر اليتيم أو إنشاء طلب فوقه
      await assertFails(
        updateDoc(doc(dupOrphanDb, "tenants", "dup_orphan_u"), {
          pendingSubRequestId: "",
          updatedAt: serverTimestamp(),
        })
      );
      await assertFails(
        updateDoc(doc(dupOrphanDb, "tenants", "dup_orphan_u"), {
          pendingAddonRequestId: "",
          updatedAt: serverTimestamp(),
        })
      );
      await assertFails(
        runTransaction(dupOrphanDb, async (tx) => {
          tx.set(doc(dupOrphanDb, "activation_requests", "req_orphan_bypass"), makeSubReqPayload("dup_orphan_u", "dup_orphan@workshop.jo"));
          tx.update(doc(dupOrphanDb, "tenants", "dup_orphan_u"), {
            pendingSubRequestId: "req_orphan_bypass",
            updatedAt: serverTimestamp(),
          });
        })
      );
      // ب) معالجة المؤشر اليتيم عبر مسار المدير المصرح به فقط (adminClearOrphanedRequestLockWithDb) -> نجاح، وبعدها يستطيع المستخدم إنشاء طلب جديد!
      await assertSucceeds(adminClearOrphanedRequestLockWithDb(adminDb, adminActor, "dup_orphan_u", "subscription"));
      await assertSucceeds(adminClearOrphanedRequestLockWithDb(adminDb, adminActor, "dup_orphan_u", "extra_types_addon"));
      // ج) التأكد أن مسار المدير يرفض (خادمياً وتطبيقياً) فك مؤشر يشير إلى طلب pending حي!
      await assertFails(
        updateDoc(doc(adminDb, "tenants", "dup_sub_u"), {
          pendingSubRequestId: "",
          adminNote: "محاولة فك مؤشر لطلب حي",
          updatedAt: serverTimestamp(),
        })
      );
      // د) بعد تحرير المؤشر اليتيم من المدير، يستطيع dup_orphan_u إنشاء طلب جديد بنجاح
      await assertSucceeds(
        runTransaction(dupOrphanDb, async (tx) => {
          tx.set(doc(dupOrphanDb, "activation_requests", "req_orphan_recovered"), makeSubReqPayload("dup_orphan_u", "dup_orphan@workshop.jo"));
          tx.update(doc(dupOrphanDb, "tenants", "dup_orphan_u"), {
            pendingSubRequestId: "req_orphan_recovered",
            updatedAt: serverTimestamp(),
          });
        })
      );

      // [16] توافق المدير مع الطلب القديم بعد التسوية + بقاء سجل audit_logs غير قابل للتعديل أو الحذف
      await assertSucceeds(
        runTransaction(adminDb, async (tx) => {
          tx.update(doc(adminDb, "activation_requests", "req_legacy_sub_2"), {
            status: "approved",
            reviewedBy: OWNER_UID,
            updatedAt: serverTimestamp(),
          });
          tx.update(doc(adminDb, "tenants", "dup_legacy_two_sub_u"), {
            subscriptionStatus: "active",
            planId: "business",
            activatedAt: serverTimestamp(),
            subscriptionDays: 30,
            activeUntil: null,
            extraCustomTypesQuota: 0,
            pendingSubRequestId: "",
            adminNote: "تفعيل الطلب القديم الثاني بعد التسوية",
            updatedAt: serverTimestamp(),
          });
          tx.set(doc(adminDb, "audit_logs", "log_legacy_ok"), {
            actorUid: OWNER_UID,
            actorEmail: OWNER_EMAIL,
            action: "approve_payment_request",
            targetTenantId: "dup_legacy_two_sub_u",
            details: "توافق كامل مع الطلبات القديمة بعد التسوية",
            beforeState: "",
            afterState: "",
            createdAt: serverTimestamp(),
          });
        })
      );
      await assertFails(
        updateDoc(doc(adminDb, "audit_logs", "log_legacy_ok"), {
          details: "تلاعب",
        })
      );
      await assertFails(deleteDoc(doc(adminDb, "audit_logs", "log_legacy_ok")));
    });

    // 23. اختبارات جاهزية انتقال وتسوية الحسابات القديمة (Legacy Tenant Migration Readiness) الشاملة ضد محاكي Firestore الحقيقي
    await runCase("جاهزية تسوية الحسابات القديمة (Legacy Migration Readiness): جميع السيناريوهات الـ15 + الذرية + الدفعات 10 + الإيقاف + إعادة الفاشل فقط", async () => {
      const nowMs = Date.now();
      const adminActor = { uid: OWNER_UID, email: OWNER_EMAIL, emailVerified: true };
      const adminDb = asDb(
        testEnv.authenticatedContext(OWNER_UID, {
          email: OWNER_EMAIL,
          email_verified: true,
        })
      );

      const mkLegacyReq = (
        id: string,
        uid: string,
        email: string,
        overrides: Record<string, unknown> = {}
      ) => ({
        tenantId: uid,
        ownerUid: uid,
        email,
        workshopName: `ورشة ${uid}`,
        phone: "0790000001",
        planId: "pro",
        billingCycle: "monthly",
        cliqNote: `حوالة ${id}`,
        status: "pending",
        reviewedBy: "",
        createdAt: Timestamp.fromMillis(nowMs - 3 * DAY_MS),
        updatedAt: Timestamp.fromMillis(nowMs - 3 * DAY_MS),
        ...overrides,
      });

      const countAuditLogsForTenant = async (tid: string): Promise<number> => {
        const snap = await getDocs(
          query(collection(adminDb, "audit_logs"), where("targetTenantId", "==", tid))
        );
        return snap.size;
      };

      const loadFreshInventoryForUids = async (uids: string[]) => {
        const tenantSnaps = await Promise.all(
          uids.map((uid) => getDoc(doc(adminDb, "tenants", uid)))
        );
        const tenants: TenantAccount[] = tenantSnaps
          .filter((s) => s.exists())
          .map((s) => s.data() as TenantAccount);
        const reqSnap = await getDocs(collection(adminDb, "activation_requests"));
        const allReqs: ActivationRequestDoc[] = reqSnap.docs.map((d) => ({
          id: d.id,
          ...(d.data() as Omit<ActivationRequestDoc, "id">),
        }));
        return buildMigrationInventory(tenants, allReqs);
      };

      // تهيئة جميع حسابات الاختبار عبر محاكي Firestore مباشرة (يحاكي حالة بيانات قديمة قبل التسوية)
      const allMigUids: string[] = [
        "mig_zero",
        "mig_one_sub",
        "mig_one_addon",
        "mig_dup_sub",
        "mig_dup_addon",
        "mig_pp_with_req",
        "mig_pp_stale",
        "mig_orphan_missing",
        "mig_orphan_terminal",
        "mig_orphan_mismatch",
        "mig_live_ptr",
        "mig_mid_fail",
        ...Array.from({ length: 10 }, (_, i) => `mig_b_${i}`),
        ...Array.from({ length: 6 }, (_, i) => `mig_stop_${i}`),
        "mig_rf_ok",
        "mig_rf_skip",
        "mig_rf_transient",
        "mig_rf_live_err",
      ];

      await testEnv.withSecurityRulesDisabled(async (ctx) => {
        const db = asDb(ctx);
        // 1) حساب قديم بلا طلبات معلقة
        await setDoc(
          doc(db, "tenants", "mig_zero"),
          makeSeedTenant("mig_zero", "mig_zero@w.jo", {
            subscriptionStatus: "active",
            planId: "business",
            activatedAt: Timestamp.fromMillis(nowMs - 2 * DAY_MS),
            subscriptionDays: 30,
            activeUntil: null,
            requestLocksReconciled: false,
          })
        );
        // 2) حساب قديم بطلب اشتراك واحد غير مربوط
        await setDoc(
          doc(db, "tenants", "mig_one_sub"),
          makeSeedTenant("mig_one_sub", "mig_one_sub@w.jo", {
            subscriptionStatus: "trialing",
            planId: "trial",
            requestLocksReconciled: false,
          })
        );
        await setDoc(
          doc(db, "activation_requests", "mig_req_one_sub"),
          mkLegacyReq("mig_req_one_sub", "mig_one_sub", "mig_one_sub@w.jo")
        );
        // 3) حساب قديم بطلب إضافة واحد غير مربوط
        await setDoc(
          doc(db, "tenants", "mig_one_addon"),
          makeSeedTenant("mig_one_addon", "mig_one_addon@w.jo", {
            subscriptionStatus: "active",
            planId: "business",
            activatedAt: Timestamp.fromMillis(nowMs - 2 * DAY_MS),
            subscriptionDays: 30,
            activeUntil: null,
            requestLocksReconciled: false,
          })
        );
        await setDoc(
          doc(db, "activation_requests", "mig_req_one_addon"),
          mkLegacyReq("mig_req_one_addon", "mig_one_addon", "mig_one_addon@w.jo", {
            planId: "business",
            requestType: "extra_types_addon",
            extraTypesCount: 5,
            addonPriceJod: 10,
          })
        );
        // 4) حساب بطلبات اشتراك مكررة وحساب بطلبات إضافة مكررة
        await setDoc(
          doc(db, "tenants", "mig_dup_sub"),
          makeSeedTenant("mig_dup_sub", "mig_dup_sub@w.jo", {
            subscriptionStatus: "trialing",
            planId: "trial",
            requestLocksReconciled: false,
          })
        );
        await setDoc(
          doc(db, "activation_requests", "mig_req_dup_sub_1"),
          mkLegacyReq("mig_req_dup_sub_1", "mig_dup_sub", "mig_dup_sub@w.jo")
        );
        await setDoc(
          doc(db, "activation_requests", "mig_req_dup_sub_2"),
          mkLegacyReq("mig_req_dup_sub_2", "mig_dup_sub", "mig_dup_sub@w.jo")
        );
        await setDoc(
          doc(db, "tenants", "mig_dup_addon"),
          makeSeedTenant("mig_dup_addon", "mig_dup_addon@w.jo", {
            subscriptionStatus: "active",
            planId: "business",
            activatedAt: Timestamp.fromMillis(nowMs - 2 * DAY_MS),
            subscriptionDays: 30,
            activeUntil: null,
            requestLocksReconciled: false,
          })
        );
        await setDoc(
          doc(db, "activation_requests", "mig_req_dup_addon_1"),
          mkLegacyReq("mig_req_dup_addon_1", "mig_dup_addon", "mig_dup_addon@w.jo", {
            planId: "business",
            requestType: "extra_types_addon",
            extraTypesCount: 5,
            addonPriceJod: 10,
          })
        );
        await setDoc(
          doc(db, "activation_requests", "mig_req_dup_addon_2"),
          mkLegacyReq("mig_req_dup_addon_2", "mig_dup_addon", "mig_dup_addon@w.jo", {
            planId: "business",
            requestType: "extra_types_addon",
            extraTypesCount: 5,
            addonPriceJod: 10,
          })
        );
        // 5a) حساب pending_payment مع طلب اشتراك معلّق حي غير مربوط
        await setDoc(
          doc(db, "tenants", "mig_pp_with_req"),
          makeSeedTenant("mig_pp_with_req", "mig_pp_with_req@w.jo", {
            subscriptionStatus: "pending_payment",
            planId: "trial",
            requestLocksReconciled: false,
          })
        );
        await setDoc(
          doc(db, "activation_requests", "mig_req_pp_live"),
          mkLegacyReq("mig_req_pp_live", "mig_pp_with_req", "mig_pp_with_req@w.jo")
        );
        // 5b) حساب pending_payment عالق بلا أي طلب حي (تجربة منتهية منذ 20 يوماً -> يجب fallback خادمي إلى expired)
        await setDoc(
          doc(db, "tenants", "mig_pp_stale"),
          makeSeedTenant("mig_pp_stale", "mig_pp_stale@w.jo", {
            subscriptionStatus: "pending_payment",
            planId: "trial",
            trialDays: 7,
            activeUntil: null,
            createdAt: Timestamp.fromMillis(nowMs - 20 * DAY_MS),
            pendingSubRequestId: "mig_ghost_req_pp",
            requestLocksReconciled: false,
          })
        );
        // 6) مؤشرات يتيمة: مفقود + منتهٍ (approved) + غير متطابق (لمستأجر آخر)
        await setDoc(
          doc(db, "tenants", "mig_orphan_missing"),
          makeSeedTenant("mig_orphan_missing", "mig_om@w.jo", {
            subscriptionStatus: "active",
            planId: "business",
            activatedAt: Timestamp.fromMillis(nowMs - 2 * DAY_MS),
            subscriptionDays: 30,
            activeUntil: null,
            pendingSubRequestId: "req_does_not_exist_999",
            requestLocksReconciled: true,
          })
        );
        await setDoc(
          doc(db, "tenants", "mig_orphan_terminal"),
          makeSeedTenant("mig_orphan_terminal", "mig_ot@w.jo", {
            subscriptionStatus: "active",
            planId: "business",
            activatedAt: Timestamp.fromMillis(nowMs - 2 * DAY_MS),
            subscriptionDays: 30,
            activeUntil: null,
            pendingAddonRequestId: "mig_req_already_approved",
            requestLocksReconciled: false,
          })
        );
        await setDoc(
          doc(db, "activation_requests", "mig_req_already_approved"),
          mkLegacyReq("mig_req_already_approved", "mig_orphan_terminal", "mig_ot@w.jo", {
            planId: "business",
            requestType: "extra_types_addon",
            extraTypesCount: 5,
            addonPriceJod: 10,
            status: "approved",
            reviewedBy: OWNER_UID,
          })
        );
        await setDoc(
          doc(db, "tenants", "mig_orphan_mismatch"),
          makeSeedTenant("mig_orphan_mismatch", "mig_omm@w.jo", {
            subscriptionStatus: "active",
            planId: "pro",
            activatedAt: Timestamp.fromMillis(nowMs - 2 * DAY_MS),
            subscriptionDays: 30,
            activeUntil: null,
            pendingSubRequestId: "mig_req_one_sub", // ينتمي لمستأجر آخر!
            requestLocksReconciled: true,
          })
        );
        // 7) حساب بمؤشر حي يشير لطلب pending فعلي
        await setDoc(
          doc(db, "tenants", "mig_live_ptr"),
          makeSeedTenant("mig_live_ptr", "mig_live_ptr@w.jo", {
            subscriptionStatus: "trialing",
            planId: "trial",
            pendingSubRequestId: "mig_req_live_only",
            requestLocksReconciled: false,
          })
        );
        await setDoc(
          doc(db, "activation_requests", "mig_req_live_only"),
          mkLegacyReq("mig_req_live_only", "mig_live_ptr", "mig_live_ptr@w.jo")
        );
        // 8) حساب لاختبار الفشل في منتصف التنفيذ
        await setDoc(
          doc(db, "tenants", "mig_mid_fail"),
          makeSeedTenant("mig_mid_fail", "mig_mid_fail@w.jo", {
            subscriptionStatus: "active",
            planId: "pro",
            activatedAt: Timestamp.fromMillis(nowMs - 2 * DAY_MS),
            subscriptionDays: 30,
            activeUntil: null,
            requestLocksReconciled: false,
          })
        );
        // 9) 10 حسابات لاختبار الدفعة الكاملة
        for (let i = 0; i < 10; i++) {
          await setDoc(
            doc(db, "tenants", `mig_b_${i}`),
            makeSeedTenant(`mig_b_${i}`, `mig_b_${i}@w.jo`, {
              subscriptionStatus: "trialing",
              planId: "trial",
              requestLocksReconciled: false,
            })
          );
        }
        // 10) 6 حسابات لاختبار إيقاف الدفعة في المنتصف
        for (let i = 0; i < 6; i++) {
          await setDoc(
            doc(db, "tenants", `mig_stop_${i}`),
            makeSeedTenant(`mig_stop_${i}`, `mig_stop_${i}@w.jo`, {
              subscriptionStatus: "trialing",
              planId: "trial",
              requestLocksReconciled: false,
            })
          );
        }
        // 11) 4 حسابات لاختبار إعادة محاولة الفاشل فقط
        await setDoc(
          doc(db, "tenants", "mig_rf_ok"),
          makeSeedTenant("mig_rf_ok", "mig_rf_ok@w.jo", {
            subscriptionStatus: "trialing",
            planId: "trial",
            requestLocksReconciled: false,
          })
        );
        await setDoc(
          doc(db, "tenants", "mig_rf_skip"),
          makeSeedTenant("mig_rf_skip", "mig_rf_skip@w.jo", {
            subscriptionStatus: "trialing",
            planId: "trial",
            requestLocksReconciled: true,
          })
        );
        await setDoc(
          doc(db, "tenants", "mig_rf_transient"),
          makeSeedTenant("mig_rf_transient", "mig_rf_transient@w.jo", {
            subscriptionStatus: "trialing",
            planId: "trial",
            requestLocksReconciled: false,
          })
        );
        await setDoc(
          doc(db, "tenants", "mig_rf_live_err"),
          makeSeedTenant("mig_rf_live_err", "mig_rf_live_err@w.jo", {
            subscriptionStatus: "trialing",
            planId: "trial",
            pendingSubRequestId: "mig_req_rf_live",
            requestLocksReconciled: false,
          })
        );
        await setDoc(
          doc(db, "activation_requests", "mig_req_rf_live"),
          mkLegacyReq("mig_req_rf_live", "mig_rf_live_err", "mig_rf_live_err@w.jo")
        );
      });

      const inv0 = await loadFreshInventoryForUids(allMigUids);
      if (inv0.byTenantId["mig_zero"].category !== "safe_reconcile") {
        throw new Error("mig_zero يجب أن يُصنف safe_reconcile");
      }
      if (inv0.byTenantId["mig_one_sub"].category !== "safe_reconcile" || !inv0.byTenantId["mig_one_sub"].hasMissingSubPtr) {
        throw new Error("mig_one_sub يجب أن يكتشف مؤشر الاشتراك المفقود");
      }
      if (inv0.byTenantId["mig_one_addon"].category !== "safe_reconcile" || !inv0.byTenantId["mig_one_addon"].hasMissingAddonPtr) {
        throw new Error("mig_one_addon يجب أن يكتشف مؤشر الإضافات المفقود");
      }
      if (inv0.byTenantId["mig_dup_sub"].category !== "manual_review_blocked") {
        throw new Error("mig_dup_sub يجب أن يكون manual_review_blocked");
      }
      if (inv0.byTenantId["mig_dup_addon"].category !== "manual_review_blocked") {
        throw new Error("mig_dup_addon يجب أن يكون manual_review_blocked");
      }
      if (inv0.byTenantId["mig_pp_with_req"].category !== "safe_reconcile") {
        throw new Error("mig_pp_with_req يجب أن يكون safe_reconcile");
      }
      if (inv0.byTenantId["mig_pp_stale"].category !== "manual_review_blocked" || !inv0.byTenantId["mig_pp_stale"].canResolveStalePendingPayment) {
        throw new Error("mig_pp_stale يجب أن يكون manual_review_blocked مع canResolveStalePendingPayment");
      }
      if (inv0.byTenantId["mig_orphan_missing"].subLockStatus !== "orphaned_missing_doc") {
        throw new Error("mig_orphan_missing يجب أن يُصنف orphaned_missing_doc");
      }
      if (inv0.byTenantId["mig_orphan_terminal"].addonLockStatus !== "orphaned_terminal") {
        throw new Error("mig_orphan_terminal يجب أن يُصنف orphaned_terminal");
      }
      if (inv0.byTenantId["mig_orphan_mismatch"].subLockStatus !== "orphaned_mismatch") {
        throw new Error("mig_orphan_mismatch يجب أن يُصنف orphaned_mismatch");
      }
      if (inv0.byTenantId["mig_live_ptr"].subLockStatus !== "valid_live") {
        throw new Error("mig_live_ptr يجب أن يُصنف valid_live");
      }

      // [سيناريو 1] حساب قديم بلا طلبات معلقة -> تسوية + سجل audit_logs + تحقق بعدي + قابلية إعادة التشغيل (Idempotency)
      const planZero = buildTenantReconciliationPlan(inv0.byTenantId["mig_zero"]);
      const resZero = await assertSucceeds(
        adminReconcileTenantRequestLocksWithDb(adminDb, adminActor, "mig_zero", {
          bindSubRequestId: planZero.targetSubRequestId,
          bindAddonRequestId: planZero.targetAddonRequestId,
          expectedDryRun: planZero,
        })
      );
      if (resZero.status !== "succeeded" || !resZero.auditLogId || !resZero.verification?.verified) {
        throw new Error("فشلت تسوية أو التحقق البعدي لـ mig_zero");
      }
      const zeroLogSnap = await assertSucceeds(getDoc(doc(adminDb, "audit_logs", resZero.auditLogId)));
      if (!zeroLogSnap.exists() || zeroLogSnap.data()?.action !== "reconcile_request_locks" || !zeroLogSnap.data()?.beforeState || !zeroLogSnap.data()?.afterState) {
        throw new Error("سجل audit_logs لـ mig_zero غير مكتمل");
      }
      // [سيناريو 14] Idempotency: إعادة التسوية على mig_zero تُعيد skipped دون أي سجل audit_logs إضافي
      const logsBeforeIdemp = await countAuditLogsForTenant("mig_zero");
      const resZeroAgain = await assertSucceeds(
        adminReconcileTenantRequestLocksWithDb(adminDb, adminActor, "mig_zero")
      );
      const logsAfterIdemp = await countAuditLogsForTenant("mig_zero");
      if (resZeroAgain.status !== "skipped" || resZeroAgain.auditLogId !== null || logsAfterIdemp !== logsBeforeIdemp) {
        throw new Error("فشلت خاصية Idempotency عند إعادة تسوية حساب مسوّى بالفعل");
      }

      // [سيناريو 2] حساب قديم بطلب اشتراك واحد -> ربط المؤشر ومنع طلب اشتراك ثانٍ
      const planOneSub = buildTenantReconciliationPlan(inv0.byTenantId["mig_one_sub"]);
      const resOneSub = await assertSucceeds(
        adminReconcileTenantRequestLocksWithDb(adminDb, adminActor, "mig_one_sub", {
          bindSubRequestId: planOneSub.targetSubRequestId,
          expectedDryRun: planOneSub,
        })
      );
      if (resOneSub.status !== "succeeded" || resOneSub.verification?.pendingSubRequestId !== "mig_req_one_sub" || !resOneSub.verification?.verified) {
        throw new Error("فشل ربط طلب الاشتراك الوحيد لـ mig_one_sub");
      }
      const oneSubUserDb = asDb(
        testEnv.authenticatedContext("mig_one_sub", { email: "mig_one_sub@w.jo", email_verified: true })
      );
      await assertFails(
        runTransaction(oneSubUserDb, async (tx) => {
          tx.set(doc(oneSubUserDb, "activation_requests", "mig_req_one_sub_dup"), {
            ...mkLegacyReq("mig_req_one_sub_dup", "mig_one_sub", "mig_one_sub@w.jo"),
            createdAt: serverTimestamp(),
            updatedAt: serverTimestamp(),
          });
          tx.update(doc(oneSubUserDb, "tenants", "mig_one_sub"), {
            pendingSubRequestId: "mig_req_one_sub_dup",
            updatedAt: serverTimestamp(),
          });
        })
      );

      // [سيناريو 3] حساب قديم بطلب إضافة واحد -> ربط مؤشر الإضافات فقط ومنع طلب إضافة ثانٍ
      const planOneAddon = buildTenantReconciliationPlan(inv0.byTenantId["mig_one_addon"]);
      const resOneAddon = await assertSucceeds(
        adminReconcileTenantRequestLocksWithDb(adminDb, adminActor, "mig_one_addon", {
          bindAddonRequestId: planOneAddon.targetAddonRequestId,
          expectedDryRun: planOneAddon,
        })
      );
      if (
        resOneAddon.status !== "succeeded" ||
        resOneAddon.verification?.pendingAddonRequestId !== "mig_req_one_addon" ||
        resOneAddon.verification?.pendingSubRequestId !== "" ||
        !resOneAddon.verification?.verified
      ) {
        throw new Error("فشل ربط طلب الإضافة الوحيد لـ mig_one_addon");
      }

      // [سيناريو 4 و12] حسابات الطلبات المكررة (manual_review_blocked) -> رفض مطلق من الفردي والدفعات بلا أي كتابة أو audit_log
      for (const dupId of ["mig_dup_sub", "mig_dup_addon"]) {
        let dupErr: unknown = null;
        try {
          await adminReconcileTenantRequestLocksWithDb(adminDb, adminActor, dupId);
        } catch (e) {
          dupErr = e;
        }
        if (!(dupErr instanceof MigrationOperationError) || dupErr.code !== "DUPLICATE_PENDING_REQUESTS" || dupErr.retryable) {
          throw new Error(`يجب رفض ${dupId} برمز DUPLICATE_PENDING_REQUESTS غير قابل للإعادة`);
        }
        if ((await countAuditLogsForTenant(dupId)) !== 0) {
          throw new Error(`يجب عدم إنشاء أي audit_log لحساب محجوب ${dupId}`);
        }
      }
      const blockedBatchCheck = buildBatchReconciliationDryRun([
        inv0.byTenantId["mig_dup_sub"],
        inv0.byTenantId["mig_b_0"],
      ]);
      if (blockedBatchCheck.valid || blockedBatchCheck.blockedPlans.length !== 1) {
        throw new Error("يجب منع manual_review_blocked من دخول الدفعة");
      }

      // [سيناريو 5] pending_payment: (أ) بطلب حي -> تسوية آمنة؛ (ب) عالق بلا طلب -> رفض A4 ثم معالجة A2 (fallback إلى expired) ثم A4
      const planPPWithReq = buildTenantReconciliationPlan(inv0.byTenantId["mig_pp_with_req"]);
      const resPPWithReq = await assertSucceeds(
        adminReconcileTenantRequestLocksWithDb(adminDb, adminActor, "mig_pp_with_req", {
          bindSubRequestId: planPPWithReq.targetSubRequestId,
          expectedDryRun: planPPWithReq,
        })
      );
      if (resPPWithReq.status !== "succeeded" || !resPPWithReq.verification?.verified) {
        throw new Error("فشلت تسوية mig_pp_with_req");
      }

      let staleA4Err: unknown = null;
      try {
        await adminReconcileTenantRequestLocksWithDb(adminDb, adminActor, "mig_pp_stale", {
          bindSubRequestId: "",
        });
      } catch (e) {
        staleA4Err = e;
      }
      if (!(staleA4Err instanceof MigrationOperationError) || staleA4Err.code !== "PENDING_PAYMENT_REQUIRES_RESOLUTION") {
        throw new Error("يجب رفض تسوية mig_pp_stale مباشرة قبل معالجة pending_payment");
      }
      const resResolvePP = await assertSucceeds(
        adminResolveStalePendingPaymentWithDb(adminDb, adminActor, "mig_pp_stale", {
          note: "معالجة pending_payment عالقة في الاختبار",
        })
      );
      if (
        resResolvePP.status !== "succeeded" ||
        !resResolvePP.auditLogId ||
        resResolvePP.verification?.subscriptionStatus !== "expired" ||
        resResolvePP.verification?.pendingSubRequestId !== ""
      ) {
        throw new Error("فشلت معالجة mig_pp_stale بتوقيت الخادم إلى expired");
      }
      const resReconcileAfterPP = await assertSucceeds(
        adminReconcileTenantRequestLocksWithDb(adminDb, adminActor, "mig_pp_stale")
      );
      if (resReconcileAfterPP.status !== "succeeded" || !resReconcileAfterPP.verification?.verified) {
        throw new Error("فشلت تسوية mig_pp_stale بعد معالجة pending_payment");
      }

      // [سيناريو 6] المؤشرات اليتيمة: مفقود + منتهٍ + غير متطابق
      const resClearMissing = await assertSucceeds(
        adminClearOrphanedRequestLockWithDb(adminDb, adminActor, "mig_orphan_missing", "subscription")
      );
      if (resClearMissing.status !== "succeeded" || !resClearMissing.auditLogId || !resClearMissing.verification?.verified) {
        throw new Error("فشل تحرير المؤشر اليتيم mig_orphan_missing");
      }
      const resClearMismatch = await assertSucceeds(
        adminClearOrphanedRequestLockWithDb(adminDb, adminActor, "mig_orphan_mismatch", "subscription")
      );
      if (resClearMismatch.status !== "succeeded" || !resClearMismatch.verification?.verified) {
        throw new Error("فشل تحرير المؤشر غير المتطابق mig_orphan_mismatch");
      }
      const planOrphanTerm = buildTenantReconciliationPlan(inv0.byTenantId["mig_orphan_terminal"]);
      const resOrphanTerm = await assertSucceeds(
        adminReconcileTenantRequestLocksWithDb(adminDb, adminActor, "mig_orphan_terminal", {
          bindAddonRequestId: planOrphanTerm.targetAddonRequestId,
          expectedDryRun: planOrphanTerm,
        })
      );
      if (resOrphanTerm.status !== "succeeded" || resOrphanTerm.verification?.pendingAddonRequestId !== "" || !resOrphanTerm.verification?.verified) {
        throw new Error("فشل تنظيف المؤشر المنتهي أثناء التسوية لـ mig_orphan_terminal");
      }

      // [سيناريو 7 و15] حماية المؤشر الحي ضد التحرير والاستبدال (في الخدمة وفي قواعد Firestore المباشرة)
      let liveClearErr: unknown = null;
      try {
        await adminClearOrphanedRequestLockWithDb(adminDb, adminActor, "mig_live_ptr", "subscription");
      } catch (e) {
        liveClearErr = e;
      }
      if (!(liveClearErr instanceof MigrationOperationError) || liveClearErr.code !== "LIVE_POINTER_PROTECTED" || liveClearErr.retryable) {
        throw new Error("يجب رفض تحرير المؤشر الحي برمز LIVE_POINTER_PROTECTED غير قابل للإعادة");
      }
      let liveOverwriteErr: unknown = null;
      try {
        await adminReconcileTenantRequestLocksWithDb(adminDb, adminActor, "mig_live_ptr", {
          bindSubRequestId: "",
        });
      } catch (e) {
        liveOverwriteErr = e;
      }
      if (!(liveOverwriteErr instanceof MigrationOperationError) || liveOverwriteErr.code !== "LIVE_POINTER_PROTECTED") {
        throw new Error("يجب منع مسح/استبدال المؤشر الحي أثناء التسوية");
      }
      await assertFails(
        updateDoc(doc(adminDb, "tenants", "mig_live_ptr"), {
          requestLocksReconciled: true,
          pendingSubRequestId: "",
          adminNote: "محاولة مسح مؤشر حي مباشرة عبر SDK",
          updatedAt: serverTimestamp(),
        })
      );
      // التسوية الآمنة التي تُبقي المؤشر الحي كما هو تنجح!
      const planLiveSafe = buildTenantReconciliationPlan(inv0.byTenantId["mig_live_ptr"]);
      const resLiveSafe = await assertSucceeds(
        adminReconcileTenantRequestLocksWithDb(adminDb, adminActor, "mig_live_ptr", {
          bindSubRequestId: planLiveSafe.targetSubRequestId,
          expectedDryRun: planLiveSafe,
        })
      );
      if (resLiveSafe.status !== "succeeded" || resLiveSafe.verification?.pendingSubRequestId !== "mig_req_live_only") {
        throw new Error("فشلت التسوية الآمنة مع الحفاظ على المؤشر الحي");
      }

      // [سيناريو 8 و13] فشل منتصف التنفيذ -> تراجع ذري كامل (صفر تعديل جزئي وصفر سجل audit_logs يتيم) ثم نجاح الإعادة النظيفة
      let midFailErr: unknown = null;
      process.env.SHUBBAKI_MIGRATION_TEST_HOOKS = "1";
      try {
        __setMigrationTestHooksForNodeTestsOnly({
          beforeCommit: (op, tid) => {
            if (op === "reconcile" && tid === "mig_mid_fail") {
              throw new Error("Simulated mid-transaction abort");
            }
          },
        });
        await adminReconcileTenantRequestLocksWithDb(adminDb, adminActor, "mig_mid_fail");
      } catch (e) {
        midFailErr = e;
      } finally {
        __setMigrationTestHooksForNodeTestsOnly(null);
        delete process.env.SHUBBAKI_MIGRATION_TEST_HOOKS;
      }
      if (!(midFailErr instanceof MigrationOperationError) || midFailErr.code !== "TRANSACTION_FAILED" || !midFailErr.retryable) {
        throw new Error("يجب رمي TRANSACTION_FAILED قابل للإعادة عند فشل منتصف المعاملة");
      }
      const midSnapAfterFail = await assertSucceeds(getDoc(doc(adminDb, "tenants", "mig_mid_fail")));
      const midLogsAfterFail = await countAuditLogsForTenant("mig_mid_fail");
      if (midSnapAfterFail.data()?.requestLocksReconciled === true || midLogsAfterFail !== 0) {
        throw new Error("فشل المعاملة يجب ألا يترك أي تعديل جزئي أو سجل audit_logs منفصل!");
      }
      const resMidRecovered = await assertSucceeds(
        adminReconcileTenantRequestLocksWithDb(adminDb, adminActor, "mig_mid_fail")
      );
      if (resMidRecovered.status !== "succeeded" || !resMidRecovered.verification?.verified || (await countAuditLogsForTenant("mig_mid_fail")) !== 1) {
        throw new Error("فشلت إعادة التسوية النظيفة بعد الفشل الذري");
      }

      // [سيناريو 9] دفعة 10 حسابات كاملة + رفض 11 حساباً
      const batch10Plans = Array.from({ length: 10 }, (_, i) =>
        buildTenantReconciliationPlan(inv0.byTenantId[`mig_b_${i}`])
      );
      let overCapErr: unknown = null;
      try {
        await runSafeMigrationBatch({
          plans: [...batch10Plans, buildTenantReconciliationPlan(inv0.byTenantId["mig_stop_0"])],
          executeOne: async () => {
            throw new Error("should not execute");
          },
        });
      } catch (e) {
        overCapErr = e;
      }
      if (!(overCapErr instanceof MigrationOperationError) || overCapErr.code !== "BATCH_LIMIT_EXCEEDED" || MAX_MIGRATION_BATCH_SIZE !== 10) {
        throw new Error("يجب رفض أي دفعة تتجاوز 10 حسابات");
      }
      const batch10Res = await assertSucceeds(
        runSafeMigrationBatch({
          plans: batch10Plans,
          executeOne: (plan) =>
            adminReconcileTenantRequestLocksWithDb(adminDb, adminActor, plan.tenantId, {
              bindSubRequestId: plan.targetSubRequestId,
              bindAddonRequestId: plan.targetAddonRequestId,
              expectedDryRun: plan,
            }),
        })
      );
      if (batch10Res.succeededCount !== 10 || batch10Res.failedCount !== 0 || batch10Res.skippedCount !== 0) {
        throw new Error(`فشلت دفعة الـ10 حسابات: ${JSON.stringify(batch10Res)}`);
      }
      for (let i = 0; i < 10; i++) {
        const v = await verifyTenantReconciliationWithDb(adminDb, adminActor, `mig_b_${i}`, {
          auditLogId: batch10Res.results[i].auditLogId,
          requireReconciled: true,
        });
        if (!v.verified || !v.auditLogExists) {
          throw new Error(`فشل التحقق البعدي لـ mig_b_${i}`);
        }
      }

      // [سيناريو 10] إيقاف الدفعة في المنتصف: يكمل المعاملة الجارية ويوقف المتبقي دون بدء جديد
      let stopFlag = false;
      const stopPlans = Array.from({ length: 6 }, (_, i) =>
        buildTenantReconciliationPlan(inv0.byTenantId[`mig_stop_${i}`])
      );
      const stopRes = await assertSucceeds(
        runSafeMigrationBatch({
          plans: stopPlans,
          shouldStop: () => stopFlag,
          executeOne: async (plan) => {
            const out = await adminReconcileTenantRequestLocksWithDb(adminDb, adminActor, plan.tenantId, {
              expectedDryRun: plan,
            });
            if (plan.tenantId === "mig_stop_1") {
              stopFlag = true;
            }
            return out;
          },
        })
      );
      if (!stopRes.stoppedByAdmin || stopRes.succeededCount !== 2 || stopRes.stoppedCount !== 4) {
        throw new Error(`نتيجة إيقاف الدفعة غير متوقعة: ${JSON.stringify(stopRes)}`);
      }
      for (let i = 2; i < 6; i++) {
        const untouched = await getDoc(doc(adminDb, "tenants", `mig_stop_${i}`));
        if (untouched.data()?.requestLocksReconciled === true || (await countAuditLogsForTenant(`mig_stop_${i}`)) !== 0) {
          throw new Error(`الحساب المتوقف mig_stop_${i} يجب ألا يبدأ أو يُعدَّل`);
        }
      }

      // [سيناريو 11] إعادة محاولة الفاشل فقط: لا يُعيد succeeded ولا skipped ولا يكرر الأخطاء المحمية (LIVE_POINTER_PROTECTED)
      let injectTransientOnce = true;
      const rfInitialPlans = [
        buildTenantReconciliationPlan(inv0.byTenantId["mig_rf_ok"]),
        // نمرّر plan لـ mig_rf_skip عبر التلاعب الصريح بـ canExecute لاختبار تخطي Idempotency داخل الخدمة
        {
          ...buildTenantReconciliationPlan(inv0.byTenantId["mig_rf_skip"]),
          actionType: "reconcile" as const,
          expectedRuleBranch: "A4" as const,
          canExecute: true,
          isNoOp: false,
        },
        buildTenantReconciliationPlan(inv0.byTenantId["mig_rf_transient"]),
        {
          ...buildTenantReconciliationPlan(inv0.byTenantId["mig_rf_live_err"]),
          targetSubRequestId: "", // محاولة غير صالحة ستفشل بـ LIVE_POINTER_PROTECTED غير القابل للإعادة
        },
      ];

      let rfBatch1;
      process.env.SHUBBAKI_MIGRATION_TEST_HOOKS = "1";
      try {
        __setMigrationTestHooksForNodeTestsOnly({
          beforeCommit: (op, tid) => {
            if (op === "reconcile" && tid === "mig_rf_transient" && injectTransientOnce) {
              injectTransientOnce = false;
              throw new Error("Transient failure during batch 1");
            }
          },
        });
        rfBatch1 = await assertSucceeds(
          runSafeMigrationBatch({
            plans: rfInitialPlans,
            executeOne: (plan) =>
              adminReconcileTenantRequestLocksWithDb(adminDb, adminActor, plan.tenantId, {
                bindSubRequestId: plan.targetSubRequestId,
              }),
          })
        );
      } finally {
        __setMigrationTestHooksForNodeTestsOnly(null);
        delete process.env.SHUBBAKI_MIGRATION_TEST_HOOKS;
      }
      if (rfBatch1.succeededCount !== 1 || rfBatch1.skippedCount !== 1 || rfBatch1.failedCount !== 2) {
        throw new Error(`نتيجة الدفعة الأولى لاختبار إعادة الفاشل غير متوقعة: ${JSON.stringify(rfBatch1)}`);
      }

      const freshRfInv = await loadFreshInventoryForUids([
        "mig_rf_ok",
        "mig_rf_skip",
        "mig_rf_transient",
        "mig_rf_live_err",
      ]);
      const retryPick = selectRetryableFailedPlans(rfBatch1.results, freshRfInv);
      if (
        retryPick.retryPlans.length !== 1 ||
        retryPick.retryPlans[0].tenantId !== "mig_rf_transient" ||
        retryPick.blockedFromRetry.length !== 1 ||
        retryPick.blockedFromRetry[0].tenantId !== "mig_rf_live_err" ||
        retryPick.preservedResults.length !== 2
      ) {
        throw new Error(`selectRetryableFailedPlans أرجعت اختياراً غير مطابق: ${JSON.stringify(retryPick)}`);
      }

      const rfBatch2 = await assertSucceeds(
        runSafeMigrationBatch({
          plans: retryPick.retryPlans,
          executeOne: (plan) =>
            adminReconcileTenantRequestLocksWithDb(adminDb, adminActor, plan.tenantId, {
              expectedDryRun: plan,
            }),
        })
      );
      if (rfBatch2.succeededCount !== 1 || rfBatch2.results[0].tenantId !== "mig_rf_transient" || !rfBatch2.results[0].verification?.verified) {
        throw new Error("فشلت إعادة محاولة الحساب الفاشل mig_rf_transient");
      }
      // التأكد أن mig_rf_ok لم يُعَد تنفيذه (سجل تدقيق واحد فقط) وأن mig_rf_skip له 0 سجلات تدقيق
      if ((await countAuditLogsForTenant("mig_rf_ok")) !== 1 || (await countAuditLogsForTenant("mig_rf_skip")) !== 0) {
        throw new Error("تمت إعادة تنفيذ حساب succeeded أو skipped بشكل غير مسموح به!");
      }
    });

    // 24. اختبارات إغلاق نتائج المراجعة الأمنية المستقلة (15 سيناريو سلوكي إلزامي ضد محاكي Firestore الحقيقي)
    await runCase("إغلاق نتائج المراجعة الأمنية المستقلة (15 سيناريو سلوكي: صلاحيات الخدمة، manual_review_blocked، VERIFICATION_MISMATCH، السباق، التالف، STALE_DRY_RUN، active/trialing)", async () => {
      const nowMs = Date.now();
      const adminActor = { uid: OWNER_UID, email: OWNER_EMAIL, emailVerified: true };
      const unverifiedAdminActor = { uid: OWNER_UID, email: OWNER_EMAIL, emailVerified: false };
      const regularUserActor = { uid: "sec_regular_u", email: "sec_regular@w.jo", emailVerified: true };

      const adminDb = asDb(
        testEnv.authenticatedContext(OWNER_UID, { email: OWNER_EMAIL, email_verified: true })
      );
      const unverifiedAdminDb = asDb(
        testEnv.authenticatedContext(OWNER_UID, { email: OWNER_EMAIL, email_verified: false })
      );
      const regularUserDb = asDb(
        testEnv.authenticatedContext("sec_regular_u", { email: "sec_regular@w.jo", email_verified: true })
      );

      const mkReq = (id: string, uid: string, email: string, overrides: Record<string, unknown> = {}) => ({
        tenantId: uid,
        ownerUid: uid,
        email,
        workshopName: `ورشة ${uid}`,
        phone: "0790000001",
        planId: "pro",
        billingCycle: "monthly",
        cliqNote: `حوالة ${id}`,
        status: "pending",
        reviewedBy: "",
        createdAt: Timestamp.fromMillis(nowMs - 2 * DAY_MS),
        updatedAt: Timestamp.fromMillis(nowMs - 2 * DAY_MS),
        ...overrides,
      });

      const countLogs = async (tid: string): Promise<number> => {
        const snap = await getDocs(
          query(collection(adminDb, "audit_logs"), where("targetTenantId", "==", tid))
        );
        return snap.size;
      };

      const expectMigrationError = async (
        fn: () => Promise<unknown>,
        expectedCode: string,
        label: string
      ): Promise<MigrationOperationError> => {
        try {
          await fn();
        } catch (err) {
          if (err instanceof MigrationOperationError && err.code === expectedCode) {
            return err;
          }
          throw new Error(
            `${label}: متوقع MigrationOperationError(${expectedCode}) لكن حصلنا على: ${
              err instanceof Error ? `${err.name}: ${err.message}` : String(err)
            }`
          );
        }
        throw new Error(`${label}: نجحت العملية بينما كان يجب رفضها برمز ${expectedCode}`);
      };

      const withIsolatedHooks = async <T>(
        hooks: Parameters<typeof __setMigrationTestHooksForNodeTestsOnly>[0],
        fn: () => Promise<T>
      ): Promise<T> => {
        process.env.SHUBBAKI_MIGRATION_TEST_HOOKS = "1";
        try {
          __setMigrationTestHooksForNodeTestsOnly(hooks);
          return await fn();
        } finally {
          __setMigrationTestHooksForNodeTestsOnly(null);
          delete process.env.SHUBBAKI_MIGRATION_TEST_HOOKS;
        }
      };

      await testEnv.withSecurityRulesDisabled(async (ctx) => {
        const db = asDb(ctx);
        // 1+2) حساب نظيف ومسوّى للمستخدم العادي (لاختبار رفض حتى skipped لمستخدم غير مخوّل ومدير غير موثّق)
        await setDoc(
          doc(db, "tenants", "sec_regular_u"),
          makeSeedTenant("sec_regular_u", "sec_regular@w.jo", {
            subscriptionStatus: "active",
            planId: "pro",
            activatedAt: Timestamp.fromMillis(nowMs - 2 * DAY_MS),
            subscriptionDays: 30,
            activeUntil: null,
            requestLocksReconciled: true,
          })
        );
        // 3) manual_review_blocked: طلبان مكرران + مؤشر يتيم
        await setDoc(
          doc(db, "tenants", "sec_dup_with_orphan"),
          makeSeedTenant("sec_dup_with_orphan", "sec_do@w.jo", {
            subscriptionStatus: "trialing",
            planId: "trial",
            pendingSubRequestId: "ghost_dup_sub_ptr",
            requestLocksReconciled: false,
          })
        );
        await setDoc(
          doc(db, "activation_requests", "sec_do_r1"),
          mkReq("sec_do_r1", "sec_dup_with_orphan", "sec_do@w.jo")
        );
        await setDoc(
          doc(db, "activation_requests", "sec_do_r2"),
          mkReq("sec_do_r2", "sec_dup_with_orphan", "sec_do@w.jo")
        );
        // 4) حساب مسوّى لديه مؤشر يتيم + طلب pending حي غير مربوط
        await setDoc(
          doc(db, "tenants", "sec_rec_orphan_live"),
          makeSeedTenant("sec_rec_orphan_live", "sec_rol@w.jo", {
            subscriptionStatus: "trialing",
            planId: "trial",
            pendingSubRequestId: "ghost_rec_ptr_live",
            requestLocksReconciled: true,
          })
        );
        await setDoc(
          doc(db, "activation_requests", "sec_rol_live_req"),
          mkReq("sec_rol_live_req", "sec_rec_orphan_live", "sec_rol@w.jo")
        );
        // 5+6) 3 حسابات لاختبار فشل التحقق البعدي بعد نجاح المعاملة (VERIFICATION_MISMATCH غير قابل للإعادة)
        await setDoc(
          doc(db, "tenants", "sec_vm_reconcile"),
          makeSeedTenant("sec_vm_reconcile", "sec_vmr@w.jo", {
            subscriptionStatus: "trialing",
            planId: "trial",
            requestLocksReconciled: false,
          })
        );
        await setDoc(
          doc(db, "tenants", "sec_vm_orphan"),
          makeSeedTenant("sec_vm_orphan", "sec_vmo@w.jo", {
            subscriptionStatus: "active",
            planId: "pro",
            activatedAt: Timestamp.fromMillis(nowMs - 2 * DAY_MS),
            subscriptionDays: 30,
            activeUntil: null,
            pendingSubRequestId: "ghost_vm_orphan",
            requestLocksReconciled: true,
          })
        );
        await setDoc(
          doc(db, "tenants", "sec_vm_pp"),
          makeSeedTenant("sec_vm_pp", "sec_vmpp@w.jo", {
            subscriptionStatus: "pending_payment",
            planId: "trial",
            trialDays: 7,
            createdAt: Timestamp.fromMillis(nowMs - 20 * DAY_MS),
            pendingSubRequestId: "ghost_vm_pp",
            requestLocksReconciled: false,
          })
        );
        // 7) حساب لاختبار إعادة محاولة clear_orphan_sub دون تحويلها إلى reconcile (A4)
        await setDoc(
          doc(db, "tenants", "sec_retry_orphan"),
          makeSeedTenant("sec_retry_orphan", "sec_ro@w.jo", {
            subscriptionStatus: "active",
            planId: "pro",
            activatedAt: Timestamp.fromMillis(nowMs - 2 * DAY_MS),
            subscriptionDays: 30,
            activeUntil: null,
            pendingSubRequestId: "ghost_retry_sub_ptr",
            requestLocksReconciled: true,
          })
        );
        // 9) مستند قديم تالف: tenantId == uid مع ownerUid مختلف
        await setDoc(
          doc(db, "tenants", "sec_corrupt_owner"),
          makeSeedTenant("sec_corrupt_owner", "sec_co@w.jo", {
            subscriptionStatus: "pending_payment",
            planId: "trial",
            pendingSubRequestId: "ghost_corrupt_ptr",
            requestLocksReconciled: false,
          })
        );
        await setDoc(
          doc(db, "activation_requests", "sec_corrupt_req"),
          mkReq("sec_corrupt_req", "sec_corrupt_owner", "sec_co@w.jo", {
            tenantId: "sec_corrupt_owner",
            ownerUid: "another_legacy_uid",
          })
        );
        // 10) فشل منتصف المعاملة في clear_orphan وresolve_stale_pending_payment
        await setDoc(
          doc(db, "tenants", "sec_mid_orphan"),
          makeSeedTenant("sec_mid_orphan", "sec_mo@w.jo", {
            subscriptionStatus: "active",
            planId: "pro",
            activatedAt: Timestamp.fromMillis(nowMs - 2 * DAY_MS),
            subscriptionDays: 30,
            activeUntil: null,
            pendingSubRequestId: "ghost_mid_orphan",
            requestLocksReconciled: true,
          })
        );
        await setDoc(
          doc(db, "tenants", "sec_mid_pp"),
          makeSeedTenant("sec_mid_pp", "sec_mpp@w.jo", {
            subscriptionStatus: "pending_payment",
            planId: "trial",
            trialDays: 7,
            createdAt: Timestamp.fromMillis(nowMs - 20 * DAY_MS),
            pendingSubRequestId: "ghost_mid_pp",
            requestLocksReconciled: false,
          })
        );
        // 11) تشغيل عمليتي تسوية متزامنتين للحساب نفسه
        await setDoc(
          doc(db, "tenants", "sec_race_reconcile"),
          makeSeedTenant("sec_race_reconcile", "sec_rr@w.jo", {
            subscriptionStatus: "trialing",
            planId: "trial",
            requestLocksReconciled: false,
          })
        );
        // 12) تغيّر المؤشر أو الطلبات بعد Dry Run -> STALE_DRY_RUN_PLAN
        await setDoc(
          doc(db, "tenants", "sec_stale_ptr"),
          makeSeedTenant("sec_stale_ptr", "sec_sp@w.jo", {
            subscriptionStatus: "trialing",
            planId: "trial",
            requestLocksReconciled: false,
          })
        );
        await setDoc(
          doc(db, "tenants", "sec_stale_reqs"),
          makeSeedTenant("sec_stale_reqs", "sec_sr@w.jo", {
            subscriptionStatus: "trialing",
            planId: "trial",
            requestLocksReconciled: false,
          })
        );
        // 13) حماية طلب pending حي عند معالجة pending_payment (مربوط وغير مربوط)
        await setDoc(
          doc(db, "tenants", "sec_pp_live_unlinked"),
          makeSeedTenant("sec_pp_live_unlinked", "sec_pplu@w.jo", {
            subscriptionStatus: "pending_payment",
            planId: "trial",
            requestLocksReconciled: false,
          })
        );
        await setDoc(
          doc(db, "activation_requests", "sec_pplu_req"),
          mkReq("sec_pplu_req", "sec_pp_live_unlinked", "sec_pplu@w.jo")
        );
        await setDoc(
          doc(db, "tenants", "sec_pp_live_linked"),
          makeSeedTenant("sec_pp_live_linked", "sec_ppll@w.jo", {
            subscriptionStatus: "pending_payment",
            planId: "trial",
            pendingSubRequestId: "sec_ppll_req",
            requestLocksReconciled: false,
          })
        );
        await setDoc(
          doc(db, "activation_requests", "sec_ppll_req"),
          mkReq("sec_ppll_req", "sec_pp_live_linked", "sec_ppll@w.jo")
        );
        // 14) حسابات active وtrialing سارية لا تتحول إلى expired
        await setDoc(
          doc(db, "tenants", "sec_pp_recover_active"),
          makeSeedTenant("sec_pp_recover_active", "sec_ppra@w.jo", {
            subscriptionStatus: "pending_payment",
            planId: "pro",
            activatedAt: Timestamp.fromMillis(nowMs - 2 * DAY_MS),
            subscriptionDays: 30,
            activeUntil: null,
            pendingSubRequestId: "ghost_pp_active",
            requestLocksReconciled: false,
          })
        );
        await setDoc(
          doc(db, "tenants", "sec_pp_recover_trial"),
          makeSeedTenant("sec_pp_recover_trial", "sec_pprt@w.jo", {
            subscriptionStatus: "pending_payment",
            planId: "trial",
            trialDays: 7,
            createdAt: Timestamp.fromMillis(nowMs - 2 * DAY_MS),
            pendingSubRequestId: "ghost_pp_trial",
            requestLocksReconciled: false,
          })
        );
        await setDoc(
          doc(db, "tenants", "sec_already_active"),
          makeSeedTenant("sec_already_active", "sec_aa@w.jo", {
            subscriptionStatus: "active",
            planId: "pro",
            activatedAt: Timestamp.fromMillis(nowMs - 2 * DAY_MS),
            subscriptionDays: 30,
            activeUntil: null,
            requestLocksReconciled: true,
          })
        );
        await setDoc(
          doc(db, "tenants", "sec_already_trialing"),
          makeSeedTenant("sec_already_trialing", "sec_at@w.jo", {
            subscriptionStatus: "trialing",
            planId: "trial",
            trialDays: 7,
            createdAt: Timestamp.fromMillis(nowMs - 2 * DAY_MS),
            requestLocksReconciled: true,
          })
        );
        // 15) عدم تمرير bindSubRequestId / bindAddonRequestId لا يسمح بتسوية غير صحيحة
        await setDoc(
          doc(db, "tenants", "sec_nobind_sub"),
          makeSeedTenant("sec_nobind_sub", "sec_nbs@w.jo", {
            subscriptionStatus: "trialing",
            planId: "trial",
            requestLocksReconciled: false,
          })
        );
        await setDoc(
          doc(db, "activation_requests", "sec_nbs_req"),
          mkReq("sec_nbs_req", "sec_nobind_sub", "sec_nbs@w.jo")
        );
        await setDoc(
          doc(db, "tenants", "sec_nobind_addon"),
          makeSeedTenant("sec_nobind_addon", "sec_nba@w.jo", {
            subscriptionStatus: "active",
            planId: "business",
            activatedAt: Timestamp.fromMillis(nowMs - 2 * DAY_MS),
            subscriptionDays: 30,
            activeUntil: null,
            requestLocksReconciled: false,
          })
        );
        await setDoc(
          doc(db, "activation_requests", "sec_nba_req"),
          mkReq("sec_nba_req", "sec_nobind_addon", "sec_nba@w.jo", {
            planId: "business",
            requestType: "extra_types_addon",
            extraTypesCount: 5,
            addonPriceJod: 10,
          })
        );
        await setDoc(
          doc(db, "tenants", "sec_nobind_orphan"),
          makeSeedTenant("sec_nobind_orphan", "sec_nbo@w.jo", {
            subscriptionStatus: "trialing",
            planId: "trial",
            pendingSubRequestId: "ghost_nobind_ptr",
            requestLocksReconciled: false,
          })
        );
      });

      // [اختبار 1] مستخدم عادي يستدعي كل دالة إدارية مباشرة (بما في ذلك على حسابه المسوّى حيث كان سيحدث skipped!) -> رفض PERMISSION_DENIED
      await expectMigrationError(
        () => verifyTenantReconciliationWithDb(regularUserDb, regularUserActor, "sec_regular_u"),
        "PERMISSION_DENIED",
        "1a-regular-verify"
      );
      await expectMigrationError(
        () => adminClearOrphanedRequestLockWithDb(regularUserDb, regularUserActor, "sec_regular_u", "subscription"),
        "PERMISSION_DENIED",
        "1b-regular-clear-orphan"
      );
      await expectMigrationError(
        () => adminResolveStalePendingPaymentWithDb(regularUserDb, regularUserActor, "sec_regular_u"),
        "PERMISSION_DENIED",
        "1c-regular-resolve-pp"
      );
      await expectMigrationError(
        () => adminReconcileTenantRequestLocksWithDb(regularUserDb, regularUserActor, "sec_regular_u"),
        "PERMISSION_DENIED",
        "1d-regular-reconcile"
      );
      if ((await countLogs("sec_regular_u")) !== 0) {
        throw new Error("المستخدم العادي يجب ألا يكتب أي سجل تدقيق");
      }

      // [اختبار 2] مدير ببريد غير موثّق يحاول التنفيذ في طبقة الخدمة ومباشرة عبر SDK
      await expectMigrationError(
        () => verifyTenantReconciliationWithDb(unverifiedAdminDb, unverifiedAdminActor, "sec_regular_u"),
        "PERMISSION_DENIED",
        "2a-unverified-verify"
      );
      await expectMigrationError(
        () => adminClearOrphanedRequestLockWithDb(unverifiedAdminDb, unverifiedAdminActor, "sec_regular_u", "subscription"),
        "PERMISSION_DENIED",
        "2b-unverified-clear-orphan"
      );
      await expectMigrationError(
        () => adminResolveStalePendingPaymentWithDb(unverifiedAdminDb, unverifiedAdminActor, "sec_regular_u"),
        "PERMISSION_DENIED",
        "2c-unverified-resolve-pp"
      );
      await expectMigrationError(
        () => adminReconcileTenantRequestLocksWithDb(unverifiedAdminDb, unverifiedAdminActor, "sec_regular_u"),
        "PERMISSION_DENIED",
        "2d-unverified-reconcile"
      );
      await assertFails(
        updateDoc(doc(unverifiedAdminDb, "tenants", "sec_race_reconcile"), {
          requestLocksReconciled: true,
          adminNote: "محاولة مدير غير موثّق",
          updatedAt: serverTimestamp(),
        })
      );

      // [اختبار 3] manual_review_blocked مع طلبات مكررة ومؤشر يتيم -> رفض MANUAL_REVIEW_BLOCKED بلا تعديل وبلا audit_logs
      await expectMigrationError(
        () => adminClearOrphanedRequestLockWithDb(adminDb, adminActor, "sec_dup_with_orphan", "subscription"),
        "MANUAL_REVIEW_BLOCKED",
        "3-dup-with-orphan-clear"
      );
      const dupOrphSnap = await getDoc(doc(adminDb, "tenants", "sec_dup_with_orphan"));
      if (dupOrphSnap.data()?.pendingSubRequestId !== "ghost_dup_sub_ptr" || (await countLogs("sec_dup_with_orphan")) !== 0) {
        throw new Error("يجب بقاء المؤشر دون تعديل وصفر audit_logs لـ sec_dup_with_orphan");
      }

      // [اختبار 4] حساب مسوّى لديه مؤشر يتيم + طلب pending حي غير مربوط -> رفض تفريغ المؤشر + بقاء القفل مانعاً لإنشاء طلب مكرر
      await expectMigrationError(
        () => adminClearOrphanedRequestLockWithDb(adminDb, adminActor, "sec_rec_orphan_live", "subscription"),
        "LIVE_POINTER_PROTECTED",
        "4-reconciled-orphan-with-unlinked-live"
      );
      const rolSnap = await getDoc(doc(adminDb, "tenants", "sec_rec_orphan_live"));
      if (rolSnap.data()?.pendingSubRequestId !== "ghost_rec_ptr_live" || (await countLogs("sec_rec_orphan_live")) !== 0) {
        throw new Error("يجب بقاء المؤشر محمياً وعدم فتح القفل في sec_rec_orphan_live");
      }
      const rolUserDb = asDb(
        testEnv.authenticatedContext("sec_rec_orphan_live", { email: "sec_rol@w.jo", email_verified: true })
      );
      await assertFails(
        runTransaction(rolUserDb, async (tx) => {
          tx.set(doc(rolUserDb, "activation_requests", "sec_rol_dup_attempt"), {
            ...mkReq("sec_rol_dup_attempt", "sec_rec_orphan_live", "sec_rol@w.jo"),
            createdAt: serverTimestamp(),
            updatedAt: serverTimestamp(),
          });
          tx.update(doc(rolUserDb, "tenants", "sec_rec_orphan_live"), {
            pendingSubRequestId: "sec_rol_dup_attempt",
            updatedAt: serverTimestamp(),
          });
        })
      );

      // [اختبار 5 و6] فشل التحقق البعدي بعد نجاح المعاملة في الدوال الثلاث -> VERIFICATION_MISMATCH غير قابل للإعادة + استبعاد من selectRetryableFailedPlans
      const vmRecErr = await withIsolatedHooks(
        {
          afterCommitBeforeVerify: async (op, tid, auditId) => {
            if (op === "reconcile" && tid === "sec_vm_reconcile" && auditId) {
              await testEnv.withSecurityRulesDisabled(async (ctx) => {
                await deleteDoc(doc(asDb(ctx), "audit_logs", auditId));
              });
            }
          },
        },
        () =>
          expectMigrationError(
            () => adminReconcileTenantRequestLocksWithDb(adminDb, adminActor, "sec_vm_reconcile"),
            "VERIFICATION_MISMATCH",
            "5a-vm-reconcile"
          )
      );
      if (vmRecErr.retryable || !vmRecErr.auditLogId || vmRecErr.verification?.verified !== false) {
        throw new Error("VERIFICATION_MISMATCH في reconcile يجب أن يكون غير قابل للإعادة مع auditLogId وverification.verified=false");
      }

      const vmOrphErr = await withIsolatedHooks(
        {
          afterCommitBeforeVerify: async (op, tid, auditId) => {
            if (op === "clear_orphan" && tid === "sec_vm_orphan" && auditId) {
              await testEnv.withSecurityRulesDisabled(async (ctx) => {
                await deleteDoc(doc(asDb(ctx), "audit_logs", auditId));
              });
            }
          },
        },
        () =>
          expectMigrationError(
            () => adminClearOrphanedRequestLockWithDb(adminDb, adminActor, "sec_vm_orphan", "subscription"),
            "VERIFICATION_MISMATCH",
            "5b-vm-clear-orphan"
          )
      );
      if (vmOrphErr.retryable || !vmOrphErr.auditLogId || vmOrphErr.verification?.verified !== false) {
        throw new Error("VERIFICATION_MISMATCH في clear_orphan يجب ألا يُرجع succeeded ويجب أن يكون غير قابل للإعادة");
      }

      const vmPpErr = await withIsolatedHooks(
        {
          afterCommitBeforeVerify: async (op, tid, auditId) => {
            if (op === "resolve_stale_pending_payment" && tid === "sec_vm_pp" && auditId) {
              await testEnv.withSecurityRulesDisabled(async (ctx) => {
                await deleteDoc(doc(asDb(ctx), "audit_logs", auditId));
              });
            }
          },
        },
        () =>
          expectMigrationError(
            () => adminResolveStalePendingPaymentWithDb(adminDb, adminActor, "sec_vm_pp"),
            "VERIFICATION_MISMATCH",
            "5c-vm-resolve-pp"
          )
      );
      if (vmPpErr.retryable || !vmPpErr.auditLogId || vmPpErr.verification?.verified !== false) {
        throw new Error("VERIFICATION_MISMATCH في resolve_stale_pending_payment يجب ألا يُرجع succeeded ويجب أن يكون غير قابل للإعادة");
      }

      // التحقق من أن selectRetryableFailedPlans تستبعد VERIFICATION_MISMATCH ولا تعيد التنفيذ أو تنشئ audit log إضافياً
      const vmTenantSnap = await getDoc(doc(adminDb, "tenants", "sec_vm_reconcile"));
      const vmInv = buildMigrationInventory([vmTenantSnap.data() as TenantAccount], []);
      const vmRetryPick = selectRetryableFailedPlans(
        [
          {
            tenantId: "sec_vm_reconcile",
            workshopName: "ورشة",
            email: "sec_vmr@w.jo",
            status: "failed",
            actionType: "reconcile",
            auditLogId: vmRecErr.auditLogId,
            beforeState: vmRecErr.beforeState,
            afterState: vmRecErr.afterState,
            message: vmRecErr.message,
            errorCode: "VERIFICATION_MISMATCH",
            retryable: vmRecErr.retryable,
            verification: vmRecErr.verification,
            executedAtIso: new Date().toISOString(),
          },
        ],
        vmInv
      );
      if (vmRetryPick.retryPlans.length !== 0 || vmRetryPick.blockedFromRetry.length !== 1) {
        throw new Error("selectRetryableFailedPlans يجب أن تستبعد VERIFICATION_MISMATCH كلياً");
      }

      // [اختبار 7] إعادة محاولة clear_orphan_sub دون تحويلها إلى reconcile (A4)
      const retryOrphTenant = (await getDoc(doc(adminDb, "tenants", "sec_retry_orphan"))).data() as TenantAccount;
      const retryOrphInv0 = buildMigrationInventory([retryOrphTenant], []);
      const retryOrphPlan0 = buildOrphanClearDryRunPlan(retryOrphInv0.byTenantId["sec_retry_orphan"], "subscription");
      const retryOrphBatch1 = await withIsolatedHooks(
        {
          beforeCommit: (op, tid) => {
            if (op === "clear_orphan" && tid === "sec_retry_orphan") {
              throw new Error("Transient clear_orphan failure");
            }
          },
        },
        () =>
          runSafeMigrationBatch({
            plans: [retryOrphPlan0],
            executeOne: (p) => adminClearOrphanedRequestLockWithDb(adminDb, adminActor, p.tenantId, "subscription"),
          })
      );
      if (retryOrphBatch1.failedCount !== 1 || retryOrphBatch1.results[0].actionType !== "clear_orphan_sub" || !retryOrphBatch1.results[0].retryable) {
        throw new Error("فشل clear_orphan_sub المؤقت يجب أن يُسجَّل كـ failed قابل للإعادة");
      }
      const retryOrphFresh = buildMigrationInventory(
        [(await getDoc(doc(adminDb, "tenants", "sec_retry_orphan"))).data() as TenantAccount],
        []
      );
      const retryOrphPick = selectRetryableFailedPlans(retryOrphBatch1.results, retryOrphFresh);
      if (
        retryOrphPick.retryPlans.length !== 1 ||
        retryOrphPick.retryPlans[0].actionType !== "clear_orphan_sub" ||
        retryOrphPick.retryPlans[0].expectedRuleBranch !== "A2"
      ) {
        throw new Error("selectRetryableFailedPlans يجب أن تحافظ على clear_orphan_sub (A2) دون تحويلها إلى reconcile (A4)");
      }
      const retryOrphRes2 = await assertSucceeds(
        adminClearOrphanedRequestLockWithDb(adminDb, adminActor, retryOrphPick.retryPlans[0].tenantId, "subscription")
      );
      if (retryOrphRes2.status !== "succeeded" || !retryOrphRes2.verification?.verified) {
        throw new Error("فشلت إعادة تنفيذ clear_orphan_sub بعد الإصلاح");
      }

      // [اختبار 8] رفض أكثر من 10 خطط في selectRetryableFailedPlans
      const cap11Tenants = Array.from({ length: 11 }, (_, i) =>
        makeSeedTenant(`sec_cap_${i}`, `sec_cap_${i}@w.jo`, { requestLocksReconciled: false }) as unknown as TenantAccount
      );
      const cap11Inv = buildMigrationInventory(cap11Tenants, []);
      await expectMigrationError(
        async () =>
          selectRetryableFailedPlans(
            cap11Tenants.map((t) => ({
              tenantId: t.ownerUid,
              workshopName: t.workshopName,
              email: t.email,
              status: "failed",
              actionType: "reconcile",
              auditLogId: null,
              beforeState: "",
              afterState: "",
              message: "فشل مؤقت",
              errorCode: "TRANSACTION_FAILED",
              retryable: true,
              verification: null,
              executedAtIso: new Date().toISOString(),
            })),
            cap11Inv
          ),
        "BATCH_LIMIT_EXCEEDED",
        "8-select-retry-over-10"
      );

      // [اختبار 9] اختلاف ownerUid وtenantId في مستند قديم -> يُكتشف بالاستعلام الموحّد ويُحجب في الدوال الثلاث والتحقق البعدي
      const corruptFetched = await fetchTenantActivationRequestsWithDb(adminDb, adminActor, "sec_corrupt_owner");
      if (!corruptFetched.some((r) => r.id === "sec_corrupt_req")) {
        throw new Error("الاستعلام الموحّد يجب أن يعثر على المستند القديم التالف الذي يطابق tenantId ويختلف فيه ownerUid");
      }
      await expectMigrationError(
        () => adminReconcileTenantRequestLocksWithDb(adminDb, adminActor, "sec_corrupt_owner"),
        "MANUAL_REVIEW_BLOCKED",
        "9a-corrupt-reconcile"
      );
      await expectMigrationError(
        () => adminClearOrphanedRequestLockWithDb(adminDb, adminActor, "sec_corrupt_owner", "subscription"),
        "MANUAL_REVIEW_BLOCKED",
        "9b-corrupt-clear-orphan"
      );
      await expectMigrationError(
        () => adminResolveStalePendingPaymentWithDb(adminDb, adminActor, "sec_corrupt_owner"),
        "MANUAL_REVIEW_BLOCKED",
        "9c-corrupt-resolve-pp"
      );
      const corruptVerify = await verifyTenantReconciliationWithDb(adminDb, adminActor, "sec_corrupt_owner", {
        requireReconciled: false,
      });
      if (corruptVerify.verified) {
        throw new Error("التحقق البعدي يجب أن يكشف المستند التالف ويرفض verified=true");
      }

      // [اختبار 10] فشل منتصف المعاملة في clear_orphan وresolve_stale_pending_payment + منع تفعيل hooks خارج بيئة الاختبار
      let hookOutsideErr: unknown = null;
      delete process.env.SHUBBAKI_MIGRATION_TEST_HOOKS;
      try {
        __setMigrationTestHooksForNodeTestsOnly({ beforeCommit: () => {} });
      } catch (e) {
        hookOutsideErr = e;
      }
      if (!hookOutsideErr) {
        throw new Error("يجب رفض تفعيل test hooks خارج بيئة الاختبار المعزولة");
      }

      const midOrphErr = await withIsolatedHooks(
        {
          beforeCommit: (op, tid) => {
            if (op === "clear_orphan" && tid === "sec_mid_orphan") {
              throw new Error("Internal simulated firestore crash details");
            }
          },
        },
        () =>
          expectMigrationError(
            () => adminClearOrphanedRequestLockWithDb(adminDb, adminActor, "sec_mid_orphan", "subscription"),
            "TRANSACTION_FAILED",
            "10a-mid-clear-orphan"
          )
      );
      if (
        !midOrphErr.retryable ||
        midOrphErr.message.includes("Internal simulated") ||
        midOrphErr.message.includes("authInfo")
      ) {
        throw new Error("خطأ clear_orphan يجب أن يكون موحّداً دون كشف تفاصيل Firestore الداخلية");
      }
      const midOrphSnap = await getDoc(doc(adminDb, "tenants", "sec_mid_orphan"));
      if (midOrphSnap.data()?.pendingSubRequestId !== "ghost_mid_orphan" || (await countLogs("sec_mid_orphan")) !== 0) {
        throw new Error("فشل منتصف المعاملة في clear_orphan يجب ألا يترك تعديلاً جزئياً أو audit_log يتيماً");
      }

      const midPpErr = await withIsolatedHooks(
        {
          beforeCommit: (op, tid) => {
            if (op === "resolve_stale_pending_payment" && tid === "sec_mid_pp") {
              throw new Error("Internal simulated firestore crash details");
            }
          },
        },
        () =>
          expectMigrationError(
            () => adminResolveStalePendingPaymentWithDb(adminDb, adminActor, "sec_mid_pp"),
            "TRANSACTION_FAILED",
            "10b-mid-resolve-pp"
          )
      );
      if (
        !midPpErr.retryable ||
        midPpErr.message.includes("Internal simulated") ||
        midPpErr.message.includes("authInfo")
      ) {
        throw new Error("خطأ resolve_stale_pending_payment يجب أن يكون موحّداً دون كشف تفاصيل Firestore الداخلية");
      }
      const midPpSnap = await getDoc(doc(adminDb, "tenants", "sec_mid_pp"));
      if (midPpSnap.data()?.subscriptionStatus !== "pending_payment" || (await countLogs("sec_mid_pp")) !== 0) {
        throw new Error("فشل منتصف المعاملة في resolve_stale_pending_payment يجب ألا يترك تعديلاً جزئياً أو audit_log يتيماً");
      }

      // [اختبار 11] تشغيل عمليتي تسوية متزامنتين للحساب نفسه -> نتيجة متسقة وسجل audit_log واحد فقط
      const raceResults = await Promise.allSettled([
        adminReconcileTenantRequestLocksWithDb(adminDb, adminActor, "sec_race_reconcile"),
        adminReconcileTenantRequestLocksWithDb(adminDb, adminActor, "sec_race_reconcile"),
      ]);
      const raceFulfilled = raceResults
        .filter((r): r is PromiseFulfilledResult<Awaited<ReturnType<typeof adminReconcileTenantRequestLocksWithDb>>> => r.status === "fulfilled")
        .map((r) => r.value);
      const raceSucceededCount = raceFulfilled.filter((r) => r.status === "succeeded").length;
      const raceLogs = await countLogs("sec_race_reconcile");
      const raceVerify = await verifyTenantReconciliationWithDb(adminDb, adminActor, "sec_race_reconcile", {
        requireReconciled: true,
      });
      if (raceSucceededCount !== 1 || raceLogs !== 1 || !raceVerify.verified) {
        throw new Error(
          `التسوية المتزامنة يجب أن تنتهي بنجاح واحد وسجل audit_log واحد وحالة متسقة (succeeded=${raceSucceededCount}, logs=${raceLogs})`
        );
      }

      // [اختبار 12] تغيّر المؤشر أو الطلبات بعد Dry Run -> رفض STALE_DRY_RUN_PLAN
      const stalePtrTenant = (await getDoc(doc(adminDb, "tenants", "sec_stale_ptr"))).data() as TenantAccount;
      const stalePtrPlan = buildTenantReconciliationPlan(
        buildMigrationInventory([stalePtrTenant], []).byTenantId["sec_stale_ptr"]
      );
      await testEnv.withSecurityRulesDisabled(async (ctx) => {
        await updateDoc(doc(asDb(ctx), "tenants", "sec_stale_ptr"), {
          pendingSubRequestId: "ghost_changed_after_dryrun",
        });
      });
      await expectMigrationError(
        () =>
          adminReconcileTenantRequestLocksWithDb(adminDb, adminActor, "sec_stale_ptr", {
            expectedDryRun: stalePtrPlan,
          }),
        "STALE_DRY_RUN_PLAN",
        "12a-stale-pointer"
      );
      if ((await countLogs("sec_stale_ptr")) !== 0) {
        throw new Error("رفض STALE_DRY_RUN_PLAN يجب ألا يكتب audit_log");
      }

      const staleReqsTenant = (await getDoc(doc(adminDb, "tenants", "sec_stale_reqs"))).data() as TenantAccount;
      const staleReqsPlan = buildTenantReconciliationPlan(
        buildMigrationInventory([staleReqsTenant], []).byTenantId["sec_stale_reqs"]
      );
      await testEnv.withSecurityRulesDisabled(async (ctx) => {
        await setDoc(
          doc(asDb(ctx), "activation_requests", "sec_sr_new_req"),
          mkReq("sec_sr_new_req", "sec_stale_reqs", "sec_sr@w.jo")
        );
      });
      await expectMigrationError(
        () =>
          adminReconcileTenantRequestLocksWithDb(adminDb, adminActor, "sec_stale_reqs", {
            expectedDryRun: staleReqsPlan,
          }),
        "STALE_DRY_RUN_PLAN",
        "12b-stale-requests"
      );

      // [اختبار 13] حماية طلب pending حي عند معالجة pending_payment (مربوط وغير مربوط)
      await expectMigrationError(
        () => adminResolveStalePendingPaymentWithDb(adminDb, adminActor, "sec_pp_live_unlinked"),
        "LIVE_POINTER_PROTECTED",
        "13a-pp-live-unlinked"
      );
      await expectMigrationError(
        () => adminResolveStalePendingPaymentWithDb(adminDb, adminActor, "sec_pp_live_linked"),
        "LIVE_POINTER_PROTECTED",
        "13b-pp-live-linked"
      );
      if (
        (await getDoc(doc(adminDb, "tenants", "sec_pp_live_unlinked"))).data()?.subscriptionStatus !== "pending_payment" ||
        (await getDoc(doc(adminDb, "tenants", "sec_pp_live_linked"))).data()?.subscriptionStatus !== "pending_payment" ||
        (await countLogs("sec_pp_live_unlinked")) !== 0 ||
        (await countLogs("sec_pp_live_linked")) !== 0
      ) {
        throw new Error("يجب الحفاظ على pending_payment عند وجود طلب اشتراك معلّق حي");
      }

      // [اختبار 14] التأكد من أن الحساب active أو trialing الساري لا يُحوّل إلى expired بشكل غير صحيح
      const resRecoverActive = await assertSucceeds(
        adminResolveStalePendingPaymentWithDb(adminDb, adminActor, "sec_pp_recover_active")
      );
      if (resRecoverActive.status !== "succeeded" || resRecoverActive.verification?.subscriptionStatus !== "active" || !resRecoverActive.verification?.verified) {
        throw new Error(`الحساب المدفوع الساري يجب أن يعود إلى active وليس expired (النتيجة: ${resRecoverActive.verification?.subscriptionStatus})`);
      }
      const resRecoverTrial = await assertSucceeds(
        adminResolveStalePendingPaymentWithDb(adminDb, adminActor, "sec_pp_recover_trial")
      );
      if (resRecoverTrial.status !== "succeeded" || resRecoverTrial.verification?.subscriptionStatus !== "trialing" || !resRecoverTrial.verification?.verified) {
        throw new Error(`الحساب التجريبي الساري يجب أن يعود إلى trialing وليس expired (النتيجة: ${resRecoverTrial.verification?.subscriptionStatus})`);
      }
      const resSkipActive = await assertSucceeds(
        adminResolveStalePendingPaymentWithDb(adminDb, adminActor, "sec_already_active")
      );
      const resSkipTrial = await assertSucceeds(
        adminResolveStalePendingPaymentWithDb(adminDb, adminActor, "sec_already_trialing")
      );
      if (
        resSkipActive.status !== "skipped" ||
        resSkipActive.verification?.subscriptionStatus !== "active" ||
        resSkipTrial.status !== "skipped" ||
        resSkipTrial.verification?.subscriptionStatus !== "trialing"
      ) {
        throw new Error("الحساب active أو trialing يجب ألا يتغير أو يتحول إلى expired");
      }

      // [اختبار 15] عدم تمرير bindSubRequestId أو bindAddonRequestId لا يؤدي إلى تسوية غير صحيحة
      await expectMigrationError(
        () => adminReconcileTenantRequestLocksWithDb(adminDb, adminActor, "sec_nobind_sub"),
        "STALE_DRY_RUN_PLAN",
        "15a-nobind-sub"
      );
      await expectMigrationError(
        () => adminReconcileTenantRequestLocksWithDb(adminDb, adminActor, "sec_nobind_addon"),
        "STALE_DRY_RUN_PLAN",
        "15b-nobind-addon"
      );
      await expectMigrationError(
        () => adminReconcileTenantRequestLocksWithDb(adminDb, adminActor, "sec_nobind_orphan"),
        "STALE_DRY_RUN_PLAN",
        "15c-nobind-orphan"
      );
      for (const tid of ["sec_nobind_sub", "sec_nobind_addon", "sec_nobind_orphan"]) {
        const snap = await getDoc(doc(adminDb, "tenants", tid));
        if (snap.data()?.requestLocksReconciled === true || (await countLogs(tid)) !== 0) {
          throw new Error(`يجب عدم تسوية ${tid} عند غياب bindSubRequestId/bindAddonRequestId المناسب`);
        }
      }
    });

    console.log(`\nاكتملت جميع اختبارات محاكي Firestore بنجاح (${passed}/${passed}).`);
  } finally {
    await testEnv.cleanup();
  }
}

main().catch((err) => {
  console.error("فشل تشغيل اختبارات محاكي Firestore:", err);
  process.exit(1);
});
