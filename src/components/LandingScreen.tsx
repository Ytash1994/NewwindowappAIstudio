import React, { useState } from "react";
import { Check, LogIn, MessageCircle, PlayCircle, Sparkles, Calculator } from "lucide-react";
import { PWAInstallButton } from "./PWAInstallButton";
import { ShubbakiLogo } from "./ShubbakiLogo";
import { WorkflowDiagram } from "./WorkflowDiagram";
import { TermsModal } from "./TermsModal";
import { DEFAULT_PLANS, DEFAULT_WHATSAPP_PHONE, normalizeJordanWhatsApp } from "../saas/types";
import type { PlatformConfig, SubscriptionPlan } from "../saas/types";

interface LandingScreenProps {
  onEnterBlank: () => void;
  onEnterDemo: () => void;
  onOpenAuth: () => void;
  plans: SubscriptionPlan[];
  config: PlatformConfig;
  canCloseOverlay?: boolean;
  onCloseOverlay?: () => void;
}

const FEATURES = [
  {
    title: "حساب قص دقيق بدون أخطاء",
    desc: "يدخل طول وعرض الفتحة فقط ويعطيك الحلق، الزرفيل، السكين، الدرفة، المنخل، والزجاج بدقة 0.01 سم مع دعم المتر/سم/مم.",
  },
  {
    title: "حاسبة القضبان (6م) وتقليل الهدر",
    desc: "توزيع ذكي لجميع قطع المقاطع على قضبان 6 متر (أو أي طول تختاره) لحساب أقل عدد قضبان ونسبة الهدر الفعلية.",
  },
  {
    title: "حاسبة الإكسسوارات واللوازم",
    desc: "حساب فوري لعدد العجلات، الأقفال، زوايا التجميع، ربر الزجاج، فرشاة العزل، والبراغي مع قابلية تعديل المعادلة.",
  },
  {
    title: "وضع التقطيع والتشطيب في الورشة",
    desc: "قائمة مجمّعة حسب المقاس مع علامة إنجاز ✓ وإبقاء شاشة الموبايل مضاءة أثناء العمل على المنشار.",
  },
  {
    title: "عرض سعر مستقل للزبون (PDF)",
    desc: "ملف مالي احترافي باسم ورشتك وتفصيل الشبابيك والزجاج والتركيب والخصم دون كشف معادلات القص الداخلية.",
  },
  {
    title: "ملصقات الشبابيك ومعادلات مخصصة",
    desc: "طباعة 8 بطاقات تعريف جاهزة للقص واللصق في صفحة A4، وإمكانية إضافة أنظمة ومعادلات ورشتك الخاصة.",
  },
];

