import { PDFDocument, PDFPage, PDFFont, rgb, RGB } from "pdf-lib";
import fontkit from "@pdf-lib/fontkit";
import arRegSrc from "../assets/fonts/NotoSansArabic-Regular.ttf?inline";
import arBoldSrc from "../assets/fonts/NotoSansArabic-Bold.ttf?inline";
import symRegSrc from "../assets/fonts/DejaVuSans.ttf?inline";
import symBoldSrc from "../assets/fonts/DejaVuSans-Bold.ttf?inline";
import type { AreaTotalItem, ExportStructUnit } from "../types";

export interface PdfExportInfo {
  project: string;
  type: string;
  unit: string;
  area: string;
  areaUnitLabel?: string;
  date: string;
  count: string;
  notes: string[];
  struct: ExportStructUnit[];
  table: string[][];
  dup?: [string, string, string, string][];
  dupOther?: number;
  areaTotals?: AreaTotalItem[];
  ownerName?: string;
  ownerPhone?: string;
  hidePlatformBranding?: boolean;
}

export interface CustomerQuoteRow {
  num: string;
  label: string;
  lengthVal: string;
  widthVal: string;
  qty: number;
  areaSqM: number;
  lineTotalJod: number | null;
}

export interface CustomerQuotePdfInfo {
  project: string;
  type: string;
  unit: string;
  date: string;
  color?: string;
  glass?: string;
  notes?: string;
  pricePerSqm: number | null;
  totalAreaSqM: number;
  totalWindowsCount: number;
  totalPiecesCount: number;
  totalJod: number | null;
  currency?: string;
  windowSubtotalJod?: number;
  glassAreaSqM?: number;
  glassRate?: number;
  glassSubtotalJod?: number;
  installCostJod?: number;
  discountPct?: number;
  discountAmtJod?: number;
  rows: CustomerQuoteRow[];
  ownerName?: string;
  ownerPhone?: string;
  hidePlatformBranding?: boolean;
}

interface FontBundle {
  arReg: Uint8Array;
  arBold: Uint8Array;
  symReg: Uint8Array;
  symBold: Uint8Array;
}

let cachedFontBytes: FontBundle | null = null;

function decodeBase64Font(dataUri: string): Uint8Array {
  const b64 = dataUri.includes(",") ? dataUri.split(",")[1] : dataUri;
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    bytes[i] = bin.charCodeAt(i);
  }
  return bytes;
}

async function resolveFontBytes(src: string): Promise<Uint8Array> {
  if (src.startsWith("data:")) {
    return decodeBase64Font(src);
  }
  const res = await fetch(src);
  if (!res.ok) throw new Error(`Failed to fetch font: ${src}`);
  return new Uint8Array(await res.arrayBuffer());
}

async function getFontBundle(customLoader?: (name: string) => Promise<Uint8Array>): Promise<FontBundle> {
  if (cachedFontBytes) return cachedFontBytes;
  if (customLoader) {
    const [arReg, arBold, symReg, symBold] = await Promise.all([
      customLoader("NotoSansArabic-Regular.ttf"),
      customLoader("NotoSansArabic-Bold.ttf"),
      customLoader("DejaVuSans.ttf"),
      customLoader("DejaVuSans-Bold.ttf"),
    ]);
    cachedFontBytes = { arReg, arBold, symReg, symBold };
    return cachedFontBytes;
  }
  const [arReg, arBold, symReg, symBold] = await Promise.all([
    resolveFontBytes(arRegSrc),
    resolveFontBytes(arBoldSrc),
    resolveFontBytes(symRegSrc),
    resolveFontBytes(symBoldSrc),
  ]);
  cachedFontBytes = { arReg, arBold, symReg, symBold };
  return cachedFontBytes;
}

function hexToRgb(hex: string): RGB {
  const clean = hex.replace("#", "");
  const r = parseInt(clean.slice(0, 2), 16) / 255;
  const g = parseInt(clean.slice(2, 4), 16) / 255;
  const b = parseInt(clean.slice(4, 6), 16) / 255;
  return rgb(r, g, b);
}

function hslToRgb(h: number, s: number, l: number): RGB {
  s /= 100;
  l /= 100;
  const a = s * Math.min(l, 1 - l);
  const f = (n: number) => {
    const k = (n + h / 30) % 12;
    return l - a * Math.max(-1, Math.min(k - 3, 9 - k, 1));
  };
  return rgb(f(0), f(8), f(4));
}

