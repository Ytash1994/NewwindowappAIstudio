import { isOwnerAdminEmail, tsToMs } from "./types";
import type {
  ActivationRequestDoc,
  ActivationRequestType,
  TenantAccount,
} from "./types";

/** الحد الأقصى الصارم لحجم دفعة التسوية الواحدة (توافقاً مع Spark وتقليل المخاطر التشغيلية) */
export const MAX_MIGRATION_BATCH_SIZE = 10;

export type LockPointerStatus =
  | "empty_clean"
  | "missing_pointer"
  | "valid_live"
  | "orphaned_missing_doc"
  | "orphaned_terminal"
  | "orphaned_mismatch";

export type PendingPaymentIssue =
  | "none"
  | "pending_payment_unlinked"
  | "pending_payment_no_live_request"
  | "pending_payment_duplicates";

export type TenantMigrationCategory =
  | "already_clean"
  | "safe_reconcile"
  | "needs_orphan_clear_only"
  | "manual_review_blocked";

export type MigrationErrorCode =
  | "MANUAL_REVIEW_BLOCKED"
  | "DUPLICATE_PENDING_REQUESTS"
  | "LIVE_POINTER_PROTECTED"
  | "PENDING_PAYMENT_REQUIRES_RESOLUTION"
  | "STALE_DRY_RUN_PLAN"
  | "INVALID_TARGET_REQUEST"
  | "TENANT_NOT_FOUND"
  | "BATCH_LIMIT_EXCEEDED"
  | "PERMISSION_DENIED"
  | "TRANSACTION_FAILED"
  | "VERIFICATION_MISMATCH"
  | "UNKNOWN_ERROR";

/**
 * رموز الأخطاء التي يُمنع إعادة محاولتها تلقائياً لأنها تحمي مؤشراً حياً أو تمنع تكراراً أو تسوية غير متسقة.
 */
export const NON_RETRYABLE_MIGRATION_CODES = new Set<MigrationErrorCode>([
  "MANUAL_REVIEW_BLOCKED",
  "DUPLICATE_PENDING_REQUESTS",
  "LIVE_POINTER_PROTECTED",
  "PENDING_PAYMENT_REQUIRES_RESOLUTION",
  "STALE_DRY_RUN_PLAN",
  "INVALID_TARGET_REQUEST",
  "TENANT_NOT_FOUND",
  "BATCH_LIMIT_EXCEEDED",
  "PERMISSION_DENIED",
  "VERIFICATION_MISMATCH",
]);

export function isRetryableMigrationErrorCode(code: MigrationErrorCode | null): boolean {
  if (!code) return false;
  return !NON_RETRYABLE_MIGRATION_CODES.has(code);
}

export interface MigrationOperationErrorMeta {
  auditLogId?: string | null;
  verification?: MigrationVerificationResult | null;
  beforeState?: string;
  afterState?: string;
}

export class MigrationOperationError extends Error {
  readonly code: MigrationErrorCode;
  readonly retryable: boolean;
  readonly auditLogId: string | null;
  readonly verification: MigrationVerificationResult | null;
  readonly beforeState: string;
  readonly afterState: string;

  constructor(
    code: MigrationErrorCode,
    message: string,
    retryable?: boolean,
    meta?: MigrationOperationErrorMeta
  ) {
    super(message);
    this.name = "MigrationOperationError";
    this.code = code;
    // فرض fail-closed: أي رمز محظور من الإعادة يبقى غير قابل للإعادة حتى لو مُرّر retryable=true خطأً
    this.retryable = isRetryableMigrationErrorCode(code) ? (retryable ?? true) : false;
    this.auditLogId = meta?.auditLogId ?? null;
    this.verification = meta?.verification ?? null;
    this.beforeState = meta?.beforeState ?? "";
    this.afterState = meta?.afterState ?? "";
  }
}

export interface MigrationFieldChange {
  field:
    | "requestLocksReconciled"
    | "pendingSubRequestId"
    | "pendingAddonRequestId"
    | "subscriptionStatus";
  before: string;
  after: string;
  changed: boolean;
  reason: string;
}

export interface TenantMigrationAuditItem {
  tenant: TenantAccount;
  tenantId: string;
  isOwnerAdminAccount: boolean;
  isReconciled: boolean;
  currentSubPtr: string;
  currentAddonPtr: string;
  pendingSubRequests: ActivationRequestDoc[];
  pendingAddonRequests: ActivationRequestDoc[];
  corruptedPendingRequests: ActivationRequestDoc[];
  subPtrDoc: ActivationRequestDoc | null;
  addonPtrDoc: ActivationRequestDoc | null;
  subLockStatus: LockPointerStatus;
  addonLockStatus: LockPointerStatus;
  hasDuplicateSub: boolean;
  hasDuplicateAddon: boolean;
  hasCorruptedPendingReq: boolean;
  hasOrphanSub: boolean;
  hasOrphanAddon: boolean;
  hasMissingSubPtr: boolean;
  hasMissingAddonPtr: boolean;
  pendingPaymentIssue: PendingPaymentIssue;
  category: TenantMigrationCategory;
  issues: string[];
  blockedReasons: string[];
  canSafeReconcile: boolean;
  canClearOrphanSub: boolean;
  canClearOrphanAddon: boolean;
  canResolveStalePendingPayment: boolean;
}

export interface MigrationInventorySummary {
  totalTenants: number;
  reconciledCount: number;
  unreconciledCount: number;
  pendingSubRequestCount: number;
  pendingAddonRequestCount: number;
  missingPointerTenantsCount: number;
  orphanedPointerTenantsCount: number;
  duplicatePendingTenantsCount: number;
  pendingPaymentAttentionCount: number;
  alreadyCleanCount: number;
  safeReconcileCount: number;
  needsOrphanClearOnlyCount: number;
  manualReviewBlockedCount: number;
}

export interface MigrationInventoryReport {
  generatedAtIso: string;
  summary: MigrationInventorySummary;
  items: TenantMigrationAuditItem[];
  byTenantId: Record<string, TenantMigrationAuditItem>;
}

export type MigrationPlannedActionType =
  | "reconcile"
  | "clear_orphan_sub"
  | "clear_orphan_addon"
  | "resolve_stale_pending_payment"
  | "blocked"
  | "noop";

