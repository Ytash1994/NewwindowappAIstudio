import React from "react";

interface WorkflowDiagramProps {
  compact?: boolean;
  className?: string;
}

/**
 * مخطط الشرح الملون السريع (4 محطات) باستخدام أرقام حقيقية مطابقة لمحرك calc.ts:
 * مثال: شباك 3 مجاري نظامي — الطول 200 سم × العرض 140 سم (عدد 2).
 */
export function WorkflowDiagram({ compact = false, className = "" }: WorkflowDiagramProps) {
  const stations = [
    {
      num: "01",
      title: "إدخال قياس الفتحة",
      subtitle: "ثوانٍ من الموبايل",
      accent: "#f59e0b",
      bg: "rgba(245, 158, 11, 0.11)",
      border: "rgba(245, 158, 11, 0.48)",
      badgeBg: "#f59e0b",
      badgeText: "#0f1626",
      rows: [
        { k: "النظام", v: "3 مجاري نظامي" },
        { k: "المقاس", v: "200 × 140 سم" },
        { k: "العدد", v: "2 شباك (صالة)" },
        { k: "المواصفات", v: "أسود مطفي · دبل عاكس" },
      ],
      foot: "يعمل فوراً بدون تسجيل (شباكان)",
    },
    {
      num: "02",
      title: "حساب القص التلقائي",
      subtitle: "دقة 0.01 سم مطابقة للمحرك",
      accent: "#3b82f6",
      bg: "rgba(59, 130, 246, 0.11)",
      border: "rgba(59, 130, 246, 0.48)",
      badgeBg: "#3b82f6",
      badgeText: "#f8fafc",
      rows: [
        { k: "جنب / أرضية الحلق", v: "170.5 / 137.4 سم" },
        { k: "زرفيل سكين / درفة", v: "162.7 / 86.25 سم" },
        { k: "منخل (طول × عرض)", v: "162.7 × 86.25 سم" },
        { k: "زجاج (طول × عرض)", v: "153.4 × 78.45 سم" },
      ],
      foot: "المساحة: 3.15 م² / شباك · 1.20 م² زجاج",
    },
    {
      num: "03",
      title: "التبويب 4: أدوات المشغل",
      subtitle: "من الحسبة إلى أرض الورشة",
      accent: "#8b5cf6",
      bg: "rgba(139, 92, 246, 0.11)",
      border: "rgba(139, 92, 246, 0.48)",
      badgeBg: "#8b5cf6",
      badgeText: "#f8fafc",
      rows: [
        { k: "حاسبة القضبان (6م)", v: "توزيع ذكي بأقل هدر" },
        { k: "حاسبة الإكسسوارات", v: "عجلات · أقفال · ربر" },
        { k: "وضع التقطيع", v: "تشطيب ✓ + شاشة مضاءة" },
        { k: "بطاقات التعريف", v: "ملصق جاهز لكل شباك" },
      ],
      foot: "تسعير مفصّل: شبابيك + زجاج + تركيب",
    },
    {
      num: "04",
      title: "مخرجات جاهزة بضغطة",
      subtitle: "إرسال مباشر عبر واتساب",
      accent: "#10b981",
      bg: "rgba(16, 185, 129, 0.11)",
      border: "rgba(16, 185, 129, 0.48)",
      badgeBg: "#10b981",
      badgeText: "#052e16",
      rows: [
        { k: "كشف قص المشغل", v: "PDF كامل المعادلات" },
        { k: "عرض سعر الزبون", v: "PDF نظيف بدون أسرار" },
        { k: "ملصقات الشبابيك", v: "PDF للطباعة واللصق" },
        { k: "ملف Excel كامل", v: "شامل الإعدادات والجداول" },
      ],
      foot: "مع اسم ورقم ورشتك في التذييل",
    },
  ];

  return (
    <section
      className={`sbk-diagram ${compact ? "is-compact" : ""} ${className}`.trim()}
      dir="rtl"
      aria-label="المخطط الملون السريع لآلية عمل شُبّاكي"
    >
      <div className="sbk-diagram-head">
        <span className="sbk-diagram-pill">مخطط عملي بمثال حقيقي · شباك 3 مجاري (200 × 140 سم)</span>
        <h3>كيف يختصر «شُبّاكي» ساعة عمل في 4 محطات واضحة</h3>
      </div>

      <div className="sbk-diagram-grid">
        {stations.map((st, idx) => (
          <div className="sbk-diagram-step" key={st.num}>
            <article
              className="sbk-dcard"
              style={{
                background: st.bg,
                borderColor: st.border,
              }}
            >
              <div className="sbk-dcard-top">
                <span
                  className="sbk-dcard-num"
                  style={{ background: st.badgeBg, color: st.badgeText }}
                >
                  {st.num}
                </span>
                <div>
                  <h4 style={{ color: st.accent }}>{st.title}</h4>
                  <small>{st.subtitle}</small>
                </div>
              </div>

              <ul className="sbk-dcard-list">
                {st.rows.map((row) => (
                  <li key={row.k}>
                    <span className="sbk-dcard-k">{row.k}</span>
                    <b dir="auto">{row.v}</b>
                  </li>
                ))}
              </ul>

              <div className="sbk-dcard-foot" style={{ borderColor: st.border, color: st.accent }}>
                {st.foot}
              </div>
            </article>

            {idx < stations.length - 1 && (
              <div className="sbk-darrow" aria-hidden="true">
                <svg width="24" height="24" viewBox="0 0 24 24" fill="none">
                  <path
                    d="M15 6l-6 6 6 6"
                    stroke={stations[idx + 1].accent}
                    strokeWidth="2.8"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  />
                </svg>
              </div>
            )}
          </div>
        ))}
      </div>
    </section>
  );
}
