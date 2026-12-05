// 予算の初期値（家計簿Excel分析の「12月予算案」より、単位: 円）
// 生活費（group: "living"）は分類（マネーフォワードの大項目）ごと。日々の支出として入力する。
// 固定費（group ではなく BUDGET.fixed）は費目ごと。住宅ローン・車のローン（MFではどちらも 住宅 > ローン返済）は固定費（2026-12-05）。
// 管理費・保険は初期値では生活費（設定画面の「分類・費目」で費目ごとに区分を変えられる）。
import { CATEGORY_TREE } from "../web/categories.mjs";

const LIVING = {
  food: [100000, "食料品6.5万・外食2.0万・コンビニ等1.5万"],
  daily: [50000, "日用品2.0万・子育て2.0万・ペット1.0万"],
  hobby: [30000, "ゴルフ1.0万・レジャー1.5万・映画ゲーム0.5万"],
  social: [60000, "クリスマス4.0万・誕生日1.5万・飲み会0.5万"],
  transport: [110000, "電車3.0万・年末の帰省8.0万"],
  clothes: [20000, ""],
  medical: [5000, ""],
  car: [10000, "高速・ガソリン・駐車場"],
  education: [25000, "子ども関係は削らない"],
  special: [20000, "家具・家電は買わない月に"],
  housing: [42000, "管理費4.2万"],
  insure: [1000, "生命保険"],
  cash: [30000, "おこずかい"],
  utility: [25000, "冬なので少し多め"],
  phone: [12000, "サブスクを整理"],
};

export const DEFAULT_CATEGORIES = [
  ...CATEGORY_TREE.map((c) => ({ id: c.id, name: c.name, icon: c.icon, group: "living", budget: LIVING[c.id]?.[0] ?? 0, note: LIVING[c.id]?.[1] ?? "" })),
];

// 固定費の予算の初期値（費目ごと）
export const DEFAULT_FIXED = { "housing/ローン返済": 147000 }; // 住宅ローン10.4万・車のローン4.3万

export const MEMBERS = {
  husband: { id: "husband", name: "パパ", admin: true },
  wife: { id: "wife", name: "ママ", admin: false },
};

// 収入の初期の行（金額はパパが設定画面で入れる）
export const DEFAULT_INCOME = [
  { id: "salary", name: "給与", icon: "💼" },
  { id: "bonus", name: "賞与", icon: "🎉" },
  { id: "rent", name: "家賃収入", icon: "🔑" },
  { id: "other", name: "その他の収入", icon: "➕" },
];