export interface TenantMigrationDryRunPlan {
  tenantId: string;
  workshopName: string;
  email: string;
  category: TenantMigrationCategory;
  actionType: MigrationPlannedActionType;
  expectedRuleBranch: "A4" | "A2" | "none";
  canExecute: boolean;
  isNoOp: boolean;
  touchesLivePointer: boolean;
  blockedReasons: string[];
  changes: MigrationFieldChange[];
  /** undefined = عدم تعديل الحقل، "" = تفريغ مؤشر يتيم، id = ربط طلب pending وحيد موثّق */
  targetSubRequestId?: string;
  targetAddonRequestId?: string;
  expectedCurrentSubPtr: string;
  expectedCurrentAddonPtr: string;
  expectedPendingSubIds: string[];
  expectedPendingAddonIds: string[];
}

export interface BatchReconciliationDryRun {
  valid: boolean;
  exceededLimit: boolean;
  maxBatchSize: number;
  totalSelected: number;
  actionablePlans: TenantMigrationDryRunPlan[];
  blockedPlans: TenantMigrationDryRunPlan[];
  noopPlans: TenantMigrationDryRunPlan[];
  allPlans: TenantMigrationDryRunPlan[];
}

export interface MigrationVerificationResult {
  verified: boolean;
  tenantId: string;
  checkedAtIso: string;
  auditLogId: string | null;
  auditLogExists: boolean;
  reconciled: boolean;
  pendingSubRequestId: string;
  pendingAddonRequestId: string;
  subscriptionStatus: string;
  subLockStatus: LockPointerStatus;
  addonLockStatus: LockPointerStatus;
  categoryAfter: TenantMigrationCategory;
  remainingIssues: string[];
}

export type MigrationItemExecutionStatus = "succeeded" | "skipped" | "failed" | "stopped";

export interface TenantMigrationExecutionResult {
  tenantId: string;
  workshopName: string;
  email: string;
  status: MigrationItemExecutionStatus;
  actionType: MigrationPlannedActionType;
  auditLogId: string | null;
  beforeState: string;
  afterState: string;
  message: string;
  errorCode: MigrationErrorCode | null;
  retryable: boolean;
  verification: MigrationVerificationResult | null;
  executedAtIso: string;
}

export interface MigrationBatchSummary {
  batchId: string;
  startedAtIso: string;
  finishedAtIso: string;
  stoppedByAdmin: boolean;
  totalRequested: number;
  succeededCount: number;
  skippedCount: number;
  failedCount: number;
  stoppedCount: number;
  results: TenantMigrationExecutionResult[];
}

function isAddonType(req: Pick<ActivationRequestDoc, "requestType">): boolean {
  return req.requestType === "extra_types_addon";
}

function isOrphanStatus(st: LockPointerStatus): boolean {
  return (
    st === "orphaned_missing_doc" ||
    st === "orphaned_terminal" ||
    st === "orphaned_mismatch"
  );
}

function classifyLockPointer(
  tenantId: string,
  ptr: string,
  expectedType: ActivationRequestType,
  sameTypePending: ActivationRequestDoc[],
  reqById: Map<string, ActivationRequestDoc>
): { status: LockPointerStatus; ptrDoc: ActivationRequestDoc | null } {
  const cleanPtr = ptr.trim();
  if (!cleanPtr) {
    return {
      status: sameTypePending.length > 0 ? "missing_pointer" : "empty_clean",
      ptrDoc: null,
    };
  }
  const docObj = reqById.get(cleanPtr) || null;
  if (!docObj) {
    return { status: "orphaned_missing_doc", ptrDoc: null };
  }
  const matchesTenant = docObj.tenantId === tenantId && docObj.ownerUid === tenantId;
  const matchesType =
    expectedType === "extra_types_addon" ? isAddonType(docObj) : !isAddonType(docObj);

  if (!matchesTenant || !matchesType) {
    return { status: "orphaned_mismatch", ptrDoc: docObj };
  }
  if (docObj.status !== "pending") {
    return { status: "orphaned_terminal", ptrDoc: docObj };
  }
  return { status: "valid_live", ptrDoc: docObj };
}

/**
 * تحليل قرائي نقي (Read-Only) لحالة أقفال طلبات التفعيل لحساب مستأجر واحد.
 */
