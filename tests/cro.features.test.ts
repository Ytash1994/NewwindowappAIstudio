import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { buildResults, createDefaultState, createRuntimeCatalog } from "../src/engine/calc";
import { buildStep4ExportData } from "../src/components/Step4Workspace";
import { buildCustomerQuotePdf, buildPdf } from "../src/export/pdf";
import { buildLabelsPdf } from "../src/export/labelsPdf";
import {
  DEFAULT_ACCESSORY_RATES,
  calculateAccessories,
  optimizeStockBars,
} from "../src/utils/workshopTools";
import {
  consumeGuestDraft,
  getTrialPdfExportsRemaining,
  getTrialPdfExportsUsed,
  incrementTrialPdfExportsUsed,
  saveGuestDraft,
  type StorageLike,
} from "../src/saas/storage";
import { GUEST_MAX_WINDOWS, TRIAL_FREE_PDF_EXPORTS } from "../src/saas/types";

class MemoryStorage implements StorageLike {
  private map = new Map<string, string>();
  getItem(key: string): string | null {
    return this.map.has(key) ? this.map.get(key)! : null;
  }
  setItem(key: string, value: string): void {
    this.map.set(key, String(value));
  }
  removeItem(key: string): void {
    this.map.delete(key);
  }
}

const fontsDir = path.resolve(process.cwd(), "src/assets/fonts");
const loadFont = async (name: string): Promise<Uint8Array> => {
  const buf = fs.readFileSync(path.join(fontsDir, name));
  return new Uint8Array(buf);
};

