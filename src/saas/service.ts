import {
  EmailAuthProvider,
  confirmPasswordReset,
  createUserWithEmailAndPassword,
  linkWithCredential,
  reauthenticateWithCredential,
  reauthenticateWithPopup,
  sendEmailVerification,
  sendPasswordResetEmail,
  signOut,
  updatePassword,
  updateProfile,
  verifyPasswordResetCode,
} from "firebase/auth";
import type { User } from "firebase/auth";
import {
  Timestamp,
  collection,
  doc,
  getDoc,
  getDocs,
  limit,
  orderBy,
  query,
  runTransaction,
  serverTimestamp,
  setDoc,
  updateDoc,
  where,
  type Firestore,
} from "firebase/firestore";
import { BUILTIN_TYPE_NAMES } from "../engine/calc";
import {
  auth,
  createSecondaryAuthSession,
  db,
  googleProvider,
  handleFirestoreError,
  OperationType,
} from "../firebase";
import type { AppState, SavedProject } from "../types";
import {
  BLUEPRINT_LIMITS,
  DEFAULT_EXTRA_TYPES_PACK_PRICE_JOD,
  DEFAULT_EXTRA_TYPES_PACK_SIZE,
  DEFAULT_PLANS,
  DEFAULT_PLATFORM_CONFIG,
  DEFAULT_TRIAL_DAYS,
  LAUNCH_MAX_CUSTOM_TYPES,
  TRIAL_MAX_PROJECTS,
  getPlanDefaultsById,
  isAllowedSubscriptionDays,
  isAllowedTrialExtensionDays,
  isOwnerAdminEmail,
  resolvePlanLimits,
  resolveServerVerifiedStatusCandidates,
  sanitizeStr,
  tsToMs,
} from "./types";
import type {
  ActivationRequestDoc,
  ActivationRequestType,
  AllowedSubscriptionDays,
  AllowedTrialExtensionDays,
  AuditLogDoc,
  BillingCycle,
  PlatformConfig,
  SubscriptionPlan,
  TenantAccount,
} from "./types";
import {
  MigrationOperationError,
  analyzeTenantMigration,
  verifyReconciledTenantSnapshot,
} from "./migration";
import type {
  MigrationVerificationResult,
  MigrationVerificationScope,
  TenantMigrationDryRunPlan,
  TenantMigrationExecutionResult,
} from "./migration";

// ذاكرة مؤقتة خفيفة داخل الجلسة لتقليل قراءات Firestore على خطة Spark المجانية
let cachedPlatformConfig: { data: PlatformConfig; fetchedAt: number } | null = null;
let cachedPlans: { data: SubscriptionPlan[]; isAdmin: boolean; fetchedAt: number } | null = null;
const CONFIG_CACHE_TTL_MS = 5 * 60 * 1000;

export function invalidateStaticSaaSCache(): void {
  cachedPlatformConfig = null;
  cachedPlans = null;
}

function stripUndefined<T>(value: T): T {
  if (Array.isArray(value)) {
    return value.map((item) => stripUndefined(item)) as unknown as T;
  }
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    Object.entries(value as Record<string, unknown>).forEach(([k, v]) => {
      if (v !== undefined) {
        out[k] = stripUndefined(v);
      }
    });
    return out as T;
  }
  return value;
}

export function makeSafeDocId(prefix: string): string {
  const rand = Math.random().toString(36).slice(2, 8);
  return `${prefix}_${Date.now()}_${rand}`.replace(/[^a-zA-Z0-9_\-]/g, "");
}

function summarizeTenantState(t: Partial<TenantAccount>): string {
  const activatedMs = tsToMs(t.activatedAt as Timestamp | null | undefined);
  const trialExtMs = tsToMs(t.trialExtendedAt as Timestamp | null | undefined);
  const untilMs = tsToMs(t.activeUntil as Timestamp | null | undefined);
  const summary = {
    status: t.subscriptionStatus || "",
    planId: t.planId || "",
    role: t.role || "",
    trialDays: t.trialDays ?? 0,
    trialExtensionDays: typeof t.trialExtensionDays === "number" ? t.trialExtensionDays : null,
    trialExtendedAt: trialExtMs ? new Date(trialExtMs).toISOString().slice(0, 10) : null,
    subscriptionDays: typeof t.subscriptionDays === "number" ? t.subscriptionDays : null,
    activatedAt: activatedMs ? new Date(activatedMs).toISOString().slice(0, 10) : null,
    activeUntil: untilMs ? new Date(untilMs).toISOString().slice(0, 10) : null,
  };
  return sanitizeStr(JSON.stringify(summary), BLUEPRINT_LIMITS.stateSnapMax);
}

/** لقطة مختصرة ودقيقة لحالة أقفال التسوية في سجل التدقيق (beforeState / afterState) */
export function summarizeTenantLockState(t: Partial<TenantAccount>): string {
  const snap = {
    status: t.subscriptionStatus || "",
    planId: t.planId || "",
    reconciled: t.requestLocksReconciled === true,
    subPtr: (t.pendingSubRequestId || "").trim(),
    addonPtr: (t.pendingAddonRequestId || "").trim(),
  };
  return sanitizeStr(JSON.stringify(snap), BLUEPRINT_LIMITS.stateSnapMax);
}

function isFirestorePermissionDenied(err: unknown): boolean {
  const code = (err as { code?: string } | null)?.code || "";
  const msg = err instanceof Error ? err.message : String(err || "");
  return (
    code === "permission-denied" ||
    msg.includes("permission-denied") ||
    msg.includes("Missing or insufficient permissions")
  );
}

/**
 * مزامنة تقدير التوقيت من ترويسة HTTP Date لاستضافة Firebase Hosting (بدون أي خادم Express أو تكلفة).
 * ملاحظة أمان: التحقق الإلزامي من انتهاء التجربة والاشتراك يتم دائماً عبر request.time داخل قواعد Firestore.
 */
export async function fetchServerTimeOffsetMs(): Promise<number> {
  if (typeof window === "undefined") return 0;
  try {
    const t0 = Date.now();
    const res = await fetch(`${window.location.origin}/`, {
      method: "HEAD",
      cache: "no-store",
    });
    const dateHeader = res.headers.get("date");
    const t1 = Date.now();
    if (!dateHeader) return 0;
    const serverMs = Date.parse(dateHeader);
    if (!Number.isFinite(serverMs)) return 0;
    const midpoint = Math.round((t0 + t1) / 2);
    return serverMs - midpoint;
  } catch {
    return 0;
  }
}

/** إرسال رسالة توثيق البريد الإلكتروني عبر Firebase Authentication */
export async function sendEmailVerificationSafe(user: User): Promise<void> {
  auth.languageCode = "ar";
  try {
    await sendEmailVerification(user, {
      url: `${window.location.origin}/`,
      handleCodeInApp: false,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (msg.includes("unauthorized-continue-uri") || msg.includes("invalid-continue-uri")) {
      await sendEmailVerification(user);
      return;
    }
    throw err;
  }
}

/** إعادة تحميل حالة المستخدم وتحديث رمز الهوية للتحقق من إتمام توثيق البريد */
export async function refreshUserVerificationStatus(user: User): Promise<boolean> {
  await user.reload();
  const fresh = auth.currentUser || user;
  if (fresh.emailVerified) {
    await fresh.getIdToken(true);
    return true;
  }
  return false;
}

/**
 * إنشاء بيانات الورشة فقط بعد التحقق الفعلي من توثيق البريد الإلكتروني
 * (ممنوع منعاً باتاً إنشاء tenant أو بدء التجربة قبل توثيق البريد)
 */
export async function ensureTenantAndDefaults(
  user: User,
  initialProfile?: { workshopName?: string; phone?: string }
): Promise<TenantAccount> {
  if (!user.emailVerified) {
    throw new Error("يجب توثيق البريد الإلكتروني أولاً قبل إنشاء حساب الورشة وبدء التجربة.");
  }

  // تأكد من تحديث الرمز المميز حتى تعكس قواعد Firestore قيمة email_verified == true
  await user.getIdToken(true);

  const tenantPath = `tenants/${user.uid}`;
  const tenantRef = doc(db, "tenants", user.uid);
  const isPrimaryOwner = isOwnerAdminEmail(user.email) && Boolean(user.emailVerified);

  let snap;
  try {
    snap = await getDoc(tenantRef);
  } catch (err) {
    handleFirestoreError(err, OperationType.GET, tenantPath);
  }

  let createdNow = false;
  if (!snap.exists()) {
    const email = sanitizeStr((user.email || "").toLowerCase(), BLUEPRINT_LIMITS.emailMax);
    const displayName = sanitizeStr(
      initialProfile?.workshopName || user.displayName || email.split("@")[0] || "مستخدم",
      BLUEPRINT_LIMITS.nameMax
    );
    const workshopName = sanitizeStr(
      initialProfile?.workshopName ||
        user.displayName ||
        email.split("@")[0] ||
        (isPrimaryOwner ? "إدارة المنصة" : "ورشتي"),
      BLUEPRINT_LIMITS.nameMax
    );
    const phone = sanitizeStr(
      initialProfile?.phone || (isPrimaryOwner ? DEFAULT_PLATFORM_CONFIG.whatsappPhone : ""),
      BLUEPRINT_LIMITS.phoneMax
    );

    const payload = isPrimaryOwner
      ? {
          ownerUid: user.uid,
          email,
          displayName,
          workshopName: workshopName || "إدارة المنصة",
          phone,
          role: "admin" as const,
          subscriptionStatus: "active" as const,
          planId: "owner_free",
          trialDays: 0,
          activeUntil: null,
          adminNote: "حساب مالك المنصة - مجاني دائم",
          projectCount: 0,
          extraCustomTypesQuota: 0,
          requestLocksReconciled: true,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        }
      : {
          ownerUid: user.uid,
          email,
          displayName,
          workshopName: workshopName || "ورشتي",
          phone,
          role: "owner" as const,
          subscriptionStatus: "trialing" as const,
          planId: "trial",
          trialDays: DEFAULT_TRIAL_DAYS,
          activeUntil: null,
          adminNote: "",
          projectCount: 0,
          extraCustomTypesQuota: 0,
          requestLocksReconciled: true,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        };

    try {
      await setDoc(tenantRef, payload);
      createdNow = true;
    } catch (err) {
      handleFirestoreError(err, OperationType.CREATE, tenantPath);
    }
  }

  if (isPrimaryOwner) {
    await seedDefaultsIfMissing(user.uid);
  }

  if (!createdNow && snap.exists()) {
    return snap.data() as TenantAccount;
  }

  let freshSnap;
  try {
    freshSnap = await getDoc(tenantRef);
  } catch (err) {
    handleFirestoreError(err, OperationType.GET, tenantPath);
  }

  return freshSnap.data() as TenantAccount;
}

async function seedDefaultsIfMissing(adminUid: string): Promise<void> {
  const cfgPath = "config/platform";
  try {
    const cfgRef = doc(db, "config", "platform");
    const cfgSnap = await getDoc(cfgRef);
    if (!cfgSnap.exists()) {
      await setDoc(cfgRef, {
        ...DEFAULT_PLATFORM_CONFIG,
        updatedBy: adminUid,
        updatedAt: serverTimestamp(),
      });
    } else {
      // تنظيف أي حقول حساسة قديمة أو ترقية بيانات كليك الافتراضية القديمة تلقائياً
      const existingData = cfgSnap.data() as Record<string, unknown>;
      const rawAlias = sanitizeStr(String(existingData.cliqAlias || ""), 100);
      const rawBank = sanitizeStr(String(existingData.cliqBankName || ""), 100);
      const rawHolder = sanitizeStr(String(existingData.cliqHolderName || ""), 120);
      const isLegacyAlias = !rawAlias || rawAlias === "يُطلب عبر واتساب قبل التحويل";
      const isLegacyBank = !rawBank || rawBank === "تحويل فوري عبر كليك (CliQ)";
      const isLegacyHolder = !rawHolder || rawHolder === "إدارة شُبَّاكِي";

      if (
        "expiryWebhookUrl" in existingData ||
        "adminAlertEmail" in existingData ||
        existingData.trialDaysDefault !== DEFAULT_TRIAL_DAYS ||
        isLegacyAlias ||
        isLegacyBank ||
        isLegacyHolder
      ) {
        await setDoc(cfgRef, {
          whatsappPhone:
            sanitizeStr(String(existingData.whatsappPhone || ""), BLUEPRINT_LIMITS.phoneMax) ||
            DEFAULT_PLATFORM_CONFIG.whatsappPhone,
          cliqAlias: isLegacyAlias ? DEFAULT_PLATFORM_CONFIG.cliqAlias : rawAlias,
          cliqBankName: isLegacyBank ? DEFAULT_PLATFORM_CONFIG.cliqBankName : rawBank,
          cliqHolderName: isLegacyHolder ? DEFAULT_PLATFORM_CONFIG.cliqHolderName : rawHolder,
          trialDaysDefault: DEFAULT_TRIAL_DAYS,
          supportNote:
            sanitizeStr(String(existingData.supportNote || ""), BLUEPRINT_LIMITS.adminNoteMax) ||
            DEFAULT_PLATFORM_CONFIG.supportNote,
          updatedBy: adminUid,
          updatedAt: serverTimestamp(),
        });
      }
    }
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, cfgPath);
  }

  const plansPath = "plans";
  try {
    const existingPlans = await getDocs(collection(db, "plans"));
    if (existingPlans.empty) {
      for (const p of DEFAULT_PLANS) {
        await setDoc(doc(db, "plans", p.id), {
          ...p,
          updatedAt: serverTimestamp(),
        });
      }
    } else {
      for (const d of existingPlans.docs) {
        const cur = d.data() as Partial<SubscriptionPlan>;
        if (typeof cur.maxCustomTypes !== "number" || typeof cur.maxCustomFieldsPerType !== "number") {
          const def = DEFAULT_PLANS.find((p) => p.id === d.id);
          if (def) {
            try {
              await updateDoc(doc(db, "plans", d.id), {
                allowCustomTypes: def.maxCustomTypes !== 0,
                maxCustomTypes: def.maxCustomTypes,
                maxCustomFieldsPerType: def.maxCustomFieldsPerType,
                allowExtraTypesAddon: Boolean(def.allowExtraTypesAddon),
                extraTypesPackSize: def.extraTypesPackSize ?? 0,
                extraTypesPackPriceJod: def.extraTypesPackPriceJod ?? 0,
                features: def.features,
                updatedAt: serverTimestamp(),
              });
            } catch {
              // يتم تطبيق القيم الافتراضية تلقائياً عبر getPlanDefaultsById
            }
          }
        }
      }
    }
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, plansPath);
  }
}

// ==================== قراءات عند الطلب (بدون مستمعات حية مستمرة لتقليل استهلاك خطة Spark) ====================

export async function fetchTenant(uid: string): Promise<TenantAccount | null> {
  const path = `tenants/${uid}`;
  try {
    const snap = await getDoc(doc(db, "tenants", uid));
    return snap.exists() ? (snap.data() as TenantAccount) : null;
  } catch (err) {
    handleFirestoreError(err, OperationType.GET, path);
  }
}

export async function fetchPlatformConfig(force = false): Promise<PlatformConfig> {
  if (
    !force &&
    cachedPlatformConfig &&
    Date.now() - cachedPlatformConfig.fetchedAt < CONFIG_CACHE_TTL_MS
  ) {
    return cachedPlatformConfig.data;
  }
  const path = "config/platform";
  try {
    const snap = await getDoc(doc(db, "config", "platform"));
    const cfg: PlatformConfig = snap.exists()
      ? (() => {
          const d = snap.data() as Partial<PlatformConfig>;
          const rawAlias = (d.cliqAlias || "").trim();
          const rawBank = (d.cliqBankName || "").trim();
          const rawHolder = (d.cliqHolderName || "").trim();
          return {
            whatsappPhone: d.whatsappPhone || DEFAULT_PLATFORM_CONFIG.whatsappPhone,
            cliqAlias:
              !rawAlias || rawAlias === "يُطلب عبر واتساب قبل التحويل"
                ? DEFAULT_PLATFORM_CONFIG.cliqAlias
                : rawAlias,
            cliqBankName:
              !rawBank || rawBank === "تحويل فوري عبر كليك (CliQ)"
                ? DEFAULT_PLATFORM_CONFIG.cliqBankName
                : rawBank,
            cliqHolderName:
              !rawHolder || rawHolder === "إدارة شُبَّاكِي"
                ? DEFAULT_PLATFORM_CONFIG.cliqHolderName
                : rawHolder,
            trialDaysDefault: DEFAULT_TRIAL_DAYS,
            supportNote: d.supportNote || DEFAULT_PLATFORM_CONFIG.supportNote,
            updatedBy: d.updatedBy || "system",
            updatedAt: d.updatedAt ?? null,
          };
        })()
      : DEFAULT_PLATFORM_CONFIG;
    cachedPlatformConfig = { data: cfg, fetchedAt: Date.now() };
    return cfg;
  } catch {
    return DEFAULT_PLATFORM_CONFIG;
  }
}