export function analyzeTenantMigration(
  tenant: TenantAccount,
  tenantRequests: ActivationRequestDoc[],
  allRequestsById?: Map<string, ActivationRequestDoc>
): TenantMigrationAuditItem {
  const tenantId = tenant.ownerUid;
  const isOwnerAdminAccount = tenant.role === "admin" || isOwnerAdminEmail(tenant.email);
  const isReconciled = tenant.requestLocksReconciled === true;
  const currentSubPtr = (tenant.pendingSubRequestId || "").trim();
  const currentAddonPtr = (tenant.pendingAddonRequestId || "").trim();

  const localMap = new Map<string, ActivationRequestDoc>();
  for (const r of tenantRequests) {
    localMap.set(r.id, r);
  }
  const lookupMap = allRequestsById || localMap;

  const ownRequests = tenantRequests
    .filter((r) => r.tenantId === tenantId || r.ownerUid === tenantId)
    .slice()
    .sort((a, b) => (tsToMs(a.createdAt) || 0) - (tsToMs(b.createdAt) || 0));

  const pendingSubRequests = ownRequests.filter(
    (r) => r.status === "pending" && !isAddonType(r)
  );
  const pendingAddonRequests = ownRequests.filter(
    (r) => r.status === "pending" && isAddonType(r)
  );
  const corruptedPendingRequests = [...pendingSubRequests, ...pendingAddonRequests].filter(
    (r) => r.tenantId !== tenantId || r.ownerUid !== tenantId
  );

  const subCheck = classifyLockPointer(
    tenantId,
    currentSubPtr,
    "subscription",
    pendingSubRequests,
    lookupMap
  );
  const addonCheck = classifyLockPointer(
    tenantId,
    currentAddonPtr,
    "extra_types_addon",
    pendingAddonRequests,
    lookupMap
  );

  const hasDuplicateSub = pendingSubRequests.length > 1;
  const hasDuplicateAddon = pendingAddonRequests.length > 1;
  const hasCorruptedPendingReq = corruptedPendingRequests.length > 0;
  const hasOrphanSub = isOrphanStatus(subCheck.status);
  const hasOrphanAddon = isOrphanStatus(addonCheck.status);
  const hasMissingSubPtr = subCheck.status === "missing_pointer";
  const hasMissingAddonPtr = addonCheck.status === "missing_pointer";

  let pendingPaymentIssue: PendingPaymentIssue = "none";
  if (tenant.subscriptionStatus === "pending_payment") {
    if (hasDuplicateSub) {
      pendingPaymentIssue = "pending_payment_duplicates";
    } else if (pendingSubRequests.length === 0) {
      pendingPaymentIssue = "pending_payment_no_live_request";
    } else if (subCheck.status !== "valid_live") {
      pendingPaymentIssue = "pending_payment_unlinked";
    }
  }

  const issues: string[] = [];
  const blockedReasons: string[] = [];

  if (!isReconciled) {
    issues.push("الحساب قديم ولم تُعتمد تسوية أقفاله بعد (requestLocksReconciled !== true).");
  }
  if (hasDuplicateSub) {
    const msg = `يوجد ${pendingSubRequests.length} طلبات اشتراك معلّقة (pending) مكررة؛ يجب البتّ في الطلبات الزائدة من تبويب «طلبات كليك» قبل التسوية.`;
    issues.push(msg);
    blockedReasons.push(msg);
  }
  if (hasDuplicateAddon) {
    const msg = `يوجد ${pendingAddonRequests.length} طلبات حزمة أنواع إضافية معلّقة (pending) مكررة؛ يجب البتّ في الطلبات الزائدة أولاً قبل التسوية.`;
    issues.push(msg);
    blockedReasons.push(msg);
  }
  if (hasCorruptedPendingReq) {
    const ids = corruptedPendingRequests.map((r) => r.id).join("، ");
    const msg = `يوجد طلب معلّق تالف يختلف فيه tenantId عن ownerUid (${ids})؛ الحساب محجوب للمراجعة اليدوية قبل أي تسوية أو تحرير مؤشر.`;
    issues.push(msg);
    blockedReasons.push(msg);
  }
  if (hasOrphanSub) {
    issues.push(
      subCheck.status === "orphaned_missing_doc"
        ? `مؤشر الاشتراك (${currentSubPtr}) يتيم ويشير إلى مستند طلب غير موجود.`
        : subCheck.status === "orphaned_terminal"
          ? `مؤشر الاشتراك (${currentSubPtr}) منتهٍ ويشير إلى طلب حالته (${subCheck.ptrDoc?.status}).`
          : `مؤشر الاشتراك (${currentSubPtr}) غير متطابق مع المستأجر أو نوع الطلب.`
    );
  }
  if (hasOrphanAddon) {
    issues.push(
      addonCheck.status === "orphaned_missing_doc"
        ? `مؤشر الإضافات (${currentAddonPtr}) يتيم ويشير إلى مستند طلب غير موجود.`
        : addonCheck.status === "orphaned_terminal"
          ? `مؤشر الإضافات (${currentAddonPtr}) منتهٍ ويشير إلى طلب حالته (${addonCheck.ptrDoc?.status}).`
          : `مؤشر الإضافات (${currentAddonPtr}) غير متطابق مع المستأجر أو نوع الطلب.`
    );
  }
  if (hasMissingSubPtr && !hasDuplicateSub) {
    issues.push(`يوجد طلب اشتراك معلّق (${pendingSubRequests[0].id}) غير مربوط بمؤشر pendingSubRequestId.`);
  }
  if (hasMissingAddonPtr && !hasDuplicateAddon) {
    issues.push(
      `يوجد طلب حزمة إضافية معلّق (${pendingAddonRequests[0].id}) غير مربوط بمؤشر pendingAddonRequestId.`
    );
  }
  if (pendingPaymentIssue === "pending_payment_no_live_request") {
    const msg =
      "الحساب في حالة pending_payment دون وجود أي طلب اشتراك معلّق حي؛ ترفض قاعدة A4 تسويته قبل معالجة حالة pending_payment العالقة.";
    issues.push(msg);
    blockedReasons.push(msg);
  } else if (pendingPaymentIssue === "pending_payment_unlinked") {
    issues.push(
      `الحساب في حالة pending_payment مع طلب اشتراك معلّق وحيد (${pendingSubRequests[0].id}) يحتاج ربطاً بالمؤشر.`
    );
  }

  let category: TenantMigrationCategory;
  if (blockedReasons.length > 0) {
    category = "manual_review_blocked";
  } else if (!isReconciled || hasMissingSubPtr || hasMissingAddonPtr) {
    category = "safe_reconcile";
  } else if (hasOrphanSub || hasOrphanAddon) {
    category = "needs_orphan_clear_only";
  } else {
    category = "already_clean";
  }

  const canSafeReconcile = category === "safe_reconcile";
  const canClearOrphanSub =
    hasOrphanSub &&
    category !== "manual_review_blocked" &&
    pendingSubRequests.length === 0 &&
    !hasCorruptedPendingReq;
  const canClearOrphanAddon =
    hasOrphanAddon &&
    category !== "manual_review_blocked" &&
    pendingAddonRequests.length === 0 &&
    !hasCorruptedPendingReq;
  const canResolveStalePendingPayment =
    pendingPaymentIssue === "pending_payment_no_live_request" &&
    !hasDuplicateSub &&
    !hasDuplicateAddon &&
    !hasCorruptedPendingReq;

  return {
    tenant,
    tenantId,
    isOwnerAdminAccount,
    isReconciled,
    currentSubPtr,
    currentAddonPtr,
    pendingSubRequests,
    pendingAddonRequests,
    corruptedPendingRequests,
    subPtrDoc: subCheck.ptrDoc,
    addonPtrDoc: addonCheck.ptrDoc,
    subLockStatus: subCheck.status,
    addonLockStatus: addonCheck.status,
    hasDuplicateSub,
    hasDuplicateAddon,
    hasCorruptedPendingReq,
    hasOrphanSub,
    hasOrphanAddon,
    hasMissingSubPtr,
    hasMissingAddonPtr,
    pendingPaymentIssue,
    category,
    issues,
    blockedReasons,
    canSafeReconcile,
    canClearOrphanSub,
    canClearOrphanAddon,
    canResolveStalePendingPayment,
  };
}

/**
 * بناء تقرير الجرد القرائي الشامل (Read-Only) لجميع الورش وطلبات التفعيل بكفاءة O(N + M).
 */
