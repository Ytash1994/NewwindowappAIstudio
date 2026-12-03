import React, { useEffect } from "react";
import { AlertTriangle, FileText, ShieldCheck, X } from "lucide-react";
import { DEFAULT_PLATFORM_CONFIG } from "../saas/types";
import type { PlatformConfig } from "../saas/types";

interface TermsModalProps {
  open: boolean;
  onClose: () => void;
  config?: PlatformConfig;
}

export function TermsModal({ open, onClose, config }: TermsModalProps) {
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, onClose]);

  if (!open) return null;

  const cliqAlias = config?.cliqAlias || DEFAULT_PLATFORM_CONFIG.cliqAlias;
  const cliqBank = config?.cliqBankName || DEFAULT_PLATFORM_CONFIG.cliqBankName;
  const cliqHolder = config?.cliqHolderName || DEFAULT_PLATFORM_CONFIG.cliqHolderName;

  return (
    <div
      className="pop-modal"
      dir="rtl"
      onClick={onClose}
      role="presentation"
    >
      <div
        className="wbox max-w-[620px] w-[94vw] max-h-[86vh] flex flex-col p-4 sm:p-5"
        role="dialog"
        aria-modal="true"
        aria-label="شروط الاستخدام وإخلاء المسؤولية وسياسة الخصوصية"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between gap-2 pb-3 border-b border-white/10 shrink-0">
          <div className="flex items-center gap-2 min-w-0">
            <FileText className="ico text-[var(--pri)] shrink-0" aria-hidden="true" />
            <div className="min-w-0">
              <h2 className="m-0 text-base sm:text-lg font-bold leading-tight">
                شروط الاستخدام وإخلاء المسؤولية — شُبَّاكِي
              </h2>
              <p className="m-0 text-xs opacity-75">
                الشروط الفنية والمالية وسياسة الخصوصية لورش الألمنيوم
              </p>
            </div>
          </div>
          <button
            type="button"
            className="thm shrink-0"
            onClick={onClose}
            aria-label="إغلاق شروط الاستخدام"
            title="إغلاق"
          >
            <X className="ico-sm" aria-hidden="true" />
          </button>
        </div>

        <div className="overflow-y-auto py-3 pr-1 pl-2 space-y-3 text-sm leading-relaxed">
          <p className="m-0 text-xs sm:text-sm opacity-85">
            مرحباً بك في منصة <b>«شُبَّاكِي»</b> لحساب قياسات قص الشبابيك والألمنيوم. إن تسجيلك في المنصة
            أو استخدامك لها يعني موافقتك الكاملة على البنود التالية:
          </p>

          <div className="rounded-xl p-3 border border-amber-500/40 bg-amber-500/10">
            <div className="flex items-center gap-1.5 font-bold text-amber-400 mb-1">
              <AlertTriangle className="ico-sm shrink-0" aria-hidden="true" />
              <span>1. إخلاء المسؤولية الفنية والمالية (بند جوهري)</span>
            </div>
            <ul className="m-0 pr-4 space-y-1 text-xs sm:text-sm list-disc">
              <li>
                منصة «شُبَّاكِي» هي أداة برمجية مساعدة لتسهيل وتسريع حسابات قص الألمنيوم والزجاج والمناخل
                والحصيرة بناءً على المعادلات القياسية أو المعادلات المخصصة التي يدخلها المستخدم.
              </li>
              <li>
                نظراً لاختلاف قوالب وسماكات قطاعات الألمنيوم من مصنع لآخر، واختلاف خلوصات التركيب من ورشة
                لأخرى، فإن{" "}
                <b>
                  المسؤولية النهائية عن مراجعة وتدقيق المقاسات قبل القص الفعلي للألمنيوم أو طلب الزجاج تقع
                  بالكامل على عاتق الفني أو صاحب الورشة
                </b>
                .
              </li>
              <li>
                لا تتحمل إدارة «شُبَّاكِي» أي مسؤولية مالية أو قانونية عن أي هدر في المواد، أو أخطاء قص، أو
                خسائر ناتجة عن إدخال قياسات غير صحيحة أو تعديل المستخدم لمعادلات الأنواع المخصصة.
              </li>
            </ul>
          </div>

          <div className="rounded-xl p-3 border border-white/10 bg-white/5">
            <h3 className="m-0 mb-1 text-sm font-bold">2. التجربة المجانية (7 أيام)</h3>
            <ul className="m-0 pr-4 space-y-1 text-xs sm:text-sm list-disc opacity-90">
              <li>
                تمنح المنصة كل ورشة جديدة تجربة مجانية لمدة (7 أيام) لمرة واحدة بعد تأكيد البريد الإلكتروني.
              </li>
              <li>
                الهدف من التجربة المجانية هو إتاحة الفرصة الكاملة للورشة لاختبار دقة المعادلات ومطابقتها
                لطريقة عملها قبل دفع أي اشتراك.
              </li>
              <li>
                يحق لإدارة المنصة إيقاف أي حسابات وهمية أو متكررة تهدف للتحايل على فترة التجربة المجانية.
              </li>
            </ul>
          </div>

          <div className="rounded-xl p-3 border border-white/10 bg-white/5">
            <h3 className="m-0 mb-1 text-sm font-bold">3. الاشتراكات والدفع عبر كليك (CliQ)</h3>
            <ul className="m-0 pr-4 space-y-1 text-xs sm:text-sm list-disc opacity-90">
              <li>
                يتم تفعيل الاشتراكات المدفوعة أو حزم الأنواع الإضافية بعد تحويل قيمة الباقة عبر نظام كليك
                (CliQ) إلى الحساب المعتمد في المنصة:
                <div className="mt-1 mb-1 p-2 rounded-lg bg-black/20 border border-white/10 text-xs space-y-0.5">
                  <div>
                    • الاسم المستعار (Alias): <b dir="ltr">{cliqAlias}</b>
                  </div>
                  <div>
                    • البنك: <b>{cliqBank}</b>
                  </div>
                  <div>
                    • المستفيد: <b>{cliqHolder}</b>
                  </div>
                </div>
                وإرسال إشعار التحويل عبر واتساب الدعم الفني لتأكيد التفعيل.
              </li>
              <li>
                نظراً لوجود فترة تجربة مجانية كافية قبل الاشتراك، فإن رسوم الاشتراك المفعّل غير قابلة
                للاسترداد بعد تفعيل الباقة على الحساب.
              </li>
              <li>
                عند انتهاء مدة الاشتراك، لا يتم حذف مشاريع الورشة المحفوظة، ولكن يتوقف الحساب مؤقتاً عن
                إجراء حسابات جديدة أو تصدير الملفات حتى يتم التجديد.
              </li>
            </ul>
          </div>

          <div className="rounded-xl p-3 border border-white/10 bg-white/5">
            <h3 className="m-0 mb-1 text-sm font-bold">4. ملكية الحساب وعدم مشاركته</h3>
            <ul className="m-0 pr-4 space-y-1 text-xs sm:text-sm list-disc opacity-90">
              <li>
                الاشتراك مخصص لاستخدام <b>ورشة ألمنيوم واحدة فقط</b>.
              </li>
              <li>
                يُمنع مشاركة بيانات الدخول (البريد الإلكتروني وكلمة المرور) مع ورش أخرى، وفي حال ثبوت مشاركة
                الحساب بين أكثر من ورشة، يحق للإدارة تعليق الحساب دون تعويض.
              </li>
            </ul>
          </div>

          <div className="rounded-xl p-3 border border-white/10 bg-white/5">
            <h3 className="m-0 mb-1 text-sm font-bold">5. خصوصية البيانات وسرية معادلات الورشة</h3>
            <ul className="m-0 pr-4 space-y-1 text-xs sm:text-sm list-disc opacity-90">
              <li>
                تلتزم منصة «شُبَّاكِي» بعزل بيانات كل ورشة بشكل كامل؛ جميع المشاريع المحفوظة، وأسماء العملاء،
                والأنواع والمعادلات الخاصة التي تضيفها الورشة هي بيانات سرية خاصة بالورشة ولا يمكن لأي ورشة
                أخرى الاطلاع عليها.
              </li>
              <li>
                يُنصح دائماً بالاحتفاظ بنسخة مصدرة (PDF أو Excel) من مشاريعك المهمة كمرجع إضافي لدى الورشة.
              </li>
            </ul>
          </div>

          <div className="rounded-xl p-3 border border-white/10 bg-white/5">
            <h3 className="m-0 mb-1 text-sm font-bold">6. الأخطاء والمشاكل التقنية وتوفر الخدمة</h3>
            <ul className="m-0 pr-4 space-y-1 text-xs sm:text-sm list-disc opacity-90">
              <li>
                تُقدَّم خدمات المنصة «كما هي» وفق أفضل المعايير التقنية المتاحة، ومع ذلك لا تضمن الإدارة خلو
                البرمجيات أو الخوادم السحابية من الأخطاء التقنية الطارئة أو الانقطاعات المؤقتة الناتجة عن
                أعمال الصيانة أو مزودي خدمات الإنترنت والاستضافة السحابية.
              </li>
              <li>
                في حال ملاحظة المستخدم لأي خلل تقني أو نتيجة حسابية غير معتادة، يلتزم بالتوقف عن اعتماد تلك
                النتيجة في القص وإبلاغ الدعم الفني فوراً عبر واتساب لمعالجة الخلل.
              </li>
              <li>
                لا تتحمل إدارة المنصة أي مسؤولية عن أي أضرار غير مباشرة، أو تعطل في سير العمل، أو فوات أرباح
                ناتج عن توقف تقني مؤقت أو خطأ برمجي غير مقصود.
              </li>
              <li>
                في حال حدوث عطل تقني عام في المنصة يؤدي إلى توقف الخدمة لأكثر من (24) ساعة متواصلة، يقتصر
                التزام الإدارة على{" "}
                <b>تعويض الورشة المشتركة بتمديد فترة اشتراكها بعدد أيام التوقف الفعلي</b>، ويكون الحد الأقصى
                لأي مسؤولية في جميع الأحوال مساوياً لقيمة آخر اشتراك شهري دفعه المستخدم.
              </li>
            </ul>
          </div>

          <div className="rounded-xl p-3 border border-white/10 bg-white/5">
            <h3 className="m-0 mb-1 text-sm font-bold">7. التعديلات والدعم الفني</h3>
            <ul className="m-0 pr-4 space-y-1 text-xs sm:text-sm list-disc opacity-90">
              <li>
                يحق لإدارة المنصة تحديث الأسعار أو ميزات الباقات أو شروط الاستخدام مستقبلاً، مع عدم تأثر
                الاشتراكات السارية حالياً حتى نهاية مدتها.
              </li>
            </ul>
          </div>
        </div>

        <div className="pt-3 border-t border-white/10 flex justify-end shrink-0">
          <button type="button" className="btn sm p w-full" onClick={onClose}>
            <ShieldCheck className="ico-xs" aria-hidden="true" />
            <span>قرأت وفهمت شروط الاستخدام وإخلاء المسؤولية</span>
          </button>
        </div>
      </div>
    </div>
  );
}