export async function fetchPlans(isAdmin: boolean, force = false): Promise<SubscriptionPlan[]> {
  if (
    !force &&
    cachedPlans &&
    cachedPlans.isAdmin === isAdmin &&
    Date.now() - cachedPlans.fetchedAt < CONFIG_CACHE_TTL_MS
  ) {
    return cachedPlans.data;
  }
  try {
    const q = isAdmin
      ? query(collection(db, "plans"))
      : query(collection(db, "plans"), where("active", "==", true));
    const snap = await getDocs(q);
    const list = snap.empty
      ? DEFAULT_PLANS
      : snap.docs
          .map((d) => d.data() as SubscriptionPlan)
          .sort((a, b) => (a.sortOrder ?? 0) - (b.sortOrder ?? 0));
    cachedPlans = { data: list, isAdmin, fetchedAt: Date.now() };
    return list;
  } catch {
    return DEFAULT_PLANS;
  }
}

export async function fetchTenantProjects(uid: string): Promise<SavedProject[]> {
  const path = `tenants/${uid}/projects`;
  try {
    const q = query(collection(db, "tenants", uid, "projects"), where("ownerUid", "==", uid));
    const snap = await getDocs(q);
    return snap.docs
      .map((d) => {
        const data = d.data() as Record<string, unknown>;
        const updatedMs = tsToMs(data.updatedAt as Timestamp | null) || Date.now();
        return {
          id: d.id,
          name: String(data.name || "مشروع"),
          updatedAt: new Date(updatedMs).toISOString(),
          data: data.snapshot as Omit<AppState, "raw">,
        };
      })
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  } catch (err) {
    handleFirestoreError(err, OperationType.LIST, path);
  }
}

/**
 * جلب طلبات التفعيل الخاصة بالمستخدم بنهج صارم (fail-closed):
 * يرمي خطأ عند فشل الاستعلام بدلاً من إرجاع قائمة فارغة حتى لا يُسمح بإنشاء طلب مكرر عند انقطاع الشبكة.
 */
export async function fetchMyActivationRequestsStrict(
  uid: string
): Promise<ActivationRequestDoc[]> {
  const path = "activation_requests";
  try {
    const q = query(collection(db, "activation_requests"), where("ownerUid", "==", uid));
    const snap = await getDocs(q);
    return snap.docs
      .map((d) => ({ id: d.id, ...(d.data() as Omit<ActivationRequestDoc, "id">) }))
      .sort((a, b) => (tsToMs(b.createdAt) || 0) - (tsToMs(a.createdAt) || 0));
  } catch (err) {
    handleFirestoreError(err, OperationType.LIST, path);
  }
}

export async function fetchMyActivationRequests(uid: string): Promise<ActivationRequestDoc[]> {
  try {
    return await fetchMyActivationRequestsStrict(uid);
  } catch {
    return [];
  }
}

/**
 * ربط رتيب آمن لطلب قديم معلّق (legacy pending request) غير مرتبط بمؤشر قفل على مستند المستأجر.
 * تعمل القاعدة بشكل أحادي الاتجاه فقط (لا تمسح ولا تستبدل مؤشراً موجوداً).
 */
export async function bindLegacyPendingLockIfNeeded(
  uid: string,
  reqType: ActivationRequestType,
  legacyReqId: string
): Promise<void> {
  const cleanId = sanitizeStr(legacyReqId, BLUEPRINT_LIMITS.idMax);
  if (!cleanId) return;
  try {
    await updateDoc(
      doc(db, "tenants", uid),
      reqType === "extra_types_addon"
        ? { pendingAddonRequestId: cleanId, updatedAt: serverTimestamp() }
        : { pendingSubRequestId: cleanId, updatedAt: serverTimestamp() }
    );
  } catch {
    // تجاهل آمن إذا كان المؤشر مربوطاً بالفعل أو تم البتّ في الطلب للتو
  }
}

/**
 * تحديث مرجع حوالة كليك أو بيانات التواصل على طلب تفعيل معلّق موجود بالفعل دون إنشاء طلب جديد مكرر.
 */
export async function updatePendingActivationRequest(
  user: User,
  requestId: string,
  patch: {
    cliqNote?: string;
    phone?: string;
    planId?: string;
    billingCycle?: BillingCycle;
  }
): Promise<void> {
  if (!user.emailVerified) {
    throw new Error("يجب توثيق البريد الإلكتروني أولاً.");
  }
  const cleanId = sanitizeStr(requestId, BLUEPRINT_LIMITS.idMax);
  if (!cleanId) throw new Error("معرّف الطلب غير صالح.");

  const path = `activation_requests/${cleanId}`;
  const updatePayload: Record<string, unknown> = {
    updatedAt: serverTimestamp(),
  };
  if (patch.cliqNote !== undefined) {
    updatePayload.cliqNote = sanitizeStr(patch.cliqNote, BLUEPRINT_LIMITS.noteMax);
  }
  if (patch.phone !== undefined) {
    updatePayload.phone = sanitizeStr(patch.phone, BLUEPRINT_LIMITS.phoneMax);
  }
  if (patch.planId !== undefined) {
    const nextPlanId = sanitizeStr(patch.planId, BLUEPRINT_LIMITS.planIdMax) || "starter";
    if (nextPlanId === "trial" || nextPlanId === "owner_free") {
      throw new Error("لا يمكن اختيار هذه الباقة لطلب التفعيل المدفوع.");
    }
    updatePayload.planId = nextPlanId;
  }
  if (patch.billingCycle !== undefined) {
    updatePayload.billingCycle = patch.billingCycle;
  }

  try {
    await updateDoc(doc(db, "activation_requests", cleanId), updatePayload);
  } catch (err) {
    if (isFirestorePermissionDenied(err)) {
      throw new Error("تعذر تحديث الطلب؛ قد يكون قد تمت مراجعته بالفعل. اضغط «تحديث حالة الحساب».");
    }
    handleFirestoreError(err, OperationType.UPDATE, path);
  }
}

/** التحقق الصارم من بنية وحدود الأنواع المخصصة (الحد الأقصى 10) والعلاقات الجديدة على لقطة المشروع قبل الحفظ السحابي */
export function assertSnapshotWithinPlanLimits(
  tenant: TenantAccount,
  plan: SubscriptionPlan | null,
  snapshot: Omit<AppState, "raw">
): void {
  const allowedTypeNames = new Set<string>(BUILTIN_TYPE_NAMES);
  const rawUtypes = (snapshot as unknown as { utypes?: unknown }).utypes;
  if (rawUtypes !== undefined) {
    if (!Array.isArray(rawUtypes)) {
      throw new Error("بنية الأنواع المخصصة (utypes) غير صالحة ويجب أن تكون قائمة.");
    }
    if (rawUtypes.length > LAUNCH_MAX_CUSTOM_TYPES) {
      throw new Error(
        `الحد الأقصى للأنواع المخصصة في مرحلة الإطلاق التجريبي هو ${LAUNCH_MAX_CUSTOM_TYPES} أنواع فقط.`
      );
    }
    for (const item of rawUtypes) {
      if (
        !item ||
        typeof item !== "object" ||
        Array.isArray(item) ||
        typeof (item as { name?: unknown }).name !== "string" ||
        (item as { name: string }).name.trim().length === 0 ||
        (item as { name: string }).name.length > 100
      ) {
        throw new Error("أحد عناصر الأنواع المخصصة غير صالح.");
      }
      allowedTypeNames.add((item as { name: string }).name);
    }
  }

  const rawCustom = (snapshot as unknown as { custom?: unknown }).custom;
  if (rawCustom !== undefined) {
    if (rawCustom === null || typeof rawCustom !== "object" || Array.isArray(rawCustom)) {
      throw new Error("بنية العلاقات المخصصة (custom) غير صالحة ويجب أن تكون خريطة (map).");
    }
    for (const [typeName, fieldsList] of Object.entries(rawCustom as Record<string, unknown>)) {
      if (!allowedTypeNames.has(typeName)) {
        throw new Error(`مفتاح علاقات مخصصة غير معروف: «${typeName}».`);
      }
      if (!Array.isArray(fieldsList)) {
        throw new Error("بنية قائمة العلاقات المخصصة داخل أحد الأنواع غير صالحة.");
      }
    }
  }

  if (isOwnerAdminEmail(tenant.email)) return;
  const limits = resolvePlanLimits(tenant, plan, false);
  const customTypesCount = Array.isArray(rawUtypes) ? rawUtypes.length : 0;

  if (limits.maxCustomTypes === 0 && customTypesCount > 0) {
    throw new Error(
      "باقتك الحالية لا تسمح بحفظ أنواع شبابيك مخصصة (الأنواع الأساسية الأربعة فقط). قم بترقية الباقة."
    );
  }
  if (limits.maxCustomTypes >= 0 && customTypesCount > limits.maxCustomTypes) {
    throw new Error(
      limits.canRequestExtraTypesAddon
        ? `تجاوزت الحد المسموح من الأنواع المخصصة (${limits.maxCustomTypes}). يمكنك طلب حزمة أنواع إضافية من نافذة الاشتراك.`
        : `تجاوزت الحد الأقصى للأنواع المخصصة في باقتك (${limits.maxCustomTypes}).`
    );
  }

  if (limits.maxCustomFieldsPerType >= 0 && rawCustom && typeof rawCustom === "object") {
    for (const [typeName, fieldsList] of Object.entries(rawCustom as Record<string, unknown[]>)) {
      if (fieldsList.length > limits.maxCustomFieldsPerType) {
        throw new Error(
          `تجاوزت الحد الأقصى لإضافة العلاقات الجديدة لنوع «${typeName}» في باقتك (${limits.maxCustomFieldsPerType} علاقات لكل نوع). قم بترقية الباقة.`
        );
      }
    }
  }
}

/**
 * حفظ مشروع سحابي داخل معاملة ذرية تفرض حد المشاريع (maxProjects)
 * وحد الأنواع المخصصة (maxCustomTypes + extraCustomTypesQuota) وحد العلاقات الجديدة لكل نوع
 * بالتزامن مع قواعد Firestore، وتُرجع المشروع المحفوظ لتحديث الواجهة محلياً دون قراءة إضافية.
 */
export async function saveCloudProject(
  uid: string,
  projectId: string | null,
  name: string,
  snapshot: Omit<AppState, "raw">
): Promise<SavedProject> {
  const safeName = sanitizeStr(name, BLUEPRINT_LIMITS.nameMax) || "مشروع جديد";
  const safeType = sanitizeStr(snapshot.type || "شباك 3 مجاري نظامي", BLUEPRINT_LIMITS.windowTypeMax);
  const windowCount = Math.min(
    1000,
    (snapshot.rows || []).filter((r) => r.L || r.W || r.p).length
  );
  const cleanSnapshot = stripUndefined(snapshot);

  if (projectId) {
    const path = `tenants/${uid}/projects/${projectId}`;
    try {
      await runTransaction(db, async (tx) => {
        const tenantRef = doc(db, "tenants", uid);
        const tenantSnap = await tx.get(tenantRef);
        if (!tenantSnap.exists()) {
          throw new Error("حساب الورشة غير موجود.");
        }
        const tenant = tenantSnap.data() as TenantAccount;
        let plan: SubscriptionPlan | null = null;
        if (!isOwnerAdminEmail(tenant.email) && tenant.planId && tenant.planId !== "trial") {
          const planSnap = await tx.get(doc(db, "plans", tenant.planId));
          if (planSnap.exists()) plan = planSnap.data() as SubscriptionPlan;
        }
        assertSnapshotWithinPlanLimits(tenant, plan, cleanSnapshot);

        tx.update(doc(db, "tenants", uid, "projects", projectId), {
          name: safeName,
          windowType: safeType,
          unit: snapshot.unit,
          windowCount,
          snapshot: cleanSnapshot,
          updatedAt: serverTimestamp(),
        });
      });
      return {
        id: projectId,
        name: safeName,
        updatedAt: new Date().toISOString(),
        data: cleanSnapshot,
      };
    } catch (err) {
      if (err instanceof Error && (err.message.includes("الحد") || err.message.includes("باقتك الحالية"))) {
        throw err;
      }
      const msg = err instanceof Error ? err.message : "";
      if (msg.includes("permission-denied") || msg.includes("PERMISSION_DENIED")) {
        throw new Error("تعذر تعديل المشروع: تحقق من صلاحية اشتراكك أو حدود الباقة الحالية.");
      }
      handleFirestoreError(err, OperationType.UPDATE, path);
    }
  }

  const newId = makeSafeDocId("pj");
  const path = `tenants/${uid}/projects/${newId}`;
  try {
    await runTransaction(db, async (tx) => {
      const tenantRef = doc(db, "tenants", uid);
      const tenantSnap = await tx.get(tenantRef);
      if (!tenantSnap.exists()) {
        throw new Error("حساب الورشة غير موجود.");
      }
      const tenant = tenantSnap.data() as TenantAccount;
      const isOwner = isOwnerAdminEmail(tenant.email);
      const currentCount = typeof tenant.projectCount === "number" ? tenant.projectCount : 0;

      if (!isOwner) {
        let maxProjects = TRIAL_MAX_PROJECTS;
        let plan: SubscriptionPlan | null = null;
        if (tenant.planId && tenant.planId !== "trial") {
          const planSnap = await tx.get(doc(db, "plans", tenant.planId));
          if (planSnap.exists()) {
            plan = planSnap.data() as SubscriptionPlan;
            maxProjects = plan.maxProjects;
          }
        }
        if (maxProjects >= 0 && currentCount >= maxProjects) {
          throw new Error(
            `وصلت إلى الحد الأقصى لعدد المشاريع في باقتك (${maxProjects} مشروع). قم بترقية الباقة لحفظ المزيد.`
          );
        }
        assertSnapshotWithinPlanLimits(tenant, plan, cleanSnapshot);
      }

      const projectRef = doc(db, "tenants", uid, "projects", newId);
      tx.set(projectRef, {
        ownerUid: uid,
        name: safeName,
        windowType: safeType,
        unit: snapshot.unit,
        windowCount,
        snapshot: cleanSnapshot,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });

      if (!isOwner) {
        tx.update(tenantRef, {
          projectCount: currentCount + 1,
          lastProjectActionId: newId,
          updatedAt: serverTimestamp(),
        });
      }
    });
    return {
      id: newId,
      name: safeName,
      updatedAt: new Date().toISOString(),
      data: cleanSnapshot,
    };
  } catch (err) {
    if (err instanceof Error && (err.message.includes("الحد") || err.message.includes("باقتك الحالية"))) {
      throw err;
    }
    const msg = err instanceof Error ? err.message : "";
    if (msg.includes("permission-denied") || msg.includes("PERMISSION_DENIED")) {
      throw new Error(
        "تعذر حفظ المشروع: انتهت مدة الاشتراك أو تجاوزت حدود باقتك الحالية."
      );
    }
    handleFirestoreError(err, OperationType.CREATE, path);
  }
}

export async function renameCloudProject(
  uid: string,
  projectId: string,
  nextName: string
): Promise<void> {
  const path = `tenants/${uid}/projects/${projectId}`;
  const safeName = sanitizeStr(nextName, BLUEPRINT_LIMITS.nameMax);
  if (!safeName) return;
  try {
    await updateDoc(doc(db, "tenants", uid, "projects", projectId), {
      name: safeName,
      updatedAt: serverTimestamp(),
    });
  } catch (err) {
    handleFirestoreError(err, OperationType.UPDATE, path);
  }
}

/** حذف مشروع سحابي داخل معاملة ذرية تنقص عدّاد projectCount بشكل متزامن مع القواعد */
export async function deleteCloudProject(uid: string, projectId: string): Promise<void> {
  const path = `tenants/${uid}/projects/${projectId}`;
  try {
    await runTransaction(db, async (tx) => {
      const tenantRef = doc(db, "tenants", uid);
      const projectRef = doc(db, "tenants", uid, "projects", projectId);
      const [tenantSnap, projectSnap] = await Promise.all([tx.get(tenantRef), tx.get(projectRef)]);
      if (!projectSnap.exists()) return;

      tx.delete(projectRef);

      if (tenantSnap.exists()) {
        const tenant = tenantSnap.data() as TenantAccount;
        const currentCount = typeof tenant.projectCount === "number" ? tenant.projectCount : 0;
        if (!isOwnerAdminEmail(tenant.email) && currentCount > 0) {
          tx.update(tenantRef, {
            projectCount: currentCount - 1,
            lastProjectActionId: projectId,
            updatedAt: serverTimestamp(),
          });
        }
      }
    });
  } catch (err) {
    handleFirestoreError(err, OperationType.DELETE, path);
  }
}

export async function updateTenantProfile(
  uid: string,
  patch: { workshopName: string; phone: string; displayName?: string }
): Promise<void> {
  const path = `tenants/${uid}`;
  try {
    const updatePayload: Record<string, unknown> = {
      workshopName: sanitizeStr(patch.workshopName, BLUEPRINT_LIMITS.nameMax),
      phone: sanitizeStr(patch.phone, BLUEPRINT_LIMITS.phoneMax),
      updatedAt: serverTimestamp(),
    };
    if (patch.displayName !== undefined) {
      updatePayload.displayName = sanitizeStr(patch.displayName, BLUEPRINT_LIMITS.nameMax);
    }
    await updateDoc(doc(db, "tenants", uid), updatePayload);
  } catch (err) {
    handleFirestoreError(err, OperationType.UPDATE, path);
  }
}

/**
 * تقديم طلب دفع يدوي عبر CliQ مع منع التكرار الذري على مستوى المعاملة وقواعد Firestore:
 * - لاشتراك جديد/تجديد: يربط الطلب بمؤشر tenants/{uid}.pendingSubRequestId ذرياً (ويحوّل trialing/expired إلى pending_payment)
 * - لحزمة أنواع إضافية: يربط الطلب بمؤشر tenants/{uid}.pendingAddonRequestId المستقل ذرياً دون إيقاف الاشتراك الفعّال
 * - يتعامل بنهج fail-closed مع الطلبات المعلّقة القديمة غير المرتبطة بمؤشر (legacy pending requests) ويرفض إنشاء طلب مكرر.
 */