export function buildMigrationInventory(
  tenants: TenantAccount[],
  allRequests: ActivationRequestDoc[]
): MigrationInventoryReport {
  const reqById = new Map<string, ActivationRequestDoc>();
  const reqsByTenant = new Map<string, ActivationRequestDoc[]>();

  for (const req of allRequests) {
    reqById.set(req.id, req);
    const keys = new Set<string>();
    if (req.tenantId) keys.add(req.tenantId);
    if (req.ownerUid) keys.add(req.ownerUid);
    for (const k of keys) {
      const arr = reqsByTenant.get(k);
      if (arr) arr.push(req);
      else reqsByTenant.set(k, [req]);
    }
  }

  const items: TenantMigrationAuditItem[] = [];
  const byTenantId: Record<string, TenantMigrationAuditItem> = {};

  let reconciledCount = 0;
  let unreconciledCount = 0;
  let pendingSubRequestCount = 0;
  let pendingAddonRequestCount = 0;
  let missingPointerTenantsCount = 0;
  let orphanedPointerTenantsCount = 0;
  let duplicatePendingTenantsCount = 0;
  let pendingPaymentAttentionCount = 0;
  let alreadyCleanCount = 0;
  let safeReconcileCount = 0;
  let needsOrphanClearOnlyCount = 0;
  let manualReviewBlockedCount = 0;

  for (const tenant of tenants) {
    const item = analyzeTenantMigration(
      tenant,
      reqsByTenant.get(tenant.ownerUid) || [],
      reqById
    );
    items.push(item);
    byTenantId[item.tenantId] = item;

    if (item.isReconciled) reconciledCount++;
    else unreconciledCount++;

    pendingSubRequestCount += item.pendingSubRequests.length;
    pendingAddonRequestCount += item.pendingAddonRequests.length;
    if (item.hasMissingSubPtr || item.hasMissingAddonPtr) missingPointerTenantsCount++;
    if (item.hasOrphanSub || item.hasOrphanAddon) orphanedPointerTenantsCount++;
    if (item.hasDuplicateSub || item.hasDuplicateAddon) duplicatePendingTenantsCount++;
    if (item.pendingPaymentIssue !== "none") pendingPaymentAttentionCount++;

    if (item.category === "already_clean") alreadyCleanCount++;
    else if (item.category === "safe_reconcile") safeReconcileCount++;
    else if (item.category === "needs_orphan_clear_only") needsOrphanClearOnlyCount++;
    else manualReviewBlockedCount++;
  }

  const priorityOrder: Record<TenantMigrationCategory, number> = {
    manual_review_blocked: 0,
    safe_reconcile: 1,
    needs_orphan_clear_only: 2,
    already_clean: 3,
  };
  items.sort((a, b) => {
    const diff = priorityOrder[a.category] - priorityOrder[b.category];
    if (diff !== 0) return diff;
    return (tsToMs(a.tenant.createdAt) || 0) - (tsToMs(b.tenant.createdAt) || 0);
  });

  return {
    generatedAtIso: new Date().toISOString(),
    summary: {
      totalTenants: tenants.length,
      reconciledCount,
      unreconciledCount,
      pendingSubRequestCount,
      pendingAddonRequestCount,
      missingPointerTenantsCount,
      orphanedPointerTenantsCount,
      duplicatePendingTenantsCount,
      pendingPaymentAttentionCount,
      alreadyCleanCount,
      safeReconcileCount,
      needsOrphanClearOnlyCount,
      manualReviewBlockedCount,
    },
    items,
    byTenantId,
  };
}

/**
 * بناء معاينة ما قبل التنفيذ (Dry Run) لتسوية حساب واحد عبر فرع A4 دون أي تعديل على مؤشر حي.
 */
export function buildTenantReconciliationPlan(
  item: TenantMigrationAuditItem
): TenantMigrationDryRunPlan {
  const base = {
    tenantId: item.tenantId,
    workshopName: item.tenant.workshopName || item.tenant.displayName || "ورشة",
    email: item.tenant.email,
    category: item.category,
    expectedCurrentSubPtr: item.currentSubPtr,
    expectedCurrentAddonPtr: item.currentAddonPtr,
    expectedPendingSubIds: item.pendingSubRequests.map((r) => r.id),
    expectedPendingAddonIds: item.pendingAddonRequests.map((r) => r.id),
  };

  if (item.category === "manual_review_blocked") {
    return {
      ...base,
      actionType: "blocked",
      expectedRuleBranch: "none",
      canExecute: false,
      isNoOp: false,
      touchesLivePointer: false,
      blockedReasons: item.blockedReasons.slice(),
      changes: [],
    };
  }

  // تحديد الهدف الآمن لمؤشر الاشتراك (ممنوع منعاً باتاً استبدال مؤشر حي)
  let nextSubPtr = item.currentSubPtr;
  let subReason = "لا يوجد تغيير على مؤشر الاشتراك.";
  let targetSubRequestId: string | undefined = undefined;
  if (item.subLockStatus === "valid_live") {
    nextSubPtr = item.currentSubPtr;
    subReason = `الإبقاء على المؤشر الحي (${item.currentSubPtr}) دون أي تعديل.`;
  } else if (item.pendingSubRequests.length === 1) {
    nextSubPtr = item.pendingSubRequests[0].id;
    targetSubRequestId = nextSubPtr;
    subReason = item.hasOrphanSub
      ? `استبدال المؤشر اليتيم (${item.currentSubPtr}) بربط الطلب المعلّق الوحيد (${nextSubPtr}).`
      : `ربط طلب الاشتراك المعلّق الوحيد (${nextSubPtr}) بالمؤشر.`;
  } else if (item.hasOrphanSub) {
    nextSubPtr = "";
    targetSubRequestId = "";
    subReason = `تفريغ مؤشر الاشتراك اليتيم (${item.currentSubPtr}) لعدم وجود طلب اشتراك معلّق حي.`;
  }

  // تحديد الهدف الآمن لمؤشر حزمة الأنواع الإضافية (ممنوع استبدال مؤشر حي)
  let nextAddonPtr = item.currentAddonPtr;
  let addonReason = "لا يوجد تغيير على مؤشر حزمة الأنواع الإضافية.";
  let targetAddonRequestId: string | undefined = undefined;
  if (item.addonLockStatus === "valid_live") {
    nextAddonPtr = item.currentAddonPtr;
    addonReason = `الإبقاء على مؤشر الإضافات الحي (${item.currentAddonPtr}) دون أي تعديل.`;
  } else if (item.pendingAddonRequests.length === 1) {
    nextAddonPtr = item.pendingAddonRequests[0].id;
    targetAddonRequestId = nextAddonPtr;
    addonReason = item.hasOrphanAddon
      ? `استبدال مؤشر الإضافات اليتيم (${item.currentAddonPtr}) بربط الطلب المعلّق الوحيد (${nextAddonPtr}).`
      : `ربط طلب الحزمة الإضافية المعلّق الوحيد (${nextAddonPtr}) بالمؤشر.`;
  } else if (item.hasOrphanAddon) {
    nextAddonPtr = "";
    targetAddonRequestId = "";
    addonReason = `تفريغ مؤشر الإضافات اليتيم (${item.currentAddonPtr}) لعدم وجود طلب إضافة معلّق حي.`;
  }

  const reconciledChanged = !item.isReconciled;
  const subChanged = nextSubPtr !== item.currentSubPtr;
  const addonChanged = nextAddonPtr !== item.currentAddonPtr;

  const changes: MigrationFieldChange[] = [
    {
      field: "requestLocksReconciled",
      before: item.isReconciled ? "true" : "false / غير مضبوط",
      after: "true",
      changed: reconciledChanged,
      reason: reconciledChanged
        ? "اعتماد تسوية أقفال الطلبات القديمة (فرع A4)."
        : "الحساب مسوّى بالفعل.",
    },
    {
      field: "pendingSubRequestId",
      before: item.currentSubPtr || "فارغ",
      after: nextSubPtr || "فارغ",
      changed: subChanged,
      reason: subReason,
    },
    {
      field: "pendingAddonRequestId",
      before: item.currentAddonPtr || "فارغ",
      after: nextAddonPtr || "فارغ",
      changed: addonChanged,
      reason: addonReason,
    },
    {
      field: "subscriptionStatus",
      before: item.tenant.subscriptionStatus,
      after: item.tenant.subscriptionStatus,
      changed: false,
      reason: "لا يتم تعديل حالة الاشتراك أو مدته أثناء التسوية.",
    },
  ];

  const isNoOp = !reconciledChanged && !subChanged && !addonChanged;

  if (isNoOp) {
    return {
      ...base,
      actionType: "noop",
      expectedRuleBranch: "none",
      canExecute: false,
      isNoOp: true,
      touchesLivePointer: false,
      blockedReasons: [],
      changes,
    };
  }

  return {
    ...base,
    actionType: "reconcile",
    expectedRuleBranch: "A4",
    canExecute: true,
    isNoOp: false,
    touchesLivePointer: false,
    blockedReasons: [],
    changes,
    targetSubRequestId,
    targetAddonRequestId,
  };
}

