import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createDefaultState } from "../src/engine/calc";
import { buildCustomerQuotePdf, buildPdf } from "../src/export/pdf";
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

  await run("5. توليد عرض سعر للزبون PDF بدون معادلات قص داخلية (مع تسعير وبدونه)", async () => {
    const pricedBlob = await buildCustomerQuotePdf(
      {
        project: "فيلا أبو أحمد",
        type: "شباك 3 مجاري نظامي",
        unit: "سنتيمتر",
        date: "29/12/2026",
        color: "أسود مطفي",
        glass: "دبل 24 مم عاكس",
        notes: "يشمل التركيب والمناخل",
        pricePerSqm: 85,
        totalAreaSqM: 3.6,
        totalWindowsCount: 2,
        totalPiecesCount: 2,
        totalJod: 306,
        rows: [
          { num: "1", label: "الصالة", lengthVal: "150", widthVal: "120", qty: 1, areaSqM: 1.8, lineTotalJod: 153 },
          { num: "2", label: "المجلس", lengthVal: "150", widthVal: "120", qty: 1, areaSqM: 1.8, lineTotalJod: 153 },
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
        date: "29/12/2026",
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

  console.log(`\nاكتملت اختبارات ميزات الـ CRO وعرض السعر بنجاح (${passed}/${passed}).`);
}

void runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