export async function submitActivationRequest(
  user: User,
  params: {
    workshopName: string;
    phone: string;
    planId: string;
    billingCycle: BillingCycle;
    cliqNote: string;
    requestType?: ActivationRequestType;
    extraTypesCount?: number;
    addonPriceJod?: number;
  }
): Promise<string> {
  if (!user.emailVerified) {
    throw new Error("يجب توثيق البريد الإلكتروني قبل تقديم طلب الدفع.");
  }

  const reqType: ActivationRequestType =
    params.requestType === "extra_types_addon" ? "extra_types_addon" : "subscription";

  // فحص استباقي صارم (fail-closed) لاكتشاف أي طلب قديم معلّق (legacy) من نفس النوع قبل بدء المعاملة
  let existingRequests: ActivationRequestDoc[];
  try {
    existingRequests = await fetchMyActivationRequestsStrict(user.uid);
  } catch {
    throw new Error(
      "تعذر التحقق من طلباتك المعلّقة حالياً بسبب مشكلة اتصال. يرجى تحديث حالة الحساب والمحاولة مرة أخرى."
    );
  }

  const existingSameTypePending = existingRequests.find((r) =>
    reqType === "extra_types_addon"
      ? r.status === "pending" && r.requestType === "extra_types_addon"
      : r.status === "pending" && r.requestType !== "extra_types_addon"
  );

  if (existingSameTypePending) {
    // ربط رتيب آمن في حال كان الطلب قديماً غير مربوط بمؤشر بعد
    await bindLegacyPendingLockIfNeeded(user.uid, reqType, existingSameTypePending.id);
    throw new Error(
      reqType === "extra_types_addon"
        ? "لديك بالفعل طلب حزمة أنواع إضافية قيد المراجعة الإدارية. يرجى انتظار البتّ فيه قبل إرسال طلب جديد."
        : "لديك بالفعل طلب اشتراك أو تجديد قيد المراجعة الإدارية. يمكنك تحديث ملاحظة حوالة كليك على الطلب الحالي بدلاً من إرسال طلب مكرر."
    );
  }

  const reqId = makeSafeDocId(reqType === "extra_types_addon" ? "addon" : "req");
  const path = `activation_requests/${reqId}`;

  try {
    await runTransaction(db, async (tx) => {
      const tenantRef = doc(db, "tenants", user.uid);
      const tenantSnap = await tx.get(tenantRef);
      if (!tenantSnap.exists()) {
        throw new Error("لم يتم العثور على بيانات الورشة.");
      }
      const tenant = tenantSnap.data() as TenantAccount;

      if (tenant.subscriptionStatus === "suspended") {
        throw new Error("حسابك موقوف حالياً من الإدارة؛ يرجى التواصل عبر واتساب لمراجعة الحساب.");
      }

      if (tenant.requestLocksReconciled !== true) {
        throw new Error(
          "يتطلب حسابك تسوية سريعة لطلبات التفعيل السابقة من الإدارة قبل إرسال طلب جديد. يرجى التواصل عبر واتساب."
        );
      }

      if (reqType === "subscription") {
        const curSubPtr = (tenant.pendingSubRequestId || "").trim();
        if (curSubPtr) {
          const prevReqSnap = await tx.get(doc(db, "activation_requests", curSubPtr));
          if (!prevReqSnap.exists() || prevReqSnap.data()?.status === "pending") {
            throw new Error(
              "لديك بالفعل طلب اشتراك أو تجديد قيد المراجعة الإدارية. لا يمكن إرسال طلب آخر قبل البتّ فيه."
            );
          }
        } else if (tenant.subscriptionStatus === "pending_payment") {
          throw new Error(
            "حسابك بانتظار مراجعة طلب دفع سابق. لا يمكن إرسال طلب مكرر قبل مراجعة الإدارة للطلب الحالي."
          );
        }
      } else {
        const curAddonPtr = (tenant.pendingAddonRequestId || "").trim();
        if (curAddonPtr) {
          const prevAddonSnap = await tx.get(doc(db, "activation_requests", curAddonPtr));
          if (!prevAddonSnap.exists() || prevAddonSnap.data()?.status === "pending") {
            throw new Error(
              "لديك بالفعل طلب حزمة أنواع إضافية قيد المراجعة الإدارية. لا يمكن إرسال طلب آخر قبل البتّ فيه."
            );
          }
        }
      }

      let extraTypesCount = 0;
      let addonPriceJod = 0;
      let effectivePlanId = sanitizeStr(params.planId, BLUEPRINT_LIMITS.planIdMax) || "starter";

      if (reqType === "extra_types_addon") {
        if (tenant.subscriptionStatus !== "active") {
          throw new Error("طلب حزمة الأنواع الإضافية متاح فقط للاشتراكات الفعّالة على الباقة الأخيرة.");
        }
        const planSnap = await tx.get(doc(db, "plans", tenant.planId));
        const livePlan = planSnap.exists() ? (planSnap.data() as SubscriptionPlan) : null;
        const resolved = getPlanDefaultsById(livePlan || { id: tenant.planId });
        if (!resolved.allowExtraTypesAddon) {
          throw new Error("حزمة الأنواع الإضافية متاحة فقط للباقة الأخيرة (باقة الورش والمصانع).");
        }
        effectivePlanId = tenant.planId;
        const baseMax = Math.max(0, Math.min(LAUNCH_MAX_CUSTOM_TYPES, resolved.maxCustomTypes));
        const curExtra =
          typeof tenant.extraCustomTypesQuota === "number" && tenant.extraCustomTypesQuota > 0
            ? Math.round(tenant.extraCustomTypesQuota)
            : 0;
        const remainingSlots = Math.max(0, LAUNCH_MAX_CUSTOM_TYPES - (baseMax + curExtra));
        if (remainingSlots <= 0) {
          throw new Error(
            `وصلت بالفعل إلى الحد الأقصى للأنواع المخصصة في الإطلاق التجريبي (${LAUNCH_MAX_CUSTOM_TYPES} أنواع).`
          );
        }
        extraTypesCount = Math.max(
          1,
          Math.min(remainingSlots, Math.round(Number(params.extraTypesCount) || resolved.extraTypesPackSize))
        );
        addonPriceJod = Math.max(
          0,
          Math.min(10000, Number(params.addonPriceJod ?? resolved.extraTypesPackPriceJod) || 0)
        );
      }

      const payload: Record<string, unknown> = {
        tenantId: user.uid,
        ownerUid: user.uid,
        email: sanitizeStr((user.email || "").toLowerCase(), BLUEPRINT_LIMITS.emailMax),
        workshopName:
          sanitizeStr(params.workshopName || tenant.workshopName || "ورشتي", BLUEPRINT_LIMITS.nameMax) ||
          "ورشتي",
        phone: sanitizeStr(params.phone, BLUEPRINT_LIMITS.phoneMax),
        planId: effectivePlanId,
        billingCycle: params.billingCycle,
        cliqNote: sanitizeStr(params.cliqNote, BLUEPRINT_LIMITS.noteMax),
        status: "pending",
        reviewedBy: "",
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      };

      if (reqType === "extra_types_addon") {
        payload.requestType = "extra_types_addon";
        payload.extraTypesCount = extraTypesCount;
        payload.addonPriceJod = addonPriceJod;
      }

      tx.set(doc(db, "activation_requests", reqId), payload);

      if (reqType === "extra_types_addon") {
        tx.update(tenantRef, {
          pendingAddonRequestId: reqId,
          updatedAt: serverTimestamp(),
        });
      } else if (
        tenant.subscriptionStatus === "trialing" ||
        tenant.subscriptionStatus === "expired"
      ) {
        tx.update(tenantRef, {
          subscriptionStatus: "pending_payment",
          pendingSubRequestId: reqId,
          updatedAt: serverTimestamp(),
        });
      } else {
        tx.update(tenantRef, {
          pendingSubRequestId: reqId,
          updatedAt: serverTimestamp(),
        });
      }
    });
    return reqId;
  } catch (err) {
    if (
      err instanceof Error &&
      (err.message.includes("متاح فقط") ||
        err.message.includes("توثيق") ||
        err.message.includes("لديك بالفعل") ||
        err.message.includes("بانتظار مراجعة") ||
        err.message.includes("موقوف") ||
        err.message.includes("الحد الأقصى") ||
        err.message.includes("تعذر التحقق") ||
        err.message.includes("تسوية"))
    ) {
      throw err;
    }
    if (isFirestorePermissionDenied(err)) {
      throw new Error(
        reqType === "extra_types_addon"
          ? "لا يمكن إرسال طلب حزمة جديد حالياً؛ قد يكون لديك طلب قيد المراجعة بالفعل أو اشتراكك غير فعّال."
          : "لا يمكن إرسال طلب تفعيل جديد حالياً؛ يوجد طلب قيد المراجعة بالفعل على حسابك. اضغط «تحديث حالة الحساب»."
      );
    }
    handleFirestoreError(err, OperationType.CREATE, path);
  }
}

// ==================== خدمات المدير الأساسي (قراءات عند الطلب + معاملات ذرية وسجل تدقيق) ====================

async function writeAuditLog(
  adminUser: User,
  action: string,
  targetTenantId: string,
  details: string,
  snapshots?: { beforeState?: string; afterState?: string }
): Promise<void> {
  const logId = makeSafeDocId("log");
  const path = `audit_logs/${logId}`;
  try {
    await setDoc(doc(db, "audit_logs", logId), {
      actorUid: adminUser.uid,
      actorEmail: sanitizeStr((adminUser.email || "").toLowerCase(), BLUEPRINT_LIMITS.emailMax),
      action: sanitizeStr(action, 80),
      targetTenantId: sanitizeStr(targetTenantId, BLUEPRINT_LIMITS.idMax),
      details: sanitizeStr(details, BLUEPRINT_LIMITS.adminNoteMax),
      beforeState: sanitizeStr(snapshots?.beforeState || "", BLUEPRINT_LIMITS.stateSnapMax),
      afterState: sanitizeStr(snapshots?.afterState || "", BLUEPRINT_LIMITS.stateSnapMax),
      createdAt: serverTimestamp(),
    });
  } catch (err) {
    handleFirestoreError(err, OperationType.CREATE, path);
  }
}

export async function fetchAllTenants(): Promise<TenantAccount[]> {
  const path = "tenants";
  try {
    const snap = await getDocs(query(collection(db, "tenants")));
    return snap.docs
      .map((d) => d.data() as TenantAccount)
      .sort((a, b) => (tsToMs(b.createdAt) || 0) - (tsToMs(a.createdAt) || 0));
  } catch (err) {
    handleFirestoreError(err, OperationType.LIST, path);
  }
}

export async function fetchAllActivationRequests(): Promise<ActivationRequestDoc[]> {
  const path = "activation_requests";
  try {
    const snap = await getDocs(query(collection(db, "activation_requests")));
    return snap.docs
      .map((d) => ({ id: d.id, ...(d.data() as Omit<ActivationRequestDoc, "id">) }))
      .sort((a, b) => (tsToMs(b.createdAt) || 0) - (tsToMs(a.createdAt) || 0));
  } catch (err) {
    handleFirestoreError(err, OperationType.LIST, path);
  }
}

export async function fetchAuditLogs(maxItems = 80): Promise<AuditLogDoc[]> {
  const path = "audit_logs";
  try {
    const snap = await getDocs(
      query(collection(db, "audit_logs"), orderBy("createdAt", "desc"), limit(maxItems))
    );
    return snap.docs.map((d) => ({ id: d.id, ...(d.data() as Omit<AuditLogDoc, "id">) }));
  } catch (err) {
    handleFirestoreError(err, OperationType.LIST, path);
  }
}

/**
 * تفعيل أو تجديد اشتراك مدفوع داخل معاملة ذرية بتوقيت خادمي موثوق (activatedAt: serverTimestamp + subscriptionDays).
 * لا يعتمد إطلاقاً على ساعة المتصفح، ويصفّر حقل activeUntil القديم لمنع أي تضارب أو تجاوز.
 */
export async function adminActivateTenant(
  adminUser: User,
  target: TenantAccount,
  opts: { planId: string; durationDays: AllowedSubscriptionDays; adminNote?: string }
): Promise<void> {
  if (!isAllowedSubscriptionDays(opts.durationDays)) {
    throw new Error("مدة الاشتراك غير مدعومة. المدد المعتمدة فقط: 30 أو 90 أو 365 يوماً.");
  }

  const path = `tenants/${target.ownerUid}`;
  const cleanPlan = sanitizeStr(opts.planId, BLUEPRINT_LIMITS.planIdMax) || "starter";
  if (cleanPlan === "trial" || cleanPlan === "owner_free") {
    throw new Error("لا يمكن تفعيل الاشتراك المدفوع على هذه الباقة.");
  }

  const note = sanitizeStr(
    opts.adminNote ?? `تفعيل عبر كليك (${opts.durationDays} يوم)`,
    BLUEPRINT_LIMITS.adminNoteMax
  );
  const logId = makeSafeDocId("log");

  try {
    await runTransaction(db, async (tx) => {
      const tenantRef = doc(db, "tenants", target.ownerUid);
      const snap = await tx.get(tenantRef);
      if (!snap.exists()) {
        throw new Error("لم يتم العثور على حساب الورشة.");
      }
      const prev = snap.data() as TenantAccount;
      const beforeState = summarizeTenantState(prev);
      const afterState = summarizeTenantState({
        ...prev,
        subscriptionStatus: "active",
        planId: cleanPlan,
        activatedAt: null,
        subscriptionDays: opts.durationDays,
        activeUntil: null,
      });

      tx.update(tenantRef, {
        subscriptionStatus: "active",
        planId: cleanPlan,
        activatedAt: serverTimestamp(),
        subscriptionDays: opts.durationDays,
        activeUntil: null,
        extraCustomTypesQuota: 0, // حزمة الأنواع الإضافية تُدفع مرة واحدة مع كل اشتراك جديد
        adminNote: note,
        updatedAt: serverTimestamp(),
      });

      tx.set(doc(db, "audit_logs", logId), {
        actorUid: adminUser.uid,
        actorEmail: sanitizeStr((adminUser.email || "").toLowerCase(), BLUEPRINT_LIMITS.emailMax),
        action: "activate_subscription",
        targetTenantId: target.ownerUid,
        details: sanitizeStr(
          `تفعيل ${prev.email} على باقة ${cleanPlan} لمدة ${opts.durationDays} يوم (بتوقيت الخادم)`,
          BLUEPRINT_LIMITS.adminNoteMax
        ),
        beforeState,
        afterState,
        createdAt: serverTimestamp(),
      });
    });
  } catch (err) {
    handleFirestoreError(err, OperationType.UPDATE, path);
  }
}

/** منح حصة أنواع مخصصة إضافية لورشة مشتركة على الباقة الأخيرة بما لا يتجاوز الحد الأقصى 10 أنواع إجمالاً */
export async function adminGrantExtraTypesQuota(
  adminUser: User,
  target: TenantAccount,
  deltaTypes: number
): Promise<void> {
  const path = `tenants/${target.ownerUid}`;
  const logId = makeSafeDocId("log");
  const safeDelta = Math.max(
    1,
    Math.min(LAUNCH_MAX_CUSTOM_TYPES, Math.round(Number(deltaTypes) || DEFAULT_EXTRA_TYPES_PACK_SIZE))
  );

  try {
    await runTransaction(db, async (tx) => {
      const tenantRef = doc(db, "tenants", target.ownerUid);
      const snap = await tx.get(tenantRef);
      if (!snap.exists()) {
        throw new Error("لم يتم العثور على حساب الورشة.");
      }
      const prev = snap.data() as TenantAccount;
      const planSnap =
        prev.planId && prev.planId !== "trial"
          ? await tx.get(doc(db, "plans", prev.planId))
          : null;
      const livePlan = planSnap?.exists() ? (planSnap.data() as SubscriptionPlan) : null;
      const resolved = getPlanDefaultsById(livePlan || { id: prev.planId });
      if (!resolved.allowExtraTypesAddon) {
        throw new Error("حزمة الأنواع الإضافية متاحة فقط للباقة الأخيرة (باقة الورش والمصانع).");
      }
      const baseMax = Math.max(0, Math.min(LAUNCH_MAX_CUSTOM_TYPES, resolved.maxCustomTypes));
      const curQuota = typeof prev.extraCustomTypesQuota === "number" ? prev.extraCustomTypesQuota : 0;
      const maxExtraAllowed = Math.max(0, LAUNCH_MAX_CUSTOM_TYPES - baseMax);
      if (curQuota >= maxExtraAllowed || baseMax + curQuota + safeDelta > LAUNCH_MAX_CUSTOM_TYPES) {
        throw new Error(
          `لا يمكن تجاوز الحد الأقصى الإجمالي للأنواع المخصصة (${LAUNCH_MAX_CUSTOM_TYPES} أنواع). الحصة الحالية: ${
            baseMax + curQuota
          }.`
        );
      }
      const nextQuota = curQuota + safeDelta;

      const beforeState = `${summarizeTenantState(prev)} | extraTypes=${curQuota}`;
      const afterState = `${summarizeTenantState(prev)} | extraTypes=${nextQuota}`;

      tx.update(tenantRef, {
        extraCustomTypesQuota: nextQuota,
        adminNote: sanitizeStr(
          `إضافة حزمة +${safeDelta} أنواع مخصصة للاشتراك الحالي (الإجمالي الإضافي: ${nextQuota})`,
          BLUEPRINT_LIMITS.adminNoteMax
        ),
        updatedAt: serverTimestamp(),
      });

      tx.set(doc(db, "audit_logs", logId), {
        actorUid: adminUser.uid,
        actorEmail: sanitizeStr((adminUser.email || "").toLowerCase(), BLUEPRINT_LIMITS.emailMax),
        action: "grant_extra_types",
        targetTenantId: target.ownerUid,
        details: sanitizeStr(
          `منح +${safeDelta} أنواع مخصصة للورشة ${prev.email} (الحصة الإضافية الآن ${nextQuota})`,
          BLUEPRINT_LIMITS.adminNoteMax
        ),
        beforeState,
        afterState,
        createdAt: serverTimestamp(),
      });
    });
  } catch (err) {
    if (
      err instanceof Error &&
      (err.message.includes("الحد الأقصى") || err.message.includes("متاحة فقط"))
    ) {
      throw err;
    }
    handleFirestoreError(err, OperationType.UPDATE, path);
  }
}

