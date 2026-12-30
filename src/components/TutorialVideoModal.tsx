import React, { useEffect, useRef, useState } from "react";
import { PlayCircle, X } from "lucide-react";

interface TutorialVideoModalProps {
  open: boolean;
  onClose: () => void;
}

export function TutorialVideoModal({ open, onClose }: TutorialVideoModalProps) {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const [ratio, setRatio] = useState<"16x9" | "9x16">(() =>
    typeof window !== "undefined" && window.innerWidth < 768 ? "9x16" : "16x9"
  );

  useEffect(() => {
    if (!open && videoRef.current) {
      videoRef.current.pause();
    }
  }, [open]);

  if (!open) return null;

  const videoSrc =
    ratio === "9x16" ? "/assets/shubbaki-tour-9x16.mp4" : "/assets/shubbaki-tour-16x9.mp4";

  return (
    <div
      className="fixed inset-0 z-[1000] flex items-center justify-center bg-black/80 p-3 backdrop-blur-sm"
      role="dialog"
      aria-modal="true"
      aria-label="فيديو شرح تطبيق شُبّاكي"
      dir="rtl"
      onClick={onClose}
    >
      <div
        className={`relative w-full overflow-hidden rounded-2xl border border-slate-700 bg-[#0f1626] p-4 shadow-2xl ${
          ratio === "16x9" ? "max-w-3xl" : "max-w-sm"
        }`}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <h3 className="m-0 flex items-center gap-2 text-base font-bold text-white">
            <PlayCircle className="h-5 w-5 text-amber-400" aria-hidden="true" />
            <span>جولة سريعة في تطبيق شُبّاكي</span>
          </h3>
          <button
            type="button"
            onClick={onClose}
            aria-label="إغلاق الفيديو"
            className="flex h-9 w-9 cursor-pointer items-center justify-center rounded-xl border border-slate-700 bg-slate-800 text-slate-200 transition hover:bg-slate-700"
          >
            <X className="h-5 w-5" aria-hidden="true" />
          </button>
        </div>

        <div className="mb-3 flex justify-center">
          <div className="sbk-ratio-tabs" role="tablist" aria-label="قياس الفيديو">
            <button
              type="button"
              role="tab"
              aria-selected={ratio === "16x9"}
              className={ratio === "16x9" ? "on" : ""}
              onClick={() => setRatio("16x9")}
            >
              أفقي 16:9
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={ratio === "9x16"}
              className={ratio === "9x16" ? "on" : ""}
              onClick={() => setRatio("9x16")}
            >
              عمودي 9:16
            </button>
          </div>
        </div>

        <div className="overflow-hidden rounded-xl border border-slate-700/80 bg-black">
          <video
            key={videoSrc}
            ref={videoRef}
            src={videoSrc}
            controls
            autoPlay
            playsInline
            preload="metadata"
            poster="/og-shubbaki.jpg"
            className={`mx-auto w-full bg-black object-contain ${
              ratio === "9x16" ? "max-h-[70vh] aspect-[9/16]" : "max-h-[70vh] aspect-video"
            }`}
          >
            متصفحك لا يدعم تشغيل الفيديو.
          </video>
        </div>

        <p className="mt-2.5 mb-0 text-center text-xs text-slate-400">
          شرح حيّ بمثال واقعي (شقة دابوق — 5 شبابيك) يوضح جدول القص والتبويب الرابع وتصدير PDF
        </p>
      </div>
    </div>
  );
}