/**
 * معاينة ما قبل التنفيذ لتحرير مؤشر يتيم واحد عبر مسار adminClearOrphanedRequestLock (فرع A2).
 */
export function buildOrphanClearDryRunPlan(
  item: TenantMigrationAuditItem,
  lockType: ActivationRequestType
): TenantMigrationDryRunPlan {
  const isAddon = lockType === "extra_types_addon";
  const curPtr = isAddon ? item.currentAddonPtr : item.currentSubPtr;
  const lockStatus = isAddon ? item.addonLockStatus : item.subLockStatus;
  const hasDup = isAddon ? item.hasDuplicateAddon : item.hasDuplicateSub;
  const sameTypePending = isAddon ? item.pendingAddonRequests : item.pendingSubRequests;

  const base = {
    tenantId: item.tenantId,
    workshopName: item.tenant.workshopName || item.tenant.displayName || "ورشة",
    email: item.tenant.email,
    category: item.category,
    expectedCurrentSubPtr: item.currentSubPtr,
    expectedCurrentAddonPtr: item.currentAddonPtr,
    expectedPendingSubIds: item.pendingSubRequests.map((r) => r.id),
    expectedPendingAddonIds: item.pendingAddonRequests.map((r) => r.id),
  };

  const blockedReasons: string[] = [];
  if (!curPtr) {
    blockedReasons.push("المؤشر فارغ بالفعل ولا يحتاج تحريراً.");
  } else if (lockStatus === "valid_live") {
    blockedReasons.push("ممنوع تحرير مؤشر يشير إلى طلب معلّق (pending) حي؛ يجب قبول الطلب أو رفضه.");
  } else if (item.category === "manual_review_blocked" || item.hasCorruptedPendingReq) {
    blockedReasons.push(
      item.blockedReasons.join(" | ") ||
        "الحساب محجوب للمراجعة اليدوية (manual_review_blocked) وممنوع من تحرير المؤشر قبل معالجة سبب الحظر."
    );
  } else if (hasDup) {
    blockedReasons.push("توجد طلبات معلّقة مكررة من نفس النوع؛ يجب معالجتها من تبويب «طلبات كليك» أولاً.");
  } else if (!isAddon && sameTypePending.length === 1) {
    blockedReasons.push(
      `يوجد طلب اشتراك معلّق حي (${sameTypePending[0].id})؛ استخدم مسار التسوية (A4) لربطه مباشرة بدلاً من تفريغ المؤشر.`
    );
  } else if (isAddon && sameTypePending.length === 1) {
    blockedReasons.push(
      `يوجد طلب حزمة إضافية معلّق حي (${sameTypePending[0].id})؛ استخدم مسار التسوية (A4) لربطه مباشرة بدلاً من تفريغ المؤشر.`
    );
  }

  if (blockedReasons.length > 0) {
    return {
      ...base,
      actionType: "blocked",
      expectedRuleBranch: "none",
      canExecute: false,
      isNoOp: false,
      touchesLivePointer: lockStatus === "valid_live",
      blockedReasons,
      changes: [],
    };
  }

  const field = isAddon ? "pendingAddonRequestId" : "pendingSubRequestId";
  return {
    ...base,
    actionType: isAddon ? "clear_orphan_addon" : "clear_orphan_sub",
    expectedRuleBranch: "A2",
    canExecute: true,
    isNoOp: false,
    touchesLivePointer: false,
    blockedReasons: [],
    targetSubRequestId: isAddon ? undefined : "",
    targetAddonRequestId: isAddon ? "" : undefined,
    changes: [
      {
        field,
        before: curPtr,
        after: "فارغ",
        changed: true,
        reason: `تحرير مؤشر يتيم/منتهٍ (${lockStatus}) عبر فرع A2 مع تسجيل ذري في audit_logs.`,
      },
    ],
  };
}

/**
 * معاينة ما قبل التنفيذ لمعالجة حالة pending_payment عالقة بلا أي طلب اشتراك معلّق حي (فرع A2 بتوقيت الخادم).
 */