/**
 * تمديد الفترة التجريبية إدارياً بتوقيت خادمي موثوق (trialExtendedAt: serverTimestamp + trialExtensionDays).
 * لا يعتمد إطلاقاً على ساعة جهاز المدير أو serverNowMs، ولا يُسمح بتطبيقه على الحسابات المدفوعة أو الموقوفة،
 * مع الإبقاء على قيمة trialDays الأصلية (7 أيام) دون تعديل.
 */
export async function adminExtendTrial(
  adminUser: User,
  target: TenantAccount,
  extraDays: AllowedTrialExtensionDays
): Promise<void> {
  if (!isAllowedTrialExtensionDays(extraDays)) {
    throw new Error("مدة تمديد التجربة غير مدعومة. المدد المعتمدة فقط: 3 أو 7 أو 14 أو 30 يوماً.");
  }

  const path = `tenants/${target.ownerUid}`;
  const logId = makeSafeDocId("log");

  try {
    await runTransaction(db, async (tx) => {
      const tenantRef = doc(db, "tenants", target.ownerUid);
      const snap = await tx.get(tenantRef);
      if (!snap.exists()) {
        throw new Error("لم يتم العثور على حساب الورشة.");
      }
      const prev = snap.data() as TenantAccount;

      if (prev.subscriptionStatus === "suspended") {
        throw new Error("لا يمكن تمديد تجربة حساب موقوف إدارياً؛ يجب مراجعة حالة الإيقاف أولاً.");
      }

      const hasPaidHistory =
        prev.planId !== "trial" ||
        (prev.activatedAt !== undefined && prev.activatedAt !== null) ||
        (prev.subscriptionDays !== undefined && prev.subscriptionDays !== null) ||
        prev.activeUntil !== null;

      if (hasPaidHistory) {
        throw new Error(
          "لا يمكن تمديد التجربة المجانية لحساب لديه اشتراك مدفوع سابق أو حالي؛ يرجى استخدام أزرار تفعيل الباقة."
        );
      }

      const beforeState = summarizeTenantState(prev);
      const afterState = summarizeTenantState({
        ...prev,
        subscriptionStatus: "trialing",
        trialExtendedAt: null,
        trialExtensionDays: extraDays,
      });

      tx.update(tenantRef, {
        subscriptionStatus: "trialing",
        trialExtendedAt: serverTimestamp(),
        trialExtensionDays: extraDays,
        adminNote: sanitizeStr(`تمديد التجربة +${extraDays} يوم (بتوقيت الخادم)`, BLUEPRINT_LIMITS.adminNoteMax),
        updatedAt: serverTimestamp(),
      });

      tx.set(doc(db, "audit_logs", logId), {
        actorUid: adminUser.uid,
        actorEmail: sanitizeStr((adminUser.email || "").toLowerCase(), BLUEPRINT_LIMITS.emailMax),
        action: "extend_trial",
        targetTenantId: target.ownerUid,
        details: sanitizeStr(
          `تمديد تجربة ${prev.email} بمقدار ${extraDays} يوم اعتباراً من وقت الخادم`,
          BLUEPRINT_LIMITS.adminNoteMax
        ),
        beforeState,
        afterState,
        createdAt: serverTimestamp(),
      });
    });
  } catch (err) {
    if (
      err instanceof Error &&
      (err.message.includes("لا يمكن تمديد") || err.message.includes("مدة تمديد"))
    ) {
      throw err;
    }
    handleFirestoreError(err, OperationType.UPDATE, path);
  }
}

export async function adminSuspendTenant(
  adminUser: User,
  target: TenantAccount,
  reason: string
): Promise<void> {
  const path = `tenants/${target.ownerUid}`;
  const logId = makeSafeDocId("log");
  const cleanReason = sanitizeStr(reason || "تم إيقاف الحساب من الإدارة", BLUEPRINT_LIMITS.adminNoteMax);

  try {
    await runTransaction(db, async (tx) => {
      const tenantRef = doc(db, "tenants", target.ownerUid);
      const snap = await tx.get(tenantRef);
      if (!snap.exists()) {
        throw new Error("لم يتم العثور على حساب الورشة.");
      }
      const prev = snap.data() as TenantAccount;
      const beforeState = summarizeTenantState(prev);
      const afterState = summarizeTenantState({ ...prev, subscriptionStatus: "suspended" });

      tx.update(tenantRef, {
        subscriptionStatus: "suspended",
        adminNote: cleanReason,
        updatedAt: serverTimestamp(),
      });

      tx.set(doc(db, "audit_logs", logId), {
        actorUid: adminUser.uid,
        actorEmail: sanitizeStr((adminUser.email || "").toLowerCase(), BLUEPRINT_LIMITS.emailMax),
        action: "suspend_tenant",
        targetTenantId: target.ownerUid,
        details: sanitizeStr(`إيقاف حساب ${prev.email}: ${cleanReason}`, BLUEPRINT_LIMITS.adminNoteMax),
        beforeState,
        afterState,
        createdAt: serverTimestamp(),
      });
    });
  } catch (err) {
    handleFirestoreError(err, OperationType.UPDATE, path);
  }
}

/**
 * إعادة تفعيل حساب موقوف بالاعتماد الحصري على تحقق قواعد Firestore ووقت الخادم (request.time).
 * لا يستخدم ساعة المتصفح أو serverNowMs أبداً، ولا يعدّل activatedAt أو subscriptionDays أو activeUntil،
 * ويرفض إعادة تفعيل أي اشتراك أو تجربة منتهية الصلاحية حسب وقت الخادم.
 */
export async function adminReactivateTenant(
  adminUser: User,
  target: TenantAccount
): Promise<void> {
  const path = `tenants/${target.ownerUid}`;
  const logId = makeSafeDocId("log");
  let attemptedIsPaid = false;

  try {
    await runTransaction(db, async (tx) => {
      const tenantRef = doc(db, "tenants", target.ownerUid);
      const snap = await tx.get(tenantRef);
      if (!snap.exists()) {
        throw new Error("لم يتم العثور على حساب الورشة.");
      }
      const prev = snap.data() as TenantAccount;
      if (prev.subscriptionStatus !== "suspended") {
        throw new Error("هذا الحساب غير موقوف حالياً.");
      }

      const { primaryStatus, isPaidAccount } = resolveServerVerifiedStatusCandidates(prev);
      attemptedIsPaid = isPaidAccount;

      const beforeState = summarizeTenantState(prev);
      const afterState = summarizeTenantState({ ...prev, subscriptionStatus: primaryStatus });

      tx.update(tenantRef, {
        subscriptionStatus: primaryStatus,
        adminNote: "تمت إعادة تفعيل الحساب من الإدارة",
        updatedAt: serverTimestamp(),
      });

      tx.set(doc(db, "audit_logs", logId), {
        actorUid: adminUser.uid,
        actorEmail: sanitizeStr((adminUser.email || "").toLowerCase(), BLUEPRINT_LIMITS.emailMax),
        action: "reactivate_tenant",
        targetTenantId: target.ownerUid,
        details: sanitizeStr(
          `إعادة تفعيل حساب ${prev.email} (الحالة المتحققة من الخادم: ${primaryStatus})`,
          BLUEPRINT_LIMITS.adminNoteMax
        ),
        beforeState,
        afterState,
        createdAt: serverTimestamp(),
      });
    });
  } catch (err) {
    if (err instanceof Error && err.message.includes("غير موقوف")) {
      throw err;
    }
    if (isFirestorePermissionDenied(err)) {
      throw new Error(
        attemptedIsPaid
          ? "انتهت مدة الاشتراك المدفوع لهذا الحساب حسب توقيت الخادم؛ لا يمكن إعادة تفعيله بدون تجديد جديد."
          : "انتهت الفترة التجريبية لهذا الحساب حسب توقيت الخادم؛ يرجى تفعيل باقة مدفوعة أو تمديد التجربة."
      );
    }
    handleFirestoreError(err, OperationType.UPDATE, path);
  }
}

/**
 * مراجعة طلب تفعيل CliQ داخل معاملة ذرية واحدة:
 * تمنع الموافقة المزدوجة على نفس الطلب، وتحدّث الطلب + الاشتراك + سجل التدقيق ذرياً
 * بالاعتماد الحصري على توقيت الخادم (request.time) دون أي اعتماد على ساعة جهاز المدير.
 */
export async function adminReviewActivationRequest(
  adminUser: User,
  req: ActivationRequestDoc,
  decision: "approved" | "rejected",
  durationDays: AllowedSubscriptionDays
): Promise<void> {
  return adminReviewActivationRequestWithDb(db, adminUser, req, decision, durationDays);
}

/**
 * النواة الذرية لمراجعة طلب تفعيل CliQ مع إمكانية تمرير نسخة Firestore (للاختبار الفعلي على المحاكي):
 * - تنفّذ جميع قراءات المعاملة (tx.get) قبل أي كتابة (tx.update/tx.set).
 * - عند رفض طلب قديم غير مربوط بمؤشر مع وجود طلب اشتراك أحدث مربوط بحالة pending:
 *   لا تغيّر subscriptionStatus عن pending_payment ولا تمسح مؤشر الطلب الأحدث!
 * - تفك القفل الذري فقط للطلب المطابق، وتحافظ على الذرية مع سجل audit_logs في المسارين الرئيسي وfallback.
 */
