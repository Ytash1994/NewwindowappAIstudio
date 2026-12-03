import React, { useState } from "react";
import { Download, Share, PlusSquare, X, WifiOff } from "lucide-react";
import { usePWAInstall, useOnlineStatus } from "../hooks/usePWAInstall";

interface PWAInstallButtonProps {
  variant?: "icon" | "full";
  className?: string;
}

export function PWAInstallButton({
  variant = "icon",
  className = "",
}: PWAInstallButtonProps) {
  const { isInstallable, isInstalled, isIOS, promptInstall } = usePWAInstall();
  const [showIOSModal, setShowIOSModal] = useState(false);

  if (isInstalled || (!isInstallable && !isIOS)) {
    return null;
  }

  const handleClick = async () => {
    if (isIOS) {
      setShowIOSModal(true);
    } else {
      await promptInstall();
    }
  };

  return (
    <>
      {variant === "full" ? (
        <button
          type="button"
          onClick={() => void handleClick()}
          className={`btn sm full ${className}`}
          style={{
            marginBottom: 12,
            borderColor: "var(--accent)",
            color: "var(--accent)",
          }}
        >
          <Download className="ico-sm" aria-hidden="true" />
          <span>تثبيت تطبيق شُبَّاكِي على جهازك (أيقونة مباشرة بدون متجر)</span>
        </button>
      ) : (
        <button
          type="button"
          className={`thm ${className}`}
          title="تثبيت شُبَّاكِي كتطبيق على الجهاز"
          aria-label="تثبيت تطبيق شُبَّاكِي"
          onClick={() => void handleClick()}
        >
          <Download className="ico" aria-hidden="true" />
        </button>
      )}

      {showIOSModal && (
        <div
          className="pop-modal"
          dir="rtl"
          role="dialog"
          aria-modal="true"
          aria-label="تثبيت تطبيق شُبَّاكِي على آيفون وآيباد"
          onClick={() => setShowIOSModal(false)}
        >
          <div className="wbox" onClick={(e) => e.stopPropagation()}>
            <div
              style={{
                display: "flex",
                justifyContent: "space-between",
                alignItems: "center",
                marginBottom: 10,
              }}
            >
              <h2 style={{ margin: 0 }}>تثبيت شُبَّاكِي على جهازك</h2>
              <button
                type="button"
                className="btn sm"
                style={{ width: "auto", margin: 0 }}
                aria-label="إغلاق"
                onClick={() => setShowIOSModal(false)}
              >
                <X className="ico-xs" aria-hidden="true" />
              </button>
            </div>
            <p className="wl">
              أضف <b>شُبَّاكِي</b> إلى الشاشة الرئيسية ليعمل كتطبيق مستقل بشاشة كاملة وسرعة أعلى:
            </p>
            <ol style={{ display: "grid", gap: 10, marginTop: 12, paddingInlineStart: 18 }}>
              <li>
                اضغط على زر <b>المشاركة</b>{" "}
                <Share
                  className="ico-xs"
                  style={{ display: "inline", verticalAlign: "middle" }}
                  aria-hidden="true"
                />{" "}
                في شريط متصفح Safari بالأسفل.
              </li>
              <li>
                مرّر للأسفل واختر <b>«إضافة إلى الشاشة الرئيسية»</b>{" "}
                <PlusSquare
                  className="ico-xs"
                  style={{ display: "inline", verticalAlign: "middle" }}
                  aria-hidden="true"
                />
                .
              </li>
              <li>
                اضغط <b>«إضافة»</b> في الأعلى ليظهر شُبَّاكِي كأيقونة مباشرة على جهازك.
              </li>
            </ol>
            <button
              type="button"
              className="btn p full"
              style={{ marginTop: 16 }}
              onClick={() => setShowIOSModal(false)}
            >
              فهمت ✓
            </button>
          </div>
        </div>
      )}
    </>
  );
}

export function OfflineIndicator() {
  const isOnline = useOnlineStatus();
  if (isOnline) return null;

  return (
    <div
      role="status"
      aria-live="polite"
      dir="rtl"
      style={{
        position: "fixed",
        bottom: 14,
        left: "50%",
        transform: "translateX(-50%)",
        zIndex: 9999,
        display: "inline-flex",
        alignItems: "center",
        gap: 8,
        padding: "8px 14px",
        borderRadius: 999,
        background: "#b45309",
        color: "#ffffff",
        fontSize: 13,
        fontWeight: 700,
        boxShadow: "0 8px 24px rgba(0,0,0,0.35)",
        maxWidth: "92vw",
        textAlign: "center",
      }}
    >
      <WifiOff className="ico-xs" aria-hidden="true" />
      <span>أنت تعمل بدون إنترنت — الحاسبة تعمل محلياً، ويتطلب حفظ المشاريع سحابياً وإرسال الطلبات اتصالاً بالإنترنت</span>
    </div>
  );
}
