import { CKEY, KEY, PKEY, RKEY } from "../engine/calc";
import type { AppState, SavedProject } from "../types";

const LEGACY_MIGRATION_MARKER = "winCalcLegacyMigratedByUid";
const PENDING_PROFILE_PREFIX = "winCalcPendingProfile::";

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export function getScopedKey(baseKey: string, uid: string): string {
  const safeUid = String(uid || "").replace(/[^a-zA-Z0-9_\-]/g, "");
  return `${baseKey}::${safeUid}`;
}

function getLocalStorageSafe(storage?: StorageLike): StorageLike | null {
  if (storage) return storage;
  try {
    return typeof window !== "undefined" ? window.localStorage : null;
  } catch {
    return null;
  }
}

function getSessionStorageSafe(): StorageLike | null {
  try {
    return typeof window !== "undefined" ? window.sessionStorage : null;
  } catch {
    return null;
  }
}

/**
 * ترحيل آمن لمرة واحدة للبيانات القديمة غير المقيّدة بـ uid إلى أول مستخدم موثّق فقط،
 * ثم حذف المفاتيح العالمية القديمة لمنع تسربها لأي مستخدم آخر على نفس الجهاز.
 */
export function migrateLegacyKeysOnceForUser(uid: string, storage?: StorageLike): boolean {
  const ls = getLocalStorageSafe(storage);
  if (!ls || !uid) return false;

  try {
    const alreadyMigratedBy = ls.getItem(LEGACY_MIGRATION_MARKER);
    const hasLegacy =
      ls.getItem(KEY) !== null ||
      ls.getItem(RKEY) !== null ||
      ls.getItem(CKEY) !== null ||
      ls.getItem(PKEY) !== null;

    if (!hasLegacy) return false;

    if (!alreadyMigratedBy) {
      const pairs: [string, string][] = [
        [KEY, getScopedKey(KEY, uid)],
        [RKEY, getScopedKey(RKEY, uid)],
        [CKEY, getScopedKey(CKEY, uid)],
        [PKEY, getScopedKey(PKEY, uid)],
      ];
      for (const [legacyKey, scopedKey] of pairs) {
        const val = ls.getItem(legacyKey);
        if (val !== null && ls.getItem(scopedKey) === null) {
          ls.setItem(scopedKey, val);
        }
        ls.removeItem(legacyKey);
      }
      ls.setItem(LEGACY_MIGRATION_MARKER, uid);
      return true;
    }

    // تنظيف أي مفاتيح عالمية متبقية بعد الترحيل
    ls.removeItem(KEY);
    ls.removeItem(RKEY);
    ls.removeItem(CKEY);
    ls.removeItem(PKEY);
    return false;
  } catch {
    return false;
  }
}

export function readScopedRawState(uid: string, storage?: StorageLike): Record<string, unknown> {
  const ls = getLocalStorageSafe(storage);
  if (!ls || !uid) return {};

  migrateLegacyKeysOnceForUser(uid, ls);

  let raw: Record<string, unknown> = {};
  try {
    const o = JSON.parse(ls.getItem(getScopedKey(KEY, uid)) || "null");
    if (o && typeof o === "object") raw = o;
  } catch {
    // تجاهل القيم التالفة
  }
  try {
    const r = JSON.parse(ls.getItem(getScopedKey(RKEY, uid)) || "null");
    if (r && typeof r === "object" && !Array.isArray(r)) raw.rel = r;
  } catch {
    // تجاهل
  }
  try {
    const c = JSON.parse(ls.getItem(getScopedKey(CKEY, uid)) || "null");
    if (c && typeof c === "object") {
      if (c.custom && typeof c.custom === "object") raw.custom = c.custom;
      if (c.cn) raw.cn = Math.max(Number(raw.cn) || 0, Number(c.cn) || 0);
      if (Array.isArray(c.utypes)) raw.utypes = c.utypes;
    }
  } catch {
    // تجاهل
  }
  return raw;
}