export function buildStalePendingPaymentDryRunPlan(
  item: TenantMigrationAuditItem
): TenantMigrationDryRunPlan {
  const base = {
    tenantId: item.tenantId,
    workshopName: item.tenant.workshopName || item.tenant.displayName || "ورشة",
    email: item.tenant.email,
    category: item.category,
    expectedCurrentSubPtr: item.currentSubPtr,
    expectedCurrentAddonPtr: item.currentAddonPtr,
    expectedPendingSubIds: item.pendingSubRequests.map((r) => r.id),
    expectedPendingAddonIds: item.pendingAddonRequests.map((r) => r.id),
  };

  const blockedReasons: string[] = [];
  if (item.tenant.subscriptionStatus !== "pending_payment") {
    blockedReasons.push("الحساب ليس في حالة pending_payment.");
  }
  if (item.pendingSubRequests.length > 0) {
    blockedReasons.push(
      "يوجد طلب اشتراك معلّق حي لهذا الحساب؛ لا تُعد حالة pending_payment عالقة ولا يجوز تجاوزها."
    );
  }
  if (item.subLockStatus === "valid_live") {
    blockedReasons.push("مؤشر الاشتراك يشير إلى طلب معلّق حي؛ ممنوع تعديله.");
  }
  if (item.hasCorruptedPendingReq) {
    blockedReasons.push("يوجد طلب معلّق تالف يختلف فيه tenantId عن ownerUid؛ يتطلب مراجعة يدوية أولاً.");
  }

  if (blockedReasons.length > 0) {
    return {
      ...base,
      actionType: "blocked",
      expectedRuleBranch: "none",
      canExecute: false,
      isNoOp: false,
      touchesLivePointer: item.subLockStatus === "valid_live",
      blockedReasons,
      changes: [],
    };
  }

  const changes: MigrationFieldChange[] = [
    {
      field: "subscriptionStatus",
      before: "pending_payment",
      after: "الحالة الموثّقة خادمياً (active / trialing أو expired عند انتهاء المدة)",
      changed: true,
      reason: "إخراج الحساب من حالة pending_payment العالقة بلا طلب حي وفق توقيت الخادم (فرع A2).",
    },
  ];
  if (item.hasOrphanSub) {
    changes.push({
      field: "pendingSubRequestId",
      before: item.currentSubPtr,
      after: "فارغ",
      changed: true,
      reason: "تفريغ مؤشر الاشتراك اليتيم بالتزامن مع معالجة الحالة العالقة.",
    });
  }

  return {
    ...base,
    actionType: "resolve_stale_pending_payment",
    expectedRuleBranch: "A2",
    canExecute: true,
    isNoOp: false,
    touchesLivePointer: false,
    blockedReasons: [],
    targetSubRequestId: item.hasOrphanSub ? "" : undefined,
    changes,
  };
}

/**
 * بناء معاينة شاملة لدفعة تسوية صغيرة بحد أقصى MAX_MIGRATION_BATCH_SIZE (10 حسابات).
 * تمنع بشكل قاطع أي حساب manual_review_blocked من دخول الدفعة.
 */
export function buildBatchReconciliationDryRun(
  items: TenantMigrationAuditItem[]
): BatchReconciliationDryRun {
  const uniqueMap = new Map<string, TenantMigrationAuditItem>();
  for (const item of items) {
    if (!uniqueMap.has(item.tenantId)) {
      uniqueMap.set(item.tenantId, item);
    }
  }
  const uniqueItems = Array.from(uniqueMap.values());
  const exceededLimit = uniqueItems.length > MAX_MIGRATION_BATCH_SIZE;
  const allPlans = uniqueItems.map((it) => buildTenantReconciliationPlan(it));
  const blockedPlans = allPlans.filter((p) => p.actionType === "blocked");
  const noopPlans = allPlans.filter((p) => p.isNoOp);
  const actionablePlans = allPlans.filter((p) => p.canExecute && p.actionType === "reconcile");

  return {
    valid: !exceededLimit && blockedPlans.length === 0 && actionablePlans.length > 0,
    exceededLimit,
    maxBatchSize: MAX_MIGRATION_BATCH_SIZE,
    totalSelected: uniqueItems.length,
    actionablePlans,
    blockedPlans,
    noopPlans,
    allPlans,
  };
}

export type MigrationVerificationScope =
  | "full"
  | "subscription_lock"
  | "addon_lock"
  | "pending_payment";

/**
 * تحقق بعدي نقي (Post-Execution Verification) من بيانات المستأجر وطلباته المقروءة حديثاً من Firestore.
 */
export function verifyReconciledTenantSnapshot(
  freshTenant: TenantAccount,
  freshTenantRequests: ActivationRequestDoc[],
  opts?: {
    allRequestsById?: Map<string, ActivationRequestDoc>;
    auditLogId?: string | null;
    auditLogExists?: boolean;
    requireReconciled?: boolean;
    scope?: MigrationVerificationScope;
  }
): MigrationVerificationResult {
  const auditItem = analyzeTenantMigration(
    freshTenant,
    freshTenantRequests,
    opts?.allRequestsById
  );
  const scope: MigrationVerificationScope = opts?.scope || "full";
  const requireReconciled = opts?.requireReconciled !== false;
  const remainingIssues: string[] = [];

  if (scope === "full" && requireReconciled && !auditItem.isReconciled) {
    remainingIssues.push("حقل requestLocksReconciled لم يُضبط إلى true بعد التنفيذ.");
  }
  if ((scope === "full" || scope === "subscription_lock" || scope === "pending_payment") && auditItem.hasOrphanSub) {
    remainingIssues.push("لا يزال مؤشر الاشتراك pendingSubRequestId يتيماً أو غير صالح.");
  }
  if ((scope === "full" || scope === "addon_lock") && auditItem.hasOrphanAddon) {
    remainingIssues.push("لا يزال مؤشر الإضافات pendingAddonRequestId يتيماً أو غير صالح.");
  }
  if ((scope === "full" || scope === "subscription_lock" || scope === "pending_payment") && auditItem.hasMissingSubPtr) {
    remainingIssues.push("يوجد طلب اشتراك معلّق غير مربوط بمؤشر pendingSubRequestId.");
  }
  if ((scope === "full" || scope === "addon_lock") && auditItem.hasMissingAddonPtr) {
    remainingIssues.push("يوجد طلب حزمة إضافية معلّق غير مربوط بمؤشر pendingAddonRequestId.");
  }
  if (auditItem.hasDuplicateSub || auditItem.hasDuplicateAddon) {
    remainingIssues.push("توجد طلبات معلّقة مكررة لم تُعالج بعد.");
  }
  if (auditItem.hasCorruptedPendingReq) {
    remainingIssues.push("يوجد طلب معلّق تالف يختلف فيه tenantId عن ownerUid ولم يُعالج بعد.");
  }
  if ((scope === "full" || scope === "pending_payment") && auditItem.pendingPaymentIssue !== "none") {
    remainingIssues.push("لا تزال حالة pending_payment غير متسقة مع مؤشر الاشتراك.");
  }
  if (opts?.auditLogId && opts.auditLogExists === false) {
    remainingIssues.push(`لم يتم العثور على سجل التدقيق المتوقع (${opts.auditLogId}) في audit_logs.`);
  }

  return {
    verified: remainingIssues.length === 0,
    tenantId: auditItem.tenantId,
    checkedAtIso: new Date().toISOString(),
    auditLogId: opts?.auditLogId ?? null,
    auditLogExists: Boolean(opts?.auditLogExists),
    reconciled: auditItem.isReconciled,
    pendingSubRequestId: auditItem.currentSubPtr,
    pendingAddonRequestId: auditItem.currentAddonPtr,
    subscriptionStatus: freshTenant.subscriptionStatus,
    subLockStatus: auditItem.subLockStatus,
    addonLockStatus: auditItem.addonLockStatus,
    categoryAfter: auditItem.category,
    remainingIssues,
  };
}