export async function adminReviewActivationRequestWithDb(
  firestoreDb: Firestore,
  adminUser: Pick<User, "uid" | "email">,
  req: ActivationRequestDoc,
  decision: "approved" | "rejected",
  durationDays: AllowedSubscriptionDays
): Promise<void> {
  const reqPath = `activation_requests/${req.id}`;
  const logId = makeSafeDocId("log");

  try {
    await runTransaction(firestoreDb, async (tx) => {
      const reqRef = doc(firestoreDb, "activation_requests", req.id);
      const tenantRef = doc(firestoreDb, "tenants", req.tenantId);

      // المرحلة 1: جميع القراءات أولاً (Read-Before-Write)
      const [reqSnap, tenantSnap] = await Promise.all([tx.get(reqRef), tx.get(tenantRef)]);
      if (!reqSnap.exists()) {
        throw new Error("لم يتم العثور على طلب الدفع.");
      }
      const liveReq = reqSnap.data() as Omit<ActivationRequestDoc, "id">;
      if (liveReq.status !== "pending") {
        throw new Error("تمت معالجة هذا الطلب مسبقاً ولا يمكن تأكيده أو تغييره مرتين.");
      }

      const prevTenant = tenantSnap.exists() ? (tenantSnap.data() as TenantAccount) : null;
      const isExtraAddon = liveReq.requestType === "extra_types_addon";

      let livePlan: SubscriptionPlan | null = null;
      if (prevTenant && decision === "approved" && isExtraAddon && prevTenant.planId && prevTenant.planId !== "trial") {
        const planSnap = await tx.get(doc(firestoreDb, "plans", prevTenant.planId));
        livePlan = planSnap.exists() ? (planSnap.data() as SubscriptionPlan) : null;
      }

      // عند رفض طلب اشتراك مختلف عن المؤشر المربوط حالياً: نتحقق من الطلب المربوط قبل أي كتابة
      let hasOtherActiveLockedSub = false;
      if (prevTenant && decision === "rejected" && !isExtraAddon) {
        const currentSubPtr = (prevTenant.pendingSubRequestId || "").trim();
        if (currentSubPtr && currentSubPtr !== req.id) {
          const lockedSubSnap = await tx.get(doc(firestoreDb, "activation_requests", currentSubPtr));
          // نهج fail-closed: إذا كان الطلب المربوط مفقوداً أو ما زال pending، نُبقي الحالة pending_payment والمؤشر دون مساس
          hasOtherActiveLockedSub =
            !lockedSubSnap.exists() || lockedSubSnap.data()?.status === "pending";
        }
      }

      // المرحلة 2: الكتابات الذرية (طلب التفعيل + المستأجر + سجل التدقيق)
      tx.update(reqRef, {
        status: decision,
        reviewedBy: adminUser.uid,
        updatedAt: serverTimestamp(),
      });

      if (prevTenant) {
        const beforeState = summarizeTenantState(prevTenant);

        if (decision === "approved") {
          if (isExtraAddon) {
            const resolved = getPlanDefaultsById(livePlan || { id: prevTenant.planId });
            const baseMax = Math.max(0, Math.min(LAUNCH_MAX_CUSTOM_TYPES, resolved.maxCustomTypes));
            const curQuota =
              typeof prevTenant.extraCustomTypesQuota === "number" ? prevTenant.extraCustomTypesQuota : 0;
            const addedCount = Math.max(
              1,
              Math.min(
                LAUNCH_MAX_CUSTOM_TYPES,
                Math.round(Number(liveReq.extraTypesCount) || DEFAULT_EXTRA_TYPES_PACK_SIZE)
              )
            );
            if (!resolved.allowExtraTypesAddon || baseMax + curQuota + addedCount > LAUNCH_MAX_CUSTOM_TYPES) {
              throw new Error(
                `لا يمكن اعتماد الحزمة لأن الإجمالي سيتجاوز الحد الأقصى للأنواع المخصصة (${LAUNCH_MAX_CUSTOM_TYPES} أنواع).`
              );
            }
            const nextQuota = curQuota + addedCount;

            const clearAddonLock = prevTenant.pendingAddonRequestId === req.id;

            tx.update(tenantRef, {
              extraCustomTypesQuota: nextQuota,
              ...(clearAddonLock ? { pendingAddonRequestId: "" } : {}),
              adminNote: sanitizeStr(
                `تأكيد دفع حزمة +${addedCount} أنواع مخصصة #${req.id.slice(-6)}`,
                BLUEPRINT_LIMITS.adminNoteMax
              ),
              updatedAt: serverTimestamp(),
            });

            tx.set(doc(firestoreDb, "audit_logs", logId), {
              actorUid: adminUser.uid,
              actorEmail: sanitizeStr((adminUser.email || "").toLowerCase(), BLUEPRINT_LIMITS.emailMax),
              action: "approve_extra_types_addon",
              targetTenantId: req.tenantId,
              details: sanitizeStr(
                `تأكيد دفع كليك لحزمة +${addedCount} أنواع مخصصة للورشة ${liveReq.email} (الإجمالي الإضافي ${nextQuota})`,
                BLUEPRINT_LIMITS.adminNoteMax
              ),
              beforeState: `${beforeState} | extraTypes=${curQuota}`,
              afterState: `${beforeState} | extraTypes=${nextQuota}`,
              createdAt: serverTimestamp(),
            });
          } else {
            if (!isAllowedSubscriptionDays(durationDays)) {
              throw new Error("مدة الاشتراك غير مدعومة. المدد المعتمدة فقط: 30 أو 90 أو 365 يوماً.");
            }
            const cleanPlan = sanitizeStr(liveReq.planId, BLUEPRINT_LIMITS.planIdMax) || "starter";
            if (cleanPlan === "trial" || cleanPlan === "owner_free") {
              throw new Error("لا يمكن اعتماد الاشتراك المدفوع على هذه الباقة.");
            }

            const clearSubLock = prevTenant.pendingSubRequestId === req.id;

            tx.update(tenantRef, {
              subscriptionStatus: "active",
              planId: cleanPlan,
              activatedAt: serverTimestamp(),
              subscriptionDays: durationDays,
              activeUntil: null,
              extraCustomTypesQuota: 0,
              ...(clearSubLock ? { pendingSubRequestId: "" } : {}),
              adminNote: sanitizeStr(
                `تأكيد دفع كليك #${req.id.slice(-6)} (${durationDays} يوم)`,
                BLUEPRINT_LIMITS.adminNoteMax
              ),
              updatedAt: serverTimestamp(),
            });

            const afterState = summarizeTenantState({
              ...prevTenant,
              subscriptionStatus: "active",
              planId: cleanPlan,
              activatedAt: null,
              subscriptionDays: durationDays,
              activeUntil: null,
            });

            tx.set(doc(firestoreDb, "audit_logs", logId), {
              actorUid: adminUser.uid,
              actorEmail: sanitizeStr((adminUser.email || "").toLowerCase(), BLUEPRINT_LIMITS.emailMax),
              action: "approve_payment_request",
              targetTenantId: req.tenantId,
              details: sanitizeStr(
                `تأكيد دفع كليك للورشة ${liveReq.email} على باقة ${cleanPlan} لمدة ${durationDays} يوم (بتوقيت الخادم)`,
                BLUEPRINT_LIMITS.adminNoteMax
              ),
              beforeState,
              afterState,
              createdAt: serverTimestamp(),
            });
          }
        } else {
          // مسار الرفض: فك القفل الذري فقط للطلب المطابق، وعدم تغيير subscriptionStatus من pending_payment إذا كان هناك طلب اشتراك أحدث مربوط وحالته pending
          const clearSubLock = !isExtraAddon && prevTenant.pendingSubRequestId === req.id;
          const clearAddonLock = isExtraAddon && prevTenant.pendingAddonRequestId === req.id;
          const canExitPendingPayment = clearSubLock || !hasOtherActiveLockedSub;
          let nextStatus = prevTenant.subscriptionStatus;

          if (!isExtraAddon && prevTenant.subscriptionStatus === "pending_payment" && canExitPendingPayment) {
            const { primaryStatus } = resolveServerVerifiedStatusCandidates(prevTenant);
            nextStatus = primaryStatus;
            tx.update(tenantRef, {
              subscriptionStatus: nextStatus,
              ...(clearSubLock ? { pendingSubRequestId: "" } : {}),
              adminNote: sanitizeStr(`تم رفض طلب الدفع #${req.id.slice(-6)}`, BLUEPRINT_LIMITS.adminNoteMax),
              updatedAt: serverTimestamp(),
            });
          } else if (clearSubLock) {
            tx.update(tenantRef, {
              pendingSubRequestId: "",
              adminNote: sanitizeStr(`تم رفض طلب التجديد #${req.id.slice(-6)}`, BLUEPRINT_LIMITS.adminNoteMax),
              updatedAt: serverTimestamp(),
            });
          } else if (clearAddonLock) {
            tx.update(tenantRef, {
              pendingAddonRequestId: "",
              adminNote: sanitizeStr(`تم رفض طلب حزمة الأنواع #${req.id.slice(-6)}`, BLUEPRINT_LIMITS.adminNoteMax),
              updatedAt: serverTimestamp(),
            });
          }

          const afterState = summarizeTenantState({
            ...prevTenant,
            subscriptionStatus: nextStatus,
          });

          tx.set(doc(firestoreDb, "audit_logs", logId), {
            actorUid: adminUser.uid,
            actorEmail: sanitizeStr((adminUser.email || "").toLowerCase(), BLUEPRINT_LIMITS.emailMax),
            action: "reject_payment_request",
            targetTenantId: req.tenantId,
            details: sanitizeStr(
              `رفض طلب دفع ${liveReq.email} (${liveReq.planId})`,
              BLUEPRINT_LIMITS.adminNoteMax
            ),
            beforeState,
            afterState,
            createdAt: serverTimestamp(),
          });
        }
      } else {
        tx.set(doc(firestoreDb, "audit_logs", logId), {
          actorUid: adminUser.uid,
          actorEmail: sanitizeStr((adminUser.email || "").toLowerCase(), BLUEPRINT_LIMITS.emailMax),
          action: decision === "approved" ? "approve_payment_request" : "reject_payment_request",
          targetTenantId: req.tenantId,
          details: sanitizeStr(
            `${decision === "approved" ? "قبول" : "رفض"} طلب تفعيل ${liveReq.email}`,
            BLUEPRINT_LIMITS.adminNoteMax
          ),
          beforeState: "",
          afterState: "",
          createdAt: serverTimestamp(),
        });
      }
    });
  } catch (err) {
    if (err instanceof Error && err.message.includes("معالجة هذا الطلب مسبقاً")) {
      throw err;
    }

    // عند رفض طلب دفع لحساب pending_payment ورفض قواعد Firestore استعادة الحالة الفعّالة (لأن الخادم أثبت انتهاء المدة):
    // ننفذ معاملة ذرية نظيفة تضبط الحالة إلى expired (فقط إذا لم يكن هناك طلب اشتراك أحدث مربوط بحالة pending) وتفك قفل الطلب المطابق فقط.
    if (decision === "rejected" && isFirestorePermissionDenied(err)) {
      const fallbackLogId = makeSafeDocId("log");
      try {
        await runTransaction(firestoreDb, async (tx) => {
          const reqRef = doc(firestoreDb, "activation_requests", req.id);
          const tenantRef = doc(firestoreDb, "tenants", req.tenantId);

          // المرحلة 1: جميع القراءات أولاً (Read-Before-Write)
          const [reqSnap, tenantSnap] = await Promise.all([tx.get(reqRef), tx.get(tenantRef)]);
          if (!reqSnap.exists()) {
            throw new Error("لم يتم العثور على طلب الدفع.");
          }
          const liveReq = reqSnap.data() as Omit<ActivationRequestDoc, "id">;
          if (liveReq.status !== "pending") {
            throw new Error("تمت معالجة هذا الطلب مسبقاً ولا يمكن تأكيده أو تغييره مرتين.");
          }

          const prevTenant = tenantSnap.exists() ? (tenantSnap.data() as TenantAccount) : null;
          const isExtraAddon = liveReq.requestType === "extra_types_addon";

          let hasOtherActiveLockedSub = false;
          if (prevTenant && !isExtraAddon) {
            const currentSubPtr = (prevTenant.pendingSubRequestId || "").trim();
            if (currentSubPtr && currentSubPtr !== req.id) {
              const lockedSubSnap = await tx.get(doc(firestoreDb, "activation_requests", currentSubPtr));
              hasOtherActiveLockedSub =
                !lockedSubSnap.exists() || lockedSubSnap.data()?.status === "pending";
            }
          }

          // المرحلة 2: الكتابات الذرية
          tx.update(reqRef, {
            status: "rejected",
            reviewedBy: adminUser.uid,
            updatedAt: serverTimestamp(),
          });

          if (prevTenant) {
            const beforeState = summarizeTenantState(prevTenant);
            const clearSubLock = !isExtraAddon && prevTenant.pendingSubRequestId === req.id;
            const clearAddonLock = isExtraAddon && prevTenant.pendingAddonRequestId === req.id;
            const canExitPendingPayment = clearSubLock || !hasOtherActiveLockedSub;
            let nextStatus = prevTenant.subscriptionStatus;

            if (!isExtraAddon && prevTenant.subscriptionStatus === "pending_payment" && canExitPendingPayment) {
              nextStatus = "expired";
              tx.update(tenantRef, {
                subscriptionStatus: "expired",
                ...(clearSubLock ? { pendingSubRequestId: "" } : {}),
                adminNote: sanitizeStr(`تم رفض طلب الدفع #${req.id.slice(-6)}`, BLUEPRINT_LIMITS.adminNoteMax),
                updatedAt: serverTimestamp(),
              });
            } else if (clearSubLock) {
              tx.update(tenantRef, {
                pendingSubRequestId: "",
                adminNote: sanitizeStr(`تم رفض طلب التجديد #${req.id.slice(-6)}`, BLUEPRINT_LIMITS.adminNoteMax),
                updatedAt: serverTimestamp(),
              });
            } else if (clearAddonLock) {
              tx.update(tenantRef, {
                pendingAddonRequestId: "",
                adminNote: sanitizeStr(`تم رفض طلب حزمة الأنواع #${req.id.slice(-6)}`, BLUEPRINT_LIMITS.adminNoteMax),
                updatedAt: serverTimestamp(),
              });
            }

            const afterState = summarizeTenantState({
              ...prevTenant,
              subscriptionStatus: nextStatus,
            });

            tx.set(doc(firestoreDb, "audit_logs", fallbackLogId), {
              actorUid: adminUser.uid,
              actorEmail: sanitizeStr((adminUser.email || "").toLowerCase(), BLUEPRINT_LIMITS.emailMax),
              action: "reject_payment_request",
              targetTenantId: req.tenantId,
              details: sanitizeStr(
                `رفض طلب دفع ${liveReq.email} (${liveReq.planId})`,
                BLUEPRINT_LIMITS.adminNoteMax
              ),
              beforeState,
              afterState,
              createdAt: serverTimestamp(),
            });
          }
        });
        return;
      } catch (fallbackErr) {
        if (fallbackErr instanceof Error && fallbackErr.message.includes("معالجة هذا الطلب مسبقاً")) {
          throw fallbackErr;
        }
        handleFirestoreError(fallbackErr, OperationType.UPDATE, reqPath);
      }
    }

    handleFirestoreError(err, OperationType.UPDATE, reqPath);
  }
}

/** حفظ باقة الاشتراك وسجل التدقيق داخل معاملة Firestore ذرية واحدة */
export async function adminSavePlan(
  adminUser: User,
  plan: SubscriptionPlan
): Promise<void> {
  const safeId = sanitizeStr(plan.id, BLUEPRINT_LIMITS.planIdMax).replace(/[^a-zA-Z0-9_\-]/g, "");
  const path = `plans/${safeId}`;
  const cleanFeatures = (plan.features || [])
    .map((f) => sanitizeStr(f, 140))
    .filter(Boolean)
    .slice(0, 12);

  const defaults = getPlanDefaultsById(plan);
  const maxCustomTypes = Math.max(
    -1,
    Math.min(LAUNCH_MAX_CUSTOM_TYPES, Math.round(defaults.maxCustomTypes))
  );
  const maxCustomFieldsPerType = Math.max(-1, Math.min(500, Math.round(defaults.maxCustomFieldsPerType)));
  const allowExtraTypesAddon = Boolean(defaults.allowExtraTypesAddon);
  const extraTypesPackSize = allowExtraTypesAddon
    ? Math.max(
        1,
        Math.min(
          LAUNCH_MAX_CUSTOM_TYPES,
          Math.round(defaults.extraTypesPackSize || DEFAULT_EXTRA_TYPES_PACK_SIZE)
        )
      )
    : 0;
  const extraTypesPackPriceJod = allowExtraTypesAddon
    ? Math.max(0, Math.min(10000, Number(defaults.extraTypesPackPriceJod ?? DEFAULT_EXTRA_TYPES_PACK_PRICE_JOD) || 0))
    : 0;

  const nextPlanData = {
    id: safeId,
    name: sanitizeStr(plan.name, 80) || safeId,
    priceLabel: sanitizeStr(plan.priceLabel, 60) || `${plan.priceMonthlyJod} دينار / شهرياً`,
    priceMonthlyJod: Math.max(0, Math.min(10000, Number(plan.priceMonthlyJod) || 0)),
    maxProjects: Math.max(-1, Math.min(100000, Math.round(Number(plan.maxProjects) || 0))),
    allowExport: Boolean(plan.allowExport),
    allowCustomTypes: maxCustomTypes !== 0,
    maxCustomTypes,
    maxCustomFieldsPerType,
    allowExtraTypesAddon,
    extraTypesPackSize,
    extraTypesPackPriceJod,
    active: Boolean(plan.active),
    sortOrder: Math.max(0, Math.min(100, Math.round(Number(plan.sortOrder) || 0))),
    features: cleanFeatures,
  };

  const logId = makeSafeDocId("log");
  try {
    await runTransaction(db, async (tx) => {
      const planRef = doc(db, "plans", safeId);
      const prevSnap = await tx.get(planRef);
      const prev = prevSnap.exists() ? (prevSnap.data() as Partial<SubscriptionPlan>) : null;

      const beforeState = prev
        ? sanitizeStr(
            JSON.stringify({
              name: prev.name || "",
              price: prev.priceMonthlyJod ?? 0,
              maxProjects: prev.maxProjects ?? 0,
              maxCustomTypes: prev.maxCustomTypes ?? 0,
              maxCustomFieldsPerType: prev.maxCustomFieldsPerType ?? 0,
              active: Boolean(prev.active),
            }),
            BLUEPRINT_LIMITS.stateSnapMax
          )
        : "";

      const afterState = sanitizeStr(
        JSON.stringify({
          name: nextPlanData.name,
          price: nextPlanData.priceMonthlyJod,
          maxProjects: nextPlanData.maxProjects,
          maxCustomTypes: nextPlanData.maxCustomTypes,
          maxCustomFieldsPerType: nextPlanData.maxCustomFieldsPerType,
          active: nextPlanData.active,
        }),
        BLUEPRINT_LIMITS.stateSnapMax
      );

      tx.set(planRef, {
        ...nextPlanData,
        updatedAt: serverTimestamp(),
      });

      tx.set(doc(db, "audit_logs", logId), {
        actorUid: adminUser.uid,
        actorEmail: sanitizeStr((adminUser.email || "").toLowerCase(), BLUEPRINT_LIMITS.emailMax),
        action: "save_plan",
        targetTenantId: sanitizeStr(safeId, BLUEPRINT_LIMITS.idMax),
        details: sanitizeStr(
          `تحديث باقة ${nextPlanData.name} (أنواع مخصصة: ${maxCustomTypes}، علاقات/نوع: ${maxCustomFieldsPerType})`,
          BLUEPRINT_LIMITS.adminNoteMax
        ),
        beforeState,
        afterState,
        createdAt: serverTimestamp(),
      });
    });
    cachedPlans = null;
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, path);
  }
}

/**
 * حفظ الإعدادات العامة (كليك وواتساب فقط) وسجل التدقيق داخل معاملة Firestore ذرية واحدة.
 * مدة التجربة المجانية مثبتة على 7 أيام (DEFAULT_TRIAL_DAYS) ولا تُقبل أي قيمة أخرى من العميل.
 */
export async function adminSavePlatformConfig(
  adminUser: User,
  cfg: PlatformConfig
): Promise<void> {
  const path = "config/platform";
  const nextCfg = {
    whatsappPhone:
      sanitizeStr(cfg.whatsappPhone, BLUEPRINT_LIMITS.phoneMax) ||
      DEFAULT_PLATFORM_CONFIG.whatsappPhone,
    cliqAlias: sanitizeStr(cfg.cliqAlias, 100),
    cliqBankName: sanitizeStr(cfg.cliqBankName, 100),
    cliqHolderName: sanitizeStr(cfg.cliqHolderName, 120),
    trialDaysDefault: DEFAULT_TRIAL_DAYS,
    supportNote: sanitizeStr(cfg.supportNote, BLUEPRINT_LIMITS.adminNoteMax),
  };

  const logId = makeSafeDocId("log");
  try {
    await runTransaction(db, async (tx) => {
      const cfgRef = doc(db, "config", "platform");
      const prevSnap = await tx.get(cfgRef);
      const prev = prevSnap.exists() ? (prevSnap.data() as Partial<PlatformConfig>) : null;

      const beforeState = prev
        ? sanitizeStr(
            JSON.stringify({
              whatsappPhone: prev.whatsappPhone || "",
              cliqAlias: prev.cliqAlias || "",
              cliqBankName: prev.cliqBankName || "",
              trialDaysDefault: prev.trialDaysDefault ?? DEFAULT_TRIAL_DAYS,
            }),
            BLUEPRINT_LIMITS.stateSnapMax
          )
        : "";

      const afterState = sanitizeStr(
        JSON.stringify({
          whatsappPhone: nextCfg.whatsappPhone,
          cliqAlias: nextCfg.cliqAlias,
          cliqBankName: nextCfg.cliqBankName,
          trialDaysDefault: DEFAULT_TRIAL_DAYS,
        }),
        BLUEPRINT_LIMITS.stateSnapMax
      );

      tx.set(cfgRef, {
        ...nextCfg,
        updatedBy: adminUser.uid,
        updatedAt: serverTimestamp(),
      });

      tx.set(doc(db, "audit_logs", logId), {
        actorUid: adminUser.uid,
        actorEmail: sanitizeStr((adminUser.email || "").toLowerCase(), BLUEPRINT_LIMITS.emailMax),
        action: "update_platform_config",
        targetTenantId: "platform",
        details: sanitizeStr(
          `تحديث إعدادات كليك وواتساب (${nextCfg.whatsappPhone})`,
          BLUEPRINT_LIMITS.adminNoteMax
        ),
        beforeState,
        afterState,
        createdAt: serverTimestamp(),
      });
    });
    cachedPlatformConfig = null;
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, path);
  }
}

export const PASSWORD_RESET_TTL_MS = 10 * 60 * 1000; // 10 دقائق

export async function sendPasswordResetSafe(email: string): Promise<void> {
  auth.languageCode = "ar";
  const cleanEmail = email.trim();
  const now = Date.now();
  const actionCodeSettings = {
    url: `${window.location.origin}/?resetSentAt=${now}&resetExpiresAt=${now + PASSWORD_RESET_TTL_MS}`,
    handleCodeInApp: false,
  };
  try {
    await sendPasswordResetEmail(auth, cleanEmail, actionCodeSettings);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (msg.includes("unauthorized-continue-uri") || msg.includes("invalid-continue-uri")) {
      await sendPasswordResetEmail(auth, cleanEmail);
      return;
    }
    throw err;
  }
}

export async function adminSendPasswordResetLink(
  adminUser: User,
  target: TenantAccount
): Promise<void> {
  await sendPasswordResetSafe(target.email);
  await writeAuditLog(
    adminUser,
    "send_password_reset",
    target.ownerUid,
    `إرسال رابط إعادة تعيين كلمة المرور إلى ${target.email}`
  );
}

/**
 * إنشاء حساب دخول بالبريد وكلمة المرور من لوحة المدير مع إرسال رسالة التوثيق تلقائياً.
 * التزاماً بسياسة الأمان: لا يُنشأ tenant ولا تبدأ التجربة إلا بعد توثيق العميل لبريده الإلكتروني.
 */