export function saveScopedAppState(uid: string | null | undefined, s: AppState, storage?: StorageLike): void {
  const ls = getLocalStorageSafe(storage);
  if (!ls || !uid) return;
  try {
    ls.setItem(
      getScopedKey(KEY, uid),
      JSON.stringify({
        type: s.type,
        rows: s.rows,
        sel: s.sel,
        inc: s.inc,
        dec: s.dec,
        rel: s.rel,
        rnd: s.rnd,
        gr: s.gr,
        custom: s.custom,
        cn: s.cn,
        utypes: s.utypes,
        cascade: s.cascade,
        view: s.view,
        layout: s.layout,
        unit: s.unit,
        step: s.step,
        pricing: s.pricing,
      })
    );
    ls.setItem(getScopedKey(RKEY, uid), JSON.stringify(s.rel || {}));
    ls.setItem(
      getScopedKey(CKEY, uid),
      JSON.stringify({ custom: s.custom, cn: s.cn, utypes: s.utypes })
    );
  } catch {
    // تجاهل امتلاء التخزين
  }
}

export function loadScopedProjects(uid: string | null | undefined, storage?: StorageLike): SavedProject[] {
  const ls = getLocalStorageSafe(storage);
  if (!ls || !uid) return [];
  migrateLegacyKeysOnceForUser(uid, ls);
  try {
    const raw = JSON.parse(ls.getItem(getScopedKey(PKEY, uid)) || "[]");
    if (!Array.isArray(raw)) return [];
    return raw.filter((p): p is SavedProject => Boolean(p && p.id && p.name && p.data));
  } catch {
    return [];
  }
}

export function saveScopedProjects(
  uid: string | null | undefined,
  projects: SavedProject[],
  storage?: StorageLike
): void {
  const ls = getLocalStorageSafe(storage);
  if (!ls || !uid) return;
  try {
    ls.setItem(getScopedKey(PKEY, uid), JSON.stringify(projects));
  } catch {
    // تجاهل
  }
}

/**
 * تنظيف المفاتيح العالمية غير المعزولة عند تسجيل الخروج لضمان عدم تسرب بيانات الجلسة
 * مع إبقاء البيانات المعزولة لكل uid والسحابة سليمة بالكامل.
 */
export function cleanupLegacyGlobalKeys(storage?: StorageLike): void {
  const ls = getLocalStorageSafe(storage);
  if (!ls) return;
  try {
    ls.removeItem(KEY);
    ls.removeItem(RKEY);
    ls.removeItem(CKEY);
    ls.removeItem(PKEY);
  } catch {
    // تجاهل
  }
}

/** حفظ مؤقت لاسم الورشة ورقم الهاتف في sessionStorage ريثما يوثّق المستخدم بريده */
export function savePendingSignupProfile(
  uid: string,
  profile: { workshopName?: string; phone?: string }
): void {
  const ss = getSessionStorageSafe();
  if (!ss || !uid) return;
  try {
    ss.setItem(`${PENDING_PROFILE_PREFIX}${uid}`, JSON.stringify(profile));
  } catch {
    // تجاهل
  }
}

export function consumePendingSignupProfile(
  uid: string
): { workshopName?: string; phone?: string } | undefined {
  const ss = getSessionStorageSafe();
  if (!ss || !uid) return undefined;
  try {
    const key = `${PENDING_PROFILE_PREFIX}${uid}`;
    const raw = ss.getItem(key);
    if (!raw) return undefined;
    ss.removeItem(key);
    const parsed = JSON.parse(raw) as { workshopName?: string; phone?: string };
    return parsed && typeof parsed === "object" ? parsed : undefined;
  } catch {
    return undefined;
  }
}

const SPECS_KEY = "winCalcSpecs_v1";

export interface ExportSpecsDraft {
  color: string;
  glass: string;
  notes: string;
  pricePerSqm: string;
}

export function loadScopedExportSpecs(
  uid: string | null | undefined,
  storage?: StorageLike
): ExportSpecsDraft {
  const empty: ExportSpecsDraft = { color: "", glass: "", notes: "", pricePerSqm: "" };
  const ls = getLocalStorageSafe(storage);
  if (!ls || !uid) return empty;
  try {
    const raw = JSON.parse(ls.getItem(getScopedKey(SPECS_KEY, uid)) || "null");
    if (!raw || typeof raw !== "object") return empty;
    return {
      color: typeof raw.color === "string" ? raw.color.slice(0, 80) : "",
      glass: typeof raw.glass === "string" ? raw.glass.slice(0, 80) : "",
      notes: typeof raw.notes === "string" ? raw.notes.slice(0, 160) : "",
      pricePerSqm: typeof raw.pricePerSqm === "string" ? raw.pricePerSqm.slice(0, 24) : "",
    };
  } catch {
    return empty;
  }
}