/**
 * منفّذ الدفعات الآمن بالتسلسل (Sequential) مع حد أقصى 10 حسابات:
 * - يمنع أي حساب manual_review_blocked من التنفيذ.
 * - يدعم الإيقاف الآمن (shouldStop): يمنع بدء حساب جديد فقط ولا يلغي أي معاملة جارية.
 * - يوثّق حالة كل حساب بدقة: succeeded / skipped / failed / stopped.
 */
export async function runSafeMigrationBatch(params: {
  plans: TenantMigrationDryRunPlan[];
  executeOne: (plan: TenantMigrationDryRunPlan) => Promise<TenantMigrationExecutionResult>;
  shouldStop?: () => boolean;
  onProgress?: (
    result: TenantMigrationExecutionResult,
    index: number,
    total: number
  ) => void;
}): Promise<MigrationBatchSummary> {
  const { plans, executeOne, shouldStop, onProgress } = params;
  if (plans.length > MAX_MIGRATION_BATCH_SIZE) {
    throw new MigrationOperationError(
      "BATCH_LIMIT_EXCEEDED",
      `الحد الأقصى للدفعة الواحدة هو ${MAX_MIGRATION_BATCH_SIZE} حسابات فقط (المطلوب: ${plans.length}).`,
      false
    );
  }

  const batchId = `mig_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
  const startedAtIso = new Date().toISOString();
  const results: TenantMigrationExecutionResult[] = [];
  let stoppedByAdmin = false;

  for (let i = 0; i < plans.length; i++) {
    const plan = plans[i];

    // فحص الإيقاف قبل بدء الحساب التالي فقط (لا يُلغى أي حساب قيد التنفيذ)
    if (shouldStop?.()) {
      stoppedByAdmin = true;
      for (let j = i; j < plans.length; j++) {
        const rem = plans[j];
        const stoppedRes: TenantMigrationExecutionResult = {
          tenantId: rem.tenantId,
          workshopName: rem.workshopName,
          email: rem.email,
          status: "stopped",
          actionType: rem.actionType,
          auditLogId: null,
          beforeState: "",
          afterState: "",
          message: "تم إيقاف الدفعة قبل بدء هذا الحساب.",
          errorCode: null,
          retryable: false,
          verification: null,
          executedAtIso: new Date().toISOString(),
        };
        results.push(stoppedRes);
        onProgress?.(stoppedRes, j, plans.length);
      }
      break;
    }

    // منع قاطع لدخول أي حساب manual_review_blocked في التنفيذ
    if (plan.category === "manual_review_blocked" || plan.actionType === "blocked") {
      const blockedRes: TenantMigrationExecutionResult = {
        tenantId: plan.tenantId,
        workshopName: plan.workshopName,
        email: plan.email,
        status: "skipped",
        actionType: "blocked",
        auditLogId: null,
        beforeState: "",
        afterState: "",
        message:
          plan.blockedReasons.join(" | ") ||
          "الحساب محجوب للمراجعة اليدوية (manual_review_blocked) وممنوع من التنفيذ التلقائي.",
        errorCode: "MANUAL_REVIEW_BLOCKED",
        retryable: false,
        verification: null,
        executedAtIso: new Date().toISOString(),
      };
      results.push(blockedRes);
      onProgress?.(blockedRes, i, plans.length);
      continue;
    }

    if (plan.isNoOp || !plan.canExecute) {
      const noopRes: TenantMigrationExecutionResult = {
        tenantId: plan.tenantId,
        workshopName: plan.workshopName,
        email: plan.email,
        status: "skipped",
        actionType: "noop",
        auditLogId: null,
        beforeState: "",
        afterState: "",
        message: "الحساب مسوّى ونظيف بالفعل؛ تم التخطي دون كتابة.",
        errorCode: null,
        retryable: false,
        verification: null,
        executedAtIso: new Date().toISOString(),
      };
      results.push(noopRes);
      onProgress?.(noopRes, i, plans.length);
      continue;
    }

    try {
      const res = await executeOne(plan);
      results.push(res);
      onProgress?.(res, i, plans.length);
    } catch (err) {
      const isMigErr = err instanceof MigrationOperationError;
      const code: MigrationErrorCode = isMigErr ? err.code : "TRANSACTION_FAILED";
      const retryable = isMigErr
        ? err.retryable && isRetryableMigrationErrorCode(code)
        : isRetryableMigrationErrorCode(code);
      const failRes: TenantMigrationExecutionResult = {
        tenantId: plan.tenantId,
        workshopName: plan.workshopName,
        email: plan.email,
        status: "failed",
        actionType: plan.actionType,
        auditLogId: isMigErr ? err.auditLogId : null,
        beforeState: isMigErr ? err.beforeState : "",
        afterState: isMigErr ? err.afterState : "",
        message: isMigErr
          ? err.message
          : "فشل تنفيذ العملية دون تعديل جزئي؛ يمكن مراجعة الحالة وإعادة المحاولة عند الحاجة.",
        errorCode: code,
        retryable,
        verification: isMigErr ? err.verification : null,
        executedAtIso: new Date().toISOString(),
      };
      results.push(failRes);
      onProgress?.(failRes, i, plans.length);
    }
  }

  return {
    batchId,
    startedAtIso,
    finishedAtIso: new Date().toISOString(),
    stoppedByAdmin,
    totalRequested: plans.length,
    succeededCount: results.filter((r) => r.status === "succeeded").length,
    skippedCount: results.filter((r) => r.status === "skipped").length,
    failedCount: results.filter((r) => r.status === "failed").length,
    stoppedCount: results.filter((r) => r.status === "stopped").length,
    results,
  };
}

/**
 * استخراج الحسابات الفاشلة القابلة لإعادة المحاولة الآمنة فقط من دفعة سابقة:
 * - لا يُعيد تنفيذ أي حساب بحالة succeeded أو skipped أو stopped.
 * - لا يسمح بإعادة محاولة أي فشل محمي (LIVE_POINTER_PROTECTED، DUPLICATE_PENDING_REQUESTS، VERIFICATION_MISMATCH، إلخ).
 * - يحتفظ بنوع العملية الأصلية (actionType) ويعيد بناء الخطة المطابقة لها دون تحويل A2/A3 إلى A4.
 * - يفرض الحد الأقصى للدفعة (MAX_MIGRATION_BATCH_SIZE = 10) داخل الدالة نفسها برمي BATCH_LIMIT_EXCEEDED.
 */
export function selectRetryableFailedPlans(
  previousResults: TenantMigrationExecutionResult[],
  freshInventory: MigrationInventoryReport
): {
  retryPlans: TenantMigrationDryRunPlan[];
  blockedFromRetry: TenantMigrationExecutionResult[];
  preservedResults: TenantMigrationExecutionResult[];
} {
  const retryPlans: TenantMigrationDryRunPlan[] = [];
  const blockedFromRetry: TenantMigrationExecutionResult[] = [];
  const preservedResults: TenantMigrationExecutionResult[] = [];

  for (const res of previousResults) {
    if (res.status !== "failed") {
      preservedResults.push(res);
      continue;
    }

    if (!res.retryable || !isRetryableMigrationErrorCode(res.errorCode)) {
      blockedFromRetry.push({
        ...res,
        retryable: false,
      });
      continue;
    }

    const freshItem = freshInventory.byTenantId[res.tenantId];
    if (!freshItem) {
      blockedFromRetry.push({
        ...res,
        retryable: false,
        errorCode: "TENANT_NOT_FOUND",
        message: "لم يعد الحساب موجوداً في أحدث جرد؛ تم منع إعادة المحاولة.",
      });
      continue;
    }

    let freshPlan: TenantMigrationDryRunPlan | null = null;
    if (res.actionType === "reconcile") {
      freshPlan = buildTenantReconciliationPlan(freshItem);
    } else if (res.actionType === "clear_orphan_sub") {
      freshPlan = buildOrphanClearDryRunPlan(freshItem, "subscription");
    } else if (res.actionType === "clear_orphan_addon") {
      freshPlan = buildOrphanClearDryRunPlan(freshItem, "extra_types_addon");
    } else if (res.actionType === "resolve_stale_pending_payment") {
      freshPlan = buildStalePendingPaymentDryRunPlan(freshItem);
    } else {
      blockedFromRetry.push({
        ...res,
        retryable: false,
        errorCode: "MANUAL_REVIEW_BLOCKED",
        message: "نوع العملية غير قابل لإعادة المحاولة الآمنة.",
      });
      continue;
    }

    const actionTypeChanged = freshPlan.actionType !== res.actionType;
    const isBlockedCategoryForAction =
      res.actionType === "resolve_stale_pending_payment"
        ? freshItem.hasDuplicateSub || freshItem.hasDuplicateAddon || freshItem.hasCorruptedPendingReq
        : freshPlan.category === "manual_review_blocked";

    if (
      actionTypeChanged ||
      !freshPlan.canExecute ||
      isBlockedCategoryForAction ||
      freshPlan.touchesLivePointer
    ) {
      blockedFromRetry.push({
        ...res,
        retryable: false,
        errorCode:
          freshPlan.category === "manual_review_blocked"
            ? "MANUAL_REVIEW_BLOCKED"
            : "STALE_DRY_RUN_PLAN",
        message:
          freshPlan.blockedReasons.join(" | ") ||
          "تغيّرت حالة الحساب وأصبح غير قابل لإعادة المحاولة الآمنة لنفس نوع العملية.",
      });
      continue;
    }

    retryPlans.push(freshPlan);
  }

  if (retryPlans.length > MAX_MIGRATION_BATCH_SIZE) {
    throw new MigrationOperationError(
      "BATCH_LIMIT_EXCEEDED",
      `تجاوزت الحسابات القابلة لإعادة المحاولة الحد الأقصى المسموح للدفعة (${MAX_MIGRATION_BATCH_SIZE} حسابات؛ المطلوب: ${retryPlans.length}).`,
      false
    );
  }

  return { retryPlans, blockedFromRetry, preservedResults };
}

/**
 * تصدير تقرير الجرد القرائي ونتائج التنفيذ والتحقق البعدي بصيغة JSON منظّمة للتدقيق والأرشفة.
 */
export function buildMigrationReportJson(
  inventory: MigrationInventoryReport,
  opts?: {
    batchHistory?: MigrationBatchSummary[];
    latestResultsByTenant?: Record<string, TenantMigrationExecutionResult>;
  }
): string {
  const payload = {
    schemaVersion: "shubbaki-legacy-migration-report-v1",
    exportedAtIso: new Date().toISOString(),
    inventoryGeneratedAtIso: inventory.generatedAtIso,
    maxBatchSize: MAX_MIGRATION_BATCH_SIZE,
    summary: inventory.summary,
    items: inventory.items.map((it) => ({
      tenantId: it.tenantId,
      workshopName: it.tenant.workshopName,
      email: it.tenant.email,
      role: it.tenant.role,
      planId: it.tenant.planId,
      subscriptionStatus: it.tenant.subscriptionStatus,
      requestLocksReconciled: it.isReconciled,
      pendingSubRequestId: it.currentSubPtr,
      pendingAddonRequestId: it.currentAddonPtr,
      subLockStatus: it.subLockStatus,
      addonLockStatus: it.addonLockStatus,
      pendingSubRequestIds: it.pendingSubRequests.map((r) => r.id),
      pendingAddonRequestIds: it.pendingAddonRequests.map((r) => r.id),
      hasDuplicateSub: it.hasDuplicateSub,
      hasDuplicateAddon: it.hasDuplicateAddon,
      pendingPaymentIssue: it.pendingPaymentIssue,
      category: it.category,
      issues: it.issues,
      blockedReasons: it.blockedReasons,
      latestExecution: opts?.latestResultsByTenant?.[it.tenantId] || null,
    })),
    batchHistory: opts?.batchHistory || [],
  };
  return JSON.stringify(payload, null, 2);
}