export async function adminCreateWorkshopAccount(
  adminUser: User,
  params: {
    workshopName: string;
    email: string;
    phone: string;
    password: string;
    planId: string;
    durationDays: number | null;
  }
): Promise<{ uid: string; email: string }> {
  const cleanEmail = sanitizeStr(params.email, BLUEPRINT_LIMITS.emailMax).toLowerCase();
  const cleanName = sanitizeStr(params.workshopName, BLUEPRINT_LIMITS.nameMax) || "ورشة جديدة";
  const secondaryName = `admin_create_${Date.now()}`;
  const secondarySession = createSecondaryAuthSession(secondaryName);

  try {
    const secAuth = secondarySession.secondaryAuth;
    secAuth.languageCode = "ar";
    const cred = await createUserWithEmailAndPassword(secAuth, cleanEmail, params.password);
    await updateProfile(cred.user, { displayName: cleanName });
    try {
      await sendEmailVerification(cred.user);
    } catch {
      // يمكن للعميل إعادة إرسال رسالة التوثيق من شاشة التوثيق عند أول دخول
    }

    const newUid = cred.user.uid;
    await signOut(secAuth);
    await secondarySession.cleanup();

    await writeAuditLog(
      adminUser,
      "create_workshop_manual",
      newUid,
      `إنشاء حساب دخول للورشة ${cleanName} (${cleanEmail}) وإرسال رسالة توثيق البريد`
    );

    return { uid: newUid, email: cleanEmail };
  } catch (err) {
    try {
      await secondarySession.cleanup();
    } catch {
      // تجاهل أخطاء التنظيف
    }
    throw err;
  }
}

export async function sendOwnPasswordReset(email: string): Promise<void> {
  await sendPasswordResetSafe(email);
}

export async function linkPasswordToAccount(
  user: User,
  newPassword: string
): Promise<void> {
  if (!user.email) throw new Error("لا يوجد بريد إلكتروني مرتبط بالحساب.");
  const credential = EmailAuthProvider.credential(user.email, newPassword);
  try {
    await linkWithCredential(user, credential);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (msg.includes("requires-recent-login")) {
      await reauthenticateWithPopup(user, googleProvider);
      await linkWithCredential(user, credential);
      return;
    }
    throw err;
  }
}

export async function changeOwnPassword(
  user: User,
  currentPassword: string,
  newPassword: string
): Promise<void> {
  if (!user.email) throw new Error("لا يوجد بريد إلكتروني مرتبط بالحساب.");
  const credential = EmailAuthProvider.credential(user.email, currentPassword);
  await reauthenticateWithCredential(user, credential);
  await updatePassword(user, newPassword);
}

export async function verifyInAppResetCode(oobCode: string): Promise<string> {
  return verifyPasswordResetCode(auth, oobCode);
}

export async function confirmInAppPasswordReset(
  oobCode: string,
  newPassword: string
): Promise<void> {
  await confirmPasswordReset(auth, oobCode, newPassword);
}

export type MigrationAdminActor = Pick<User, "uid" | "email" | "emailVerified">;

type MigrationHookOp = "reconcile" | "clear_orphan" | "resolve_stale_pending_payment";

interface MigrationInternalTestHooks {
  beforeCommit?: (op: MigrationHookOp, tenantId: string) => void;
  afterCommitBeforeVerify?: (
    op: MigrationHookOp,
    tenantId: string,
    auditLogId: string | null
  ) => Promise<void> | void;
}

let activeNodeMigrationTestHooks: MigrationInternalTestHooks | null = null;

function isMigrationTestHookEnv(): boolean {
  return (
    typeof window === "undefined" &&
    typeof process !== "undefined" &&
    process.env?.SHUBBAKI_MIGRATION_TEST_HOOKS === "1"
  );
}

/**
 * آلية معزولة لاختبارات Node/Emulator فقط لحقن أعطال منتصف المعاملة أو ما بعد الاعتماد؛
 * مرفوضة تلقائياً ولا يمكن تفعيلها نهائياً في التشغيل العادي أو المتصفح.
 */
export function __setMigrationTestHooksForNodeTestsOnly(
  hooks: MigrationInternalTestHooks | null
): void {
  if (!isMigrationTestHookEnv()) {
    throw new Error("آلية اختبار الهجرة معطّلة وممنوعة خارج بيئة الاختبار المعزولة.");
  }
  activeNodeMigrationTestHooks = hooks;
}

function invokeMigrationBeforeCommitHook(op: MigrationHookOp, tenantId: string): void {
  if (!isMigrationTestHookEnv() || !activeNodeMigrationTestHooks?.beforeCommit) return;
  activeNodeMigrationTestHooks.beforeCommit(op, tenantId);
}

async function invokeMigrationAfterCommitBeforeVerifyHook(
  op: MigrationHookOp,
  tenantId: string,
  auditLogId: string | null
): Promise<void> {
  if (!isMigrationTestHookEnv() || !activeNodeMigrationTestHooks?.afterCommitBeforeVerify) return;
  await activeNodeMigrationTestHooks.afterCommitBeforeVerify(op, tenantId, auditLogId);
}

/**
 * حراسة صلاحيات المالك الإداري داخل طبقة الخدمة لجميع عمليات الهجرة والتحقق البعدي:
 * لا تعتمد على الواجهة أو شروط العرض، وترفض غير المدير والبريد غير الموثّق قبل أي قراءة أو تخطي.
 */
function assertVerifiedOwnerAdmin(
  adminUser: Partial<MigrationAdminActor> | null | undefined,
  opts?: { enforceLiveAuthMatch?: boolean }
): { uid: string; email: string } {
  const uid = sanitizeStr(adminUser?.uid || "", BLUEPRINT_LIMITS.idMax);
  const email = sanitizeStr((adminUser?.email || "").toLowerCase(), BLUEPRINT_LIMITS.emailMax);
  const emailVerified = adminUser?.emailVerified === true;

  if (!uid || !email || !isOwnerAdminEmail(email)) {
    throw new MigrationOperationError(
      "PERMISSION_DENIED",
      "هذه العملية محصورة بالمالك الإداري المصرّح له فقط.",
      false
    );
  }
  if (!emailVerified) {
    throw new MigrationOperationError(
      "PERMISSION_DENIED",
      "يجب توثيق البريد الإلكتروني لحساب المدير قبل تنفيذ أي عملية تسوية أو تحقق.",
      false
    );
  }
  if (opts?.enforceLiveAuthMatch) {
    const liveUser = auth.currentUser;
    if (
      !liveUser ||
      liveUser.uid !== uid ||
      !liveUser.emailVerified ||
      !isOwnerAdminEmail(liveUser.email)
    ) {
      throw new MigrationOperationError(
        "PERMISSION_DENIED",
        "جلسة المصادقة الحالية لا تطابق حساب المالك الإداري الموثّق.",
        false
      );
    }
  }
  return { uid, email };
}

/**
 * توحيد معالجة الأخطاء في طبقة الهجرة دون كشف أي تفاصيل داخلية لـ Firestore أو مسارات أو authInfo.
 */
function normalizeMigrationServiceError(
  err: unknown,
  permissionDeniedMessage: string,
  fallbackTransactionMessage: string
): MigrationOperationError {
  if (err instanceof MigrationOperationError) {
    return err;
  }
  if (isFirestorePermissionDenied(err)) {
    return new MigrationOperationError("PERMISSION_DENIED", permissionDeniedMessage, false);
  }
  return new MigrationOperationError("TRANSACTION_FAILED", fallbackTransactionMessage, true);
}

/**
 * جلب جميع طلبات التفعيل المرتبطة بمستأجر واحد بشكل موحّد مع الجرد القرائي:
 * يدمج نتيجتي ownerUid == tenantId و tenantId == tenantId (فهارس تلقائية مفردة متوافقة مع Firebase Spark)
 * لضمان عدم اختفاء أي مستند قديم تالف يختلف فيه الحقلان.
 */
export async function fetchTenantActivationRequestsWithDb(
  firestoreDb: Firestore,
  adminUser: MigrationAdminActor,
  tenantId: string
): Promise<ActivationRequestDoc[]> {
  assertVerifiedOwnerAdmin(adminUser);
  const cleanTenantId = sanitizeStr(tenantId, BLUEPRINT_LIMITS.idMax);
  const reqCol = collection(firestoreDb, "activation_requests");
  const [byOwnerSnap, byTenantSnap] = await Promise.all([
    getDocs(query(reqCol, where("ownerUid", "==", cleanTenantId))),
    getDocs(query(reqCol, where("tenantId", "==", cleanTenantId))),
  ]);

  const merged = new Map<string, ActivationRequestDoc>();
  for (const d of byOwnerSnap.docs) {
    merged.set(d.id, { id: d.id, ...(d.data() as Omit<ActivationRequestDoc, "id">) });
  }
  for (const d of byTenantSnap.docs) {
    if (!merged.has(d.id)) {
      merged.set(d.id, { id: d.id, ...(d.data() as Omit<ActivationRequestDoc, "id">) });
    }
  }

  return Array.from(merged.values()).sort(
    (a, b) => (tsToMs(a.createdAt) || 0) - (tsToMs(b.createdAt) || 0)
  );
}

function isLivePendingReqMatch(
  reqData: Partial<ActivationRequestDoc> | null | undefined,
  tenantId: string,
  lockType: ActivationRequestType
): boolean {
  if (!reqData) return false;
  const matchesTenant = reqData.tenantId === tenantId && reqData.ownerUid === tenantId;
  const matchesType =
    lockType === "extra_types_addon"
      ? reqData.requestType === "extra_types_addon"
      : reqData.requestType !== "extra_types_addon";
  return reqData.status === "pending" && matchesTenant && matchesType;
}

function isCorruptedPendingReqForTenant(
  reqData: Partial<ActivationRequestDoc> | null | undefined,
  tenantId: string
): boolean {
  if (!reqData || reqData.status !== "pending") return false;
  const belongsToTenant = reqData.tenantId === tenantId || reqData.ownerUid === tenantId;
  if (!belongsToTenant) return false;
  return reqData.tenantId !== tenantId || reqData.ownerUid !== tenantId;
}

function sameIdSet(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false;
  const sa = new Set(a);
  return b.every((id) => sa.has(id));
}

/**
 * تحقق بعدي حقيقي من قاعدة البيانات بعد التسوية أو معالجة المؤشر اليتيم:
 * محمي بصلاحية المالك الإداري الموثّق ويعيد قراءة مستند المستأجر وجميع طلباته (بـ ownerUid وtenantId)
 * وأي مستند طلب مشار إليه وسجل audit_logs للتحقق من اتساق الحالة النهائية.
 */
export async function verifyTenantReconciliationWithDb(
  firestoreDb: Firestore,
  adminUser: MigrationAdminActor,
  targetTenantId: string,
  opts?: {
    auditLogId?: string | null;
    requireReconciled?: boolean;
    scope?: MigrationVerificationScope;
  }
): Promise<MigrationVerificationResult> {
  assertVerifiedOwnerAdmin(adminUser);
  const cleanTenantId = sanitizeStr(targetTenantId, BLUEPRINT_LIMITS.idMax);

  try {
    const [tenantSnap, tenantReqs, auditSnap] = await Promise.all([
      getDoc(doc(firestoreDb, "tenants", cleanTenantId)),
      fetchTenantActivationRequestsWithDb(firestoreDb, adminUser, cleanTenantId),
      opts?.auditLogId ? getDoc(doc(firestoreDb, "audit_logs", opts.auditLogId)) : Promise.resolve(null),
    ]);

    if (!tenantSnap.exists()) {
      throw new MigrationOperationError(
        "TENANT_NOT_FOUND",
        "لم يتم العثور على حساب الورشة أثناء التحقق البعدي.",
        false
      );
    }

    const freshTenant = tenantSnap.data() as TenantAccount;
    const reqMap = new Map<string, ActivationRequestDoc>();
    for (const r of tenantReqs) reqMap.set(r.id, r);

    // إذا كان أحد المؤشرين يشير إلى معرّف خارج قائمة طلبات المستأجر، نقرأه للتحقق الدقيق من نوع اليتم (مفقود أم لمستأجر آخر)
    const extraPtrIds = [freshTenant.pendingSubRequestId, freshTenant.pendingAddonRequestId]
      .map((x) => (x || "").trim())
      .filter((id) => Boolean(id) && !reqMap.has(id));

    if (extraPtrIds.length > 0) {
      const extraSnaps = await Promise.all(
        Array.from(new Set(extraPtrIds)).map((id) =>
          getDoc(doc(firestoreDb, "activation_requests", id))
        )
      );
      for (const s of extraSnaps) {
        if (s.exists()) {
          reqMap.set(s.id, { id: s.id, ...(s.data() as Omit<ActivationRequestDoc, "id">) });
        }
      }
    }

    return verifyReconciledTenantSnapshot(freshTenant, tenantReqs, {
      allRequestsById: reqMap,
      auditLogId: opts?.auditLogId ?? null,
      auditLogExists: auditSnap ? auditSnap.exists() : false,
      requireReconciled: opts?.requireReconciled !== false,
      scope: opts?.scope || "full",
    });
  } catch (err) {
    throw normalizeMigrationServiceError(
      err,
      "رفضت قواعد الأمان تنفيذ التحقق البعدي؛ تأكد من صلاحيات المالك الإداري الموثّق.",
      "تعذر إتمام التحقق البعدي من قاعدة البيانات حالياً."
    );
  }
}

export async function verifyTenantReconciliation(
  adminUser: User,
  targetTenantId: string,
  opts?: {
    auditLogId?: string | null;
    requireReconciled?: boolean;
    scope?: MigrationVerificationScope;
  }
): Promise<MigrationVerificationResult> {
  assertVerifiedOwnerAdmin(adminUser, { enforceLiveAuthMatch: true });
  return verifyTenantReconciliationWithDb(db, adminUser, targetTenantId, opts);
}

/**
 * مسار إداري محدود وآمن لمعالجة المؤشر اليتيم أو المنتهي (مستند طلب مفقود أو منتهٍ مسبقاً):
 * - يتحقق من صلاحية المالك الإداري الموثّق في طبقة الخدمة قبل أي قراءة أو تخطي.
 * - يعيد قراءة المستأجر وجميع طلبات التفعيل المرتبطة به (ownerUid وtenantId) داخل المعاملة.
 * - يمنع التنفيذ لحسابات manual_review_blocked أو عند وجود طلب pending حي غير مربوط من نفس النوع أو مؤشر حي.
 * - يسجّل العملية ذرياً في audit_logs ويفحص verifyTenantReconciliationWithDb.verified (ولا يُرجع succeeded عند فشله).
 */
