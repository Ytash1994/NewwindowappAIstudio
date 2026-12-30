import React from "react";

export interface ShubbakiLogoProps {
  variant?: "full" | "mark";
  size?: "sm" | "md" | "lg";
  subtitle?: string;
  theme?: "dark" | "light";
  className?: string;
}

/**
 * الشعار الهندسي الرسمي لمنصة شُبّاكي:
 * إطار ألمنيوم بزوايا مقصوصة 45° + درفة داخلية بلون فولاذي + مقياس كهرماني ذهبي + اسم «شُبّاكي».
 */
export function ShubbakiLogo({
  variant = "full",
  size = "md",
  subtitle,
  theme = "dark",
  className = "",
}: ShubbakiLogoProps) {
  const iconPx = size === "lg" ? 56 : size === "sm" ? 32 : 42;
  const titleSize = size === "lg" ? 30 : size === "sm" ? 19 : 24;
  const subSize = size === "lg" ? 13 : 11;
  const textColor = theme === "light" ? "#0f1626" : "#f8fafc";
  const subColor = theme === "light" ? "#475569" : "#94a3b8";

  const mark = (
    <svg
      width={iconPx}
      height={iconPx}
      viewBox="0 0 64 64"
      fill="none"
      role="img"
      aria-label="شعار شُبّاكي"
      style={{ flexShrink: 0, display: "block" }}
    >
      <defs>
        <linearGradient id="sbkNavyBg" x1="0" y1="0" x2="64" y2="64" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#1e293b" />
          <stop offset="100%" stopColor="#0f1626" />
        </linearGradient>
        <linearGradient id="sbkAlu" x1="12" y1="10" x2="52" y2="54" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#f1f5f9" />
          <stop offset="50%" stopColor="#cbd5e1" />
          <stop offset="100%" stopColor="#64748b" />
        </linearGradient>
        <linearGradient id="sbkGlass" x1="16" y1="16" x2="48" y2="48" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#38bdf8" stopOpacity="0.48" />
          <stop offset="100%" stopColor="#1d4ed8" stopOpacity="0.22" />
        </linearGradient>
        <linearGradient id="sbkGold" x1="10" y1="54" x2="56" y2="54" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#fbbf24" />
          <stop offset="100%" stopColor="#d97706" />
        </linearGradient>
      </defs>

      <rect width="64" height="64" rx="15" fill="url(#sbkNavyBg)" />
      <rect x="1.5" y="1.5" width="61" height="61" rx="13.5" stroke="#f59e0b" strokeOpacity="0.35" strokeWidth="1.5" />

      {/* Outer mitered aluminum frame */}
      <rect x="11" y="10" width="42" height="38" rx="4" stroke="url(#sbkAlu)" strokeWidth="4.2" fill="url(#sbkGlass)" />
      {/* Miter corner ticks */}
      <path d="M11 10l5.5 5.5M53 10l-5.5 5.5M11 48l5.5-5.5M53 48l-5.5-5.5" stroke="#0f1626" strokeWidth="1.3" strokeOpacity="0.7" />
      {/* Center sliding mullion */}
      <rect x="30.2" y="13" width="3.6" height="32" rx="1" fill="url(#sbkAlu)" />
      {/* Glint on glass pane */}
      <path d="M17 20l6-6M17 28l11-11" stroke="#e0f2fe" strokeWidth="1.5" strokeLinecap="round" strokeOpacity="0.55" />
      {/* Sliding direction chevrons */}
      <path d="M22 29l-3 0m0 0l2-2m-2 2l2 2M42 29l3 0m0 0l-2-2m2 2l-2 2" stroke="#f59e0b" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
      {/* Golden precision caliper bar at bottom */}
      <rect x="11" y="53" width="42" height="4" rx="2" fill="url(#sbkGold)" />
      <path d="M11 51.5v7M53 51.5v7M32 52v5" stroke="#fbbf24" strokeWidth="1.8" strokeLinecap="round" />
    </svg>
  );

  if (variant === "mark") {
    return <span className={className} style={{ display: "inline-flex" }}>{mark}</span>;
  }

  return (
    <span
      className={`sbk-logo ${className}`.trim()}
      dir="rtl"
      style={{
        display: "inline-flex",
        alignItems: "center",
        gap: size === "lg" ? 13 : 9,
        lineHeight: 1.05,
        textDecoration: "none",
      }}
    >
      {mark}
      <span style={{ display: "flex", flexDirection: "column", alignItems: "flex-start" }}>
        <span
          style={{
            fontFamily: "'Cairo', 'Noto Sans Arabic', system-ui, sans-serif",
            fontWeight: 900,
            fontSize: titleSize,
            letterSpacing: "-0.02em",
            color: textColor,
            display: "inline-flex",
            alignItems: "baseline",
            gap: 2,
          }}
        >
          <span>شُبّاكي</span>
          <span
            aria-hidden="true"
            style={{
              width: size === "lg" ? 7 : 5,
              height: size === "lg" ? 7 : 5,
              borderRadius: "50%",
              background: "#f59e0b",
              display: "inline-block",
              marginRight: 2,
            }}
          />
        </span>
        {subtitle && (
          <span
            style={{
              fontFamily: "'Cairo', 'Noto Sans Arabic', system-ui, sans-serif",
              fontWeight: 600,
              fontSize: subSize,
              color: subColor,
              marginTop: 2,
              lineHeight: 1.25,
            }}
          >
            {subtitle}
          </span>
        )}
      </span>
    </span>
  );
}