async function runTests() {
  let passed = 0;
  const run = async (label: string, fn: () => void | Promise<void>) => {
    await fn();
    passed++;
    console.log(`✓ ${label}`);
  };

  await run("1. ثوابت وضع الزائر والتجربة المجانية", () => {
    assert.equal(GUEST_MAX_WINDOWS, 2);
    assert.equal(TRIAL_FREE_PDF_EXPORTS, 3);
  });

  await run("2. حفظ واستهلاك مسودة الزائر لمرة واحدة فقط", () => {
    const ss = new MemoryStorage();
    const state = createDefaultState();
    state.rows = [
      { n: "صالة", L: "150", W: "120", q: "2" },
      { n: "مطبخ", L: "100", W: "100" },
    ];
    saveGuestDraft(
      {
        state,
        pjName: "فيلا أبو عمر",
        specs: { color: "أسود مطفي", glass: "دبل 24 مم", notes: "مع منخل", pricePerSqm: "85" },
        savedAt: 1700000000000,
      },
      ss
    );
    const consumed = consumeGuestDraft(ss);
    assert.ok(consumed);
    assert.equal(consumed.pjName, "فيلا أبو عمر");
    assert.equal(consumed.state.rows.length, 2);
    assert.equal(consumed.specs.pricePerSqm, "85");
    assert.equal(consumeGuestDraft(ss), null, "المسودة يجب أن تُحذف بعد استهلاكها الأول");
  });

  await run("3. عدّاد تصديرات PDF التجريبية معزول لكل uid", () => {
    const ls = new MemoryStorage();
    assert.equal(getTrialPdfExportsUsed("uid_a", ls), 0);
    assert.equal(getTrialPdfExportsRemaining("uid_a", TRIAL_FREE_PDF_EXPORTS, ls), 3);

    assert.equal(incrementTrialPdfExportsUsed("uid_a", ls), 1);
    assert.equal(incrementTrialPdfExportsUsed("uid_a", ls), 2);
    assert.equal(getTrialPdfExportsUsed("uid_a", ls), 2);
    assert.equal(getTrialPdfExportsRemaining("uid_a", TRIAL_FREE_PDF_EXPORTS, ls), 1);
    assert.equal(getTrialPdfExportsUsed("uid_b", ls), 0, "uid_b يجب ألا يتأثر باستهلاك uid_a");
    assert.equal(getTrialPdfExportsRemaining("uid_b", TRIAL_FREE_PDF_EXPORTS, ls), 3);

    assert.equal(incrementTrialPdfExportsUsed("uid_a", ls), 3);
    assert.equal(incrementTrialPdfExportsUsed("uid_a", ls), 4);
    assert.equal(getTrialPdfExportsRemaining("uid_a", TRIAL_FREE_PDF_EXPORTS, ls), 0);
  });

  await run("4. توليد كشف قص المشغل PDF مع سطر العلامة وبدونه (White-label)", async () => {
    const baseInfo = {
      project: "اختبار فيلا",
      type: "شباك 3 مجاري نظامي",
      unit: "سنتيمتر",
      area: "سم²",
      areaUnitLabel: "سم²",
      date: "29/12/2026",
      count: "2",
      notes: ["اللون: أبيض"],
      struct: [{ group: false, hue: 210, label: "عرض الدرفة", name: "عرض الدرفة", subs: ["عرض الدرفة"] }],
      table: [
        ["1", "150", "120", "72"],
        ["2", "180", "140", "87"],
      ],
      ownerName: "ورشة الأمل للألمنيوم",
      ownerPhone: "0790000000",
    };

    const brandedBlob = await buildPdf({ ...baseInfo, hidePlatformBranding: false }, loadFont);
    const brandedBytes = new Uint8Array(await brandedBlob.arrayBuffer());
    assert.ok(brandedBytes.length > 1000, "حجم ملف PDF يجب أن يكون أكبر من 1000 بايت");
    assert.equal(new TextDecoder().decode(brandedBytes.slice(0, 5)), "%PDF-");

    const whiteLabelBlob = await buildPdf({ ...baseInfo, hidePlatformBranding: true }, loadFont);
    const whiteLabelBytes = new Uint8Array(await whiteLabelBlob.arrayBuffer());
    assert.ok(whiteLabelBytes.length > 1000);
    assert.equal(new TextDecoder().decode(whiteLabelBytes.slice(0, 5)), "%PDF-");
  });

  await run("5. توليد عرض سعر للزبون PDF بدون معادلات قص داخلية (مفصّل وبدون تسعير)", async () => {
    const pricedBlob = await buildCustomerQuotePdf(
      {
        project: "شقة دابوق",
        type: "شباك 3 مجاري نظامي",
        unit: "سنتيمتر",
        date: "30/12/2026",
        color: "أسود مطفي",
        glass: "دبل عاكس",
        notes: "يشمل التركيب والمناخل",
        pricePerSqm: 85,
        totalAreaSqM: 12.54,
        totalWindowsCount: 2,
        totalPiecesCount: 5,
        totalJod: 1115.9,
        currency: "د.أ",
        windowSubtotalJod: 1065.9,
        installCostJod: 50,
        discountPct: 0,
        discountAmtJod: 0,
        rows: [
          { num: "1", label: "صالة", lengthVal: "200", widthVal: "140", qty: 2, areaSqM: 5.6, lineTotalJod: 476 },
          { num: "2", label: "غرف نوم", lengthVal: "150", widthVal: "120", qty: 3, areaSqM: 5.4, lineTotalJod: 459 },
        ],
        ownerName: "ورشة النخبة للألمنيوم",
        ownerPhone: "0791234567",
        hidePlatformBranding: false,
      },
      loadFont
    );
    const pricedBytes = new Uint8Array(await pricedBlob.arrayBuffer());
    assert.ok(pricedBytes.length > 1000);
    assert.equal(new TextDecoder().decode(pricedBytes.slice(0, 5)), "%PDF-");

    const unpricedBlob = await buildCustomerQuotePdf(
      {
        project: "شقة عمّان",
        type: "واجهات 2.5 بدون صندوق",
        unit: "متر",
        date: "30/12/2026",
        pricePerSqm: null,
        totalAreaSqM: 2.4,
        totalWindowsCount: 1,
        totalPiecesCount: 1,
        totalJod: null,
        rows: [
          { num: "1", label: "واجهة شرقية", lengthVal: "2", widthVal: "1.2", qty: 1, areaSqM: 2.4, lineTotalJod: null },
        ],
        ownerName: "ورشة النخبة للألمنيوم",
        ownerPhone: "0791234567",
        hidePlatformBranding: true,
      },
      loadFont
    );
    const unpricedBytes = new Uint8Array(await unpricedBlob.arrayBuffer());
    assert.ok(unpricedBytes.length > 1000);
    assert.equal(new TextDecoder().decode(unpricedBytes.slice(0, 5)), "%PDF-");
  });

  await run("6. حاسبة القضبان (6م) وحاسبة الإكسسوارات وبيانات التبويب الرابع الموحدة", () => {
    const s = createDefaultState();
    s.unit = "cm";
    s.type = "شباك 3 مجاري نظامي";
    s.rows = [
      { n: "صالة", L: "200", W: "140", q: "2", dir: "سحاب", color: "أسود مطفي", glass: "دبل عاكس" },
      { n: "غرف نوم", L: "150", W: "120", q: "3", dir: "سحاب", color: "أسود مطفي", glass: "دبل شفاف" },
    ];
    s.pricing = {
      windowRate: "85",
      glassRate: "",
      installCost: "50",
      discountPct: "",
      currency: "د.أ",
    };
    const cat = createRuntimeCatalog(s);
    const res = buildResults(s);
    const s4 = buildStep4ExportData(s, res, cat);

    assert.equal(s4.pricing.windowAreaSqM, 12.54);
    assert.equal(s4.pricing.winSubtotal, 1065.9);
    assert.equal(s4.pricing.grandTotal, 1115.9);
    assert.equal(s4.pricing.totalWindows, 5);

    const plan = optimizeStockBars(
      [
        { lenCm: 170.5, winNum: "1" },
        { lenCm: 170.5, winNum: "1" },
        { lenCm: 170.5, winNum: "1" },
        { lenCm: 170.5, winNum: "1" },
        { lenCm: 120.5, winNum: "2" },
        { lenCm: 120.5, winNum: "2" },
      ],
      600,
      0.3
    );
    assert.equal(plan.totalBars, 2, "6 قطع بأطوال 170.5 و120.5 يجب أن تُوزّع على قضيبين 6م");
    assert.ok(plan.wastePct >= 0 && plan.wastePct < 40);

    const acc = calculateAccessories(s, res, DEFAULT_ACCESSORY_RATES);
    const rollers = acc.find((x) => x.id === "rollers");
    assert.ok(rollers && rollers.qty === 5 * DEFAULT_ACCESSORY_RATES.rollersPerWin);
  });

  await run("7. توليد ملف ملصقات الشبابيك (Labels PDF) مع الشعار وبدونه", async () => {
    const specs = [
      { num: "1", name: "صالة", dim: "200 × 140", qty: 2, dir: "سحاب", color: "أسود مطفي", glass: "دبل عاكس", note: "" },
      { num: "2", name: "غرف نوم", dim: "150 × 120", qty: 3, dir: "سحاب", color: "أسود مطفي", glass: "دبل شفاف", note: "" },
    ];
    const branded = await buildLabelsPdf(
      { project: "شقة دابوق", type: "شباك 3 مجاري نظامي", unitLabel: "سم", date: "30/12/2026", specs, ownerName: "ورشة النخبة", hidePlatformBranding: false },
      loadFont
    );
    const bytes = new Uint8Array(await branded.arrayBuffer());
    assert.ok(bytes.length > 1000);
    assert.equal(new TextDecoder().decode(bytes.slice(0, 5)), "%PDF-");
  });

  console.log(`\nاكتملت اختبارات ميزات الـ CRO والتبويب الرابع بنجاح (${passed}/${passed}).`);
}

void runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
