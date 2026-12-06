import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { User } from "firebase/auth";
import {
  AlertTriangle,
  BellRing,
  CheckCircle2,
  ClipboardList,
  Clock,
  Copy,
  CreditCard,
  Download,
  ExternalLink,
  FileCheck2,
  KeyRound,
  LayoutGrid,
  Lock,
  Mail,
  MessageCircle,
  Play,
  RefreshCw,
  RotateCcw,
  Save,
  Search,
  Settings,
  Shield,
  ShieldCheck,
  Square,
  UserPlus,
  Users,
  X,
  XCircle,
} from "lucide-react";
import { getFirebaseAuthConsoleUrl } from "../firebase";
import {
  BILLING_CYCLE_LABELS,
  DEFAULT_EXTRA_TYPES_PACK_PRICE_JOD,
  DEFAULT_EXTRA_TYPES_PACK_SIZE,
  DEFAULT_TRIAL_DAYS,
  DEFAULT_WHATSAPP_PHONE,
  LAUNCH_MAX_CUSTOM_TYPES,
  OWNER_ADMIN_EMAIL,
  buildExpiryReminderEmailContent,
  evaluateTenantAccess,
  getPlanDefaultsById,
  isOwnerAdminEmail,
  normalizeJordanWhatsApp,
  tsToMs,
} from "./types";
import type {
  ActivationRequestDoc,
  AllowedSubscriptionDays,
  AllowedTrialExtensionDays,
  AuditLogDoc,
  PlatformConfig,
  SubscriptionPlan,
  TenantAccount,
} from "./types";
import {
  adminActivateTenant,
  adminClearOrphanedRequestLock,
  adminCreateWorkshopAccount,
  adminExtendTrial,
  adminGrantExtraTypesQuota,
  adminReactivateTenant,
  adminReconcileTenantRequestLocks,
  adminResolveStalePendingPayment,
  adminReviewActivationRequest,
  adminSavePlan,
  adminSavePlatformConfig,
  adminSendPasswordResetLink,
  adminSuspendTenant,
  fetchAllActivationRequests,
  fetchAllTenants,
  fetchAuditLogs,
  verifyTenantReconciliation,
} from "./service";
import {
  MAX_MIGRATION_BATCH_SIZE,
  MigrationOperationError,
  buildBatchReconciliationDryRun,
  buildMigrationInventory,
  buildMigrationReportJson,
  buildOrphanClearDryRunPlan,
  buildStalePendingPaymentDryRunPlan,
  buildTenantReconciliationPlan,
  runSafeMigrationBatch,
  selectRetryableFailedPlans,
} from "./migration";
import type {
  LockPointerStatus,
  MigrationBatchSummary,
  MigrationVerificationResult,
  TenantMigrationAuditItem,
  TenantMigrationCategory,
  TenantMigrationDryRunPlan,
  TenantMigrationExecutionResult,
} from "./migration";

interface AdminPanelProps {
  adminUser: User;
  plans: SubscriptionPlan[];
  config: PlatformConfig;
  serverNowMs: number;
  onClose: () => void;
  onPlatformDataChanged?: () => Promise<void>;
  onCountsUpdated?: (pendingReqs: number, expiringSoon: number) => void;
  onToast: (msg: string, ms?: number) => void;
}

type AdminTab = "overview" | "requests" | "alerts" | "tenants" | "migration" | "settings" | "audit";