export async function adminClearOrphanedRequestLockWithDb(
  firestoreDb: Firestore,
  adminUser: MigrationAdminActor,
  targetTenantId: string,
  lockType: ActivationRequestType,
  reason = "معالجة مؤشر طلب يتيم/مفقود من الإدارة"
): Promise<TenantMigrationExecutionResult> {
  const actor = assertVerifiedOwnerAdmin(adminUser);
  const cleanTenantId = sanitizeStr(targetTenantId, BLUEPRINT_LIMITS.idMax);
  const logId = makeSafeDocId("log");
  const actionType = lockType === "extra_types_addon" ? "clear_orphan_addon" : "clear_orphan_sub";
  const verifyScope: MigrationVerificationScope =
    lockType === "extra_types_addon" ? "addon_lock" : "subscription_lock";

  let workshopName = "";
  let email = "";
  let beforeState = "";
  let afterState = "";
  let skipped = false;
  let txCommitted = false;

  try {
    // المرحلة 0: جلب جميع طلبات المستأجر الموحّدة (ownerUid + tenantId) قبل فتح المعاملة
    const freshReqs = await fetchTenantActivationRequestsWithDb(firestoreDb, adminUser, cleanTenantId);
    const pendingFreshReqs = freshReqs.filter((r) => r.status === "pending");

    await runTransaction(firestoreDb, async (tx) => {
      // إعادة تهيئة متغيرات الحالة في بداية كل محاولة معاملة
      workshopName = "";
      email = "";
      beforeState = "";
      afterState = "";
      skipped = false;

      const tenantRef = doc(firestoreDb, "tenants", cleanTenantId);
      const tenantSnap = await tx.get(tenantRef);
      if (!tenantSnap.exists()) {
        throw new MigrationOperationError("TENANT_NOT_FOUND", "لم يتم العثور على حساب الورشة.", false);
      }
      const prev = tenantSnap.data() as TenantAccount;
      workshopName = prev.workshopName || prev.displayName || "ورشة";
      email = prev.email;

      const curSubPtr = (prev.pendingSubRequestId || "").trim();
      const curAddonPtr = (prev.pendingAddonRequestId || "").trim();
      const ptrField = lockType === "extra_types_addon" ? "pendingAddonRequestId" : "pendingSubRequestId";
      const ptrId = lockType === "extra_types_addon" ? curAddonPtr : curSubPtr;

      // قراءة جميع المستندات المرتبطة داخل المعاملة (Read-Before-Write)
      const idsToRead = new Set<string>();
      if (curSubPtr) idsToRead.add(curSubPtr);
      if (curAddonPtr) idsToRead.add(curAddonPtr);
      for (const r of pendingFreshReqs) idsToRead.add(r.id);

      const idList = Array.from(idsToRead);
      const reqSnaps = await Promise.all(
        idList.map((id) => tx.get(doc(firestoreDb, "activation_requests", id)))
      );

      const txReqMap = new Map<string, ActivationRequestDoc>();
      const txTenantReqs: ActivationRequestDoc[] = [];
      idList.forEach((id, idx) => {
        if (reqSnaps[idx].exists()) {
          const docObj: ActivationRequestDoc = {
            id,
            ...(reqSnaps[idx].data() as Omit<ActivationRequestDoc, "id">),
          };
          txReqMap.set(id, docObj);
          if (docObj.tenantId === cleanTenantId || docObj.ownerUid === cleanTenantId) {
            txTenantReqs.push(docObj);
          }
        }
      });

      // 1) حماية مطلقة للمؤشر الحي
      if (ptrId && isLivePendingReqMatch(txReqMap.get(ptrId), cleanTenantId, lockType)) {
        throw new MigrationOperationError(
          "LIVE_POINTER_PROTECTED",
          "لا يمكن فك هذا المؤشر لأنه يشير إلى طلب معلّق حي؛ يرجى قبول الطلب أو رفضه بدلاً من ذلك.",
          false
        );
      }

      // 2) تحليل الحالة الحديثة داخل المعاملة لمنع manual_review_blocked وأي طلب حي غير مربوط
      const txAudit = analyzeTenantMigration(prev, txTenantReqs, txReqMap);
      if (txAudit.category === "manual_review_blocked") {
        throw new MigrationOperationError(
          "MANUAL_REVIEW_BLOCKED",
          txAudit.blockedReasons.join(" | ") ||
            "الحساب محجوب للمراجعة اليدوية (manual_review_blocked) ولا يجوز تحرير المؤشر قبل معالجة سبب الحظر.",
          false
        );
      }

      const sameTypePending =
        lockType === "extra_types_addon" ? txAudit.pendingAddonRequests : txAudit.pendingSubRequests;
      if (sameTypePending.length > 0) {
        throw new MigrationOperationError(
          "LIVE_POINTER_PROTECTED",
          `يوجد طلب معلّق حي غير مربوط (${sameTypePending[0].id}) من نفس النوع؛ يجب ربطه عبر التسوية (A4) بدلاً من تفريغ المؤشر اليتيم.`,
          false
        );
      }

      if (!ptrId) {
        skipped = true;
        beforeState = summarizeTenantLockState(prev);
        afterState = beforeState;
        return;
      }

      beforeState = summarizeTenantLockState(prev);
      afterState = summarizeTenantLockState({
        ...prev,
        [ptrField]: "",
      });

      tx.update(tenantRef, {
        [ptrField]: "",
        adminNote: sanitizeStr(reason, BLUEPRINT_LIMITS.adminNoteMax),
        updatedAt: serverTimestamp(),
      });

      tx.set(doc(firestoreDb, "audit_logs", logId), {
        actorUid: actor.uid,
        actorEmail: actor.email,
        action: "clear_orphaned_request_lock",
        targetTenantId: cleanTenantId,
        details: sanitizeStr(`تحرير مؤشر يتيم (${ptrField}=${ptrId}): ${reason}`, BLUEPRINT_LIMITS.adminNoteMax),
        beforeState,
        afterState,
        createdAt: serverTimestamp(),
      });

      invokeMigrationBeforeCommitHook("clear_orphan", cleanTenantId);
    });

    txCommitted = true;
    const committedAuditId = skipped ? null : logId;
    await invokeMigrationAfterCommitBeforeVerifyHook("clear_orphan", cleanTenantId, committedAuditId);

    let verification: MigrationVerificationResult;
    try {
      verification = await verifyTenantReconciliationWithDb(firestoreDb, adminUser, cleanTenantId, {
        auditLogId: committedAuditId,
        requireReconciled: false,
        scope: verifyScope,
      });
    } catch {
      throw new MigrationOperationError(
        "VERIFICATION_MISMATCH",
        "تم تنفيذ معاملة تحرير المؤشر اليتيم في قاعدة البيانات لكن تعذر إتمام التحقق البعدي؛ تتطلب الحالة مراجعة يدوية قبل أي إجراء إضافي.",
        false,
        {
          auditLogId: committedAuditId,
          verification: null,
          beforeState,
          afterState,
        }
      );
    }

    if (!verification.verified) {
      throw new MigrationOperationError(
        "VERIFICATION_MISMATCH",
        `تم تنفيذ المعاملة لكن فشل التحقق البعدي وتتطلب الحالة مراجعة يدوية: ${verification.remainingIssues.join(" | ")}`,
        false,
        {
          auditLogId: committedAuditId,
          verification,
          beforeState,
          afterState,
        }
      );
    }

    return {
      tenantId: cleanTenantId,
      workshopName,
      email,
      status: skipped ? "skipped" : "succeeded",
      actionType,
      auditLogId: committedAuditId,
      beforeState,
      afterState,
      message: skipped
        ? "المؤشر فارغ بالفعل؛ تم التخطي دون تعديل."
        : "تم تحرير المؤشر اليتيم وتسجيل العملية في سجل التدقيق والتحقق من النتيجة بنجاح.",
      errorCode: null,
      retryable: false,
      verification,
      executedAtIso: new Date().toISOString(),
    };
  } catch (err) {
    if (err instanceof MigrationOperationError) {
      throw err;
    }
    if (txCommitted) {
      throw new MigrationOperationError(
        "VERIFICATION_MISMATCH",
        "تم اعتماد المعاملة لكن حدث خلل بعد التنفيذ؛ تتطلب الحالة مراجعة يدوية دون إعادة محاولة تلقائية.",
        false,
        {
          auditLogId: skipped ? null : logId,
          beforeState,
          afterState,
        }
      );
    }
    throw normalizeMigrationServiceError(
      err,
      "رفضت قواعد أمان Firestore تحرير المؤشر؛ قد يكون مرتبطاً بطلب معلّق حي أو يفتقر لصلاحية المدير.",
      "فشلت معاملة تحرير المؤشر اليتيم دون أي تعديل جزئي."
    );
  }
}

export async function adminClearOrphanedRequestLock(
  adminUser: User,
  targetTenantId: string,
  lockType: ActivationRequestType,
  reason?: string
): Promise<TenantMigrationExecutionResult> {
  assertVerifiedOwnerAdmin(adminUser, { enforceLiveAuthMatch: true });
  return adminClearOrphanedRequestLockWithDb(db, adminUser, targetTenantId, lockType, reason);
}

/**
 * مسار إداري صريح لمعالجة حالة pending_payment العالقة بلا أي طلب اشتراك معلّق حي (عبر فرع A2 بتوقيت الخادم فقط).
 * يفرض صلاحية المالك الإداري الموثّق، يمنع التجاوز عند وجود أي طلب اشتراك pending حي أو مستند تالف،
 * ويفحص نتيجة التحقق البعدي دون إرجاع succeeded عند فشله.
 */
export async function adminResolveStalePendingPaymentWithDb(
  firestoreDb: Firestore,
  adminUser: MigrationAdminActor,
  targetTenantId: string,
  opts?: {
    note?: string;
  }
): Promise<TenantMigrationExecutionResult> {
  const actor = assertVerifiedOwnerAdmin(adminUser);
  const cleanTenantId = sanitizeStr(targetTenantId, BLUEPRINT_LIMITS.idMax);
  const note = sanitizeStr(
    opts?.note || "معالجة حالة pending_payment عالقة بلا طلب اشتراك معلّق حي",
    BLUEPRINT_LIMITS.adminNoteMax
  );

  let txCommitted = false;
  let lastCommittedMeta: {
    auditLogId: string | null;
    beforeState: string;
    afterState: string;
  } | null = null;

  try {
    // فحص طازج موحّد (ownerUid + tenantId) قبل المعاملة
    const freshReqs = await fetchTenantActivationRequestsWithDb(firestoreDb, adminUser, cleanTenantId);
    const pendingFreshReqs = freshReqs.filter((r) => r.status === "pending");

    if (pendingFreshReqs.some((r) => isCorruptedPendingReqForTenant(r, cleanTenantId))) {
      throw new MigrationOperationError(
        "MANUAL_REVIEW_BLOCKED",
        "يوجد طلب معلّق تالف يختلف فيه tenantId عن ownerUid؛ يتطلب مراجعة يدوية قبل معالجة pending_payment.",
        false
      );
    }

    const livePendingSubs = pendingFreshReqs.filter((r) => r.requestType !== "extra_types_addon");
    if (livePendingSubs.length > 0) {
      throw new MigrationOperationError(
        "LIVE_POINTER_PROTECTED",
        `يوجد ${livePendingSubs.length} طلب اشتراك معلّق حي لهذا الحساب؛ لا يجوز إخراجه من pending_payment عبر مسار الحالات العالقة.`,
        false
      );
    }

    const pendingAddons = pendingFreshReqs.filter((r) => r.requestType === "extra_types_addon");
    if (pendingAddons.length > 1) {
      throw new MigrationOperationError(
        "DUPLICATE_PENDING_REQUESTS",
        "توجد طلبات إضافات معلّقة مكررة على هذا الحساب؛ يجب البتّ فيها أولاً قبل المعالجة.",
        false
      );
    }

    const runAttempt = async (
      forceExpired: boolean
    ): Promise<{
      workshopName: string;
      email: string;
      beforeState: string;
      afterState: string;
      auditLogId: string | null;
      skipped: boolean;
    }> => {
      const logId = makeSafeDocId("log");
      let workshopName = "";
      let email = "";
      let beforeState = "";
      let afterState = "";
      let skipped = false;

      await runTransaction(firestoreDb, async (tx) => {
        // إعادة تهيئة متغيرات الحالة في بداية كل محاولة معاملة
        workshopName = "";
        email = "";
        beforeState = "";
        afterState = "";
        skipped = false;

        const tenantRef = doc(firestoreDb, "tenants", cleanTenantId);
        const tenantSnap = await tx.get(tenantRef);
        if (!tenantSnap.exists()) {
          throw new MigrationOperationError("TENANT_NOT_FOUND", "لم يتم العثور على حساب الورشة.", false);
        }
        const prev = tenantSnap.data() as TenantAccount;
        workshopName = prev.workshopName || prev.displayName || "ورشة";
        email = prev.email;
        const curSubPtr = (prev.pendingSubRequestId || "").trim();

        const idsToRead = new Set<string>();
        if (curSubPtr) idsToRead.add(curSubPtr);
        for (const r of pendingFreshReqs) idsToRead.add(r.id);

        const idList = Array.from(idsToRead);
        const reqSnaps = await Promise.all(
          idList.map((id) => tx.get(doc(firestoreDb, "activation_requests", id)))
        );

        const txReqMap = new Map<string, Partial<ActivationRequestDoc> | null>();
        idList.forEach((id, idx) => {
          txReqMap.set(
            id,
            reqSnaps[idx].exists() ? (reqSnaps[idx].data() as Partial<ActivationRequestDoc>) : null
          );
        });

        for (const docData of txReqMap.values()) {
          if (isCorruptedPendingReqForTenant(docData, cleanTenantId)) {
            throw new MigrationOperationError(
              "MANUAL_REVIEW_BLOCKED",
              "تم اكتشاف طلب معلّق تالف داخل المعاملة؛ تتطلب الحالة مراجعة يدوية.",
              false
            );
          }
          if (isLivePendingReqMatch(docData, cleanTenantId, "subscription")) {
            throw new MigrationOperationError(
              "LIVE_POINTER_PROTECTED",
              "يوجد طلب اشتراك معلّق حي داخل قاعدة البيانات؛ تم إيقاف العملية لحماية الطلب والمؤشر.",
              false
            );
          }
        }

        if (prev.subscriptionStatus !== "pending_payment") {
          skipped = true;
          beforeState = summarizeTenantLockState(prev);
          afterState = beforeState;
          return;
        }

        const nextStatus = forceExpired
          ? "expired"
          : resolveServerVerifiedStatusCandidates(prev).primaryStatus;

        const patch: Record<string, unknown> = {
          subscriptionStatus: nextStatus,
          adminNote: note,
          updatedAt: serverTimestamp(),
        };
        if (curSubPtr) {
          patch.pendingSubRequestId = "";
        }

        beforeState = summarizeTenantLockState(prev);
        afterState = summarizeTenantLockState({
          ...prev,
          subscriptionStatus: nextStatus,
          pendingSubRequestId: curSubPtr ? "" : prev.pendingSubRequestId,
        });

        tx.update(tenantRef, patch);
        tx.set(doc(firestoreDb, "audit_logs", logId), {
          actorUid: actor.uid,
          actorEmail: actor.email,
          action: "resolve_stale_pending_payment",
          targetTenantId: cleanTenantId,
          details: sanitizeStr(
            `معالجة حالة pending_payment عالقة للورشة ${prev.email} (الحالة الموثّقة: ${nextStatus})`,
            BLUEPRINT_LIMITS.adminNoteMax
          ),
          beforeState,
          afterState,
          createdAt: serverTimestamp(),
        });

        invokeMigrationBeforeCommitHook("resolve_stale_pending_payment", cleanTenantId);
      });

      return {
        workshopName,
        email,
        beforeState,
        afterState,
        auditLogId: skipped ? null : logId,
        skipped,
      };
    };

    let outcome;
    try {
      outcome = await runAttempt(false);
    } catch (firstErr) {
      if (firstErr instanceof MigrationOperationError) {
        throw firstErr;
      }
      if (isFirestorePermissionDenied(firstErr)) {
        // الخادم أثبت انتهاء مدة الاشتراك/التجربة؛ ننتقل ذرياً إلى expired
        outcome = await runAttempt(true);
      } else {
        throw firstErr;
      }
    }

    txCommitted = true;
    lastCommittedMeta = {
      auditLogId: outcome.auditLogId,
      beforeState: outcome.beforeState,
      afterState: outcome.afterState,
    };

    await invokeMigrationAfterCommitBeforeVerifyHook(
      "resolve_stale_pending_payment",
      cleanTenantId,
      outcome.auditLogId
    );

    let verification: MigrationVerificationResult;
    try {
      verification = await verifyTenantReconciliationWithDb(firestoreDb, adminUser, cleanTenantId, {
        auditLogId: outcome.auditLogId,
        requireReconciled: false,
        scope: "pending_payment",
      });
    } catch {
      throw new MigrationOperationError(
        "VERIFICATION_MISMATCH",
        "تم تنفيذ معالجة pending_payment في قاعدة البيانات لكن تعذر إتمام التحقق البعدي؛ تتطلب الحالة مراجعة يدوية قبل أي إجراء إضافي.",
        false,
        {
          auditLogId: outcome.auditLogId,
          verification: null,
          beforeState: outcome.beforeState,
          afterState: outcome.afterState,
        }
      );
    }

    if (!verification.verified) {
      throw new MigrationOperationError(
        "VERIFICATION_MISMATCH",
        `تم تنفيذ المعاملة لكن فشل التحقق البعدي وتتطلب الحالة مراجعة يدوية: ${verification.remainingIssues.join(" | ")}`,
        false,
        {
          auditLogId: outcome.auditLogId,
          verification,
          beforeState: outcome.beforeState,
          afterState: outcome.afterState,
        }
      );
    }

    return {
      tenantId: cleanTenantId,
      workshopName: outcome.workshopName,
      email: outcome.email,
      status: outcome.skipped ? "skipped" : "succeeded",
      actionType: "resolve_stale_pending_payment",
      auditLogId: outcome.auditLogId,
      beforeState: outcome.beforeState,
      afterState: outcome.afterState,
      message: outcome.skipped
        ? "الحساب ليس في حالة pending_payment؛ تم التخطي دون تعديل."
        : "تمت معالجة حالة pending_payment العالقة بتوقيت الخادم وتسجيلها في سجل التدقيق والتحقق منها بنجاح.",
      errorCode: null,
      retryable: false,
      verification,
      executedAtIso: new Date().toISOString(),
    };
  } catch (err) {
    if (err instanceof MigrationOperationError) {
      throw err;
    }
    if (txCommitted) {
      throw new MigrationOperationError(
        "VERIFICATION_MISMATCH",
        "تم اعتماد معالجة pending_payment لكن حدث خلل بعد التنفيذ؛ تتطلب الحالة مراجعة يدوية دون إعادة محاولة تلقائية.",
        false,
        lastCommittedMeta || undefined
      );
    }
    throw normalizeMigrationServiceError(
      err,
      "رفضت قواعد Firestore معالجة حالة pending_payment؛ يرجى التحقق من صلاحيات المدير وعدم وجود طلب معلّق حي.",
      "فشلت معاملة معالجة حالة pending_payment دون أي تعديل جزئي."
    );
  }
}

export async function adminResolveStalePendingPayment(
  adminUser: User,
  targetTenantId: string,
  opts?: { note?: string }
): Promise<TenantMigrationExecutionResult> {
  assertVerifiedOwnerAdmin(adminUser, { enforceLiveAuthMatch: true });
  return adminResolveStalePendingPaymentWithDb(db, adminUser, targetTenantId, opts);
}

/**
 * مسار إداري صريح ومحصّن (فرع A4 في القواعد) لاعتماد تسوية الطلبات القديمة لحساب مستأجر:
 * - يفرض صلاحية المالك الإداري الموثّق داخل طبقة الخدمة قبل أي قراءة أو تخطي.
 * - يعيد فحص جميع طلبات المستأجر (ownerUid + tenantId) قبل المعاملة ويمنع المكرر والتالف.
 * - يقرأ المستأجر وجميع مستندات المؤشرات والطلبات داخل Firestore Transaction قبل أي كتابة (Read-Before-Write).
 * - يمنع منعاً باتاً استبدال أو تفريغ أي مؤشر يشير إلى طلب pending حي.
 * - قابل لإعادة التشغيل الآمن (Idempotent): يتخطى الحساب المسوّى المتسق دون كتابة زائدة.
 * - يكتب audit_logs ذرياً مع beforeState/afterState وauditLogId، ثم ينفّذ التحقق البعدي الإلزامي.
 */
