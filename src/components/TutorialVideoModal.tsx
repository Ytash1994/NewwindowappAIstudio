import React, { useEffect } from "react";
import { PlayCircle, X } from "lucide-react";

export const TUTORIAL_VIDEO_URL = "/assets/aistudio/window-calc-tour-with-calm-music_899b70dd.mp4";

interface TutorialVideoModalProps {
  open: boolean;
  onClose: () => void;
}

export function TutorialVideoModal({ open, onClose }: TutorialVideoModalProps) {
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, onClose]);

  if (!open) return null;

  return (
    <div
      className="pop-modal"
      dir="rtl"
      onClick={onClose}
      role="presentation"
    >
      <div
        className="wbox max-w-[440px] w-[94vw] p-4 sm:p-5"
        role="dialog"
        aria-modal="true"
        aria-label="فيديو شرح التطبيق"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between gap-2 mb-3">
          <div className="flex items-center gap-2 min-w-0">
            <PlayCircle className="ico text-[var(--pri)] shrink-0" aria-hidden="true" />
            <div className="min-w-0">
              <h2 className="m-0 text-base font-bold leading-tight">فيديو الشرح السريع</h2>
              <p className="m-0 text-xs opacity-75">جولة كاملة في التطبيق (دقيقة واحدة)</p>
            </div>
          </div>
          <button
            type="button"
            className="thm shrink-0"
            onClick={onClose}
            aria-label="إغلاق فيديو الشرح"
            title="إغلاق"
          >
            <X className="ico-sm" aria-hidden="true" />
          </button>
        </div>

        <div className="w-full flex justify-center rounded-xl overflow-hidden bg-black/90 border border-white/10">
          <video
            src={TUTORIAL_VIDEO_URL}
            controls
            playsInline
            preload="metadata"
            className="w-full max-h-[68vh] object-contain"
          >
            متصفحك لا يدعم تشغيل الفيديو.
          </video>
        </div>

        <div className="mt-3 flex justify-end">
          <button type="button" className="btn sm p w-full" onClick={onClose}>
            إغلاق
          </button>
        </div>
      </div>
    </div>
  );
}
