// 予算の初期値（家計簿Excel分析の「12月予算案」より、単位: 円）
// group: "living" = 日々の支出として入力する費目 / "fixed" = 引き落としなど決まった支出
export const DEFAULT_CATEGORIES = [
  { id: "food", name: "食費", icon: "🍙", group: "living", budget: 100000, note: "食料品6.5万・外食2.0万・コンビニ等1.5万" },
  { id: "daily", name: "日用品・子育て・ペット", icon: "🧻", group: "living", budget: 50000, note: "日用品2.0万・子育て2.0万・ペット1.0万" },
  { id: "hobby", name: "趣味・娯楽", icon: "⛳", group: "living", budget: 30000, note: "ゴルフ1.0万・レジャー1.5万・映画ゲーム0.5万" },
  { id: "social", name: "交際費", icon: "🎁", group: "living", budget: 60000, note: "クリスマス4.0万・誕生日1.5万・飲み会0.5万" },
  { id: "transport", name: "交通費", icon: "🚃", group: "living", budget: 110000, note: "電車3.0万・年末の帰省8.0万" },
  { id: "clothes", name: "衣服・美容", icon: "👕", group: "living", budget: 20000, note: "" },
  { id: "medical", name: "健康・医療", icon: "💊", group: "living", budget: 5000, note: "" },
  { id: "car", name: "自動車", icon: "🚗", group: "living", budget: 10000, note: "高速・ガソリン・駐車場" },
  { id: "education", name: "教養・教育", icon: "📚", group: "living", budget: 25000, note: "子ども関係は削らない" },
  { id: "special", name: "特別な支出", icon: "✨", group: "living", budget: 20000, note: "家具・家電は買わない月に" },
  { id: "utility", name: "水道光熱費", icon: "💡", group: "living", budget: 25000, note: "冬なので少し多め" },
  { id: "phone", name: "通信費", icon: "📱", group: "living", budget: 12000, note: "サブスクを整理" },
  { id: "allowance", name: "おこづかい", icon: "👛", group: "living", budget: 30000, note: "" },
  { id: "loan", name: "ローン返済", icon: "🏠", group: "fixed", budget: 147000, note: "住宅10.4万・車4.3万" },
  { id: "mgmt", name: "管理費・積立金", icon: "🏢", group: "fixed", budget: 42000, note: "" },
  { id: "rental", name: "賃貸物件のローン・管理費", icon: "🔑", group: "fixed", budget: 85000, note: "家賃収入とほぼ相殺" },
  { id: "proptax", name: "固定資産税", icon: "🧾", group: "fixed", budget: 28000, note: "" },
  { id: "insurance", name: "生命保険", icon: "🛡️", group: "fixed", budget: 1000, note: "" },
  { id: "nisa", name: "NISA積立", icon: "📈", group: "fixed", budget: 100000, note: "" },
];

export const MEMBERS = {
  husband: { id: "husband", name: "パパ", admin: true },
  wife: { id: "wife", name: "ママ", admin: false },
};