export function AdminPanel({
  adminUser,
  plans,
  config,
  serverNowMs,
  onClose,
  onPlatformDataChanged,
  onCountsUpdated,
  onToast,
}: AdminPanelProps) {
  const [tab, setTab] = useState<AdminTab>("overview");
  const [tenants, setTenants] = useState<TenantAccount[]>([]);
  const [requests, setRequests] = useState<ActivationRequestDoc[]>([]);
  const [logs, setLogs] = useState<AuditLogDoc[]>([]);
  const [loading, setLoading] = useState(false);
  const auditLoadedRef = useRef(false);

  const [searchQ, setSearchQ] = useState("");
  const [statusFilter, setStatusFilter] = useState<
    "all" | "trialing" | "pending_payment" | "active" | "locked"
  >("all");
  const [busyId, setBusyId] = useState<string | null>(null);
  const [planChoiceByTenant, setPlanChoiceByTenant] = useState<Record<string, string>>({});

  // نافذة إعادة تعيين كلمة المرور
  const [resetTarget, setResetTarget] = useState<TenantAccount | null>(null);
  const [resetLinkSent, setResetLinkSent] = useState(false);

  // إنشاء حساب يدوي
  const [createOpen, setCreateOpen] = useState(false);
  const [newWorkshop, setNewWorkshop] = useState("");
  const [newEmail, setNewEmail] = useState("");
  const [newPhone, setNewPhone] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [createdCreds, setCreatedCreds] = useState<{
    email: string;
    password: string;
    name: string;
  } | null>(null);

  // مسودات الإعدادات
  const [cfgDraft, setCfgDraft] = useState<PlatformConfig>(config);
  const [plansDraft, setPlansDraft] = useState<SubscriptionPlan[]>(plans);

  // حالة تسوية الحسابات القديمة (Legacy Tenant Migration Readiness)
  const [migFilter, setMigFilter] = useState<
    | "all"
    | "safe_reconcile"
    | "manual_review_blocked"
    | "needs_orphan_clear_only"
    | "orphaned"
    | "duplicates"
    | "pending_payment"
    | "already_clean"
  >("all");
  const [migSearchQ, setMigSearchQ] = useState("");
  const [migPage, setMigPage] = useState(1);
  const [selectedMigIds, setSelectedMigIds] = useState<string[]>([]);
  const [migResultsByTenant, setMigResultsByTenant] = useState<
    Record<string, TenantMigrationExecutionResult>
  >({});
  const [migVerifyByTenant, setMigVerifyByTenant] = useState<
    Record<string, MigrationVerificationResult>
  >({});
  const [migBatchHistory, setMigBatchHistory] = useState<MigrationBatchSummary[]>([]);
  const [migRunning, setMigRunning] = useState(false);
  const [migStopRequested, setMigStopRequested] = useState(false);
  const [migProgress, setMigProgress] = useState<{ done: number; total: number } | null>(null);
  const stopBatchRef = useRef(false);

  const [dryRunModal, setDryRunModal] = useState<{
    mode: "single" | "batch" | "retry";
    title: string;
    plans: TenantMigrationDryRunPlan[];
    blockedNotes: string[];
  } | null>(null);
  const [dryRunConfirmed, setDryRunConfirmed] = useState(false);
  const [dryRunNote, setDryRunNote] = useState("");

  useEffect(() => {
    setCfgDraft(config);
  }, [config]);

  useEffect(() => {
    setPlansDraft(plans);
  }, [plans]);

  const loadCoreData = useCallback(async () => {
    setLoading(true);
    try {
      const [allTenants, allReqs] = await Promise.all([
        fetchAllTenants(),
        fetchAllActivationRequests(),
      ]);
      setTenants(allTenants);
      setRequests(allReqs);
      const pending = allReqs.filter((r) => r.status === "pending").length;
      const expiring = allTenants.filter(
        (t) => evaluateTenantAccess(t, serverNowMs).isExpiringSoon
      ).length;
      onCountsUpdated?.(pending, expiring);
    } catch {
      onToast("تعذر تحميل بيانات الإدارة حالياً");
    } finally {
      setLoading(false);
    }
  }, [serverNowMs, onCountsUpdated, onToast]);

  const loadAuditData = useCallback(async () => {
    setLoading(true);
    try {
      const list = await fetchAuditLogs(80);
      setLogs(list);
      auditLoadedRef.current = true;
    } catch {
      onToast("تعذر تحميل سجل التدقيق حالياً");
    } finally {
      setLoading(false);
    }
  }, [onToast]);

  // تحميل مرة واحدة عند فتح لوحة الإدارة فقط (بدون مستمعات onSnapshot مستمرة لتوفير حصة Spark)
  useEffect(() => {
    void loadCoreData();
  }, [loadCoreData]);

  // تحميل سجل التدقيق عند الطلب فقط عند فتح تبويب السجل
  useEffect(() => {
    if (tab === "audit" && !auditLoadedRef.current) {
      void loadAuditData();
    }
  }, [tab, loadAuditData]);

  const handleManualRefresh = async () => {
    await loadCoreData();
    if (tab === "audit") {
      await loadAuditData();
    } else {
      auditLoadedRef.current = false;
    }
    if (tab === "settings") {
      await onPlatformDataChanged?.();
    }
    onToast("تم تحديث بيانات لوحة الإدارة ✓");
  };

  const expiringTenants = useMemo(() => {
    return tenants
      .map((t) => ({
        tenant: t,
        access: evaluateTenantAccess(t, serverNowMs),
      }))
      .filter((item) => item.access.isExpiringSoon)
      .sort((a, b) => a.access.hoursLeft - b.access.hoursLeft);
  }, [tenants, serverNowMs]);

  // قائمة العمود الثاني (الاشتراكات التجريبية والمتابعة: التجارب السارية + الحسابات التي تنتهي خلال 48 ساعة)
  const trialAndFollowupTenants = useMemo(() => {
    const q = searchQ.trim().toLowerCase();
    return tenants
      .map((t) => ({
        tenant: t,
        access: evaluateTenantAccess(t, serverNowMs),
      }))
      .filter(({ tenant: t, access: ev }) => {
        const isFollowupCandidate =
          ev.state === "trialing" || ev.isExpiringSoon || (!ev.allowed && ev.state !== "owner_free");
        if (!isFollowupCandidate) return false;
        if (!q) return true;
        return (
          t.email.toLowerCase().includes(q) ||
          t.workshopName.toLowerCase().includes(q) ||
          t.phone.toLowerCase().includes(q)
        );
      })
      .sort((a, b) => a.access.hoursLeft - b.access.hoursLeft);
  }, [tenants, serverNowMs, searchQ]);

  const stats = useMemo(() => {
    let active = 0;
    let trialing = 0;
    let locked = 0;
    tenants.forEach((t) => {
      const ev = evaluateTenantAccess(t, serverNowMs);
      if (ev.state === "owner_free" || ev.state === "active") active++;
      else if (ev.state === "trialing") trialing++;
      else locked++;
    });
    const pendingReqs = requests.filter((r) => r.status === "pending").length;
    return {
      total: tenants.length,
      active,
      trialing,
      locked,
      pendingReqs,
      expiringSoon: expiringTenants.length,
    };
  }, [tenants, requests, expiringTenants.length, serverNowMs]);

  // تقرير قراءة فقط للحسابات القديمة التي تحمل حصة extraCustomTypesQuota تتجاوز سقف الإطلاق (10 أنواع) أو على باقة لا تدعم الحزم الإضافية
  const legacyQuotaReview = useMemo(() => {
    return tenants
      .map((t) => {
        const storedExtra =
          typeof t.extraCustomTypesQuota === "number" && t.extraCustomTypesQuota > 0
            ? Math.round(t.extraCustomTypesQuota)
            : 0;
        if (storedExtra <= 0) return null;
        const planObj = plans.find((p) => p.id === t.planId) || { id: t.planId };
        const pDef = getPlanDefaultsById(planObj);
        const baseMax = Math.max(0, Math.min(LAUNCH_MAX_CUSTOM_TYPES, pDef.maxCustomTypes));
        const storedTotal = baseMax + storedExtra;
        const exceedsCap = storedTotal > LAUNCH_MAX_CUSTOM_TYPES;
        const unsupportedPlan = !pDef.allowExtraTypesAddon;
        if (!exceedsCap && !unsupportedPlan) return null;
        return {
          tenant: t,
          planName: plans.find((p) => p.id === t.planId)?.name || t.planId,
          baseMax,
          storedExtra,
          storedTotal,
          effectiveCap: unsupportedPlan ? baseMax : LAUNCH_MAX_CUSTOM_TYPES,
          reason: unsupportedPlan
            ? "حصة إضافية مسجّلة على باقة لا تدعم الحزم الإضافية"
            : `الإجمالي المسجّل (${storedTotal}) يتجاوز سقف الإطلاق (${LAUNCH_MAX_CUSTOM_TYPES})`,
        };
      })
      .filter((x): x is NonNullable<typeof x> => x !== null);
  }, [tenants, plans]);

  // تقرير جرد قرائي نقي (Read-Only) لجاهزية تسوية الحسابات القديمة (محسوب محلياً من البيانات المحمّلة دون قراءات Firestore إضافية)
  const migrationInventory = useMemo(
    () => buildMigrationInventory(tenants, requests),
    [tenants, requests]
  );

  const migrationAttentionCount =
    migrationInventory.summary.safeReconcileCount +
    migrationInventory.summary.needsOrphanClearOnlyCount +
    migrationInventory.summary.manualReviewBlockedCount;

  const filteredMigrationItems = useMemo(() => {
    const q = migSearchQ.trim().toLowerCase();
    return migrationInventory.items.filter((item) => {
      if (migFilter === "safe_reconcile" && item.category !== "safe_reconcile") return false;
      if (migFilter === "manual_review_blocked" && item.category !== "manual_review_blocked") {
        return false;
      }
      if (migFilter === "needs_orphan_clear_only" && item.category !== "needs_orphan_clear_only") {
        return false;
      }
      if (migFilter === "orphaned" && !item.hasOrphanSub && !item.hasOrphanAddon) return false;
      if (migFilter === "duplicates" && !item.hasDuplicateSub && !item.hasDuplicateAddon) {
        return false;
      }
      if (migFilter === "pending_payment" && item.pendingPaymentIssue === "none") return false;
      if (migFilter === "already_clean" && item.category !== "already_clean") return false;
      if (!q) return true;
      return (
        item.tenant.email.toLowerCase().includes(q) ||
        item.tenant.workshopName.toLowerCase().includes(q) ||
        item.tenant.phone.toLowerCase().includes(q) ||
        item.tenantId.toLowerCase().includes(q)
      );
    });
  }, [migrationInventory.items, migFilter, migSearchQ]);

  const MIG_PAGE_SIZE = 25;
  const migTotalPages = Math.max(1, Math.ceil(filteredMigrationItems.length / MIG_PAGE_SIZE));
  const safeMigPage = Math.min(migPage, migTotalPages);
  const pagedMigrationItems = useMemo(() => {
    const start = (safeMigPage - 1) * MIG_PAGE_SIZE;
    return filteredMigrationItems.slice(start, start + MIG_PAGE_SIZE);
  }, [filteredMigrationItems, safeMigPage]);

  // إزالة أي حساب محدد لم يعد safe_reconcile بعد التحديث
  useEffect(() => {
    setSelectedMigIds((prev) =>
      prev.filter((id) => migrationInventory.byTenantId[id]?.category === "safe_reconcile")
    );
  }, [migrationInventory]);

  const lastMigrationBatch = migBatchHistory[0] || null;

  const lastBatchRetryInfo = useMemo(() => {
    if (!lastMigrationBatch) return null;
    try {
      return {
        ...selectRetryableFailedPlans(lastMigrationBatch.results, migrationInventory),
        limitExceededMessage: null as string | null,
      };
    } catch (err) {
      return {
        retryPlans: [] as TenantMigrationDryRunPlan[],
        blockedFromRetry: [] as TenantMigrationExecutionResult[],
        preservedResults: [] as TenantMigrationExecutionResult[],
        limitExceededMessage:
          err instanceof Error
            ? err.message
            : `تجاوزت العمليات القابلة لإعادة المحاولة الحد الأقصى (${MAX_MIGRATION_BATCH_SIZE}).`,
      };
    }
  }, [lastMigrationBatch, migrationInventory]);

  const openDryRunModal = (
    mode: "single" | "batch" | "retry",
    title: string,
    plansToPreview: TenantMigrationDryRunPlan[],
    blockedNotes: string[] = []
  ) => {
    setDryRunConfirmed(false);
    setDryRunNote("");
    setDryRunModal({ mode, title, plans: plansToPreview, blockedNotes });
  };

  const toggleSelectMigTenant = (item: TenantMigrationAuditItem) => {
    if (item.category !== "safe_reconcile") {
      onToast("يُمنع تحديد حساب محجوب أو غير جاهز للتسوية الآمنة داخل الدفعات.", 3600);
      return;
    }
    setSelectedMigIds((prev) => {
      if (prev.includes(item.tenantId)) {
        return prev.filter((id) => id !== item.tenantId);
      }
      if (prev.length >= MAX_MIGRATION_BATCH_SIZE) {
        onToast(`الحد الأقصى للدفعة الواحدة هو ${MAX_MIGRATION_BATCH_SIZE} حسابات فقط.`, 3400);
        return prev;
      }
      return [...prev, item.tenantId];
    });
  };

  const handleSelectFirstReadyBatch = () => {
    const readyIds = filteredMigrationItems
      .filter((it) => it.category === "safe_reconcile")
      .slice(0, MAX_MIGRATION_BATCH_SIZE)
      .map((it) => it.tenantId);
    if (!readyIds.length) {
      onToast("لا توجد حسابات جاهزة للتسوية الآمنة ضمن التصفية الحالية.", 3200);
      return;
    }
    setSelectedMigIds(readyIds);
    onToast(`تم تحديد ${readyIds.length} حساباً جاهزاً للتسوية الآمنة (الحد الأقصى ${MAX_MIGRATION_BATCH_SIZE}).`);
  };

  const handlePreviewSelectedBatch = () => {
    if (!selectedMigIds.length) {
      onToast("حدّد حساباً واحداً على الأقل من الحسابات الجاهزة للتسوية الآمنة.", 3200);
      return;
    }
    const items = selectedMigIds
      .map((id) => migrationInventory.byTenantId[id])
      .filter((it): it is TenantMigrationAuditItem => Boolean(it));
    const batchDryRun = buildBatchReconciliationDryRun(items);
    if (batchDryRun.exceededLimit) {
      onToast(`تجاوزت الدفعة الحد الأقصى (${MAX_MIGRATION_BATCH_SIZE} حسابات).`, 3600);
      return;
    }
    if (batchDryRun.blockedPlans.length > 0) {
      onToast("تم رفض الدفعة لوجود حساب محجوب للمراجعة اليدوية (manual_review_blocked).", 4000);
      return;
    }
    if (!batchDryRun.actionablePlans.length) {
      onToast("لا توجد تغييرات مطلوبة للحسابات المحددة.", 3200);
      return;
    }
    openDryRunModal(
      "batch",
      `معاينة تنفيذ دفعة تسوية آمنة (${batchDryRun.actionablePlans.length} من أصل ${MAX_MIGRATION_BATCH_SIZE} كحد أقصى)`,
      batchDryRun.actionablePlans
    );
  };

  const handlePreviewRetryFailedOnly = () => {
    if (!lastBatchRetryInfo) {
      onToast("لا توجد دفعة سابقة لإعادة محاولة الفاشل منها.", 3200);
      return;
    }
    if (lastBatchRetryInfo.limitExceededMessage) {
      onToast(lastBatchRetryInfo.limitExceededMessage, 4400);
      return;
    }
    const blockedNotes = lastBatchRetryInfo.blockedFromRetry.map(
      (b) => `${b.workshopName} (${b.email}): غير قابل لإعادة المحاولة الآمنة [${b.errorCode || "BLOCKED"}] — ${b.message}`
    );
    if (!lastBatchRetryInfo.retryPlans.length) {
      onToast(
        blockedNotes.length
          ? "لا توجد عمليات فاشلة قابلة لإعادة المحاولة الآمنة (الأخطاء المسجلة محمية ضد التكرار أو المساس بمؤشر حي)."
          : "لا توجد حسابات فاشلة في آخر دفعة.",
        4400
      );
      return;
    }
    openDryRunModal(
      "retry",
      `معاينة إعادة محاولة الحسابات الفاشلة فقط (${lastBatchRetryInfo.retryPlans.length} حساب) — دون إعادة succeeded أو skipped`,
      lastBatchRetryInfo.retryPlans,
      blockedNotes
    );
  };

  const handleVerifySingleTenant = async (item: TenantMigrationAuditItem) => {
    if (!isOwnerAdminEmail(adminUser.email) || !adminUser.emailVerified) {
      onToast("هذه العملية محصورة بالمالك الإداري ذي البريد الموثّق فقط.", 4000);
      return;
    }
    setBusyId(`verify_${item.tenantId}`);
    try {
      const prevRes = migResultsByTenant[item.tenantId];
      const v = await verifyTenantReconciliation(adminUser, item.tenantId, {
        auditLogId: prevRes?.auditLogId ?? null,
        requireReconciled: item.isReconciled || prevRes?.actionType === "reconcile",
      });
      setMigVerifyByTenant((prev) => ({ ...prev, [item.tenantId]: v }));
      onToast(
        v.verified
          ? `تم التحقق البعدي من ${item.tenant.workshopName || item.tenant.email}: الحالة متسقة ونظيفة ✓`
          : `التحقق البعدي أظهر ${v.remainingIssues.length} ملاحظة بحاجة لمتابعة.`,
        4000
      );
    } catch (err) {
      const msg = err instanceof MigrationOperationError ? err.message : "";
      onToast(msg || "تعذر تنفيذ التحقق البعدي حالياً", 3800);
    } finally {
      setBusyId(null);
    }
  };

  const isPlanAllowedInModal = (
    mode: "single" | "batch" | "retry",
    plan: TenantMigrationDryRunPlan
  ): boolean => {
    if (!plan.canExecute || plan.actionType === "blocked") return false;
    // يسمح بمعالجة سبب الحظر (pending_payment عالقة) كإجراء فردي صريح فقط بعد Dry Run وتأكيد إداري،
    // ويُمنع منعاً باتاً دخول أي حساب manual_review_blocked في التسوية أو الدفعات أو إعادة المحاولة.
    if (plan.category === "manual_review_blocked") {
      return mode === "single" && plan.actionType === "resolve_stale_pending_payment";
    }
    return true;
  };

  const executeOneMigrationPlan = async (
    plan: TenantMigrationDryRunPlan,
    adminNoteText: string
  ): Promise<TenantMigrationExecutionResult> => {
    if (!isOwnerAdminEmail(adminUser.email) || !adminUser.emailVerified) {
      throw new MigrationOperationError(
        "PERMISSION_DENIED",
        "هذه العملية محصورة بالمالك الإداري ذي البريد الموثّق فقط.",
        false
      );
    }
    if (plan.actionType === "blocked" || !plan.canExecute) {
      throw new MigrationOperationError(
        "MANUAL_REVIEW_BLOCKED",
        "الحساب محجوب للمراجعة اليدوية وممنوع من التنفيذ.",
        false
      );
    }
    if (plan.actionType === "resolve_stale_pending_payment") {
      return adminResolveStalePendingPayment(adminUser, plan.tenantId, {
        note: adminNoteText || "معالجة حالة pending_payment عالقة بلا طلب معلّق حي بعد التأكيد الإداري",
      });
    }
    if (plan.category === "manual_review_blocked") {
      throw new MigrationOperationError(
        "MANUAL_REVIEW_BLOCKED",
        "الحساب محجوب للمراجعة اليدوية وممنوع من التسوية أو الدفعات قبل معالجة سبب الحظر.",
        false
      );
    }
    if (plan.actionType === "reconcile") {
      return adminReconcileTenantRequestLocks(adminUser, plan.tenantId, {
        bindSubRequestId: plan.targetSubRequestId,
        bindAddonRequestId: plan.targetAddonRequestId,
        note: adminNoteText || "تسوية أقفال طلبات التفعيل القديمة بعد المعاينة والتأكيد الإداري",
        expectedDryRun: {
          expectedCurrentSubPtr: plan.expectedCurrentSubPtr,
          expectedCurrentAddonPtr: plan.expectedCurrentAddonPtr,
          expectedPendingSubIds: plan.expectedPendingSubIds,
          expectedPendingAddonIds: plan.expectedPendingAddonIds,
        },
      });
    }
    if (plan.actionType === "clear_orphan_sub" || plan.actionType === "clear_orphan_addon") {
      return adminClearOrphanedRequestLock(
        adminUser,
        plan.tenantId,
        plan.actionType === "clear_orphan_addon" ? "extra_types_addon" : "subscription",
        adminNoteText || "تحرير مؤشر طلب يتيم/منتهٍ بعد المعاينة والتأكيد الإداري"
      );
    }
    throw new MigrationOperationError("STALE_DRY_RUN_PLAN", "خطة غير قابلة للتنفيذ.", false);
  };

  const handleConfirmDryRunExecution = async () => {
    if (!dryRunModal || !dryRunConfirmed || migRunning) return;
    if (!isOwnerAdminEmail(adminUser.email) || !adminUser.emailVerified) {
      onToast("هذه العملية محصورة بالمالك الإداري ذي البريد الموثّق فقط.", 4000);
      return;
    }
    const modalMode = dryRunModal.mode;
    const executablePlans = dryRunModal.plans.filter((p) => isPlanAllowedInModal(modalMode, p));
    if (!executablePlans.length) {
      onToast("لا توجد خطط قابلة للتنفيذ الآمن.", 3200);
      return;
    }
    if (executablePlans.length > MAX_MIGRATION_BATCH_SIZE) {
      onToast(`الحد الأقصى للدفعة هو ${MAX_MIGRATION_BATCH_SIZE} حسابات فقط.`, 3600);
      return;
    }

    const noteToUse = dryRunNote.trim();
    const isSingle = modalMode === "single" && executablePlans.length === 1;
    const isSingleRemediation =
      isSingle && executablePlans[0].actionType === "resolve_stale_pending_payment";
    setDryRunModal(null);
    setDryRunConfirmed(false);
    stopBatchRef.current = false;
    setMigStopRequested(false);
    setMigRunning(true);
    setMigProgress({ done: 0, total: executablePlans.length });

    try {
      if (isSingleRemediation) {
        const onlyPlan = executablePlans[0];
        try {
          const res = await executeOneMigrationPlan(onlyPlan, noteToUse);
          setMigProgress({ done: 1, total: 1 });
          setMigResultsByTenant((prev) => ({ ...prev, [res.tenantId]: res }));
          if (res.verification) {
            setMigVerifyByTenant((prev) => ({
              ...prev,
              [res.tenantId]: res.verification as MigrationVerificationResult,
            }));
          }
          auditLoadedRef.current = false;
          await loadCoreData();
          onToast(
            res.status === "succeeded"
              ? `تمت معالجة حالة pending_payment العالقة (${res.workshopName}) ✓ — راجع النتيجة ثم نفّذ التسوية (A4) بعد المراجعة المستقلة.`
              : res.message,
            5000
          );
        } catch (remErr) {
          const isMigErr = remErr instanceof MigrationOperationError;
          const failRes: TenantMigrationExecutionResult = {
            tenantId: onlyPlan.tenantId,
            workshopName: onlyPlan.workshopName,
            email: onlyPlan.email,
            status: "failed",
            actionType: onlyPlan.actionType,
            auditLogId: isMigErr ? remErr.auditLogId : null,
            beforeState: isMigErr ? remErr.beforeState : "",
            afterState: isMigErr ? remErr.afterState : "",
            message: isMigErr
              ? remErr.message
              : "تعذر تنفيذ معالجة حالة pending_payment العالقة.",
            errorCode: isMigErr ? remErr.code : "TRANSACTION_FAILED",
            retryable: isMigErr ? remErr.retryable : false,
            verification: isMigErr ? remErr.verification : null,
            executedAtIso: new Date().toISOString(),
          };
          setMigResultsByTenant((prev) => ({ ...prev, [onlyPlan.tenantId]: failRes }));
          if (failRes.verification) {
            setMigVerifyByTenant((prev) => ({
              ...prev,
              [onlyPlan.tenantId]: failRes.verification as MigrationVerificationResult,
            }));
          }
          auditLoadedRef.current = false;
          await loadCoreData();
          onToast(failRes.message, 5200);
        }
        return;
      }

      const summary = await runSafeMigrationBatch({
        plans: executablePlans,
        executeOne: (plan) => executeOneMigrationPlan(plan, noteToUse),
        shouldStop: () => stopBatchRef.current,
        onProgress: (res, idx, total) => {
          setMigProgress({ done: idx + 1, total });
          setMigResultsByTenant((prev) => ({ ...prev, [res.tenantId]: res }));
          if (res.verification) {
            setMigVerifyByTenant((prev) => ({
              ...prev,
              [res.tenantId]: res.verification as MigrationVerificationResult,
            }));
          }
        },
      });

      setMigBatchHistory((prev) => [summary, ...prev].slice(0, 20));
      setSelectedMigIds([]);
      auditLoadedRef.current = false;
      await loadCoreData();

      if (isSingle) {
        const only = summary.results[0];
        if (only?.status === "succeeded") {
          onToast(`تمت العملية والتحقق البعدي بنجاح (${only.workshopName}) ✓`, 4000);
        } else if (only?.status === "skipped") {
          onToast(`تم تخطي الحساب (${only.workshopName}): ${only.message}`, 4000);
        } else {
          onToast(only?.message || "تعذر تنفيذ العملية على الحساب", 4500);
        }
      } else {
        onToast(
          `اكتملت الدفعة: نجح ${summary.succeededCount} · تخطي ${summary.skippedCount} · فشل ${summary.failedCount}${
            summary.stoppedCount > 0 ? ` · متوقف ${summary.stoppedCount}` : ""
          }`,
          5000
        );
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : "";
      onToast(msg || "تعذر تنفيذ دفعة التسوية", 4500);
    } finally {
      setMigRunning(false);
      setMigStopRequested(false);
      stopBatchRef.current = false;
      setMigProgress(null);
    }
  };

  const handleRequestStopBatch = () => {
    if (!migRunning) return;
    stopBatchRef.current = true;
    setMigStopRequested(true);
    onToast("تم طلب إيقاف الدفعة: ستكتمل المعاملة الجارية بأمان ولن يبدأ أي حساب جديد.", 4200);
  };

  const handleExportMigrationReportJson = () => {
    try {
      const jsonText = buildMigrationReportJson(migrationInventory, {
        batchHistory: migBatchHistory,
        latestResultsByTenant: migResultsByTenant,
      });
      const blob = new Blob([jsonText], { type: "application/json;charset=utf-8" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `shubbaki-legacy-migration-report-${new Date().toISOString().slice(0, 10)}.json`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
      onToast("تم تصدير تقرير الجرد ونتائج التسوية بصيغة JSON ✓");
    } catch {
      onToast("تعذر تصدير ملف التقرير بصيغة JSON");
    }
  };

  const lockStatusLabelAr = (st: LockPointerStatus): string => {
    const map: Record<LockPointerStatus, string> = {
      empty_clean: "فارغ ونظيف",
      missing_pointer: "مؤشر مفقود (طلب معلّق غير مربوط)",
      valid_live: "مؤشر حي وسليم",
      orphaned_missing_doc: "مؤشر يتيم (المستند غير موجود)",
      orphaned_terminal: "مؤشر منتهٍ (الطلب موافق/مرفوض)",
      orphaned_mismatch: "مؤشر غير متطابق (مستأجر/نوع)",
    };
    return map[st];
  };

  const categoryLabelAr = (cat: TenantMigrationCategory): { label: string; cls: string } => {
    switch (cat) {
      case "already_clean":
        return { label: "مسوّى ونظيف", cls: "st-active" };
      case "safe_reconcile":
        return { label: "جاهز للتسوية الآمنة", cls: "st-trialing" };
      case "needs_orphan_clear_only":
        return { label: "يحتاج تحرير مؤشر يتيم فقط", cls: "st-pending_payment" };
      case "manual_review_blocked":
        return { label: "محجوب للمراجعة اليدوية", cls: "st-suspended" };
    }
  };

  const filteredTenants = useMemo(() => {
    const q = searchQ.trim().toLowerCase();
    return tenants.filter((t) => {
      const ev = evaluateTenantAccess(t, serverNowMs);
      if (statusFilter === "trialing" && ev.state !== "trialing") return false;
      if (
        statusFilter === "pending_payment" &&
        !ev.hasPendingPayment &&
        t.subscriptionStatus !== "pending_payment"
      ) {
        return false;
      }
      if (statusFilter === "active" && ev.state !== "active" && ev.state !== "owner_free") {
        return false;
      }
      if (statusFilter === "locked" && ev.allowed) return false;
      if (!q) return true;
      return (
        t.email.toLowerCase().includes(q) ||
        t.workshopName.toLowerCase().includes(q) ||
        t.phone.toLowerCase().includes(q) ||
        t.ownerUid.toLowerCase().includes(q)
      );
    });
  }, [tenants, searchQ, statusFilter, serverNowMs]);

  const handleActivate = async (t: TenantAccount, durationDays: AllowedSubscriptionDays) => {
    setBusyId(t.ownerUid);
    try {
      const chosenPlan =
        planChoiceByTenant[t.ownerUid] ||
        (t.planId !== "trial" ? t.planId : plans[0]?.id || "starter");
      await adminActivateTenant(
        adminUser,
        t,
        {
          planId: chosenPlan,
          durationDays,
        }
      );
      auditLoadedRef.current = false;
      await loadCoreData();
      onToast(`تم تفعيل حساب ${t.workshopName || t.email} بنجاح ✓`);
    } catch {
      onToast("تعذر تفعيل الحساب");
    } finally {
      setBusyId(null);
    }
  };

  const handleExtend = async (t: TenantAccount, days: AllowedTrialExtensionDays) => {
    setBusyId(t.ownerUid);
    try {
      await adminExtendTrial(adminUser, t, days);
      auditLoadedRef.current = false;
      await loadCoreData();
      onToast(`تم تمديد التجربة +${days} أيام لـ ${t.workshopName || t.email} ✓`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : "";
      onToast(msg || "تعذر تمديد التجربة", 3800);
    } finally {
      setBusyId(null);
    }
  };

  const handleSuspend = async (t: TenantAccount) => {
    setBusyId(t.ownerUid);
    try {
      await adminSuspendTenant(adminUser, t, "تم إغلاق الحساب من الإدارة");
      auditLoadedRef.current = false;
      await loadCoreData();
      onToast(`تم إيقاف حساب ${t.workshopName || t.email} فوراً`);
    } catch {
      onToast("تعذر إيقاف الحساب");
    } finally {
      setBusyId(null);
    }
  };

  const handleReactivate = async (t: TenantAccount) => {
    setBusyId(t.ownerUid);
    try {
      await adminReactivateTenant(adminUser, t);
      auditLoadedRef.current = false;
      await loadCoreData();
      onToast(`تمت إعادة تفعيل حساب ${t.workshopName || t.email} ✓`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : "";
      onToast(msg || "تعذر إعادة تفعيل الحساب", 3800);
    } finally {
      setBusyId(null);
    }
  };

  const handleGrantExtraTypes = async (t: TenantAccount, delta: number) => {
    setBusyId(t.ownerUid);
    try {
      await adminGrantExtraTypesQuota(adminUser, t, delta);
      auditLoadedRef.current = false;
      await loadCoreData();
      onToast(`تمت إضافة +${delta} أنواع مخصصة للورشة ${t.workshopName || t.email} ✓`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : "";
      onToast(msg || "تعذر إضافة حصة الأنواع المخصصة", 3800);
    } finally {
      setBusyId(null);
    }
  };

  const handleReviewReq = async (req: ActivationRequestDoc, decision: "approved" | "rejected") => {
    setBusyId(req.id);
    try {
      const duration = BILLING_CYCLE_LABELS[req.billingCycle]?.days || 30;
      await adminReviewActivationRequest(adminUser, req, decision, duration);
      auditLoadedRef.current = false;
      await loadCoreData();
      const isAddon = req.requestType === "extra_types_addon";
      onToast(
        decision === "approved"
          ? isAddon
            ? `تم تأكيد الدفع وإضافة +${req.extraTypesCount || DEFAULT_EXTRA_TYPES_PACK_SIZE} أنواع مخصصة فوراً ✓`
            : "تم تأكيد الدفع وتفعيل الاشتراك فوراً ✓"
          : "تم رفض الطلب"
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : "";
      onToast(msg || "تعذر تنفيذ العملية على الطلب", 3800);
    } finally {
      setBusyId(null);
    }
  };

  const handleSaveConfig = async () => {
    const cleanPhone = cfgDraft.whatsappPhone.trim();
    if (cleanPhone.length < 5) {
      onToast("رقم واتساب التفعيل يجب أن يحتوي على 5 أرقام على الأقل", 3500);
      return;
    }
    setBusyId("cfg");
    try {
      await adminSavePlatformConfig(adminUser, { ...cfgDraft, whatsappPhone: cleanPhone });
      auditLoadedRef.current = false;
      await onPlatformDataChanged?.();
      onToast("تم حفظ إعدادات كليك وواتساب ✓");
    } catch {
      onToast("تعذر حفظ الإعدادات");
    } finally {
      setBusyId(null);
    }
  };

  const handleSavePlanItem = async (pl: SubscriptionPlan) => {
    setBusyId(`plan_${pl.id}`);
    try {
      await adminSavePlan(adminUser, pl);
      auditLoadedRef.current = false;
      await onPlatformDataChanged?.();
      onToast(`تم تحديث باقة «${pl.name}» ✓`);
    } catch {
      onToast("تعذر تحديث الباقة");
    } finally {
      setBusyId(null);
    }
  };

  const handleSendResetEmail = async (t: TenantAccount) => {
    setBusyId(`reset_${t.ownerUid}`);
    try {
      await adminSendPasswordResetLink(adminUser, t);
      auditLoadedRef.current = false;
      setResetLinkSent(true);
      onToast(`تم إرسال رابط إعادة تعيين كلمة المرور إلى ${t.email} ✓`, 4000);
    } catch (err) {
      const msg = err instanceof Error ? err.message : "";
      if (msg.includes("user-not-found")) {
        onToast("هذا البريد غير مسجل بكلمة مرور (قد يكون مسجلاً عبر Google فقط)", 4000);
      } else {
        onToast("تعذر إرسال رابط إعادة التعيين، يرجى التحقق من إعدادات المصادقة.", 4200);
      }
    } finally {
      setBusyId(null);
    }
  };

  const handleManualCreateWorkshop = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newWorkshop.trim() || !newEmail.trim() || newPassword.length < 6) {
      onToast("أدخل اسم الورشة والبريد وكلمة مرور (6 أحرف على الأقل)", 3200);
      return;
    }
    setBusyId("create_manual");
    try {
      await adminCreateWorkshopAccount(adminUser, {
        workshopName: newWorkshop.trim(),
        email: newEmail.trim(),
        phone: newPhone.trim(),
        password: newPassword,
        planId: "trial",
        durationDays: null,
      });
      auditLoadedRef.current = false;
      setCreatedCreds({
        email: newEmail.trim().toLowerCase(),
        password: newPassword,
        name: newWorkshop.trim(),
      });
      setNewWorkshop("");
      setNewEmail("");
      setNewPhone("");
      setNewPassword("");
      onToast(
        "تم إنشاء حساب الدخول وإرسال رسالة توثيق البريد. سيبدأ حساب الورشة فور توثيق العميل لبريده ✓",
        4500
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : "";
      if (msg.includes("email-already-in-use")) {
        onToast("هذا البريد مستخدم بالفعل. يمكنك إرسال رابط استعادة كلمة السر له.", 4200);
      } else {
        onToast("تعذر إنشاء الحساب، تحقق من البريد وكلمة المرور.", 3600);
      }
    } finally {
      setBusyId(null);
    }
  };

  const firebaseAuthConsoleUrl = getFirebaseAuthConsoleUrl();

  const fmtDate = (ms: number | null) => {
    if (!ms) return "—";
    return new Date(ms).toISOString().slice(0, 10);
  };

  const actionLabelAr = (action: string): string => {
    const map: Record<string, string> = {
      approve_payment_request: "تأكيد دفع كليك وتفعيل اشتراك",
      approve_extra_types_addon: "تأكيد دفع حزمة أنواع مخصصة إضافية",
      grant_extra_types: "منح حصة أنواع مخصصة إضافية",
      reject_payment_request: "رفض طلب دفع",
      activate_subscription: "تفعيل/تعديل اشتراك",
      extend_trial: "تمديد فترة التجربة",
      suspend_tenant: "إيقاف حساب",
      reactivate_tenant: "إعادة تفعيل حساب",
      save_plan: "تعديل باقة اشتراك",
      update_platform_config: "تحديث إعدادات كليك وواتساب",
      send_password_reset: "إرسال رابط تعيين كلمة مرور",
      create_workshop_manual: "إنشاء حساب ورشة يدوياً",
      reconcile_request_locks: "تسوية أقفال طلبات التفعيل القديمة",
      clear_orphaned_request_lock: "تحرير مؤشر طلب يتيم/منتهٍ",
      resolve_stale_pending_payment: "معالجة حالة pending_payment عالقة",
    };
    return map[action] || action;
  };

  // بطاقة الورشة التفصيلية (الفكرة 2: شريط تقدم المشاريع % + نوع الباقة + تاريخ البدء والانتهاء + أزرار التحكم وواتساب)
  const renderRichWorkshopCard = (t: TenantAccount, compact = false) => {
    const ev = evaluateTenantAccess(t, serverNowMs);
    const isBusy = busyId === t.ownerUid;
    const chosenPlan =
      planChoiceByTenant[t.ownerUid] ||
      (t.planId && t.planId !== "trial" && t.planId !== "owner_free"
        ? t.planId
        : plans[0]?.id || "starter");
    const planObj = plans.find((p) => p.id === t.planId);
    const planName =
      ev.state === "owner_free"
        ? "إدارة المنصة"
        : t.planId === "trial"
          ? "تجريبية (7 أيام)"
          : planObj?.name || t.planId;

    const usedProj = Math.max(0, t.projectCount ?? 0);
    const maxProj =
      ev.state === "owner_free"
        ? -1
        : t.planId === "trial"
          ? 25
          : (planObj?.maxProjects ?? 25);
    const projPct =
      maxProj > 0
        ? Math.min(100, Math.round((usedProj / maxProj) * 100))
        : Math.min(100, usedProj > 0 ? Math.max(15, usedProj * 4) : 0);

    const startMs = tsToMs(t.activatedAt) || tsToMs(t.createdAt);
    const endMs = ev.activeUntilMs || ev.trialEndsAtMs || ev.expiresAtMs;
    const waDirect = t.phone
      ? `https://wa.me/${normalizeJordanWhatsApp(t.phone)}?text=${encodeURIComponent(
          `مرحباً ${t.workshopName || ""}، نتواصل معك من إدارة منصة شُبَّاكِي.`
        )}`
      : null;

    return (
      <div
        key={t.ownerUid}
        className="saas-tenant-card"
        style={{
          display: "flex",
          flexDirection: "column",
          justifyContent: "space-between",
          gap: 10,
          padding: 14,
          borderRadius: 14,
        }}
      >
        <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
          <div className="saas-tenant-top" style={{ alignItems: "flex-start" }}>
            <div>
              <b style={{ fontSize: "0.98rem" }}>{t.workshopName || t.displayName || "بدون اسم"}</b>
              <div className="saas-tenant-sub" style={{ marginTop: 2 }}>
                <span>{t.displayName || t.email}</span>
                {t.phone && <span dir="ltr"> · {t.phone}</span>}
              </div>
              <div className="saas-tenant-sub" style={{ fontSize: "0.74rem", opacity: 0.78 }} dir="ltr">
                {t.email}
              </div>
            </div>
            <span className={`saas-status-tag st-${ev.state}`}>
              {ev.state === "owner_free"
                ? "المالك (دائم)"
                : ev.state === "active"
                  ? `نشط (${ev.activeUntilMs ? `${ev.daysLeft} يوم` : "دائم"})`
                  : ev.state === "trialing"
                    ? `تجربة (${ev.daysLeft} يوم)${ev.hasPendingPayment ? " · طلب دفع" : ""}`
                    : ev.state === "pending_payment"
                      ? "مقفل — طلب دفع"
                      : ev.state === "suspended"
                        ? "موقوف إدارياً"
                        : "منتهي — مقفل"}
            </span>
          </div>

          <div
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 8,
              fontSize: "0.82rem",
            }}
          >
            <span>
              نوع الباقة:{" "}
              <b
                style={{
                  padding: "2px 8px",
                  borderRadius: 6,
                  background: "rgba(148, 163, 184, 0.16)",
                }}
              >
                {planName}
              </b>
            </span>
            {(t.extraCustomTypesQuota || 0) > 0 && (
              <span>
                أنواع إضافية: <b>+{t.extraCustomTypesQuota}</b>
              </span>
            )}
          </div>

          {/* شريط التقدم البصري للمشاريع كما في تصميم الفكرة 2 */}
          <div
            style={{
              padding: "9px 11px",
              borderRadius: 10,
              background: "rgba(15, 23, 42, 0.35)",
              border: "1px solid rgba(148, 163, 184, 0.16)",
            }}
          >
            <div
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                fontSize: "0.8rem",
                fontWeight: 700,
                marginBottom: 6,
              }}
            >
              <span className="tabular-nums">
                مشاريع: {usedProj}/{maxProj < 0 ? "∞" : maxProj}
              </span>
              <span
                className="tabular-nums"
                style={{ color: projPct >= 85 ? "#f87171" : "#f59e0b" }}
              >
                {maxProj < 0 ? "غير محدود" : `${projPct}%`}
              </span>
            </div>
            <div
              style={{
                width: "100%",
                height: 7,
                borderRadius: 999,
                background: "rgba(148, 163, 184, 0.22)",
                overflow: "hidden",
              }}
            >
              <div
                style={{
                  width: `${projPct}%`,
                  height: "100%",
                  borderRadius: 999,
                  background:
                    projPct >= 85
                      ? "#ef4444"
                      : ev.state === "active"
                        ? "#f59e0b"
                        : "#38bdf8",
                }}
              />
            </div>
          </div>

          <div
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              fontSize: "0.76rem",
              opacity: 0.85,
            }}
          >
            <span>
              تاريخ البدء: <b className="tabular-nums">{fmtDate(startMs)}</b>
            </span>
            <span>
              تاريخ الانتهاء: <b className="tabular-nums">{fmtDate(endMs)}</b>
            </span>
          </div>
        </div>

        {ev.state !== "owner_free" && (
          <div style={{ display: "flex", flexDirection: "column", gap: 6, paddingTop: 6, borderTop: "1px solid rgba(148,163,184,0.14)" }}>
            <div className="saas-tenant-acts" style={{ marginTop: 0 }}>
              <select
                value={chosenPlan}
                onChange={(e) =>
                  setPlanChoiceByTenant((prev) => ({ ...prev, [t.ownerUid]: e.target.value }))
                }
                style={{ flex: 1, minWidth: 110 }}
              >
                {plans.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </select>
              <button
                type="button"
                className="btn sm g"
                disabled={isBusy}
                onClick={() => void handleActivate(t, 30)}
              >
                تفعيل شهر
              </button>
              <button
                type="button"
                className="btn sm g"
                disabled={isBusy}
                onClick={() => void handleActivate(t, 90)}
              >
                3 أشهر
              </button>
              <button
                type="button"
                className="btn sm p"
                disabled={isBusy}
                onClick={() => void handleActivate(t, 365)}
              >
                سنة
              </button>
            </div>

            {!compact && (
              <div className="saas-tenant-acts" style={{ marginTop: 0 }}>
                <button
                  type="button"
                  className="btn sm w"
                  disabled={isBusy}
                  onClick={() => void handleExtend(t, 7)}
                >
                  +7 أيام تجربة
                </button>
                {ev.state === "active" &&
                  (() => {
                    const pDef = getPlanDefaultsById(
                      plans.find((p) => p.id === t.planId) || { id: t.planId }
                    );
                    if (!pDef.allowExtraTypesAddon) return null;
                    const baseMax = Math.max(
                      0,
                      Math.min(LAUNCH_MAX_CUSTOM_TYPES, pDef.maxCustomTypes)
                    );
                    const curExtra = t.extraCustomTypesQuota || 0;
                    const remaining = Math.max(
                      0,
                      LAUNCH_MAX_CUSTOM_TYPES - (baseMax + curExtra)
                    );
                    const grantDelta = Math.min(pDef.extraTypesPackSize, remaining);
                    return (
                      <button
                        type="button"
                        className="btn sm p"
                        disabled={isBusy || remaining <= 0}
                        onClick={() => void handleGrantExtraTypes(t, grantDelta)}
                      >
                        {remaining > 0
                          ? `+${grantDelta} أنواع إضافية`
                          : `الحد الأقصى (${LAUNCH_MAX_CUSTOM_TYPES})`}
                      </button>
                    );
                  })()}
                <button
                  type="button"
                  className="btn sm"
                  disabled={isBusy}
                  onClick={() => {
                    setResetTarget(t);
                    setResetLinkSent(false);
                  }}
                >
                  <KeyRound className="ico-xs" aria-hidden="true" />
                  <span>كلمة السر</span>
                </button>
                {waDirect && (
                  <a
                    href={waDirect}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="btn sm p"
                  >
                    <MessageCircle className="ico-xs" aria-hidden="true" />
                    <span>تواصل واتساب</span>
                  </a>
                )}
                {t.subscriptionStatus === "suspended" ? (
                  <button
                    type="button"
                    className="btn sm g"
                    disabled={isBusy}
                    onClick={() => void handleReactivate(t)}
                  >
                    <RotateCcw className="ico-xs" aria-hidden="true" />
                    <span>إعادة التفعيل</span>
                  </button>
                ) : (
                  <button
                    type="button"
                    className="btn sm r"
                    disabled={isBusy}
                    onClick={() => void handleSuspend(t)}
                  >
                    إيقاف الحساب
                  </button>
                )}
              </div>
            )}
          </div>
        )}
      </div>
    );
  };

  return (
    <div className="saas-modal-backdrop" onClick={onClose}>
      <div className="saas-admin-shell" dir="rtl" onClick={(e) => e.stopPropagation()}>
        <div className="saas-sub-head">
          <div className="saas-sub-title">
            <Shield className="ico" aria-hidden="true" />
            <div>
              <h2>لوحة تحكم الفرز والإنجاز (Action-First Triage Dashboard)</h2>
              <p>نظرة عامة شاملة (3 أعمدة) + تبويبات مفصولة للمدفوعات والتجارب ودليل الورش</p>
            </div>
          </div>
          <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
            <div className="saas-search-box" style={{ minWidth: 210, margin: 0 }}>
              <Search className="ico-xs" aria-hidden="true" />
              <input
                value={searchQ}
                placeholder="بحث سريع باسم الورشة أو الهاتف..."
                onChange={(e) => setSearchQ(e.target.value)}
              />
            </div>
            <button
              type="button"
              className="btn sm"
              disabled={loading}
              aria-label="تحديث البيانات"
              onClick={() => void handleManualRefresh()}
            >
              <RefreshCw className="ico-xs" aria-hidden="true" />
              <span>{loading ? "تحديث..." : "تحديث"}</span>
            </button>
            <button type="button" className="saas-close-btn" aria-label="إغلاق" onClick={onClose}>
              <X className="ico-sm" aria-hidden="true" />
            </button>
          </div>
        </div>

        {/* التبويبات: الخانة العامة (الكل) + 3 تبويبات مفصولة لكل عمود + تبويبات الإعدادات والتسوية والتدقيق */}
        <div className="saas-admin-tabs">
          <button
            type="button"
            className={tab === "overview" ? "on" : ""}
            onClick={() => setTab("overview")}
          >
            <LayoutGrid className="ico-xs" aria-hidden="true" />
            <span>الكل (نظرة عامة)</span>
          </button>
          <button
            type="button"
            className={tab === "requests" ? "on" : ""}
            onClick={() => setTab("requests")}
          >
            <CreditCard className="ico-xs" aria-hidden="true" />
            <span>
              1. الموافقات العاجلة لمدفوعات كليك{" "}
              {stats.pendingReqs > 0 ? `(${stats.pendingReqs})` : `(${requests.length})`}
            </span>
          </button>
          <button
            type="button"
            className={tab === "alerts" ? "on" : ""}
            onClick={() => setTab("alerts")}
          >
            <BellRing className="ico-xs" aria-hidden="true" />
            <span>
              2. الاشتراكات التجريبية والمتابعة ({trialAndFollowupTenants.length})
            </span>
          </button>
          <button
            type="button"
            className={tab === "tenants" ? "on" : ""}
            onClick={() => setTab("tenants")}
          >
            <Users className="ico-xs" aria-hidden="true" />
            <span>3. دليل ورش العمل النشطة ({stats.total})</span>
          </button>
          <button
            type="button"
            className={tab === "migration" ? "on" : ""}
            onClick={() => setTab("migration")}
          >
            <ShieldCheck className="ico-xs" aria-hidden="true" />
            <span>
              تسوية الحسابات {migrationAttentionCount > 0 ? `(${migrationAttentionCount})` : ""}
            </span>
          </button>
          <button
            type="button"
            className={tab === "settings" ? "on" : ""}
            onClick={() => setTab("settings")}
          >
            <Settings className="ico-xs" aria-hidden="true" />
            <span>الباقات والإعدادات</span>
          </button>
          <button
            type="button"
            className={tab === "audit" ? "on" : ""}
            onClick={() => setTab("audit")}
          >
            <ClipboardList className="ico-xs" aria-hidden="true" />
            <span>سجل التدقيق</span>
          </button>
        </div>

        <div className="saas-admin-body">
          {/* مؤشرات سريعة */}
          {(tab === "overview" || tab === "tenants") && (
            <div className="saas-kpi-grid">
              <div className="saas-kpi">
                <small>إجمالي الورش</small>
                <b>{stats.total}</b>
              </div>
              <div className="saas-kpi ok">
                <small>فعّالون</small>
                <b>{stats.active}</b>
              </div>
              <div className="saas-kpi warn">
                <small>تجربة</small>
                <b>{stats.trialing}</b>
              </div>
              <div className="saas-kpi bad">
                <small>مقفلة</small>
                <b>{stats.locked}</b>
              </div>
              <div className="saas-kpi pri">
                <small>طلبات كليك</small>
                <b>{stats.pendingReqs}</b>
              </div>
              <div className="saas-kpi warn">
                <small>&lt; يومين</small>
                <b>{stats.expiringSoon}</b>
              </div>
            </div>
          )}

          {/* ==================== التبويب العام: الكل (الأعمدة الثلاثة جنباً إلى جنب كما في الفكرة 2) ==================== */}
          {tab === "overview" && (
            <div
              style={{
                display: "grid",
                gridTemplateColumns: "repeat(auto-fit, minmax(290px, 1fr))",
                gap: 14,
                alignItems: "start",
              }}
            >
              {/* العمود الأول: الموافقات العاجلة لمدفوعات كليك */}
              <div
                className="saas-section"
                style={{
                  margin: 0,
                  padding: 14,
                  borderRadius: 16,
                  display: "flex",
                  flexDirection: "column",
                  gap: 12,
                }}
              >
                <div
                  style={{
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    borderBottom: "1px solid rgba(148,163,184,0.16)",
                    paddingBottom: 10,
                  }}
                >
                  <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                    <span className="saas-status-tag st-active">{stats.pendingReqs}</span>
                    <h3 style={{ margin: 0, fontSize: "0.95rem" }}>
                      الموافقات العاجلة لمدفوعات كليك
                    </h3>
                  </div>
                  <button
                    type="button"
                    className="btn sm"
                    style={{ width: "auto", margin: 0, padding: "4px 10px", fontSize: 11 }}
                    onClick={() => setTab("requests")}
                  >
                    فتح التبويب ←
                  </button>
                </div>

                {requests.slice(0, 6).map((req) => {
                  const isBusy = busyId === req.id;
                  const planName = plans.find((p) => p.id === req.planId)?.name || req.planId;
                  const waReply = req.phone
                    ? `https://wa.me/${normalizeJordanWhatsApp(req.phone)}?text=${encodeURIComponent(
                        `مرحباً ${req.workshopName}، تم تأكيد حوالة كليك وتفعيل اشتراكك في شُبَّاكِي (${planName}) بنجاح.`
                      )}`
                    : null;

                  return (
                    <div
                      key={req.id}
                      className="saas-tenant-card"
                      style={{ padding: 12, borderRadius: 12, display: "flex", flexDirection: "column", gap: 8 }}
                    >
                      <div className="saas-tenant-top">
                        <div>
                          <b>
                            معرف الدفع #{req.id.slice(0, 5)} — {req.workshopName}
                          </b>
                          <div className="saas-tenant-sub">
                            <span>{req.email}</span>
                            {req.phone && <span dir="ltr"> · {req.phone}</span>}
                          </div>
                        </div>
                        <span
                          className={`saas-status-tag ${
                            req.status === "approved"
                              ? "st-active"
                              : req.status === "rejected"
                                ? "st-suspended"
                                : "st-trialing"
                          }`}
                        >
                          {req.status === "pending"
                            ? "معلّق"
                            : req.status === "approved"
                              ? "مقبول"
                              : "مرفوض"}
                        </span>
                      </div>

                      <div className="saas-tenant-meta" style={{ fontSize: "0.78rem" }}>
                        {req.requestType === "extra_types_addon" ? (
                          <span>
                            المبلغ: <b>{req.addonPriceJod ?? DEFAULT_EXTRA_TYPES_PACK_PRICE_JOD} د.أ (+{req.extraTypesCount || DEFAULT_EXTRA_TYPES_PACK_SIZE} أنواع)</b>
                          </span>
                        ) : (
                          <span>
                            الباقة: <b>{planName} ({BILLING_CYCLE_LABELS[req.billingCycle]?.label || req.billingCycle})</b>
                          </span>
                        )}
                        <span>تاريخ الطلب: <b className="tabular-nums">{fmtDate(tsToMs(req.createdAt))}</b></span>
                      </div>

                      {req.cliqNote && (
                        <div className="saas-note-banner" style={{ margin: 0, fontSize: "0.76rem" }}>
                          <b>مرجع كليك:</b> {req.cliqNote}
                        </div>
                      )}

                      <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                        {req.status === "pending" && (
                          <div style={{ display: "flex", gap: 6 }}>
                            <button
                              type="button"
                              className="btn sm g"
                              style={{ flex: 1, margin: 0 }}
                              disabled={isBusy}
                              onClick={() => void handleReviewReq(req, "approved")}
                            >
                              <CheckCircle2 className="ico-xs" aria-hidden="true" />
                              <span>موافقة</span>
                            </button>
                            <button
                              type="button"
                              className="btn sm r"
                              style={{ width: "auto", margin: 0 }}
                              disabled={isBusy}
                              onClick={() => void handleReviewReq(req, "rejected")}
                            >
                              <XCircle className="ico-xs" aria-hidden="true" />
                              <span>رفض</span>
                            </button>
                          </div>
                        )}
                        {waReply && (
                          <a
                            href={waReply}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="btn sm p full"
                            style={{ margin: 0 }}
                          >
                            <MessageCircle className="ico-xs" aria-hidden="true" />
                            <span>تواصل واتساب</span>
                          </a>
                        )}
                      </div>
                    </div>
                  );
                })}

                {!requests.length && (
                  <p className="saas-empty" style={{ padding: "18px 8px" }}>
                    {loading ? "جارٍ تحميل طلبات كليك..." : "لا توجد طلبات كليك حالياً."}
                  </p>
                )}
              </div>

              {/* العمود الثاني: الاشتراكات التجريبية والمتابعة */}
              <div
                className="saas-section"
                style={{
                  margin: 0,
                  padding: 14,
                  borderRadius: 16,
                  display: "flex",
                  flexDirection: "column",
                  gap: 12,
                }}
              >
                <div
                  style={{
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    borderBottom: "1px solid rgba(148,163,184,0.16)",
                    paddingBottom: 10,
                  }}
                >
                  <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                    <span className="saas-status-tag st-trialing">
                      {trialAndFollowupTenants.length}
                    </span>
                    <h3 style={{ margin: 0, fontSize: "0.95rem" }}>
                      الاشتراكات التجريبية والمتابعة
                    </h3>
                  </div>
                  <button
                    type="button"
                    className="btn sm"
                    style={{ width: "auto", margin: 0, padding: "4px 10px", fontSize: 11 }}
                    onClick={() => setTab("alerts")}
                  >
                    فتح التبويب ←
                  </button>
                </div>

                {trialAndFollowupTenants.slice(0, 6).map(({ tenant: t, access: ev }) => {
                  const isTrial = ev.state === "trialing";
                  const expiresAtIso = fmtDate(ev.expiresAtMs);
                  const planName =
                    t.planId === "trial"
                      ? "تجربة مجانية (7 أيام)"
                      : plans.find((p) => p.id === t.planId)?.name || t.planId;
                  const waReminder = t.phone
                    ? `https://wa.me/${normalizeJordanWhatsApp(t.phone)}?text=${encodeURIComponent(
                        `مرحباً ${t.workshopName || ""}، نذكّرك بأنه متبقي (${ev.remainingLabel}) على انتهاء ${
                          isTrial ? "فترتك التجريبية" : "اشتراكك"
                        } في شُبَّاكِي. للتفعيل أو التجديد عبر كليك (YTSH - البنك العربي) تواصل معنا الآن.`
                      )}`
                    : null;

                  return (
                    <div
                      key={t.ownerUid}
                      className="saas-tenant-card"
                      style={{ padding: 12, borderRadius: 12, display: "flex", flexDirection: "column", gap: 8 }}
                    >
                      <div className="saas-tenant-top">
                        <div>
                          <b>{t.workshopName || t.displayName || "بدون اسم"}</b>
                          <div className="saas-tenant-sub">
                            <span>العميل: {t.displayName || t.email}</span>
                            {t.phone && <span dir="ltr"> · {t.phone}</span>}
                          </div>
                        </div>
                        <span className="saas-status-tag st-trialing">
                          {isTrial ? "تجربة" : "متابعة"}
                        </span>
                      </div>

                      <div style={{ fontSize: "0.8rem", display: "flex", flexDirection: "column", gap: 4 }}>
                        <div>
                          نوع الباقة: <b>{planName}</b>
                        </div>
                        <div style={{ color: "#f59e0b", fontWeight: 700 }}>
                          تاريخ الانتهاء: {ev.remainingLabel} ({expiresAtIso})
                        </div>
                        <div style={{ opacity: 0.8 }}>
                          تاريخ التسجيل: <span className="tabular-nums">{fmtDate(tsToMs(t.createdAt))}</span> · المشاريع: <b>{t.projectCount ?? 0}</b>
                        </div>
                      </div>

                      <div style={{ display: "flex", gap: 6 }}>
                        {waReminder && (
                          <a
                            href={waReminder}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="btn sm p"
                            style={{ flex: 1, margin: 0 }}
                          >
                            <MessageCircle className="ico-xs" aria-hidden="true" />
                            <span>تذكير واتساب</span>
                          </a>
                        )}
                        <button
                          type="button"
                          className="btn sm g"
                          style={{ width: "auto", margin: 0 }}
                          disabled={busyId === t.ownerUid}
                          onClick={() => void handleActivate(t, 30)}
                        >
                          تفعيل شهر
                        </button>
                      </div>
                    </div>
                  );
                })}

                {!trialAndFollowupTenants.length && (
                  <p className="saas-empty" style={{ padding: "18px 8px" }}>
                    {loading ? "جارٍ التحميل..." : "لا توجد تجارب أو اشتراكات بحاجة لمتابعة حالياً."}
                  </p>
                )}
              </div>

              {/* العمود الثالث: دليل ورش العمل النشطة (ببطاقات التفاصيل وشريط التقدم %) */}
              <div
                className="saas-section"
                style={{
                  margin: 0,
                  padding: 14,
                  borderRadius: 16,
                  display: "flex",
                  flexDirection: "column",
                  gap: 12,
                }}
              >
                <div
                  style={{
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    borderBottom: "1px solid rgba(148,163,184,0.16)",
                    paddingBottom: 10,
                  }}
                >
                  <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                    <span className="saas-status-tag st-active">{ filteredTenants.length }</span>
                    <h3 style={{ margin: 0, fontSize: "0.95rem" }}>دليل ورش العمل النشطة</h3>
                  </div>
                  <button
                    type="button"
                    className="btn sm"
                    style={{ width: "auto", margin: 0, padding: "4px 10px", fontSize: 11 }}
                    onClick={() => setTab("tenants")}
                  >
                    فتح التبويب ←
                  </button>
                </div>

                {filteredTenants.slice(0, 6).map((t) => renderRichWorkshopCard(t, true))}

                {!filteredTenants.length && (
                  <p className="saas-empty" style={{ padding: "18px 8px" }}>
                    {loading ? "جارٍ تحميل الورش..." : "لا توجد ورش مطابقة."}
                  </p>
                )}
              </div>
            </div>
          )}

          {/* ==================== التبويب المفصول 3: دليل ورش العمل النشطة وإدارة الورش ==================== */}
          {tab === "tenants" && (
            <>
              {migrationAttentionCount > 0 && (
                <div
                  className="saas-section"
                  style={{ borderColor: "rgba(37, 99, 235, 0.45)", marginBottom: 12 }}
                >
                  <div className="saas-tenant-top">
                    <div>
                      <h3 style={{ marginBottom: 4 }}>
                        جاهزية تسوية الحسابات القديمة ({migrationInventory.summary.unreconciledCount} غير مسوّى ·{" "}
                        {migrationInventory.summary.manualReviewBlockedCount} محجوب للمراجعة اليدوية)
                      </h3>
                      <p className="rtip" style={{ margin: 0 }}>
                        تقرير جرد قرائي فقط — لا يتم تعديل أي حساب تلقائياً. جاهز للتسوية الآمنة:{" "}
                        <b>{migrationInventory.summary.safeReconcileCount}</b> · مؤشرات يتيمة فقط:{" "}
                        <b>{migrationInventory.summary.needsOrphanClearOnlyCount}</b>.
                      </p>
                    </div>
                    <button
                      type="button"
                      className="btn sm p"
                      onClick={() => setTab("migration")}
                    >
                      <ShieldCheck className="ico-xs" aria-hidden="true" />
                      <span>فتح تبويب تسوية الحسابات</span>
                    </button>
                  </div>
                </div>
              )}

              {legacyQuotaReview.length > 0 && (
                <div className="saas-section" style={{ borderColor: "rgba(245, 158, 11, 0.45)", marginBottom: 12 }}>
                  <h3>
                    تنبيه مراجعة الحصص القديمة ({legacyQuotaReview.length} حساب يتجاوز سقف {LAUNCH_MAX_CUSTOM_TYPES} أنواع)
                  </h3>
                  <p className="rtip" style={{ marginBottom: 8 }}>
                    لا يتم حذف أو خفض حصة أي عميل تلقائياً. هذه الحسابات محكومة فعلياً بسقف{" "}
                    <b>{LAUNCH_MAX_CUSTOM_TYPES} أنواع مخصصة</b> عند الحفظ السحابي، وتحتاج مراجعة يدوية وموافقتك قبل أي تعديل:
                  </p>
                  <div className="saas-admin-list" style={{ gap: 6 }}>
                    {legacyQuotaReview.map((item) => (
                      <div key={item.tenant.ownerUid} className="saas-tenant-card" style={{ padding: "8px 10px" }}>
                        <div className="saas-tenant-top">
                          <b>{item.tenant.workshopName || item.tenant.displayName || "ورشة"}</b>
                          <span className="saas-status-tag st-trialing">
                            مسجّل +{item.storedExtra} · الحد الفعّال {item.effectiveCap}
                          </span>
                        </div>
                        <div className="saas-tenant-meta">
                          <span>الباقة: <b>{item.planName}</b></span>
                          <span>الحالة: <b>{item.reason}</b></span>
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              <div className="saas-filter-bar">
                <div className="saas-search-box">
                  <Search className="ico-xs" aria-hidden="true" />
                  <input
                    value={searchQ}
                    placeholder="ابحث باسم الورشة أو البريد أو الهاتف..."
                    onChange={(e) => setSearchQ(e.target.value)}
                  />
                </div>
                <div className="saas-filter-pills">
                  {(
                    [
                      ["all", "الكل"],
                      ["active", "فعّال"],
                      ["trialing", "تجربة"],
                      ["pending_payment", "طلب دفع"],
                      ["locked", "مقفل"],
                    ] as const
                  ).map(([k, lbl]) => (
                    <button
                      key={k}
                      type="button"
                      className={statusFilter === k ? "on" : ""}
                      onClick={() => setStatusFilter(k)}
                    >
                      {lbl}
                    </button>
                  ))}
                  <button
                    type="button"
                    className={`saas-add-manual-btn${createOpen ? " on" : ""}`}
                    onClick={() => {
                      setCreateOpen((v) => !v);
                      setCreatedCreds(null);
                    }}
                  >
                    <UserPlus className="ico-xs" aria-hidden="true" />
                    <span>إنشاء حساب يدوياً</span>
                  </button>
                </div>
              </div>

              {createOpen && (
                <form className="saas-section saas-manual-create" onSubmit={handleManualCreateWorkshop}>
                  <h3>إنشاء حساب دخول لورشة (يتطلب توثيق البريد قبل بدء التجربة)</h3>
                  <div className="saas-form-row">
                    <label>
                      <span>اسم الورشة *</span>
                      <input
                        value={newWorkshop}
                        maxLength={120}
                        placeholder="ورشة الأمل"
                        onChange={(e) => setNewWorkshop(e.target.value)}
                      />
                    </label>
                    <label>
                      <span>البريد الإلكتروني *</span>
                      <input
                        type="email"
                        dir="ltr"
                        value={newEmail}
                        maxLength={200}
                        placeholder="workshop@example.com"
                        onChange={(e) => setNewEmail(e.target.value)}
                      />
                    </label>
                  </div>
                  <div className="saas-form-row">
                    <label>
                      <span>كلمة المرور اليدوية (6 أحرف+) *</span>
                      <input
                        type="text"
                        dir="ltr"
                        value={newPassword}
                        minLength={6}
                        maxLength={64}
                        placeholder="مثال: Workshop@2026"
                        onChange={(e) => setNewPassword(e.target.value)}
                      />
                    </label>
                    <label>
                      <span>رقم الهاتف / واتساب (اختياري)</span>
                      <input
                        dir="ltr"
                        value={newPhone}
                        maxLength={30}
                        placeholder="079xxxxxxx"
                        onChange={(e) => setNewPhone(e.target.value)}
                      />
                    </label>
                  </div>
                  <div className="saas-tenant-acts" style={{ marginBottom: 8 }}>
                    <button
                      type="submit"
                      className="btn sm g"
                      disabled={busyId === "create_manual"}
                    >
                      <UserPlus className="ico-xs" aria-hidden="true" />
                      <span>
                        {busyId === "create_manual"
                          ? "جارٍ الإنشاء..."
                          : "إنشاء الحساب وإرسال رسالة التوثيق"}
                      </span>
                    </button>
                  </div>
                  {createdCreds && (
                    <div className="saas-ok-box">
                      <div>
                        <b>تم إنشاء حساب الدخول لـ {createdCreds.name} وإرسال رسالة التوثيق:</b>{" "}
                        <span dir="ltr">{createdCreds.email}</span> | كلمة المرور:{" "}
                        <b dir="ltr">{createdCreds.password}</b>
                      </div>
                      <button
                        type="button"
                        className="btn sm"
                        style={{ marginTop: 6 }}
                        onClick={() => {
                          const txt = `بيانات الدخول لتطبيق شُبَّاكِي (${createdCreds.name}):\nالبريد: ${createdCreds.email}\nكلمة المرور: ${createdCreds.password}\nملاحظة: يرجى توثيق البريد الإلكتروني من الرسالة المرسلة قبل الاستخدام.`;
                          navigator.clipboard?.writeText(txt);
                          onToast("تم نسخ بيانات الدخول ✓");
                        }}
                      >
                        <Copy className="ico-xs" aria-hidden="true" />
                        <span>نسخ بيانات الدخول لإرسالها للعميل</span>
                      </button>
                    </div>
                  )}
                </form>
              )}

              <div
                style={{
                  display: "grid",
                  gridTemplateColumns: "repeat(auto-fill, minmax(310px, 1fr))",
                  gap: 12,
                }}
              >
                {filteredTenants.map((t) => renderRichWorkshopCard(t, false))}
              </div>
              {!filteredTenants.length && (
                <p className="saas-empty">
                  {loading ? "جارٍ تحميل الورش..." : "لا توجد ورش مطابقة للبحث."}
                </p>
              )}
            </>
          )}

          {/* ==================== التبويب المفصول 1: الموافقات العاجلة لمدفوعات كليك ==================== */}
          {tab === "requests" && (
            <div
              style={{
                display: "grid",
                gridTemplateColumns: "repeat(auto-fill, minmax(310px, 1fr))",
                gap: 12,
              }}
            >
              {requests.map((req) => {
                const isBusy = busyId === req.id;
                const planName = plans.find((p) => p.id === req.planId)?.name || req.planId;
                const waReply = req.phone
                  ? `https://wa.me/${normalizeJordanWhatsApp(req.phone)}?text=${encodeURIComponent(
                      `مرحباً ${req.workshopName}، تم تأكيد حوالة كليك وتفعيل اشتراكك في شُبَّاكِي (${planName}) بنجاح.`
                    )}`
                  : null;

                return (
                  <div
                    key={req.id}
                    className="saas-tenant-card"
                    style={{ display: "flex", flexDirection: "column", justifyContent: "space-between", gap: 10, padding: 14 }}
                  >
                    <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                      <div className="saas-tenant-top">
                        <div>
                          <b>
                            معرف الدفع #{req.id.slice(0, 6)} — {req.workshopName}
                          </b>
                          <div className="saas-tenant-sub">
                            <span>{req.email}</span>
                            {req.phone && <span dir="ltr"> · {req.phone}</span>}
                          </div>
                        </div>
                        <span
                          className={`saas-status-tag ${
                            req.status === "approved"
                              ? "st-active"
                              : req.status === "rejected"
                                ? "st-suspended"
                                : "st-trialing"
                          }`}
                        >
                          {req.status === "pending"
                            ? "قيد المراجعة"
                            : req.status === "approved"
                              ? "تم التأكيد والتفعيل"
                              : "مرفوض"}
                        </span>
                      </div>

                      <div className="saas-tenant-meta">
                        {req.requestType === "extra_types_addon" ? (
                          <>
                            <span>
                              نوع الطلب: <b>حزمة أنواع إضافية (+{req.extraTypesCount || DEFAULT_EXTRA_TYPES_PACK_SIZE} أنواع)</b>
                            </span>
                            <span>
                              المبلغ (مرة واحدة): <b>{req.addonPriceJod ?? DEFAULT_EXTRA_TYPES_PACK_PRICE_JOD} دنانير</b>
                            </span>
                            <span>الباقة: <b>{planName}</b></span>
                          </>
                        ) : (
                          <>
                            <span>الباقة: <b>{planName}</b></span>
                            <span>المدة: <b>{BILLING_CYCLE_LABELS[req.billingCycle]?.label || req.billingCycle}</b></span>
                          </>
                        )}
                        <span>تاريخ الطلب: <b className="tabular-nums">{fmtDate(tsToMs(req.createdAt))}</b></span>
                      </div>

                      {req.cliqNote && (
                        <div className="saas-note-banner" style={{ margin: 0 }}>
                          <b>ملاحظة كليك:</b> {req.cliqNote}
                        </div>
                      )}
                    </div>

                    <div style={{ display: "flex", flexDirection: "column", gap: 6, paddingTop: 6 }}>
                      {req.status === "pending" && (
                        <div style={{ display: "flex", gap: 6 }}>
                          <button
                            type="button"
                            className="btn sm g"
                            style={{ flex: 1, margin: 0 }}
                            disabled={isBusy}
                            onClick={() => void handleReviewReq(req, "approved")}
                          >
                            <CheckCircle2 className="ico-xs" aria-hidden="true" />
                            <span>
                              {req.requestType === "extra_types_addon"
                                ? `موافقة (+${req.extraTypesCount || DEFAULT_EXTRA_TYPES_PACK_SIZE} أنواع)`
                                : "موافقة وتفعيل الاشتراك"}
                            </span>
                          </button>
                          <button
                            type="button"
                            className="btn sm r"
                            style={{ width: "auto", margin: 0 }}
                            disabled={isBusy}
                            onClick={() => void handleReviewReq(req, "rejected")}
                          >
                            <XCircle className="ico-xs" aria-hidden="true" />
                            <span>رفض</span>
                          </button>
                        </div>
                      )}
                      {waReply && (
                        <a
                          href={waReply}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="btn sm p full"
                          style={{ margin: 0 }}
                        >
                          <MessageCircle className="ico-xs" aria-hidden="true" />
                          <span>تواصل واتساب</span>
                        </a>
                      )}
                    </div>
                  </div>
                );
              })}
              {!requests.length && (
                <p className="saas-empty" style={{ gridColumn: "1 / -1" }}>
                  {loading ? "جارٍ تحميل طلبات كليك..." : "لا توجد طلبات دفع عبر كليك حتى الآن."}
                </p>
              )}
            </div>
          )}

          {/* ==================== التبويب المفصول 2: الاشتراكات التجريبية والمتابعة ==================== */}
          {tab === "alerts" && (
            <div className="saas-admin-list">
              <div className="saas-note-banner">
                <b>متابعة الاشتراكات التجريبية (7 أيام) والورش القريبة من الانتهاء:</b>{" "}
                يمكنك من هذا التبويب متابعة جميع الورش في فترة التجربة أو التي قارب اشتراكها على الانتهاء، وإرسال تذكير فوري عبر واتساب أو البريد الإلكتروني أو تمديد تجربتها.
              </div>

              <div
                style={{
                  display: "grid",
                  gridTemplateColumns: "repeat(auto-fill, minmax(310px, 1fr))",
                  gap: 12,
                }}
              >
                {trialAndFollowupTenants.map(({ tenant: t, access: ev }) => {
                  const isBusy = busyId === t.ownerUid;
                  const isTrial = ev.state === "trialing";
                  const expiresAtIso = fmtDate(ev.expiresAtMs);
                  const usedProj = Math.max(0, t.projectCount ?? 0);
                  const maxProj = 25;
                  const projPct = Math.min(100, Math.round((usedProj / maxProj) * 100));
                  const emailPkg = buildExpiryReminderEmailContent({
                    workshopName: t.workshopName || t.displayName || "ورشتي",
                    userEmail: t.email,
                    adminEmail: OWNER_ADMIN_EMAIL,
                    phone: t.phone,
                    isTrial,
                    remainingLabel: ev.remainingLabel,
                    expiresAtIso,
                    whatsappPhone: config.whatsappPhone || DEFAULT_WHATSAPP_PHONE,
                  });
                  const waReminder = t.phone
                    ? `https://wa.me/${normalizeJordanWhatsApp(t.phone)}?text=${encodeURIComponent(
                        `مرحباً ${t.workshopName || ""}، نذكّرك بأنه متبقي (${ev.remainingLabel}) على انتهاء ${
                          isTrial ? "فترتك التجريبية" : "اشتراكك"
                        } في شُبَّاكِي. للتفعيل أو التجديد عبر كليك (YTSH - البنك العربي) تواصل معنا الآن.`
                      )}`
                    : null;

                  return (
                    <div
                      key={t.ownerUid}
                      className="saas-tenant-card"
                      style={{ display: "flex", flexDirection: "column", justifyContent: "space-between", gap: 10, padding: 14 }}
                    >
                      <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                        <div className="saas-tenant-top">
                          <div>
                            <b>{t.workshopName || t.displayName || "بدون اسم"}</b>
                            <div className="saas-tenant-sub">
                              <span>{t.email}</span>
                              {t.phone && <span dir="ltr"> · {t.phone}</span>}
                            </div>
                          </div>
                          <span className="saas-status-tag st-trialing">
                            <Clock className="ico-xs" aria-hidden="true" />{" "}
                            {isTrial ? "تجربة" : "متابعة"} · {ev.remainingLabel}
                          </span>
                        </div>

                        <div className="saas-tenant-meta">
                          <span>نوع الباقة: <b>{plans.find((p) => p.id === t.planId)?.name || "تجربة مجانية"}</b></span>
                          <span style={{ color: "#f59e0b" }}>تاريخ الانتهاء: <b className="tabular-nums">{expiresAtIso}</b></span>
                          <span>تاريخ البدء: <b className="tabular-nums">{fmtDate(tsToMs(t.createdAt))}</b></span>
                        </div>

                        {/* شريط التقدم للمشاريع المحفوظة */}
                        <div
                          style={{
                            padding: "8px 10px",
                            borderRadius: 10,
                            background: "rgba(15, 23, 42, 0.35)",
                            border: "1px solid rgba(148, 163, 184, 0.16)",
                          }}
                        >
                          <div
                            style={{
                              display: "flex",
                              justifyContent: "space-between",
                              fontSize: "0.78rem",
                              fontWeight: 700,
                              marginBottom: 4,
                            }}
                          >
                            <span className="tabular-nums">مشاريع: {usedProj}/{maxProj}</span>
                            <span className="tabular-nums" style={{ color: "#f59e0b" }}>{projPct}%</span>
                          </div>
                          <div
                            style={{
                              width: "100%",
                              height: 6,
                              borderRadius: 999,
                              background: "rgba(148, 163, 184, 0.22)",
                              overflow: "hidden",
                            }}
                          >
                            <div
                              style={{
                                width: `${projPct}%`,
                                height: "100%",
                                borderRadius: 999,
                                background: "#f59e0b",
                              }}
                            />
                          </div>
                        </div>
                      </div>

                      <div style={{ display: "flex", flexDirection: "column", gap: 6, paddingTop: 6 }}>
                        {waReminder && (
                          <a
                            href={waReminder}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="btn sm p full"
                            style={{ margin: 0 }}
                          >
                            <MessageCircle className="ico-xs" aria-hidden="true" />
                            <span>تذكير واتساب</span>
                          </a>
                        )}
                        <div className="saas-tenant-acts" style={{ marginTop: 0 }}>
                          <a href={emailPkg.mailtoUrl} className="btn sm">
                            <Mail className="ico-xs" aria-hidden="true" />
                            <span>تذكير بالإيميل</span>
                          </a>
                          <button
                            type="button"
                            className="btn sm g"
                            disabled={isBusy}
                            onClick={() => void handleActivate(t, 30)}
                          >
                            تفعيل شهر
                          </button>
                          <button
                            type="button"
                            className="btn sm w"
                            disabled={isBusy}
                            onClick={() => void handleExtend(t, 7)}
                          >
                            +7 أيام تجربة
                          </button>
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>

              {!trialAndFollowupTenants.length && (
                <p className="saas-empty">
                  لا توجد حالياً حسابات تجريبية أو اشتراكات بحاجة لمتابعة.
                </p>
              )}
            </div>
          )}

          {/* 4. الباقات وإعدادات كليك وواتساب */}
          {tab === "settings" && (
            <div className="saas-admin-list">
              <div className="saas-section">
                <h3>إعدادات الدفع العامة (كليك وواتساب)</h3>
                <div className="saas-form-row">
                  <label>
                    <span>رقم واتساب التفعيل</span>
                    <input
                      dir="ltr"
                      value={cfgDraft.whatsappPhone}
                      maxLength={30}
                      onChange={(e) => setCfgDraft({ ...cfgDraft, whatsappPhone: e.target.value })}
                    />
                  </label>
                  <label>
                    <span>الاسم المستعار في كليك (CliQ Alias)</span>
                    <input
                      value={cfgDraft.cliqAlias}
                      maxLength={100}
                      onChange={(e) => setCfgDraft({ ...cfgDraft, cliqAlias: e.target.value })}
                    />
                  </label>
                </div>
                <div className="saas-form-row">
                  <label>
                    <span>اسم البنك / المحفظة</span>
                    <input
                      value={cfgDraft.cliqBankName}
                      maxLength={100}
                      onChange={(e) => setCfgDraft({ ...cfgDraft, cliqBankName: e.target.value })}
                    />
                  </label>
                  <label>
                    <span>اسم صاحب الحساب</span>
                    <input
                      value={cfgDraft.cliqHolderName}
                      maxLength={120}
                      onChange={(e) => setCfgDraft({ ...cfgDraft, cliqHolderName: e.target.value })}
                    />
                  </label>
                </div>
                <label className="saas-note-input">
                  <span>تعليمات التحويل للعملاء</span>
                  <input
                    value={cfgDraft.supportNote}
                    maxLength={500}
                    onChange={(e) => setCfgDraft({ ...cfgDraft, supportNote: e.target.value })}
                  />
                </label>
                <label className="saas-note-input">
                  <span>مدة التجربة المجانية (للعرض فقط — ثابتة في الإطلاق التجريبي)</span>
                  <input
                    value={`${DEFAULT_TRIAL_DAYS} أيام (ثابتة ولا يمكن تعديلها من الواجهة أو العميل)`}
                    readOnly
                    disabled
                  />
                </label>

                <button
                  type="button"
                  className="btn p sm"
                  disabled={busyId === "cfg"}
                  onClick={() => void handleSaveConfig()}
                >
                  <Save className="ico-xs" aria-hidden="true" />
                  <span>{busyId === "cfg" ? "جارٍ الحفظ..." : "حفظ إعدادات الدفع"}</span>
                </button>
              </div>

              <div className="saas-section">
                <h3>أمان الإدارة في المرحلة المجانية</h3>
                <p className="saas-cliq-note">
                  جميع صلاحيات الإدارة مقفولة حصراً على بريد المالك الأساسي الموثّق{" "}
                  <b dir="ltr">{OWNER_ADMIN_EMAIL}</b> داخل قواعد أمان Firestore (دون مدراء إضافيين
                  في هذه المرحلة لضمان أعلى أمان بأقل استهلاك قراءات على خطة Spark المجانية).
                </p>
              </div>

              <div className="saas-section">
                <h3>تعديل الباقات والأسعار وحدود الاستخدام</h3>
                {plansDraft.map((pl, idx) => (
                  <div key={pl.id} className="saas-plan-edit-row">
                    <div className="saas-form-row">
                      <label>
                        <span>اسم الباقة ({pl.id})</span>
                        <input
                          value={pl.name}
                          maxLength={80}
                          onChange={(e) => {
                            const next = plansDraft.slice();
                            next[idx] = { ...pl, name: e.target.value };
                            setPlansDraft(next);
                          }}
                        />
                      </label>
                      <label>
                        <span>نص السعر المعروض</span>
                        <input
                          value={pl.priceLabel}
                          maxLength={60}
                          onChange={(e) => {
                            const next = plansDraft.slice();
                            next[idx] = { ...pl, priceLabel: e.target.value };
                            setPlansDraft(next);
                          }}
                        />
                      </label>
                    </div>
                    <div className="saas-form-row">
                      <label>
                        <span>السعر الشهري (دينار)</span>
                        <input
                          type="number"
                          dir="ltr"
                          value={pl.priceMonthlyJod}
                          onChange={(e) => {
                            const next = plansDraft.slice();
                            next[idx] = { ...pl, priceMonthlyJod: Number(e.target.value) || 0 };
                            setPlansDraft(next);
                          }}
                        />
                      </label>
                      <label>
                        <span>حد المشاريع (-1 غير محدود)</span>
                        <input
                          type="number"
                          dir="ltr"
                          value={pl.maxProjects}
                          onChange={(e) => {
                            const next = plansDraft.slice();
                            next[idx] = { ...pl, maxProjects: Number(e.target.value) };
                            setPlansDraft(next);
                          }}
                        />
                      </label>
                    </div>
                    {(() => {
                      const def = getPlanDefaultsById(pl);
                      return (
                        <>
                          <div className="saas-form-row">
                            <label>
                              <span>حد الأنواع الجديدة (0 ممنوع، الحد الأقصى {LAUNCH_MAX_CUSTOM_TYPES})</span>
                              <input
                                type="number"
                                dir="ltr"
                                min={0}
                                max={LAUNCH_MAX_CUSTOM_TYPES}
                                value={pl.maxCustomTypes ?? def.maxCustomTypes}
                                onChange={(e) => {
                                  const val = Math.max(
                                    0,
                                    Math.min(LAUNCH_MAX_CUSTOM_TYPES, Number(e.target.value) || 0)
                                  );
                                  const next = plansDraft.slice();
                                  next[idx] = {
                                    ...pl,
                                    maxCustomTypes: val,
                                    allowCustomTypes: val !== 0,
                                  };
                                  setPlansDraft(next);
                                }}
                              />
                            </label>
                            <label>
                              <span>حد العلاقات الجديدة لكل نوع (-1 مفتوح)</span>
                              <input
                                type="number"
                                dir="ltr"
                                value={pl.maxCustomFieldsPerType ?? def.maxCustomFieldsPerType}
                                onChange={(e) => {
                                  const next = plansDraft.slice();
                                  next[idx] = { ...pl, maxCustomFieldsPerType: Number(e.target.value) };
                                  setPlansDraft(next);
                                }}
                              />
                            </label>
                          </div>

                          {(pl.allowExtraTypesAddon ?? def.allowExtraTypesAddon) && (
                            <div className="saas-form-row">
                              <label>
                                <span>عدد الأنواع في الحزمة الإضافية</span>
                                <input
                                  type="number"
                                  dir="ltr"
                                  value={pl.extraTypesPackSize ?? def.extraTypesPackSize}
                                  onChange={(e) => {
                                    const next = plansDraft.slice();
                                    next[idx] = { ...pl, extraTypesPackSize: Number(e.target.value) || 5 };
                                    setPlansDraft(next);
                                  }}
                                />
                              </label>
                              <label>
                                <span>سعر الحزمة (دينار / مرة واحدة مع الاشتراك)</span>
                                <input
                                  type="number"
                                  dir="ltr"
                                  value={pl.extraTypesPackPriceJod ?? def.extraTypesPackPriceJod}
                                  onChange={(e) => {
                                    const next = plansDraft.slice();
                                    next[idx] = { ...pl, extraTypesPackPriceJod: Number(e.target.value) || 0 };
                                    setPlansDraft(next);
                                  }}
                                />
                              </label>
                            </div>
                          )}

                          <div className="saas-plan-checks">
                            <label>
                              <input
                                type="checkbox"
                                checked={pl.allowExport}
                                onChange={(e) => {
                                  const next = plansDraft.slice();
                                  next[idx] = { ...pl, allowExport: e.target.checked };
                                  setPlansDraft(next);
                                }}
                              />
                              <span>السماح باستيراد وتصدير الأنواع والقياسات (PDF/Excel/JSON)</span>
                            </label>
                            <label>
                              <input
                                type="checkbox"
                                checked={pl.allowExtraTypesAddon ?? def.allowExtraTypesAddon}
                                onChange={(e) => {
                                  const next = plansDraft.slice();
                                  next[idx] = { ...pl, allowExtraTypesAddon: e.target.checked };
                                  setPlansDraft(next);
                                }}
                              />
                              <span>تفعيل حزم الأنواع الإضافية المدفوعة (لآخر باقة)</span>
                            </label>
                            <label>
                              <input
                                type="checkbox"
                                checked={pl.active}
                                onChange={(e) => {
                                  const next = plansDraft.slice();
                                  next[idx] = { ...pl, active: e.target.checked };
                                  setPlansDraft(next);
                                }}
                              />
                              <span>الباقة مفعّلة</span>
                            </label>
                            <button
                              type="button"
                              className="btn sm g"
                              disabled={busyId === `plan_${pl.id}`}
                              onClick={() => void handleSavePlanItem(pl)}
                            >
                              <Save className="ico-xs" aria-hidden="true" />
                              <span>حفظ الباقة</span>
                            </button>
                          </div>
                        </>
                      );
                    })()}
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* 5. سجل التدقيق غير القابل للتعديل أو الحذف */}
          {tab === "audit" && (
            <div className="saas-admin-list">
              {logs.map((lg) => (
                <div key={lg.id} className="saas-audit-item">
                  <div>
                    <b>{actionLabelAr(lg.action)}</b> — <span>{lg.details}</span>
                    {(lg.beforeState || lg.afterState) && (
                      <div style={{ fontSize: "0.78rem", opacity: 0.85, marginTop: 4 }} dir="ltr">
                        {lg.beforeState ? `قبل: ${lg.beforeState}` : ""}
                        {lg.beforeState && lg.afterState ? "  →  " : ""}
                        {lg.afterState ? `بعد: ${lg.afterState}` : ""}
                      </div>
                    )}
                  </div>
                  <small>
                    {lg.actorEmail} · {fmtDate(tsToMs(lg.createdAt))}
                  </small>
                </div>
              ))}
              {!logs.length && (
                <p className="saas-empty">
                  {loading ? "جارٍ تحميل سجل التدقيق..." : "لا توجد عمليات إدارية مسجلة بعد."}
                </p>
              )}
            </div>
          )}
          {/* 2.5 تسوية الحسابات القديمة (Legacy Tenant Migration Readiness) */}
          {tab === "migration" && (
            <div className="saas-admin-list">
              <div className="saas-note-banner">
                <b>تقرير جرد قرائي (Read-Only) وإدارة تسوية الحسابات القديمة:</b>{" "}
                يُفحص كل حساب محلياً أولاً، ولا يُسمح بأي كتابة إلا بعد معاينة التغييرات (Dry Run) وتأكيد إداري صريح.
                يتم إعادة قراءة الحساب وطلباته داخل معاملة Firestore ذرية مع تسجيل تلقائي في <b>audit_logs</b> وتحقق بعدي،
                مع منع استبدال أي مؤشر حي ومنع دخول الحسابات المحجوبة (<code>manual_review_blocked</code>) إلى الدفعات.
              </div>

              {/* مؤشرات الجرد القرائي الشامل */}
              <div className="saas-kpi-grid">
                <div className="saas-kpi">
                  <small>إجمالي الحسابات</small>
                  <b>{migrationInventory.summary.totalTenants}</b>
                </div>
                <div className="saas-kpi warn">
                  <small>غير مسوّى (Legacy)</small>
                  <b>{migrationInventory.summary.unreconciledCount}</b>
                </div>
                <div className="saas-kpi ok">
                  <small>مسوّى ونظيف</small>
                  <b>{migrationInventory.summary.alreadyCleanCount}</b>
                </div>
                <div className="saas-kpi pri">
                  <small>جاهز للتسوية الآمنة</small>
                  <b>{migrationInventory.summary.safeReconcileCount}</b>
                </div>
                <div className="saas-kpi bad">
                  <small>محجوب للمراجعة</small>
                  <b>{migrationInventory.summary.manualReviewBlockedCount}</b>
                </div>
                <div className="saas-kpi">
                  <small>طلبات اشتراك معلّقة</small>
                  <b>{migrationInventory.summary.pendingSubRequestCount}</b>
                </div>
                <div className="saas-kpi">
                  <small>طلبات إضافات معلّقة</small>
                  <b>{migrationInventory.summary.pendingAddonRequestCount}</b>
                </div>
                <div className="saas-kpi warn">
                  <small>مؤشرات مفقودة</small>
                  <b>{migrationInventory.summary.missingPointerTenantsCount}</b>
                </div>
                <div className="saas-kpi warn">
                  <small>مؤشرات يتيمة</small>
                  <b>{migrationInventory.summary.orphanedPointerTenantsCount}</b>
                </div>
                <div className="saas-kpi bad">
                  <small>حسابات بطلبات مكررة</small>
                  <b>{migrationInventory.summary.duplicatePendingTenantsCount}</b>
                </div>
                <div className="saas-kpi bad">
                  <small>pending_payment للمعالجة</small>
                  <b>{migrationInventory.summary.pendingPaymentAttentionCount}</b>
                </div>
              </div>

              {/* شريط التحكم بالدفعات الصغيرة (حد أقصى 10) والتصدير */}
              <div className="saas-section">
                <div className="saas-tenant-top" style={{ gap: 8, flexWrap: "wrap" }}>
                  <div>
                    <h3 style={{ marginBottom: 4 }}>
                      تنفيذ الدفعات الصغيرة الآمنة (الحد الأقصى {MAX_MIGRATION_BATCH_SIZE} حسابات في الدفعة)
                    </h3>
                    <p className="rtip" style={{ margin: 0 }}>
                      المحدد حالياً: <b>{selectedMigIds.length}</b> / {MAX_MIGRATION_BATCH_SIZE} (حسابات{" "}
                      <code>safe_reconcile</code> فقط).
                    </p>
                  </div>
                  <div className="saas-tenant-acts" style={{ marginTop: 0 }}>
                    <button
                      type="button"
                      className="btn sm"
                      disabled={migRunning}
                      onClick={handleSelectFirstReadyBatch}
                    >
                      تحديد حتى {MAX_MIGRATION_BATCH_SIZE} جاهزة
                    </button>
                    {selectedMigIds.length > 0 && (
                      <button
                        type="button"
                        className="btn sm"
                        disabled={migRunning}
                        onClick={() => setSelectedMigIds([])}
                      >
                        مسح التحديد
                      </button>
                    )}
                    <button
                      type="button"
                      className="btn sm p"
                      disabled={migRunning || selectedMigIds.length === 0}
                      onClick={handlePreviewSelectedBatch}
                    >
                      <Play className="ico-xs" aria-hidden="true" />
                      <span>معاينة تنفيذ الدفعة (Dry Run) ({selectedMigIds.length})</span>
                    </button>
                    {migRunning && (
                      <button
                        type="button"
                        className="btn sm r"
                        disabled={migStopRequested}
                        onClick={handleRequestStopBatch}
                      >
                        <Square className="ico-xs" aria-hidden="true" />
                        <span>
                          {migStopRequested
                            ? "جارٍ الإيقاف بعد انتهاء المعاملة الحالية..."
                            : "إيقاف الدفعة"}
                        </span>
                      </button>
                    )}
                    {lastMigrationBatch && lastMigrationBatch.failedCount > 0 && (
                      <button
                        type="button"
                        className="btn sm w"
                        disabled={migRunning}
                        onClick={handlePreviewRetryFailedOnly}
                      >
                        <RotateCcw className="ico-xs" aria-hidden="true" />
                        <span>
                          إعادة محاولة الفاشل فقط (
                          {lastBatchRetryInfo ? lastBatchRetryInfo.retryPlans.length : 0})
                        </span>
                      </button>
                    )}
                    <button
                      type="button"
                      className="btn sm g"
                      disabled={migRunning}
                      onClick={handleExportMigrationReportJson}
                    >
                      <Download className="ico-xs" aria-hidden="true" />
                      <span>تصدير التقرير JSON</span>
                    </button>
                  </div>
                </div>

                {migProgress && (
                  <div className="saas-ok-box" style={{ marginTop: 10 }}>
                    <b>
                      جارٍ تنفيذ التسوية بالتسلسل: {migProgress.done} / {migProgress.total}
                    </b>
                    {migStopRequested && (
                      <span> — تم طلب الإيقاف؛ ستنتهي المعاملة قيد التنفيذ ولن يبدأ الحساب التالي.</span>
                    )}
                  </div>
                )}

                {lastMigrationBatch && (
                  <div
                    className="saas-note-banner"
                    style={{ marginTop: 10, marginBottom: 0 }}
                  >
                    <b>ملخص آخر دفعة ({lastMigrationBatch.batchId}):</b>{" "}
                    نجح (<code>succeeded</code>): <b>{lastMigrationBatch.succeededCount}</b> · تخطي (
                    <code>skipped</code>): <b>{lastMigrationBatch.skippedCount}</b> · فشل (
                    <code>failed</code>): <b>{lastMigrationBatch.failedCount}</b>
                    {lastMigrationBatch.stoppedCount > 0 && (
                      <>
                        {" "}
                        · متوقف (<code>stopped</code>): <b>{lastMigrationBatch.stoppedCount}</b>
                      </>
                    )}
                    {lastMigrationBatch.stoppedByAdmin && " — أُوقفت بواسطة الإدارة قبل بدء الحسابات المتبقية."}
                  </div>
                )}
              </div>

              {/* البحث والتصفية المحلية (بدون قراءات إضافية) */}
              <div className="saas-filter-bar">
                <div className="saas-search-box">
                  <Search className="ico-xs" aria-hidden="true" />
                  <input
                    value={migSearchQ}
                    placeholder="ابحث بالاسم أو البريد أو الهاتف أو المعرّف..."
                    onChange={(e) => {
                      setMigSearchQ(e.target.value);
                      setMigPage(1);
                    }}
                  />
                </div>
                <div className="saas-filter-pills">
                  {(
                    [
                      ["all", `الكل (${migrationInventory.items.length})`],
                      ["safe_reconcile", `جاهز للتسوية (${migrationInventory.summary.safeReconcileCount})`],
                      [
                        "manual_review_blocked",
                        `محجوب (${migrationInventory.summary.manualReviewBlockedCount})`,
                      ],
                      [
                        "needs_orphan_clear_only",
                        `مؤشر يتيم فقط (${migrationInventory.summary.needsOrphanClearOnlyCount})`,
                      ],
                      ["orphaned", `كل اليتيمة (${migrationInventory.summary.orphanedPointerTenantsCount})`],
                      ["duplicates", `مكررة (${migrationInventory.summary.duplicatePendingTenantsCount})`],
                      [
                        "pending_payment",
                        `pending_payment (${migrationInventory.summary.pendingPaymentAttentionCount})`,
                      ],
                      ["already_clean", `نظيف (${migrationInventory.summary.alreadyCleanCount})`],
                    ] as const
                  ).map(([k, lbl]) => (
                    <button
                      key={k}
                      type="button"
                      className={migFilter === k ? "on" : ""}
                      onClick={() => {
                        setMigFilter(k);
                        setMigPage(1);
                      }}
                    >
                      {lbl}
                    </button>
                  ))}
                </div>
              </div>

              {/* بطاقات الحسابات */}
              {pagedMigrationItems.map((item) => {
                const catMeta = categoryLabelAr(item.category);
                const isSelected = selectedMigIds.includes(item.tenantId);
                const latestRes = migResultsByTenant[item.tenantId];
                const latestVerify = migVerifyByTenant[item.tenantId] || latestRes?.verification || null;
                const isVerifying = busyId === `verify_${item.tenantId}`;

                return (
                  <div key={item.tenantId} className="saas-tenant-card">
                    <div className="saas-tenant-top">
                      <div style={{ display: "flex", alignItems: "flex-start", gap: 8 }}>
                        {item.category === "safe_reconcile" ? (
                          <input
                            type="checkbox"
                            aria-label={`تحديد ${item.tenant.workshopName || item.tenant.email} ضمن الدفعة`}
                            checked={isSelected}
                            disabled={migRunning}
                            style={{ marginTop: 4 }}
                            onChange={() => toggleSelectMigTenant(item)}
                          />
                        ) : (
                          <Lock
                            className="ico-xs"
                            aria-hidden="true"
                            style={{ marginTop: 4, opacity: 0.45 }}
                          />
                        )}
                        <div>
                          <b>{item.tenant.workshopName || item.tenant.displayName || "ورشة"}</b>
                          <div className="saas-tenant-sub">
                            <span>{item.tenant.email}</span>
                            <span> · </span>
                            <span dir="ltr">{item.tenantId}</span>
                          </div>
                        </div>
                      </div>
                      <span className={`saas-status-tag ${catMeta.cls}`}>{catMeta.label}</span>
                    </div>

                    <div className="saas-tenant-meta">
                      <span>
                        حالة الاشتراك: <b>{item.tenant.subscriptionStatus}</b>
                      </span>
                      <span>
                        requestLocksReconciled:{" "}
                        <b dir="ltr">{item.isReconciled ? "true" : "false / غير مضبوط"}</b>
                      </span>
                      <span>
                        مؤشر الاشتراك: <b>{lockStatusLabelAr(item.subLockStatus)}</b>
                        {item.currentSubPtr && <span dir="ltr"> ({item.currentSubPtr})</span>}
                      </span>
                      <span>
                        مؤشر الإضافات: <b>{lockStatusLabelAr(item.addonLockStatus)}</b>
                        {item.currentAddonPtr && <span dir="ltr"> ({item.currentAddonPtr})</span>}
                      </span>
                      <span>
                        طلبات اشتراك pending: <b>{item.pendingSubRequests.length}</b>
                      </span>
                      <span>
                        طلبات إضافات pending: <b>{item.pendingAddonRequests.length}</b>
                      </span>
                    </div>

                    {item.blockedReasons.length > 0 && (
                      <div
                        className="saas-note-banner"
                        style={{
                          borderColor: "rgba(220, 38, 38, 0.45)",
                          background: "rgba(220, 38, 38, 0.06)",
                          marginTop: 6,
                        }}
                      >
                        <b style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
                          <AlertTriangle className="ico-xs" aria-hidden="true" />
                          سبب الحجب (manual_review_blocked — ممنوع من الدفعات والتنفيذ المباشر):
                        </b>{" "}
                        {item.blockedReasons.join(" | ")}
                      </div>
                    )}

                    {item.issues.length > 0 && item.blockedReasons.length === 0 && (
                      <div className="saas-note-banner" style={{ marginTop: 6 }}>
                        <b>الملاحظات المكتشفة:</b> {item.issues.join(" · ")}
                      </div>
                    )}

                    {latestRes && (
                      <div
                        className={latestRes.status === "succeeded" ? "saas-ok-box" : "saas-note-banner"}
                        style={{ marginTop: 6 }}
                      >
                        <div>
                          <b>آخر تنفيذ:</b>{" "}
                          <span dir="ltr">[{latestRes.status}]</span> — {latestRes.message}
                          {latestRes.auditLogId && (
                            <span dir="ltr"> · auditLogId: {latestRes.auditLogId}</span>
                          )}
                          {latestRes.errorCode && (
                            <span dir="ltr">
                              {" "}
                              · code: {latestRes.errorCode} (
                              {latestRes.retryable ? "قابل لإعادة المحاولة" : "محمي ضد إعادة المحاولة"})
                            </span>
                          )}
                        </div>
                        {(latestRes.beforeState || latestRes.afterState) && (
                          <div style={{ fontSize: "0.78rem", opacity: 0.85, marginTop: 4 }} dir="ltr">
                            {latestRes.beforeState ? `قبل: ${latestRes.beforeState}` : ""}
                            {latestRes.beforeState && latestRes.afterState ? "  →  " : ""}
                            {latestRes.afterState ? `بعد: ${latestRes.afterState}` : ""}
                          </div>
                        )}
                      </div>
                    )}

                    {latestVerify && (
                      <div
                        className={latestVerify.verified ? "saas-ok-box" : "saas-note-banner"}
                        style={{ marginTop: 6 }}
                      >
                        <b style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
                          <FileCheck2 className="ico-xs" aria-hidden="true" />
                          نتيجة التحقق البعدي ({latestVerify.verified ? "متسق ✓" : "توجد ملاحظات"}):
                        </b>{" "}
                        reconciled=<b dir="ltr">{String(latestVerify.reconciled)}</b> · subPtr=
                        <b dir="ltr">{latestVerify.pendingSubRequestId || "فارغ"}</b> · addonPtr=
                        <b dir="ltr">{latestVerify.pendingAddonRequestId || "فارغ"}</b>
                        {latestVerify.auditLogId && (
                          <>
                            {" "}
                            · سجل التدقيق:{" "}
                            <b>{latestVerify.auditLogExists ? "موجود وموثّق ✓" : "غير موجود"}</b>
                          </>
                        )}
                        {latestVerify.remainingIssues.length > 0 && (
                          <div style={{ marginTop: 4 }}>
                            {latestVerify.remainingIssues.join(" · ")}
                          </div>
                        )}
                      </div>
                    )}

                    <div className="saas-tenant-acts">
                      {item.canSafeReconcile && (
                        <button
                          type="button"
                          className="btn sm p"
                          disabled={migRunning}
                          onClick={() => {
                            const plan = buildTenantReconciliationPlan(item);
                            if (!plan.canExecute) {
                              onToast("لا توجد تغييرات قابلة للتنفيذ لهذا الحساب.");
                              return;
                            }
                            openDryRunModal(
                              "single",
                              `معاينة تسوية حساب واحد (Dry Run) — ${plan.workshopName}`,
                              [plan]
                            );
                          }}
                        >
                          <ShieldCheck className="ico-xs" aria-hidden="true" />
                          <span>معاينة التسوية (Dry Run)</span>
                        </button>
                      )}

                      {!item.canSafeReconcile && item.canClearOrphanSub && (
                        <button
                          type="button"
                          className="btn sm w"
                          disabled={migRunning}
                          onClick={() => {
                            const plan = buildOrphanClearDryRunPlan(item, "subscription");
                            if (!plan.canExecute) {
                              onToast(plan.blockedReasons.join(" | ") || "تعذر بناء معاينة تحرير المؤشر.");
                              return;
                            }
                            openDryRunModal(
                              "single",
                              `معاينة تحرير مؤشر الاشتراك اليتيم (Dry Run) — ${plan.workshopName}`,
                              [plan]
                            );
                          }}
                        >
                          <span>معاينة تحرير مؤشر الاشتراك اليتيم (Dry Run)</span>
                        </button>
                      )}

                      {!item.canSafeReconcile && item.canClearOrphanAddon && (
                        <button
                          type="button"
                          className="btn sm w"
                          disabled={migRunning}
                          onClick={() => {
                            const plan = buildOrphanClearDryRunPlan(item, "extra_types_addon");
                            if (!plan.canExecute) {
                              onToast(plan.blockedReasons.join(" | ") || "تعذر بناء معاينة تحرير المؤشر.");
                              return;
                            }
                            openDryRunModal(
                              "single",
                              `معاينة تحرير مؤشر الإضافات اليتيم (Dry Run) — ${plan.workshopName}`,
                              [plan]
                            );
                          }}
                        >
                          <span>معاينة تحرير مؤشر الإضافات اليتيم (Dry Run)</span>
                        </button>
                      )}

                      {item.canResolveStalePendingPayment && (
                        <button
                          type="button"
                          className="btn sm r"
                          disabled={migRunning}
                          onClick={() => {
                            const plan = buildStalePendingPaymentDryRunPlan(item);
                            if (!plan.canExecute) {
                              onToast(plan.blockedReasons.join(" | ") || "تعذر معالجة الحالة.");
                              return;
                            }
                            openDryRunModal(
                              "single",
                              `معاينة معالجة pending_payment العالقة (Dry Run) — ${plan.workshopName}`,
                              [plan]
                            );
                          }}
                        >
                          <span>معاينة معالجة pending_payment العالقة (Dry Run)</span>
                        </button>
                      )}

                      {(item.hasDuplicateSub || item.hasDuplicateAddon) && (
                        <button
                          type="button"
                          className="btn sm"
                          disabled={migRunning}
                          onClick={() => setTab("requests")}
                        >
                          <MessageCircle className="ico-xs" aria-hidden="true" />
                          <span>مراجعة الطلبات المكررة في تبويب كليك</span>
                        </button>
                      )}

                      <button
                        type="button"
                        className="btn sm g"
                        disabled={migRunning || isVerifying}
                        onClick={() => void handleVerifySingleTenant(item)}
                      >
                        <FileCheck2 className="ico-xs" aria-hidden="true" />
                        <span>{isVerifying ? "جارٍ التحقق..." : "تحقق من النتيجة"}</span>
                      </button>
                    </div>
                  </div>
                );
              })}

              {!pagedMigrationItems.length && (
                <p className="saas-empty">
                  {loading ? "جارٍ تحميل تقرير الجرد..." : "لا توجد حسابات مطابقة للتصفية الحالية."}
                </p>
              )}

              {migTotalPages > 1 && (
                <div
                  className="saas-tenant-acts"
                  style={{ justifyContent: "center", alignItems: "center", marginTop: 8 }}
                >
                  <button
                    type="button"
                    className="btn sm"
                    disabled={safeMigPage <= 1}
                    onClick={() => setMigPage((p) => Math.max(1, p - 1))}
                  >
                    السابق
                  </button>
                  <span>
                    صفحة <b>{safeMigPage}</b> من <b>{migTotalPages}</b> (إجمالي{" "}
                    {filteredMigrationItems.length} حساب)
                  </span>
                  <button
                    type="button"
                    className="btn sm"
                    disabled={safeMigPage >= migTotalPages}
                    onClick={() => setMigPage((p) => Math.min(migTotalPages, p + 1))}
                  >
                    التالي
                  </button>
                </div>
              )}
            </div>
          )}
        </div>

        {/* نافذة المعاينة الإلزامية قبل التنفيذ (Dry Run) والتأكيد الإداري الصريح */}
        {dryRunModal && (
          <div
            className="saas-modal-backdrop"
            style={{ zIndex: 135 }}
            onClick={() => {
              if (!migRunning) setDryRunModal(null);
            }}
          >
            <div
              className="saas-sub-card"
              style={{ maxWidth: 680, width: "100%", maxHeight: "88vh", overflowY: "auto" }}
              dir="rtl"
              onClick={(e) => e.stopPropagation()}
            >
              <div className="saas-sub-head">
                <div className="saas-sub-title">
                  <ShieldCheck className="ico" aria-hidden="true" />
                  <div>
                    <h2>{dryRunModal.title}</h2>
                    <p>
                      معاينة إلزامية قبل التنفيذ (Dry Run) — لن تُكتب أي بيانات إلا بعد التأكيد الإداري الصريح.
                    </p>
                  </div>
                </div>
                <button
                  type="button"
                  className="saas-close-btn"
                  aria-label="إغلاق"
                  disabled={migRunning}
                  onClick={() => setDryRunModal(null)}
                >
                  <X className="ico-sm" aria-hidden="true" />
                </button>
              </div>

              {dryRunModal.blockedNotes.length > 0 && (
                <div
                  className="saas-note-banner"
                  style={{
                    borderColor: "rgba(220, 38, 38, 0.45)",
                    background: "rgba(220, 38, 38, 0.06)",
                  }}
                >
                  <b>حسابات مُستبعدة تلقائياً من إعادة المحاولة لحماية المؤشرات ومنع عدم الاتساق:</b>
                  <ul style={{ margin: "6px 0 0", paddingInlineStart: 18 }}>
                    {dryRunModal.blockedNotes.map((bn, idx) => (
                      <li key={idx}>{bn}</li>
                    ))}
                  </ul>
                </div>
              )}

              <div className="saas-note-banner">
                <b>ضوابط التنفيذ المفعّلة:</b> إعادة قراءة وفحص الحساب وطلباته داخل Firestore Transaction قبل
                أي كتابة، منع استبدال أي مؤشر حي، تسجيل ذري في <b>audit_logs</b> (<code>beforeState</code> /{" "}
                <code>afterState</code> / <code>auditLogId</code>)، وتحقق بعدي تلقائي لكل حساب.
              </div>

              <div className="saas-admin-list" style={{ gap: 8 }}>
                {dryRunModal.plans.map((plan) => (
                  <div key={plan.tenantId} className="saas-tenant-card" style={{ padding: "10px 12px" }}>
                    <div className="saas-tenant-top">
                      <div>
                        <b>{plan.workshopName}</b>
                        <div className="saas-tenant-sub">
                          <span>{plan.email}</span> · <span dir="ltr">{plan.tenantId}</span>
                        </div>
                      </div>
                      <span className="saas-status-tag st-trialing" dir="ltr">
                        {plan.actionType} · Branch {plan.expectedRuleBranch}
                      </span>
                    </div>
                    <div style={{ marginTop: 8, fontSize: "0.86rem" }}>
                      {plan.changes.map((ch) => (
                        <div
                          key={ch.field}
                          style={{
                            padding: "4px 0",
                            borderBottom: "1px dashed rgba(148,163,184,0.25)",
                          }}
                        >
                          <b dir="ltr">{ch.field}</b>:{" "}
                          <span dir="ltr">{ch.before}</span> →{" "}
                          <b dir="ltr" style={{ color: ch.changed ? "#2563eb" : "inherit" }}>
                            {ch.after}
                          </b>
                          <div style={{ fontSize: "0.78rem", opacity: 0.8 }}>{ch.reason}</div>
                        </div>
                      ))}
                    </div>
                  </div>
                ))}
              </div>

              <div className="saas-section" style={{ marginTop: 12 }}>
                <label className="saas-note-input">
                  <span>ملاحظة إدارية تُسجَّل في سجل التدقيق (اختياري)</span>
                  <input
                    value={dryRunNote}
                    maxLength={500}
                    placeholder="مثال: تسوية الدفعة الأولى للحسابات القديمة بعد المراجعة"
                    onChange={(e) => setDryRunNote(e.target.value)}
                  />
                </label>

                <label
                  style={{
                    display: "flex",
                    alignItems: "flex-start",
                    gap: 8,
                    marginTop: 10,
                    cursor: "pointer",
                    fontWeight: 600,
                  }}
                >
                  <input
                    type="checkbox"
                    checked={dryRunConfirmed}
                    onChange={(e) => setDryRunConfirmed(e.target.checked)}
                    style={{ marginTop: 3 }}
                  />
                  <span>
                    أؤكد بصفتي المالك/الإدارة أنني راجعت معاينة التغييرات أعلاه بالكامل (
                    {dryRunModal.plans.length} حساب) وأوافق صراحةً على تنفيذها ذرياً وتسجيلها في{" "}
                    <b>audit_logs</b>.
                  </span>
                </label>

                <div className="saas-tenant-acts" style={{ marginTop: 12 }}>
                  <button
                    type="button"
                    className="btn sm g"
                    disabled={
                      !dryRunConfirmed ||
                      migRunning ||
                      dryRunModal.plans.length === 0 ||
                      dryRunModal.plans.length > MAX_MIGRATION_BATCH_SIZE ||
                      dryRunModal.plans.some((p) => !isPlanAllowedInModal(dryRunModal.mode, p))
                    }
                    onClick={() => void handleConfirmDryRunExecution()}
                  >
                    <CheckCircle2 className="ico-xs" aria-hidden="true" />
                    <span>تأكيد وتنفيذ العملية الآن ({dryRunModal.plans.length})</span>
                  </button>
                  <button
                    type="button"
                    className="btn sm"
                    disabled={migRunning}
                    onClick={() => setDryRunModal(null)}
                  >
                    إلغاء
                  </button>
                </div>
              </div>
            </div>
          </div>
        )}

        {/* نافذة إعادة تعيين كلمة المرور */}
        {resetTarget && (
          <div
            className="saas-modal-backdrop"
            style={{ zIndex: 130 }}
            onClick={() => setResetTarget(null)}
          >
            <div
              className="saas-sub-card"
              style={{ maxWidth: 500, width: "100%" }}
              dir="rtl"
              onClick={(e) => e.stopPropagation()}
            >
              <div className="saas-sub-head">
                <div className="saas-sub-title">
                  <KeyRound className="ico" aria-hidden="true" />
                  <div>
                    <h2>إعادة تعيين كلمة المرور</h2>
                    <p>
                      {resetTarget.workshopName || resetTarget.displayName} —{" "}
                      <span dir="ltr">{resetTarget.email}</span>
                    </p>
                  </div>
                </div>
                <button
                  type="button"
                  className="saas-close-btn"
                  aria-label="إغلاق"
                  onClick={() => setResetTarget(null)}
                >
                  <X className="ico-sm" aria-hidden="true" />
                </button>
              </div>

              <div className="saas-section">
                <h3>1. إرسال رابط إعادة التعيين عبر الإيميل</h3>
                <p className="saas-cliq-note">
                  يُرسل رابطاً رسمياً وآمناً مباشرةً لبريد المستخدم ليضع كلمة مرور جديدة بنفسه.
                </p>
                {resetLinkSent && (
                  <div className="saas-ok-box">
                    تم إرسال رابط إعادة تعيين كلمة المرور إلى{" "}
                    <b dir="ltr">{resetTarget.email}</b> بنجاح.
                  </div>
                )}
                <div className="saas-action-stack">
                  <button
                    type="button"
                    className="btn p full"
                    disabled={busyId === `reset_${resetTarget.ownerUid}`}
                    onClick={() => void handleSendResetEmail(resetTarget)}
                  >
                    <Mail className="ico-sm" aria-hidden="true" />
                    <span>
                      {busyId === `reset_${resetTarget.ownerUid}`
                        ? "جارٍ الإرسال..."
                        : "إرسال رابط تعيين كلمة السر للإيميل الآن"}
                    </span>
                  </button>
                  {resetTarget.phone && (
                    <a
                      href={`https://wa.me/${normalizeJordanWhatsApp(resetTarget.phone)}?text=${encodeURIComponent(
                        `مرحباً ${resetTarget.workshopName || ""}، تم إرسال رابط إعادة تعيين كلمة المرور إلى بريدك الإلكتروني (${resetTarget.email}). يرجى فحص البريد الوارد أو الرسائل غير المرغوب فيها.`
                      )}`}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="btn sm g full"
                    >
                      <MessageCircle className="ico-xs" aria-hidden="true" />
                      <span>إشعار الورشة على واتساب بإرسال الرابط</span>
                    </a>
                  )}
                </div>
              </div>

              <div className="saas-section">
                <h3>2. الإدارة المباشرة عبر لوحة المصادقة</h3>
                <div className="saas-action-stack">
                  <a
                    href={firebaseAuthConsoleUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="btn sm full"
                  >
                    <ExternalLink className="ico-xs" aria-hidden="true" />
                    <span>فتح إدارة المستخدمين في لوحة Firebase</span>
                  </a>
                </div>
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