export function LandingScreen({
  onEnterBlank,
  onEnterDemo,
  onOpenAuth,
  plans,
  config,
  canCloseOverlay = false,
  onCloseOverlay,
}: LandingScreenProps) {
  const [ratio, setRatio] = useState<"16x9" | "9x16">(() =>
    typeof window !== "undefined" && window.innerWidth < 768 ? "9x16" : "16x9"
  );
  const [termsOpen, setTermsOpen] = useState(false);

  const visiblePlans = (plans.length ? plans : DEFAULT_PLANS).filter((p) => p.active);
  const waNum = normalizeJordanWhatsApp(config.whatsappPhone || DEFAULT_WHATSAPP_PHONE);
  const videoSrc =
    ratio === "9x16" ? "/assets/shubbaki-tour-9x16.mp4" : "/assets/shubbaki-tour-16x9.mp4";

  return (
    <div className="sbk-landing" dir="rtl">
      <div className="sbk-l-wrap">
        <header className="sbk-l-nav">
          <ShubbakiLogo variant="full" size="md" subtitle="أدوات وحسابات ورش الألمنيوم" />
          <div className="sbk-l-nav-acts">
            <PWAInstallButton variant="icon" />
            {canCloseOverlay && onCloseOverlay ? (
              <button type="button" className="btn sm sbk-btn-ghost" onClick={onCloseOverlay}>
                العودة للحاسبة
              </button>
            ) : (
              <>
                <button type="button" className="btn sm sbk-btn-ghost" onClick={onOpenAuth}>
                  <LogIn className="ico-xs" aria-hidden="true" />
                  <span>تسجيل الدخول</span>
                </button>
                <button type="button" className="btn sm sbk-btn-gold" onClick={onEnterBlank}>
                  <Calculator className="ico-xs" aria-hidden="true" />
                  <span>دخول الحاسبة</span>
                </button>
              </>
            )}
          </div>
        </header>

        <section className="sbk-l-hero">
          <span className="sbk-l-badge">
            <Sparkles className="ico-xs" aria-hidden="true" />
            <span>تجربة فورية بدون تسجيل · أو 7 أيام مجانية + 3 ملفات PDF</span>
          </span>
          <h1>من قياس الفتحة إلى خطة القص وعرض سعر الزبون في أقل من دقيقة</h1>
          <p>
            نظام عملي مخصص لورش ومصانع الألمنيوم والشبابيك في الأردن والمنطقة: حسابات قص دقيقة، توزيع
            قضبان 6 متر لتقليل الهدر، حصر إكسسوارات، ملصقات جاهزة للطباعة، وتصدير PDF وExcel باسم
            ورشتك.
          </p>
          <div className="sbk-l-ctas">
            <button type="button" className="btn sbk-btn-gold" onClick={onEnterBlank}>
              <Calculator className="ico-sm" aria-hidden="true" />
              <span>دخول الحاسبة فوراً — بدون تسجيل</span>
            </button>
            <button type="button" className="btn sbk-btn-emerald" onClick={onEnterDemo}>
              <PlayCircle className="ico-sm" aria-hidden="true" />
              <span>جرّب مثال شقة جاهز بضغطة واحدة</span>
            </button>
            <button type="button" className="btn sbk-btn-ghost" onClick={onOpenAuth}>
              <span>تسجيل عبر Google (7 أيام + 3 PDF)</span>
            </button>
          </div>
        </section>

        <section className="sbk-l-sec">
          <WorkflowDiagram />
        </section>

        <section className="sbk-l-sec">
          <div className="sbk-l-sec-head">
            <h2>شاهد الشرح الكامل على مشروع واقعي (5 شبابيك · 12.54 م²)</h2>
            <p>
              تسجيل حيّ من التطبيق الفعلي يعرض إدخال القياسات، جدول القص، التبويب الرابع، وتصدير
              كشف القص وعرض السعر والملصقات.
            </p>
          </div>
          <div className="sbk-l-video-box">
            <div className="sbk-ratio-tabs" role="tablist" aria-label="قياس الفيديو">
              <button
                type="button"
                role="tab"
                aria-selected={ratio === "16x9"}
                className={ratio === "16x9" ? "on" : ""}
                onClick={() => setRatio("16x9")}
              >
                عرض أفقي (كمبيوتر 16:9)
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={ratio === "9x16"}
                className={ratio === "9x16" ? "on" : ""}
                onClick={() => setRatio("9x16")}
              >
                عرض عمودي (موبايل / Reels 9:16)
              </button>
            </div>
            <video
              key={videoSrc}
              src={videoSrc}
              controls
              playsInline
              preload="metadata"
              poster="/og-shubbaki.jpg"
              className={`sbk-l-video ${ratio === "9x16" ? "is-vertical" : "is-horizontal"}`}
            >
              متصفحك لا يدعم تشغيل الفيديو.
            </video>
          </div>
        </section>

        <section className="sbk-l-sec">
          <div className="sbk-l-sec-head">
            <h2>كل أدوات الورشة في مكان واحد</h2>
            <p>مصممة لتعمل بسلاسة من الموبايل أثناء المعاينة أو من شاشة الكمبيوتر داخل المشغل.</p>
          </div>
          <div className="sbk-l-feat-grid">
            {FEATURES.map((f) => (
              <article key={f.title} className="sbk-l-feat">
                <b>{f.title}</b>
                <small>{f.desc}</small>
              </article>
            ))}
          </div>
        </section>

        <section className="sbk-l-sec">
          <div className="sbk-l-sec-head">
            <h2>الباقات الشهرية والتفعيل عبر كليك (CliQ)</h2>
            <p>تبدأ التجربة المجانية لمدة {config.trialDaysDefault || 7} أيام مع 3 ملفات PDF مجانية بدون بطاقة ائتمانية.</p>
          </div>
          <div className="sbk-l-plans">
            {visiblePlans.map((pl) => (
              <article key={pl.id} className={`sbk-l-plan${pl.id === "pro" ? " is-pro" : ""}`}>
                <div className="sbk-l-plan-top">
                  <h3>{pl.name}</h3>
                  <span className="sbk-l-price">{pl.priceLabel}</span>
                </div>
                <ul>
                  {(pl.features || []).map((feat, idx) => (
                    <li key={idx}>
                      <Check className="ico-xs" style={{ color: "#10b981", flexShrink: 0, marginTop: 3 }} aria-hidden="true" />
                      <span>{feat}</span>
                    </li>
                  ))}
                </ul>
                <button
                  type="button"
                  className={pl.id === "pro" ? "btn sm sbk-btn-gold" : "btn sm sbk-btn-ghost"}
                  onClick={onOpenAuth}
                >
                  ابدأ التجربة المجانية
                </button>
              </article>
            ))}
          </div>
        </section>

        <footer className="sbk-l-footer">
          <div>
            <strong>شُبّاكي</strong> — حاسبة قياسات الشبابيك وأدوات ورش الألمنيوم
          </div>
          <div style={{ display: "flex", gap: 10, flexWrap: "wrap", alignItems: "center" }}>
            <button type="button" className="btn sm sbk-btn-ghost" onClick={() => setTermsOpen(true)}>
              الشروط وإخلاء المسؤولية
            </button>
            <a
              href={`https://wa.me/${waNum}`}
              target="_blank"
              rel="noopener noreferrer"
              className="btn sm sbk-btn-emerald"
            >
              <MessageCircle className="ico-xs" aria-hidden="true" />
              <span>واتساب ({config.whatsappPhone || DEFAULT_WHATSAPP_PHONE})</span>
            </a>
          </div>
        </footer>
      </div>

      <TermsModal open={termsOpen} onClose={() => setTermsOpen(false)} config={config} />
    </div>
  );
}
