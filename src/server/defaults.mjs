// 予算の初期値（家計簿Excel分析の「12月予算案」より、単位: 円）
// 生活費（group: "living"）は分類（マネーフォワードの大項目）ごと。日々の支出として入力する。
// 固定費（group: "fixed"）は引き落としなど決まった支出。入力は不要。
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
  cash: [30000, "おこずかい"],
  utility: [25000, "冬なので少し多め"],
  phone: [12000, "サブスクを整理"],
};

export const DEFAULT_CATEGORIES = [
  ...CATEGORY_TREE.map((c) => ({ id: c.id, name: c.name, icon: c.icon, group: "living", budget: LIVING[c.id]?.[0] ?? 0, note: LIVING[c.id]?.[1] ?? "" })),
  { id: "loan", name: "ローン返済", icon: "🏠", group: "fixed", kind: "living", budget: 147000, note: "住宅10.4万・車4.3万" },
  { id: "mgmt", name: "管理費・積立金", icon: "🏢", group: "fixed", kind: "living", budget: 42000, note: "" },
  { id: "rental", name: "賃貸物件のローン・管理費", icon: "🔑", group: "fixed", kind: "living", budget: 85000, note: "家賃収入とほぼ相殺" },
  { id: "proptax", name: "固定資産税", icon: "🧾", group: "fixed", kind: "living", budget: 28000, note: "" },
  { id: "insurance", name: "生命保険", icon: "🛡️", group: "fixed", kind: "living", budget: 1000, note: "" },
  { id: "nisa", name: "NISA積立", icon: "📈", group: "fixed", kind: "invest", budget: 100000, note: "" },
];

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