// Sanitize symbols outside DejaVu/NotoArabic (e.g., hourglass/emojis) so subsetting never crashes
function sanitizeForPdf(input: string): string {
  return String(input == null ? "" : input)
    .replace(/[\u2066\u2067\u2068\u2069\u200E\u200F]/g, "")
    .replace(/⏳/g, "")
    .replace(/[^\u0020-\u007E\u00A0-\u00FF\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF\uFB50-\uFDFF\uFE70-\uFEFF\u2013\u2014\u2026\u2212\u00D7\u00F7\u00B2\u2248✓✕]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

const AR_LETTER_RE = /[\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF\uFB50-\uFDFF\uFE70-\uFEFF]/;
const LTR_CORE_RE = /[A-Za-z0-9٠-٩]/;

function swapMirror(ch: string): string {
  if (ch === "(") return ")";
  if (ch === ")") return "(";
  if (ch === "[") return "]";
  if (ch === "]") return "[";
  return ch;
}

interface VisualToken {
  text: string;
  useArabicFont: boolean;
}

interface BidiSegment {
  dir: "rtl" | "ltr" | "neutral";
  raw: string;
}

/**
 * Converts logical RTL-first Arabic + embedded LTR numbers/symbols into exact
 * left-to-right visual drawing chunks, keeping Arabic shaping intact in NotoSansArabic
 * while routing digits and punctuation (+, ×, |, ², (), —, −, /, …) to DejaVuSans.
 */
function toVisualTokens(rawInput: string, baseRtl = true): VisualToken[] {
  const s = sanitizeForPdf(rawInput);
  if (!s) return [];

  // Fast check: pure LTR (numbers, dates, phone numbers)
  if (!AR_LETTER_RE.test(s)) {
    return [{ text: s, useArabicFont: false }];
  }

  // Segment into RTL (Arabic letters + spaces/،/؟ between Arabic), LTR (+,-,digits,Latin,decimals), and Neutral
  const segs: BidiSegment[] = [];
  let i = 0;
  while (i < s.length) {
    const ch = s[i];
    if (AR_LETTER_RE.test(ch)) {
      let j = i + 1;
      while (j < s.length) {
        const c = s[j];
        if (AR_LETTER_RE.test(c) || c === "ـ" || c === "،" || c === "؟") {
          j++;
        } else if (c === " ") {
          // Include space inside Arabic segment if followed by Arabic letter
          let k = j + 1;
          while (k < s.length && s[k] === " ") k++;
          if (k < s.length && AR_LETTER_RE.test(s[k])) {
            j = k;
          } else {
            break;
          }
        } else {
          break;
        }
      }
      segs.push({ dir: "rtl", raw: s.slice(i, j) });
      i = j;
    } else if (LTR_CORE_RE.test(ch) || ((ch === "+" || ch === "-") && i + 1 < s.length && LTR_CORE_RE.test(s[i + 1]))) {
      let j = i + 1;
      while (j < s.length) {
        const c = s[j];
        if (LTR_CORE_RE.test(c) || c === "." || c === "%" || c === "²") {
          j++;
        } else if ((c === "-" || c === "/" || c === ":" || c === ",") && j + 1 < s.length && LTR_CORE_RE.test(s[j + 1])) {
          j++;
        } else {
          break;
        }
      }
      segs.push({ dir: "ltr", raw: s.slice(i, j) });
      i = j;
    } else {
      let j = i + 1;
      while (j < s.length && !AR_LETTER_RE.test(s[j]) && !LTR_CORE_RE.test(s[j])) {
        if ((s[j] === "+" || s[j] === "-") && j + 1 < s.length && LTR_CORE_RE.test(s[j + 1])) break;
        j++;
      }
      segs.push({ dir: "neutral", raw: s.slice(i, j) });
      i = j;
    }
  }

  // Reverse neutral substrings if inside RTL context and mirror brackets
  const tokens: VisualToken[] = [];
  const orderedSegs = baseRtl ? segs.slice().reverse() : segs;

  for (const seg of orderedSegs) {
    if (seg.dir === "rtl") {
      // Split Arabic characters/spaces from Arabic-unsupported punctuation like ؟ or space-only just in case
      // NotoSansArabic supports Arabic letters + spaces + Arabic comma (،) + Arabic question mark (؟)
      tokens.push({ text: seg.raw, useArabicFont: true });
    } else if (seg.dir === "ltr") {
      tokens.push({ text: seg.raw, useArabicFont: false });
    } else {
      const mirrored = baseRtl
        ? [...seg.raw].reverse().map(swapMirror).join("")
        : seg.raw;
      tokens.push({ text: mirrored, useArabicFont: false });
    }
  }

  return tokens;
}

interface DualFont {
  ar: PDFFont;
  sym: PDFFont;
}

function measureVisualWidth(tokens: VisualToken[], fonts: DualFont, size: number): number {
  let total = 0;
  for (const tok of tokens) {
    const f = tok.useArabicFont ? fonts.ar : fonts.sym;
    total += f.widthOfTextAtSize(tok.text, size);
  }
  return total;
}

function measureTextWidth(text: string, fonts: DualFont, size: number, baseRtl = true): number {
  return measureVisualWidth(toVisualTokens(text, baseRtl), fonts, size);
}

function drawTextVisual(
  page: PDFPage,
  text: string,
  x: number,
  yTopCenter: number,
  align: "left" | "center" | "right",
  fonts: DualFont,
  size: number,
  color: RGB,
  pageHeight: number,
  baseRtl = true
) {
  const tokens = toVisualTokens(text, baseRtl);
  if (!tokens.length) return;
  const totalW = measureVisualWidth(tokens, fonts, size);
  let curX = align === "center" ? x - totalW / 2 : align === "right" ? x - totalW : x;
  // Center vertically using cap/x-height approximation
  const baselineY = pageHeight - (yTopCenter + size * 0.32);

  for (const tok of tokens) {
    const f = tok.useArabicFont ? fonts.ar : fonts.sym;
    const w = f.widthOfTextAtSize(tok.text, size);
    page.drawText(tok.text, {
      x: curX,
      y: baselineY,
      size,
      font: f,
      color,
    });
    curX += w;
  }
}

function wrapTextLines(text: string, maxWidth: number, fonts: DualFont, size: number): string[] {
  const clean = sanitizeForPdf(text);
  if (!clean) return [""];
  const words = clean.split(" ");
  const lines: string[] = [];
  let current = "";
  for (const w of words) {
    const candidate = current ? `${current} ${w}` : w;
    if (!current || measureTextWidth(candidate, fonts, size) <= maxWidth) {
      current = candidate;
    } else {
      lines.push(current);
      current = w;
    }
  }
  if (current) lines.push(current);
  return lines;
}

function truncateText(text: string, maxWidth: number, fonts: DualFont, size: number): string {
  let s = sanitizeForPdf(text);
  if (measureTextWidth(s, fonts, size) <= maxWidth) return s;
  while (s.length > 1 && measureTextWidth(`${s}…`, fonts, size) > maxWidth) {
    s = s.slice(0, -1);
  }
  return `${s}…`;
}

function drawRectTop(
  page: PDFPage,
  x: number,
  yTop: number,
  w: number,
  h: number,
  fill: RGB,
  borderColor: RGB | undefined,
  borderWidth: number,
  pageHeight: number
) {
  page.drawRectangle({
    x,
    y: pageHeight - (yTop + h),
    width: w,
    height: h,
    color: fill,
    borderColor,
    borderWidth: borderColor ? borderWidth : 0,
  });
}

function drawCellText(
  page: PDFPage,
  text: string,
  cx: number,
  yTop: number,
  h: number,
  maxWidth: number,
  fonts: DualFont,
  size: number,
  color: RGB,
  pageHeight: number,
  maxLines = 2
) {
  const clean = sanitizeForPdf(text);
  if (!clean) return;
  let lines = wrapTextLines(clean, maxWidth, fonts, size);
  let usedSize = size;
  if (lines.length > maxLines) {
    usedSize = Math.max(6.5, size * 0.78);
    lines = wrapTextLines(clean, maxWidth, fonts, usedSize);
    if (lines.length > maxLines) {
      lines = lines.slice(0, maxLines);
      lines[maxLines - 1] = truncateText(lines[maxLines - 1], maxWidth, fonts, usedSize);
    }
  } else {
    lines = lines.map((ln) =>
      measureTextWidth(ln, fonts, usedSize) > maxWidth ? truncateText(ln, maxWidth, fonts, usedSize) : ln
    );
  }
  const lh = usedSize * 1.22;
  lines.forEach((ln, idx) => {
    const cy = yTop + h / 2 + (idx - (lines.length - 1) / 2) * lh;
    drawTextVisual(page, ln, cx, cy, "center", fonts, usedSize, color, pageHeight);
  });
}

export async function buildPdf(
  info: PdfExportInfo,
  customFontLoader?: (name: string) => Promise<Uint8Array>
): Promise<Blob> {
  // A4 landscape in PDF points: 841.89 x 595.28
  const W = 841.89;
  const H = 595.28;
  const M = 22;
  const FOOTER_Y = H - 30;
  const CONTENT_BOTTOM = H - 38;

  const pdfDoc = await PDFDocument.create();
  pdfDoc.registerFontkit(fontkit);
  pdfDoc.setTitle(sanitizeForPdf(info.project || `نتائج ${info.type}`));
  pdfDoc.setProducer("شُبَّاكِي — حاسبة القياسات");

  const bundle = await getFontBundle(customFontLoader);
  const arReg = await pdfDoc.embedFont(bundle.arReg, { subset: true });
  const arBold = await pdfDoc.embedFont(bundle.arBold, { subset: true });
  const symReg = await pdfDoc.embedFont(bundle.symReg, { subset: true });
  const symBold = await pdfDoc.embedFont(bundle.symBold, { subset: true });

  const fReg: DualFont = { ar: arReg, sym: symReg };
  const fBold: DualFont = { ar: arBold, sym: symBold };

  // Build table columns from right to left (RTL layout matching Excel sheetView rightToLeft)
  interface PdfCol {
    w: number;
    t?: string;
    pw: number;
    l: number;
    r: number;
    cx: number;
  }
  const cols: PdfCol[] = [];
  [
    ["رقم", 0.8],
    ["طول الشباك", 1.05],
    ["عرض الشباك", 1.05],
  ].forEach(([t, w]) => cols.push({ w: w as number, t: t as string, pw: 0, l: 0, r: 0, cx: 0 }));

  info.struct.forEach((u) =>
    u.subs.forEach((sub) =>
      cols.push({
        w: u.label === "العدد" && !u.group ? 0.78 : u.group ? (sub.length > 10 ? 1.32 : 1) : 1.32,
        pw: 0,
        l: 0,
        r: 0,
        cx: 0,
      })
    )
  );

  const sumW = cols.reduce((a, c) => a + c.w, 0);
  const uw = (W - 2 * M) / sumW;
  let xr = W - M;
  cols.forEach((c) => {
    c.pw = c.w * uw;
    c.r = xr;
    c.l = xr - c.pw;
    c.cx = (c.r + c.l) / 2;
    xr = c.l;
  });

  const hf = Math.max(7.2, Math.min(10.5, uw / 4.6));
  const nf = Math.max(7.6, Math.min(11.8, uw / 3.6));

  const noteMaxW = W - 2 * M;
  const noteFontSize = 9;
  const noteLines: string[] = [];
  if (info.notes.length) {
    let cur = "";
    for (const item of info.notes) {
      const candidate = cur ? `${cur}   |   ${item}` : item;
      if (!cur || measureTextWidth(candidate, fReg, noteFontSize) <= noteMaxW) {
        cur = candidate;
      } else {
        noteLines.push(truncateText(cur, noteMaxW, fReg, noteFontSize));
        cur = item;
        if (noteLines.length === 1) {
          // Join remaining items onto line 2 (truncated only if still exceeding full A4 landscape width)
          const idx = info.notes.indexOf(item);
          cur = info.notes.slice(idx).join("   |   ");
          break;
        }
      }
    }
    if (cur) {
      noteLines.push(truncateText(cur, noteMaxW, fReg, noteFontSize));
    }
  }

  const TY = noteLines.length > 1 ? 108 : 98;
  const H1 = 23;
  const H2 = 26;
  const RH = 22;
  const TABLE_TOP = TY + H1 + H2;
  const rpp = Math.max(1, Math.floor((CONTENT_BOTTOM - TABLE_TOP) / RH));
  const rows = info.table;
  const tp = Math.max(1, Math.ceil(rows.length / rpp));

  const DARK_BG = hexToRgb("#1f2937");
  const WHITE = rgb(1, 1, 1);
  const INK = hexToRgb("#111827");
  const MUTED = hexToRgb("#6b7280");
  const FX_HEAD_BG = hexToRgb("#e5e7eb");
  const EVEN_BG = hexToRgb("#f3f4f6");
  const BORDER_GRAY = hexToRgb("#b8c0c8");
  const GOLD_TEXT = hexToRgb("#7a5200");
  const GOLD_SIG = hexToRgb("#9a6b00");
  const GOLD_BG = hexToRgb("#fff1c7");
  const GOLD_BD = hexToRgb("#b8860b");
  const GREEN_BG = hexToRgb("#d1e7dd");
  const GREEN_BD = hexToRgb("#198754");
  const GREEN_TX = hexToRgb("#0f5132");

  // Pre-build pages sequentially; first generate main table pages, then append summary sections flowing smoothly
  const pages: PDFPage[] = [];

  const drawHeaderAndFooter = (page: PDFPage, pageNum: number, totalPagesPlaceholder?: number) => {
    // Top dark header box
    drawRectTop(page, M, 17, W - 2 * M, 58, DARK_BG, undefined, 0, H);

    // Project Title (top-right inside header)
    const projTitle = info.project || "نتائج قياسات الشبابيك والواجهات";
    let titleSize = 19;
    const maxTitleW = W - 2 * M - 180;
    while (titleSize > 12 && measureTextWidth(projTitle, fBold, titleSize) > maxTitleW) {
      titleSize -= 1;
    }
    drawTextVisual(page, projTitle, W - M - 14, 37, "right", fBold, titleSize, WHITE, H);

    // Subtitle metadata line
    const parts = [
      `النوع: ${info.type}`,
      `الوحدة: ${info.unit}`,
      ...(info.area ? [`المساحة: ${info.area}`] : []),
      `التاريخ: ${info.date}`,
      `عدد الشبابيك: ${info.count}`,
    ];
    const subStr = parts.join("  |  ");
    let subSize = 11.5;
    const maxSubW = W - 2 * M - 165;
    while (subSize > 7.5 && measureTextWidth(subStr, fReg, subSize) > maxSubW) {
      subSize -= 0.5;
    }
    drawTextVisual(page, subStr, W - M - 14, 60, "right", fReg, subSize, hexToRgb("#cbd5e1"), H);

    // App brand top-left inside header
    drawTextVisual(page, "شُبَّاكِي", M + 14, 36, "left", fBold, 16, hexToRgb("#93c5fd"), H);

    // Notes line(s) above table (up to 2 wrapped lines so specs & quote are never cut off)
    if (noteLines.length === 1) {
      drawTextVisual(page, noteLines[0], W - M, TY - 11, "right", fReg, noteFontSize, MUTED, H);
    } else if (noteLines.length >= 2) {
      drawTextVisual(page, noteLines[0], W - M, TY - 22, "right", fReg, noteFontSize, MUTED, H);
      drawTextVisual(page, noteLines[1], W - M, TY - 10, "right", fReg, noteFontSize, MUTED, H);
    }

    // Footer divider and registered workshop owner signature
    page.drawLine({
      start: { x: M, y: H - FOOTER_Y },
      end: { x: W - M, y: H - FOOTER_Y },
      thickness: 1,
      color: hexToRgb("#d1d5db"),
    });
    const footerName = (info.ownerName || "شُبَّاكِي").trim();
    const footerPhone = (info.ownerPhone || "").trim();
    const showBranding = !info.hidePlatformBranding;
    const maxFooterSideW = showBranding ? W / 2 - M - 125 : W / 2 - M - 55;
    if (footerName) {
      drawTextVisual(
        page,
        truncateText(footerName, maxFooterSideW, fBold, 12),
        W - M,
        H - 15,
        "right",
        fBold,
        12,
        GOLD_SIG,
        H
      );
    }
    if (showBranding) {
      drawTextVisual(
        page,
        "تم الإصدار بدقة عبر تطبيق شُبّاكي — Shubbaki",
        W / 2,
        H - 15,
        "center",
        fBold,
        9,
        hexToRgb("#475569"),
        H
      );
    } else {
      drawTextVisual(page, info.date, W / 2, H - 15, "center", fReg, 9.5, MUTED, H, false);
    }
    if (footerPhone) {
      drawTextVisual(
        page,
        truncateText(footerPhone, maxFooterSideW, fBold, 12),
        M,
        H - 15,
        "left",
        fBold,
        12,
        GOLD_SIG,
        H,
        false
      );
    }

    void pageNum;
    void totalPagesPlaceholder;
  };

  const addNewPage = (): PDFPage => {
    const p = pdfDoc.addPage([W, H]);
    pages.push(p);
    drawHeaderAndFooter(p, pages.length);
    return p;
  };

  const drawTableHeaders = (page: PDFPage, yStart: number) => {
    for (let i = 0; i < 3; i++) {
      const c = cols[i];
      drawRectTop(page, c.l, yStart, c.pw, H1 + H2, FX_HEAD_BG, MUTED, 1, H);
      drawCellText(page, c.t || "", c.cx, yStart, H1 + H2, c.pw - 5, fBold, hf, INK, H);
    }
    let ci = 3;
    info.struct.forEach((u) => {
      const n = u.subs.length;
      const a = cols[ci];
      const b = cols[ci + n - 1];
      const hb = hslToRgb(u.hue, 70, 82);
      const bc = hslToRgb(u.hue, 50, 38);
      if (u.group) {
        drawRectTop(page, b.l, yStart, a.r - b.l, H1, hb, bc, 1, H);
        drawCellText(page, u.name, (a.r + b.l) / 2, yStart, H1, a.r - b.l - 5, fBold, hf, INK, H);
        for (let i = 0; i < n; i++) {
          const c = cols[ci + i];
          drawRectTop(page, c.l, yStart + H1, c.pw, H2, hb, bc, 1, H);
          drawCellText(page, u.subs[i], c.cx, yStart + H1, H2, c.pw - 4, fBold, hf, INK, H);
        }
      } else {
        drawRectTop(page, a.l, yStart, a.pw, H1 + H2, hb, bc, 1, H);
        drawCellText(page, u.label, a.cx, yStart, H1 + H2, a.pw - 5, fBold, hf, INK, H);
      }
      ci += n;
    });
  };

  const metaHues: number[] = [];
  info.struct.forEach((u) => u.subs.forEach(() => metaHues.push(u.hue)));

  let curPage: PDFPage = addNewPage();
  let curY = TABLE_TOP;

  for (let pi = 0; pi < tp; pi++) {
    if (pi > 0) {
      curPage = addNewPage();
    }
    drawTableHeaders(curPage, TY);
    const slice = rows.slice(pi * rpp, (pi + 1) * rpp);
    slice.forEach((row, k) => {
      const gi = pi * rpp + k;
      const even = gi % 2 === 1;
      const y = TABLE_TOP + k * RH;
      row.forEach((v, i) => {
        const c = cols[i];
        const raw = v == null ? "" : String(v).trim();
        const cellVal = raw === "" || raw === "-" || raw === "—" || raw === "⏳" ? "" : raw;
        if (i < 3) {
          drawRectTop(curPage, c.l, y, c.pw, RH, even ? EVEN_BG : WHITE, BORDER_GRAY, 0.6, H);
          if (cellVal !== "") {
            drawCellText(
              curPage,
              cellVal,
              c.cx,
              y,
              RH,
              c.pw - 4,
              fBold,
              nf,
              INK,
              H,
              1
            );
          }
        } else {
          const h = metaHues[i - 3];
          drawRectTop(
            curPage,
            c.l,
            y,
            c.pw,
            RH,
            hslToRgb(h, even ? 75 : 85, even ? 90 : 95),
            hslToRgb(h, 35, 68),
            0.6,
            H
          );
          if (cellVal !== "") {
            drawCellText(
              curPage,
              cellVal,
              c.cx,
              y,
              RH,
              c.pw - 4,
              fReg,
              nf,
              INK,
              H,
              2
            );
          }
        }
      });
      curY = y + RH;
    });
  }

  // Optional Area Totals Summary (when user explicitly enabled area fields)
  if (info.areaTotals && info.areaTotals.length > 0) {
    const AT_ROW_H = 21;
    const neededFirst = 14 + 24 + 22 + Math.min(info.areaTotals.length, 2) * AT_ROW_H;
    if (curY + neededFirst > CONTENT_BOTTOM) {
      curPage = addNewPage();
      curY = TY;
    } else {
      curY += 14;
    }

    const fw = W - 2 * M;
    const atColsRatio = [2.6, 1.5, 1.5];
    const atSum = atColsRatio.reduce((a, b) => a + b, 0);
    let ax = W - M;
    const ac = atColsRatio.map((r) => {
      const pw = (r / atSum) * fw;
      const o = { l: ax - pw, r: ax, pw, cx: ax - pw / 2 };
      ax -= pw;
      return o;
    });

    const drawAreaHeader = (p: PDFPage, y0: number, cont = false) => {
      drawRectTop(p, M, y0, fw, 24, GREEN_BG, GREEN_BD, 1, H);
      drawTextVisual(
        p,
        `ملخص إجمالي المساحات (لطلب المواد)${cont ? " (تابع)" : ""}`,
        W - M - 10,
        y0 + 12,
        "right",
        fBold,
        11.5,
        GREEN_TX,
        H
      );
      const heads = ["البند", `المساحة (${info.areaUnitLabel || ""})`, "المساحة (م²)"];
      heads.forEach((t, i) => {
        drawRectTop(p, ac[i].l, y0 + 24, ac[i].pw, 22, FX_HEAD_BG, MUTED, 1, H);
        drawCellText(p, t, ac[i].cx, y0 + 24, 22, ac[i].pw - 6, fBold, 10, INK, H);
      });
      return y0 + 46;
    };

    curY = drawAreaHeader(curPage, curY, false);
    info.areaTotals.forEach((item, idx) => {
      if (curY + AT_ROW_H > CONTENT_BOTTOM) {
        curPage = addNewPage();
        curY = drawAreaHeader(curPage, TY, true);
      }
      const bg = idx % 2 ? EVEN_BG : WHITE;
      const vals = [item.label, item.totalInUnit.toFixed(3), item.totalSqM.toFixed(3)];
      vals.forEach((val, ci) => {
        drawRectTop(curPage, ac[ci].l, curY, ac[ci].pw, AT_ROW_H, bg, BORDER_GRAY, 0.6, H);
        drawCellText(curPage, val, ac[ci].cx, curY, AT_ROW_H, ac[ci].pw - 6, fBold, 10, INK, H, 1);
      });
      curY += AT_ROW_H;
    });
  }

  // Duplicate Summary Table
  const dupL = info.dup || [];
  if (dupL.length > 0) {
    const SR = 21;
    const minNeeded = 14 + 24 + 22 + Math.min(dupL.length, 2) * SR;
    if (curY + minNeeded > CONTENT_BOTTOM) {
      curPage = addNewPage();
      curY = TY;
    } else {
      curY += 14;
    }

    const fw = W - 2 * M;
    const fx = [1.1, 1.1, 1, 5.8];
    const ft = fx.reduce((a, b) => a + b, 0);
    let xx = W - M;
    const dc = fx.map((w) => {
      const pw = (w / ft) * fw;
      const o = { r: xx, l: xx - pw, pw, cx: xx - pw / 2 };
      xx -= pw;
      return o;
    });

    const drawDupHeader = (p: PDFPage, y0: number, cont = false) => {
      drawRectTop(p, M, y0, fw, 24, GOLD_BG, GOLD_BD, 1, H);
      drawTextVisual(
        p,
        `ملخص الشبابيك المتشابهة${cont ? " (تابع)" : ""}`,
        W - M - 10,
        y0 + 12,
        "right",
        fBold,
        12,
        GOLD_TEXT,
        H
      );
      drawTextVisual(p, `${dupL.length} قياس مكرر`, M + 10, y0 + 12, "left", fReg, 10, GOLD_TEXT, H);
      ["طول الشباك", "عرض الشباك", "العدد", "أرقام الشبابيك"].forEach((t, i) => {
        drawRectTop(p, dc[i].l, y0 + 24, dc[i].pw, 22, FX_HEAD_BG, MUTED, 1, H);
        drawCellText(p, t, dc[i].cx, y0 + 24, 22, dc[i].pw - 6, fBold, 10, INK, H);
      });
      return y0 + 46;
    };

    curY = drawDupHeader(curPage, curY, false);
    dupL.forEach((r, idx) => {
      if (curY + SR > CONTENT_BOTTOM) {
        curPage = addNewPage();
        curY = drawDupHeader(curPage, TY, true);
      }
      const bg = idx % 2 ? EVEN_BG : WHITE;
      r.forEach((v, ci) => {
        drawRectTop(curPage, dc[ci].l, curY, dc[ci].pw, SR, bg, BORDER_GRAY, 0.6, H);
        drawCellText(
          curPage,
          String(v),
          dc[ci].cx,
          curY,
          SR,
          dc[ci].pw - 8,
          ci < 3 ? fBold : fReg,
          ci === 3 ? 9.2 : 10.5,
          INK,
          H,
          1
        );
      });
      curY += SR;
    });

    if (info.dupOther && info.dupOther > 0) {
      if (curY + 18 > CONTENT_BOTTOM) {
        curPage = addNewPage();
        curY = TY;
      }
      drawTextVisual(
        curPage,
        `وباقي الشبابيك (${info.dupOther}) قياساتها مختلفة وغير مكررة`,
        W - M,
        curY + 10,
        "right",
        fReg,
        9.5,
        MUTED,
        H
      );
    }
  }

  // Stamp total page count on every page
  const totalPages = pages.length;
  pages.forEach((p, idx) => {
    drawTextVisual(
      p,
      `صفحة ${idx + 1} من ${totalPages}`,
      M + 14,
      60,
      "left",
      fReg,
      10,
      hexToRgb("#94a3b8"),
      H
    );
  });

  const pdfBytes = await pdfDoc.save();
  return new Blob([new Uint8Array(pdfBytes)], { type: "application/pdf" });
}

export async function buildCustomerQuotePdf(
  info: CustomerQuotePdfInfo,
  customFontLoader?: (name: string) => Promise<Uint8Array>
): Promise<Blob> {
  // A4 portrait in PDF points: 595.28 x 841.89
  const W = 595.28;
  const H = 841.89;
  const M = 28;
  const CONTENT_W = W - 2 * M;
  const FOOTER_Y = H - 34;
  const CONTENT_BOTTOM = H - 48;

  const pdfDoc = await PDFDocument.create();
  pdfDoc.registerFontkit(fontkit);
  pdfDoc.setTitle(sanitizeForPdf(info.project ? `عرض سعر - ${info.project}` : "عرض سعر شبابيك وألمنيوم"));
  pdfDoc.setProducer("شُبّاكي — عرض سعر فني ومالي");

  const bundle = await getFontBundle(customFontLoader);
  const arReg = await pdfDoc.embedFont(bundle.arReg, { subset: true });
  const arBold = await pdfDoc.embedFont(bundle.arBold, { subset: true });
  const symReg = await pdfDoc.embedFont(bundle.symReg, { subset: true });
  const symBold = await pdfDoc.embedFont(bundle.symBold, { subset: true });

  const fReg: DualFont = { ar: arReg, sym: symReg };
  const fBold: DualFont = { ar: arBold, sym: symBold };

  const DARK_BG = hexToRgb("#0f172a");
  const SUB_DARK = hexToRgb("#1e293b");
  const ACCENT_BG = hexToRgb("#1d4ed8");
  const ACCENT_LIGHT = hexToRgb("#eff6ff");
  const ACCENT_BORDER = hexToRgb("#93c5fd");
  const WHITE = rgb(1, 1, 1);
  const INK = hexToRgb("#0f172a");
  const MUTED = hexToRgb("#475569");
  const LIGHT_MUTED = hexToRgb("#cbd5e1");
  const STRIP_BG = hexToRgb("#f8fafc");
  const HEAD_BG = hexToRgb("#e2e8f0");
  const BORDER = hexToRgb("#cbd5e1");
  const GOLD_SIG = hexToRgb("#92400e");
  const TOTAL_BG = hexToRgb("#ecfdf5");
  const TOTAL_BORDER = hexToRgb("#10b981");
  const TOTAL_TX = hexToRgb("#065f46");

  const hasPrice = typeof info.pricePerSqm === "number" && Number.isFinite(info.pricePerSqm) && info.pricePerSqm > 0;
  const showBranding = !info.hidePlatformBranding;

  interface QuoteCol {
    w: number;
    title: string;
    pw: number;
    l: number;
    r: number;
    cx: number;
  }

  const colDefs: { title: string; w: number }[] = hasPrice
    ? [
        { title: "رقم", w: 0.72 },
        { title: "البيان / الموقع", w: 2.35 },
        { title: "الطول", w: 0.95 },
        { title: "العرض", w: 0.95 },
        { title: "العدد", w: 0.68 },
        { title: "المساحة (م²)", w: 1.05 },
        { title: "الإجمالي (د.أ)", w: 1.2 },
      ]
    : [
        { title: "رقم", w: 0.78 },
        { title: "البيان / الموقع", w: 2.7 },
        { title: "الطول", w: 1.05 },
        { title: "العرض", w: 1.05 },
        { title: "العدد", w: 0.72 },
        { title: "المساحة (م²)", w: 1.2 },
      ];

  const sumW = colDefs.reduce((s, c) => s + c.w, 0);
  let xr = W - M;
  const cols: QuoteCol[] = colDefs.map((cd) => {
    const pw = (cd.w / sumW) * CONTENT_W;
    const o = { w: cd.w, title: cd.title, pw, l: xr - pw, r: xr, cx: xr - pw / 2 };
    xr -= pw;
    return o;
  });

  const pages: PDFPage[] = [];

  const drawFooter = (page: PDFPage) => {
    page.drawLine({
      start: { x: M, y: H - FOOTER_Y },
      end: { x: W - M, y: H - FOOTER_Y },
      thickness: 0.8,
      color: BORDER,
    });
    const footerName = (info.ownerName || "عرض سعر شبابيك وألمنيوم").trim();
    const footerPhone = (info.ownerPhone || "").trim();
    const maxSideW = showBranding ? CONTENT_W / 2 - 115 : CONTENT_W / 2 - 55;
    if (footerName) {
      drawTextVisual(
        page,
        truncateText(footerName, maxSideW, fBold, 9.5),
        W - M,
        H - 18,
        "right",
        fBold,
        9.5,
        GOLD_SIG,
        H
      );
    }
    if (showBranding) {
      drawTextVisual(
        page,
        "تم الإصدار بدقة عبر تطبيق شُبّاكي — Shubbaki",
        W / 2,
        H - 18,
        "center",
        fBold,
        8.2,
        MUTED,
        H
      );
    } else {
      drawTextVisual(page, info.date, W / 2, H - 18, "center", fReg, 8.5, MUTED, H, false);
    }
    if (footerPhone) {
      drawTextVisual(
        page,
        truncateText(footerPhone, maxSideW, fBold, 9.5),
        M,
        H - 18,
        "left",
        fBold,
        9.5,
        GOLD_SIG,
        H,
        false
      );
    }
  };

  const drawHeader = (page: PDFPage, isContinuation: boolean) => {
    const headerH = isContinuation ? 56 : 86;
    drawRectTop(page, M, 24, CONTENT_W, headerH, DARK_BG, undefined, 0, H);

    // Subtle accent bar at bottom of header
    drawRectTop(page, M, 24 + headerH - 4, CONTENT_W, 4, ACCENT_BG, undefined, 0, H);

    // Badge top-left
    const badgeW = 132;
    drawRectTop(page, M + 14, isContinuation ? 38 : 38, badgeW, 26, SUB_DARK, ACCENT_BORDER, 0.8, H);
    drawTextVisual(
      page,
      isContinuation ? "عرض سعر (تابع)" : "عرض سعر فني ومالي",
      M + 14 + badgeW / 2,
      51,
      "center",
      fBold,
      10,
      hexToRgb("#93c5fd"),
      H
    );

    const workshopTitle = (info.ownerName || "عرض سعر شبابيك وألمنيوم").trim();
    const maxTitleW = CONTENT_W - badgeW - 44;
    let titleSize = isContinuation ? 15 : 18;
    while (titleSize > 11 && measureTextWidth(workshopTitle, fBold, titleSize) > maxTitleW) {
      titleSize -= 0.5;
    }
    drawTextVisual(page, workshopTitle, W - M - 16, isContinuation ? 50 : 48, "right", fBold, titleSize, WHITE, H);

    if (!isContinuation) {
      const projLabel = info.project.trim() ? `المشروع / العميل: ${info.project.trim()}` : "عرض سعر تقديري لتصنيع وتركيب الشبابيك";
      drawTextVisual(
        page,
        truncateText(projLabel, maxTitleW, fReg, 11),
        W - M - 16,
        72,
        "right",
        fReg,
        11,
        LIGHT_MUTED,
        H
      );

      const metaLine = [
        `التاريخ: ${info.date}`,
        ...(info.ownerPhone?.trim() ? [`هاتف: ${info.ownerPhone.trim()}`] : []),
      ].join("   |   ");
      drawTextVisual(
        page,
        truncateText(metaLine, maxTitleW, fReg, 9.5),
        W - M - 16,
        92,
        "right",
        fReg,
        9.5,
        hexToRgb("#94a3b8"),
        H
      );
      drawTextVisual(page, info.date, M + 14 + badgeW / 2, 79, "center", fReg, 9.2, LIGHT_MUTED, H, false);
    }

    drawFooter(page);
    return 24 + headerH + 14;
  };

  const addPage = (isContinuation: boolean) => {
    const p = pdfDoc.addPage([W, H]);
    pages.push(p);
    const startY = drawHeader(p, isContinuation);
    return { page: p, y: startY };
  };

  let { page: curPage, y: curY } = addPage(false);

  // Specifications strip
  const specItems: string[] = [
    `النظام / القطاع: ${info.type}`,
    `وحدة القياس: ${info.unit}`,
    ...(info.color?.trim() ? [`اللون: ${info.color.trim()}`] : []),
    ...(info.glass?.trim() ? [`الزجاج: ${info.glass.trim()}`] : []),
  ];
  const specLine1 = specItems.slice(0, 2).join("     |     ");
  const specLine2 = specItems.slice(2).join("     |     ");
  const stripH = specLine2 ? 46 : 30;
  drawRectTop(curPage, M, curY, CONTENT_W, stripH, ACCENT_LIGHT, ACCENT_BORDER, 0.8, H);
  drawTextVisual(
    curPage,
    truncateText(specLine1, CONTENT_W - 24, fBold, 10),
    W - M - 12,
    curY + 15,
    "right",
    fBold,
    10,
    INK,
    H
  );
  if (specLine2) {
    drawTextVisual(
      curPage,
      truncateText(specLine2, CONTENT_W - 24, fReg, 9.5),
      W - M - 12,
      curY + 33,
      "right",
      fReg,
      9.5,
      MUTED,
      H
    );
  }
  curY += stripH + 14;

  // Table header helper
  const TH = 28;
  const RH = 24;
  const drawTableHeader = (page: PDFPage, y0: number) => {
    cols.forEach((c) => {
      drawRectTop(page, c.l, y0, c.pw, TH, HEAD_BG, BORDER, 0.8, H);
      drawCellText(page, c.title, c.cx, y0, TH, c.pw - 6, fBold, 9.5, INK, H, 2);
    });
    return y0 + TH;
  };

  curY = drawTableHeader(curPage, curY);

  info.rows.forEach((row, idx) => {
    if (curY + RH > CONTENT_BOTTOM) {
      const next = addPage(true);
      curPage = next.page;
      curY = drawTableHeader(curPage, next.y);
    }
    const bg = idx % 2 === 1 ? STRIP_BG : WHITE;
    const vals = hasPrice
      ? [
          row.num,
          row.label,
          row.lengthVal,
          row.widthVal,
          String(row.qty),
          row.areaSqM.toFixed(2),
          row.lineTotalJod !== null ? row.lineTotalJod.toFixed(2) : "—",
        ]
      : [row.num, row.label, row.lengthVal, row.widthVal, String(row.qty), row.areaSqM.toFixed(2)];

    vals.forEach((val, ci) => {
      const c = cols[ci];
      drawRectTop(curPage, c.l, curY, c.pw, RH, bg, BORDER, 0.6, H);
      drawCellText(
        curPage,
        val,
        c.cx,
        curY,
        RH,
        c.pw - 6,
        ci === 0 || ci === 5 || ci === 6 ? fBold : fReg,
        ci === 1 ? 9 : 9.5,
        INK,
        H,
        ci === 1 ? 2 : 1
      );
    });
    curY += RH;
  });

  // Financial Summary Card
  const curLabel = (info.currency || "د.أ").trim() || "د.أ";
  const breakdownLines: { label: string; value: string; isDisc?: boolean }[] = [];
  if (hasPrice && (info.windowSubtotalJod ?? 0) > 0) {
    breakdownLines.push({
      label: `قيمة الشبابيك (${info.pricePerSqm!.toFixed(2)} ${curLabel}/م²)`,
      value: `${info.windowSubtotalJod!.toFixed(2)} ${curLabel}`,
    });
  }
  if ((info.glassRate ?? 0) > 0 && (info.glassSubtotalJod ?? 0) > 0) {
    breakdownLines.push({
      label: `قيمة الزجاج (${(info.glassAreaSqM ?? 0).toFixed(2)} م² × ${info.glassRate!.toFixed(2)} ${curLabel})`,
      value: `${info.glassSubtotalJod!.toFixed(2)} ${curLabel}`,
    });
  }
  if ((info.installCostJod ?? 0) > 0) {
    breakdownLines.push({
      label: "التركيب والنقل والإضافات",
      value: `${info.installCostJod!.toFixed(2)} ${curLabel}`,
    });
  }
  if ((info.discountAmtJod ?? 0) > 0) {
    breakdownLines.push({
      label: `خصم خاص (${info.discountPct ?? 0}%)`,
      value: `- ${info.discountAmtJod!.toFixed(2)} ${curLabel}`,
      isDisc: true,
    });
  }
  const hasAnyTotal = (info.totalJod !== null && info.totalJod > 0) || hasPrice || breakdownLines.length > 0;
  const summaryH = hasAnyTotal
    ? Math.max(96, 78 + Math.max(0, breakdownLines.length - 1) * 16 + 18)
    : 68;
  const notesText = (info.notes || "").trim();
  const noteLines = notesText ? wrapTextLines(`ملاحظات وشروط التنفيذ: ${notesText}`, CONTENT_W - 24, fReg, 9.2).slice(0, 4) : [];
  const notesH = noteLines.length > 0 ? 16 + noteLines.length * 14 : 0;
  const sigH = 66;
  const totalTailNeeded = 16 + summaryH + (notesH ? 12 + notesH : 0) + 18 + sigH;

  if (curY + totalTailNeeded > CONTENT_BOTTOM) {
    const next = addPage(true);
    curPage = next.page;
    curY = next.y;
  } else {
    curY += 16;
  }

  drawRectTop(curPage, M, curY, CONTENT_W, summaryH, TOTAL_BG, TOTAL_BORDER, 1, H);
  drawTextVisual(curPage, "الملخص الفني والمالي", W - M - 14, curY + 18, "right", fBold, 11.5, TOTAL_TX, H);

  const countText = `عدد الشبابيك: ${info.totalWindowsCount}${info.totalPiecesCount > info.totalWindowsCount ? ` (${info.totalPiecesCount} قطعة)` : ""}`;
  drawTextVisual(curPage, countText, W - M - 14, curY + 38, "right", fReg, 10, INK, H);
  drawTextVisual(
    curPage,
    `إجمالي المساحة: ${info.totalAreaSqM.toFixed(2)} م²`,
    M + 14,
    curY + 38,
    "left",
    fBold,
    10.5,
    INK,
    H
  );

  if (hasAnyTotal && info.totalJod !== null) {
    let lineY = curY + 56;
    if (breakdownLines.length > 0) {
      curPage.drawLine({
        start: { x: M + 14, y: H - (curY + 49) },
        end: { x: W - M - 14, y: H - (curY + 49) },
        thickness: 0.6,
        color: TOTAL_BORDER,
      });
      for (const bl of breakdownLines) {
        drawTextVisual(curPage, bl.label, W - M - 14, lineY + 4, "right", fReg, 9.5, bl.isDisc ? hexToRgb("#b45309") : MUTED, H);
        drawTextVisual(curPage, bl.value, M + 14, lineY + 4, "left", fBold, 9.5, bl.isDisc ? hexToRgb("#b45309") : INK, H);
        lineY += 16;
      }
      curPage.drawLine({
        start: { x: M + 14, y: H - (lineY - 2) },
        end: { x: W - M - 14, y: H - (lineY - 2) },
        thickness: 0.8,
        color: TOTAL_BORDER,
      });
      lineY += 14;
    } else {
      curPage.drawLine({
        start: { x: M + 14, y: H - (curY + 52) },
        end: { x: W - M - 14, y: H - (curY + 52) },
        thickness: 0.6,
        color: TOTAL_BORDER,
      });
      lineY = curY + 72;
      if (hasPrice) {
        drawTextVisual(
          curPage,
          `سعر المتر المربع: ${info.pricePerSqm!.toFixed(2)} ${curLabel}`,
          W - M - 14,
          lineY,
          "right",
          fReg,
          10,
          MUTED,
          H
        );
      }
    }
    drawTextVisual(
      curPage,
      "القيمة الإجمالية النهائية:",
      W - M - 14,
      lineY,
      "right",
      fBold,
      11,
      TOTAL_TX,
      H
    );
    drawTextVisual(
      curPage,
      `${info.totalJod.toFixed(2)} ${curLabel}`,
      M + 14,
      lineY,
      "left",
      fBold,
      13,
      TOTAL_TX,
      H
    );
  } else {
    drawTextVisual(
      curPage,
      "القيمة المالية الإجمالية: تُحدد بالاتفاق",
      W - M - 14,
      curY + 55,
      "right",
      fBold,
      10,
      MUTED,
      H
    );
  }
  curY += summaryH;

  if (notesH > 0) {
    curY += 12;
    drawRectTop(curPage, M, curY, CONTENT_W, notesH, STRIP_BG, BORDER, 0.7, H);
    noteLines.forEach((ln, idx) => {
      drawTextVisual(curPage, ln, W - M - 12, curY + 14 + idx * 14, "right", fReg, 9.2, INK, H);
    });
    curY += notesH;
  }

  // Dual signature boxes
  curY += 18;
  const sigBoxW = (CONTENT_W - 24) / 2;
  drawRectTop(curPage, W - M - sigBoxW, curY, sigBoxW, sigH, WHITE, BORDER, 0.8, H);
  drawTextVisual(
    curPage,
    "توقيع وختم الورشة / المعرض",
    W - M - sigBoxW / 2,
    curY + 16,
    "center",
    fBold,
    9.5,
    INK,
    H
  );
  curPage.drawLine({
    start: { x: W - M - sigBoxW + 22, y: H - (curY + sigH - 14) },
    end: { x: W - M - 22, y: H - (curY + sigH - 14) },
    thickness: 0.6,
    color: LIGHT_MUTED,
  });

  drawRectTop(curPage, M, curY, sigBoxW, sigH, WHITE, BORDER, 0.8, H);
  drawTextVisual(
    curPage,
    "موافقة وتوقيع العميل",
    M + sigBoxW / 2,
    curY + 16,
    "center",
    fBold,
    9.5,
    INK,
    H
  );
  curPage.drawLine({
    start: { x: M + 22, y: H - (curY + sigH - 14) },
    end: { x: M + sigBoxW - 22, y: H - (curY + sigH - 14) },
    thickness: 0.6,
    color: LIGHT_MUTED,
  });

  // Stamp page counts
  const totalPages = pages.length;
  pages.forEach((p, idx) => {
    drawTextVisual(
      p,
      `صفحة ${idx + 1} من ${totalPages}`,
      M + 14,
      H - 39,
      "left",
      fReg,
      8.5,
      MUTED,
      H
    );
  });

  const pdfBytes = await pdfDoc.save();
  return new Blob([new Uint8Array(pdfBytes)], { type: "application/pdf" });
}