export function saveScopedExportSpecs(
  uid: string | null | undefined,
  draft: ExportSpecsDraft,
  storage?: StorageLike
): void {
  const ls = getLocalStorageSafe(storage);
  if (!ls || !uid) return;
  try {
    ls.setItem(getScopedKey(SPECS_KEY, uid), JSON.stringify(draft));
  } catch {
    // تجاهل امتلاء التخزين
  }
}

const GUEST_DRAFT_KEY = "shubbaki_guest_draft_v1";
const TRIAL_PDF_COUNT_KEY = "winCalcTrialPdfCount_v1";

export interface GuestDraftSnapshot {
  state: AppState;
  pjName: string;
  specs: ExportSpecsDraft;
  savedAt: number;
}

export function saveGuestDraft(snapshot: GuestDraftSnapshot, storage?: StorageLike): void {
  const ss = storage ?? getSessionStorageSafe();
  if (!ss) return;
  try {
    ss.setItem(GUEST_DRAFT_KEY, JSON.stringify(snapshot));
  } catch {
    // تجاهل امتلاء التخزين
  }
}

export function consumeGuestDraft(storage?: StorageLike): GuestDraftSnapshot | null {
  const ss = storage ?? getSessionStorageSafe();
  if (!ss) return null;
  try {
    const raw = ss.getItem(GUEST_DRAFT_KEY);
    if (!raw) return null;
    ss.removeItem(GUEST_DRAFT_KEY);
    const parsed = JSON.parse(raw) as Partial<GuestDraftSnapshot>;
    if (!parsed || typeof parsed !== "object" || !parsed.state || typeof parsed.state !== "object") {
      return null;
    }
    const specsRaw = (parsed.specs && typeof parsed.specs === "object" ? parsed.specs : {}) as Partial<ExportSpecsDraft>;
    return {
      state: parsed.state as AppState,
      pjName: typeof parsed.pjName === "string" ? parsed.pjName.slice(0, 60) : "",
      specs: {
        color: typeof specsRaw.color === "string" ? specsRaw.color.slice(0, 80) : "",
        glass: typeof specsRaw.glass === "string" ? specsRaw.glass.slice(0, 80) : "",
        notes: typeof specsRaw.notes === "string" ? specsRaw.notes.slice(0, 160) : "",
        pricePerSqm: typeof specsRaw.pricePerSqm === "string" ? specsRaw.pricePerSqm.slice(0, 24) : "",
      },
      savedAt: typeof parsed.savedAt === "number" && Number.isFinite(parsed.savedAt) ? parsed.savedAt : Date.now(),
    };
  } catch {
    return null;
  }
}

export function getTrialPdfExportsUsed(uid: string | null | undefined, storage?: StorageLike): number {
  const ls = getLocalStorageSafe(storage);
  if (!ls || !uid) return 0;
  try {
    const raw = ls.getItem(getScopedKey(TRIAL_PDF_COUNT_KEY, uid));
    const n = Number(raw);
    if (!Number.isFinite(n) || n <= 0) return 0;
    return Math.floor(n);
  } catch {
    return 0;
  }
}

export function incrementTrialPdfExportsUsed(uid: string | null | undefined, storage?: StorageLike): number {
  const ls = getLocalStorageSafe(storage);
  if (!ls || !uid) return 0;
  const next = getTrialPdfExportsUsed(uid, ls) + 1;
  try {
    ls.setItem(getScopedKey(TRIAL_PDF_COUNT_KEY, uid), String(next));
  } catch {
    // تجاهل امتلاء التخزين
  }
  return next;
}

export function getTrialPdfExportsRemaining(
  uid: string | null | undefined,
  maxExports = 3,
  storage?: StorageLike
): number {
  return Math.max(0, maxExports - getTrialPdfExportsUsed(uid, storage));
}