export async function adminReconcileTenantRequestLocksWithDb(
  firestoreDb: Firestore,
  adminUser: MigrationAdminActor,
  targetTenantId: string,
  opts?: {
    bindSubRequestId?: string;
    bindAddonRequestId?: string;
    note?: string;
    expectedDryRun?: Pick<
      TenantMigrationDryRunPlan,
      | "expectedCurrentSubPtr"
      | "expectedCurrentAddonPtr"
      | "expectedPendingSubIds"
      | "expectedPendingAddonIds"
    >;
  }
): Promise<TenantMigrationExecutionResult> {
  const actor = assertVerifiedOwnerAdmin(adminUser);
  const cleanTenantId = sanitizeStr(targetTenantId, BLUEPRINT_LIMITS.idMax);
  const logId = makeSafeDocId("log");

  const reqSubTarget =
    opts?.bindSubRequestId !== undefined
      ? sanitizeStr(opts.bindSubRequestId, BLUEPRINT_LIMITS.idMax)
      : undefined;
  const reqAddonTarget =
    opts?.bindAddonRequestId !== undefined
      ? sanitizeStr(opts.bindAddonRequestId, BLUEPRINT_LIMITS.idMax)
      : undefined;

  let workshopName = "";
  let email = "";
  let beforeState = "";
  let afterState = "";
  let skippedAsIdempotent = false;
  let txCommitted = false;

  try {
    // المرحلة 0: فحص طازج وموحّد لطلبات هذا المستأجر فقط قبل فتح المعاملة (Spark-safe)
    const freshReqs = await fetchTenantActivationRequestsWithDb(firestoreDb, adminUser, cleanTenantId);
    const pendingFreshReqs = freshReqs.filter((r) => r.status === "pending");

    if (pendingFreshReqs.some((r) => isCorruptedPendingReqForTenant(r, cleanTenantId))) {
      throw new MigrationOperationError(
        "MANUAL_REVIEW_BLOCKED",
        "الحساب محجوب لوجود طلب معلّق تالف يختلف فيه tenantId عن ownerUid؛ يتطلب مراجعة يدوية قبل التسوية.",
        false
      );
    }

    const pendingSubReqs = pendingFreshReqs.filter((r) => r.requestType !== "extra_types_addon");
    const pendingAddonReqs = pendingFreshReqs.filter((r) => r.requestType === "extra_types_addon");

    if (pendingSubReqs.length > 1 || pendingAddonReqs.length > 1) {
      throw new MigrationOperationError(
        "DUPLICATE_PENDING_REQUESTS",
        `الحساب محجوب لوجود طلبات معلّقة مكررة (اشتراك: ${pendingSubReqs.length}، إضافات: ${pendingAddonReqs.length}). يجب البتّ في الطلبات الزائدة أولاً.`,
        false
      );
    }

    if (opts?.expectedDryRun) {
      const curPendingSubIds = pendingSubReqs.map((r) => r.id);
      const curPendingAddonIds = pendingAddonReqs.map((r) => r.id);
      if (
        !sameIdSet(curPendingSubIds, opts.expectedDryRun.expectedPendingSubIds) ||
        !sameIdSet(curPendingAddonIds, opts.expectedDryRun.expectedPendingAddonIds)
      ) {
        throw new MigrationOperationError(
          "STALE_DRY_RUN_PLAN",
          "تغيّرت قائمة الطلبات المعلّقة لهذا الحساب منذ آخر معاينة (Dry Run)؛ يرجى تحديث الجرد وإعادة المعاينة.",
          false
        );
      }
    }

    await runTransaction(firestoreDb, async (tx) => {
      // إعادة تهيئة متغيرات الحالة في بداية كل محاولة معاملة
      workshopName = "";
      email = "";
      beforeState = "";
      afterState = "";
      skippedAsIdempotent = false;

      const tenantRef = doc(firestoreDb, "tenants", cleanTenantId);

      // المرحلة 1: جميع القراءات أولاً داخل المعاملة (Read-Before-Write)
      const tenantSnap = await tx.get(tenantRef);
      if (!tenantSnap.exists()) {
        throw new MigrationOperationError("TENANT_NOT_FOUND", "لم يتم العثور على حساب الورشة.", false);
      }
      const prev = tenantSnap.data() as TenantAccount;
      workshopName = prev.workshopName || prev.displayName || "ورشة";
      email = prev.email;

      const curSubPtr = (prev.pendingSubRequestId || "").trim();
      const curAddonPtr = (prev.pendingAddonRequestId || "").trim();

      if (
        opts?.expectedDryRun &&
        (curSubPtr !== opts.expectedDryRun.expectedCurrentSubPtr ||
          curAddonPtr !== opts.expectedDryRun.expectedCurrentAddonPtr)
      ) {
        throw new MigrationOperationError(
          "STALE_DRY_RUN_PLAN",
          "تغيّرت مؤشرات الأقفال على مستند الورشة منذ المعاينة؛ يرجى تحديث الجرد وإعادة المعاينة.",
          false
        );
      }

      const idsToRead = new Set<string>();
      if (curSubPtr) idsToRead.add(curSubPtr);
      if (curAddonPtr) idsToRead.add(curAddonPtr);
      if (reqSubTarget) idsToRead.add(reqSubTarget);
      if (reqAddonTarget) idsToRead.add(reqAddonTarget);
      if (pendingSubReqs[0]) idsToRead.add(pendingSubReqs[0].id);
      if (pendingAddonReqs[0]) idsToRead.add(pendingAddonReqs[0].id);

      const idList = Array.from(idsToRead);
      const reqSnaps = await Promise.all(
        idList.map((id) => tx.get(doc(firestoreDb, "activation_requests", id)))
      );
      const txReqMap = new Map<string, Partial<ActivationRequestDoc> | null>();
      idList.forEach((id, idx) => {
        txReqMap.set(
          id,
          reqSnaps[idx].exists() ? (reqSnaps[idx].data() as Partial<ActivationRequestDoc>) : null
        );
      });

      for (const docData of txReqMap.values()) {
        if (isCorruptedPendingReqForTenant(docData, cleanTenantId)) {
          throw new MigrationOperationError(
            "MANUAL_REVIEW_BLOCKED",
            "تم اكتشاف طلب معلّق تالف يختلف فيه tenantId عن ownerUid داخل المعاملة؛ الحساب محجوب للمراجعة اليدوية.",
            false
          );
        }
      }

      const curSubLive = Boolean(
        curSubPtr && isLivePendingReqMatch(txReqMap.get(curSubPtr), cleanTenantId, "subscription")
      );
      const curAddonLive = Boolean(
        curAddonPtr && isLivePendingReqMatch(txReqMap.get(curAddonPtr), cleanTenantId, "extra_types_addon")
      );

      // حماية مطلقة: ممنوع استبدال أو تفريغ أي مؤشر يشير إلى طلب pending حي
      if (curSubLive && reqSubTarget !== undefined && reqSubTarget !== curSubPtr) {
        throw new MigrationOperationError(
          "LIVE_POINTER_PROTECTED",
          `ممنوع استبدال أو مسح مؤشر الاشتراك الحي (${curSubPtr}) داخل عملية التسوية.`,
          false
        );
      }
      if (curAddonLive && reqAddonTarget !== undefined && reqAddonTarget !== curAddonPtr) {
        throw new MigrationOperationError(
          "LIVE_POINTER_PROTECTED",
          `ممنوع استبدال أو مسح مؤشر الإضافات الحي (${curAddonPtr}) داخل عملية التسوية.`,
          false
        );
      }

      // تحديد القيم المستهدفة النهائية مع التحقق من وجود وصحة أي طلب مستهدف بالربط
      let nextSubPtr = curSubPtr;
      if (reqSubTarget !== undefined) {
        if (reqSubTarget !== "") {
          const targetDoc = txReqMap.get(reqSubTarget);
          if (!isLivePendingReqMatch(targetDoc, cleanTenantId, "subscription")) {
            throw new MigrationOperationError(
              "INVALID_TARGET_REQUEST",
              `طلب الاشتراك المستهدف بالربط (${reqSubTarget}) غير موجود أو لم يعد بحالة pending لهذا المستأجر.`,
              false
            );
          }
        }
        nextSubPtr = reqSubTarget;
      }

      let nextAddonPtr = curAddonPtr;
      if (reqAddonTarget !== undefined) {
        if (reqAddonTarget !== "") {
          const targetDoc = txReqMap.get(reqAddonTarget);
          if (!isLivePendingReqMatch(targetDoc, cleanTenantId, "extra_types_addon")) {
            throw new MigrationOperationError(
              "INVALID_TARGET_REQUEST",
              `طلب الإضافة المستهدف بالربط (${reqAddonTarget}) غير موجود أو لم يعد بحالة pending لهذا المستأجر.`,
              false
            );
          }
        }
        nextAddonPtr = reqAddonTarget;
      }

      // منع اعتماد requestLocksReconciled = true مع ترك طلب pending وحيد غير مربوط
      const liveTxSub = pendingSubReqs[0] &&
        isLivePendingReqMatch(txReqMap.get(pendingSubReqs[0].id), cleanTenantId, "subscription")
        ? pendingSubReqs[0].id
        : null;
      const liveTxAddon = pendingAddonReqs[0] &&
        isLivePendingReqMatch(txReqMap.get(pendingAddonReqs[0].id), cleanTenantId, "extra_types_addon")
        ? pendingAddonReqs[0].id
        : null;

      if (liveTxSub && nextSubPtr !== liveTxSub) {
        throw new MigrationOperationError(
          "STALE_DRY_RUN_PLAN",
          `يوجد طلب اشتراك معلّق حي (${liveTxSub}) غير مربوط في خطة التسوية؛ يجب ربطه قبل اعتماد التسوية.`,
          false
        );
      }
      if (liveTxAddon && nextAddonPtr !== liveTxAddon) {
        throw new MigrationOperationError(
          "STALE_DRY_RUN_PLAN",
          `يوجد طلب حزمة إضافية معلّق حي (${liveTxAddon}) غير مربوط في خطة التسوية؛ يجب ربطه قبل اعتماد التسوية.`,
          false
        );
      }

      // منع ترك مؤشر يتيم عند عدم تمرير تنظيفه صراحةً
      const curSubOrphan = Boolean(curSubPtr && !curSubLive);
      const curAddonOrphan = Boolean(curAddonPtr && !curAddonLive);
      if (curSubOrphan && nextSubPtr === curSubPtr) {
        throw new MigrationOperationError(
          "STALE_DRY_RUN_PLAN",
          `مؤشر الاشتراك (${curSubPtr}) يتيم ويجب تفريغه أو استبداله بالطلب الحي الوحيد أثناء التسوية.`,
          false
        );
      }
      if (curAddonOrphan && nextAddonPtr === curAddonPtr) {
        throw new MigrationOperationError(
          "STALE_DRY_RUN_PLAN",
          `مؤشر الإضافات (${curAddonPtr}) يتيم ويجب تفريغه أو استبداله بالطلب الحي الوحيد أثناء التسوية.`,
          false
        );
      }

      // تطابق صارم مع قاعدة A4: ممنوع pending_payment بمؤشر اشتراك فارغ
      if (prev.subscriptionStatus === "pending_payment" && !nextSubPtr) {
        throw new MigrationOperationError(
          "PENDING_PAYMENT_REQUIRES_RESOLUTION",
          "الحساب في حالة pending_payment دون طلب اشتراك معلّق حي؛ يجب معالجة الحالة العالقة أولاً قبل التسوية.",
          false
        );
      }

      beforeState = summarizeTenantLockState(prev);

      // قابلية إعادة التشغيل الآمن (Idempotency): إذا كان الحساب مسوّى ومتسقاً بالفعل نُنهي دون كتابة
      const subChanged = nextSubPtr !== curSubPtr;
      const addonChanged = nextAddonPtr !== curAddonPtr;
      if (prev.requestLocksReconciled === true && !subChanged && !addonChanged) {
        skippedAsIdempotent = true;
        afterState = beforeState;
        return;
      }

      const patch: Record<string, unknown> = {
        requestLocksReconciled: true,
        adminNote: sanitizeStr(
          opts?.note || "اعتماد تسوية أقفال طلبات التفعيل القديمة إدارياً",
          BLUEPRINT_LIMITS.adminNoteMax
        ),
        updatedAt: serverTimestamp(),
      };
      if (subChanged) {
        patch.pendingSubRequestId = nextSubPtr;
      }
      if (addonChanged) {
        patch.pendingAddonRequestId = nextAddonPtr;
      }

      afterState = summarizeTenantLockState({
        ...prev,
        requestLocksReconciled: true,
        pendingSubRequestId: nextSubPtr,
        pendingAddonRequestId: nextAddonPtr,
      });

      // المرحلة 2: الكتابة الذرية (المستأجر + سجل التدقيق معاً)
      tx.update(tenantRef, patch);

      tx.set(doc(firestoreDb, "audit_logs", logId), {
        actorUid: actor.uid,
        actorEmail: actor.email,
        action: "reconcile_request_locks",
        targetTenantId: cleanTenantId,
        details: sanitizeStr(
          `تسوية أقفال طلبات التفعيل القديمة للورشة ${prev.email}`,
          BLUEPRINT_LIMITS.adminNoteMax
        ),
        beforeState,
        afterState,
        createdAt: serverTimestamp(),
      });

      invokeMigrationBeforeCommitHook("reconcile", cleanTenantId);
    });

    txCommitted = true;
    const committedAuditId = skippedAsIdempotent ? null : logId;
    await invokeMigrationAfterCommitBeforeVerifyHook("reconcile", cleanTenantId, committedAuditId);

    // التحقق البعدي الإلزامي (دون أي خيار للتجاوز)
    let verification: MigrationVerificationResult;
    try {
      verification = await verifyTenantReconciliationWithDb(firestoreDb, adminUser, cleanTenantId, {
        auditLogId: committedAuditId,
        requireReconciled: true,
        scope: "full",
      });
    } catch {
      throw new MigrationOperationError(
        "VERIFICATION_MISMATCH",
        "تم تنفيذ معاملة التسوية في قاعدة البيانات لكن تعذر إتمام التحقق البعدي؛ تتطلب الحالة مراجعة يدوية قبل أي إجراء إضافي.",
        false,
        {
          auditLogId: committedAuditId,
          verification: null,
          beforeState,
          afterState,
        }
      );
    }

    if (!verification.verified) {
      throw new MigrationOperationError(
        "VERIFICATION_MISMATCH",
        `تم تنفيذ التسوية لكن فشل التحقق البعدي وتتطلب الحالة مراجعة يدوية: ${verification.remainingIssues.join(" | ")}`,
        false,
        {
          auditLogId: committedAuditId,
          verification,
          beforeState,
          afterState,
        }
      );
    }

    return {
      tenantId: cleanTenantId,
      workshopName,
      email,
      status: skippedAsIdempotent ? "skipped" : "succeeded",
      actionType: skippedAsIdempotent ? "noop" : "reconcile",
      auditLogId: committedAuditId,
      beforeState,
      afterState,
      message: skippedAsIdempotent
        ? "الحساب مسوّى ومتسق بالفعل (Idempotent)؛ تم التخطي دون إعادة كتابة."
        : "تمت تسوية الحساب وتسجيل العملية ذرياً في سجل التدقيق واجتياز التحقق البعدي بنجاح.",
      errorCode: null,
      retryable: false,
      verification,
      executedAtIso: new Date().toISOString(),
    };
  } catch (err) {
    if (err instanceof MigrationOperationError) {
      throw err;
    }
    if (txCommitted) {
      throw new MigrationOperationError(
        "VERIFICATION_MISMATCH",
        "تم اعتماد معاملة التسوية لكن حدث خلل بعد التنفيذ؛ تتطلب الحالة مراجعة يدوية دون إعادة محاولة تلقائية.",
        false,
        {
          auditLogId: skippedAsIdempotent ? null : logId,
          beforeState,
          afterState,
        }
      );
    }
    throw normalizeMigrationServiceError(
      err,
      "رفضت قواعد أمان Firestore عملية التسوية (تحقق من صلاحيات المدير وحالة pending_payment وعدم المساس بمؤشر حي).",
      "فشلت معاملة التسوية في منتصف التنفيذ دون أي تعديل جزئي."
    );
  }
}

export async function adminReconcileTenantRequestLocks(
  adminUser: User,
  targetTenantId: string,
  opts?: {
    bindSubRequestId?: string;
    bindAddonRequestId?: string;
    note?: string;
    expectedDryRun?: Pick<
      TenantMigrationDryRunPlan,
      | "expectedCurrentSubPtr"
      | "expectedCurrentAddonPtr"
      | "expectedPendingSubIds"
      | "expectedPendingAddonIds"
    >;
  }
): Promise<TenantMigrationExecutionResult> {
  assertVerifiedOwnerAdmin(adminUser, { enforceLiveAuthMatch: true });
  return adminReconcileTenantRequestLocksWithDb(db, adminUser, targetTenantId, opts);
}

