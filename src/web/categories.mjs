// 分類（大項目）と費目（中項目）。マネーフォワードの家計簿と同じ名前・順番にそろえる
// （出典: サカイさんの家計簿Excel「予算」シート。帰省・税金・ガソリン・高速・立替払い・おこずかい は Excel で追加された費目）。
// 画面（ブラウザ）とサーバー（Node）の両方から使うので、DOM には触らない。
//
// データの形
//   支出:   { categoryId: 分類のid, subId: 費目の名前（MFの中項目そのまま）, payment: 支払方法のid, ... }
//   予算:   BUDGET.categories の生活費の行は「分類」ごと（id = 分類のid）。固定費は BUDGET.fixed に「分類id/費目id」ごと。
//           以前の固定費の行（group: "fixed"）は normalizeBudget で固定費・生活費の予算に移す。
//           v: 2 が付いていれば新しい形（付いていなければ migrateBudget で直す）
//
// id は以前の費目のidをそのまま使う（既存の支出・予算・学習がそのまま使える）。
// 以前の「おこづかい(allowance)」は、Excel と同じく「現金・カード > おこずかい」に移す。

export const CATEGORY_TREE = [
  { id: "food", name: "食費", icon: "🍙", main: "食料品", subs: ["食費", "食料品", "外食", "朝ご飯", "昼ご飯", "夜ご飯", "カフェ", "その他食費"] },
  { id: "daily", name: "日用品", icon: "🧻", main: "日用品", subs: ["日用品", "子育て用品", "ドラッグストア", "おこづかい", "ペット用品", "タバコ", "その他日用品"] },
  { id: "hobby", name: "趣味・娯楽", icon: "⛳", main: "その他趣味・娯楽", subs: ["アウトドア", "ゴルフ", "スポーツ", "映画・音楽・ゲーム", "本", "旅行", "秘密の趣味", "その他趣味・娯楽"] },
  { id: "social", name: "交際費", icon: "🎁", main: "交際費", subs: ["交際費", "飲み会", "プレゼント代", "冠婚葬祭", "その他交際費"] },
  { id: "transport", name: "交通費", icon: "🚃", main: "電車", subs: ["交通費", "電車", "バス", "タクシー", "飛行機", "その他交通費", "帰省"] },
  { id: "clothes", name: "衣服・美容", icon: "👕", main: "衣服", subs: ["衣服", "クリーニング", "美容院・理髪", "化粧品", "アクセサリー", "その他衣服・美容"] },
  { id: "medical", name: "健康・医療", icon: "💊", main: "医療費", subs: ["フィットネス", "ボディケア", "医療費", "薬", "その他健康・医療"] },
  { id: "car", name: "自動車", icon: "🚗", main: "ガソリン", subs: ["自動車ローン", "道路料金", "ガソリン", "駐車場", "車両", "車検・整備", "自動車保険", "その他自動車", "税金", "ガソリン・高速"] },
  { id: "education", name: "教養・教育", icon: "📚", main: "書籍", subs: ["書籍", "新聞・雑誌", "習いごと", "学費", "塾", "その他教養・教育"] },
  { id: "special", name: "特別な支出", icon: "✨", main: "その他特別な支出", subs: ["家具・家電", "住宅・リフォーム", "その他特別な支出", "立替払い"] },
  { id: "cash", name: "現金・カード", icon: "👛", main: "おこずかい", subs: ["ATM引き出し", "カード引き落とし", "電子マネー", "使途不明金", "その他現金・カード", "おこずかい"] },
  { id: "utility", name: "水道・光熱費", icon: "💡", main: "電気代", subs: ["光熱費", "電気代", "ガス・灯油代", "水道代", "その他水道・光熱費"] },
  { id: "phone", name: "通信費", icon: "📱", main: "携帯電話", subs: ["携帯電話", "固定電話", "インターネット", "放送視聴料", "情報サービス", "宅配便・運送", "その他通信費"] },
  { id: "housing", name: "住宅", icon: "🏠", main: "その他住宅", subs: ["住宅", "家賃・地代", "ローン返済", "管理費・積立金", "地震・火災保険", "その他住宅"] },
  { id: "tax", name: "税・社会保障", icon: "🧾", main: "その他税・社会保障", subs: ["所得税・住民税", "年金保険料", "健康保険", "その他税・社会保障", "固定資産税"] },
  { id: "insure", name: "保険", icon: "🛡️", main: "生命保険", subs: ["生命保険", "医療保険", "その他保険"] },
  { id: "other", name: "その他", icon: "📦", main: "雑費", subs: ["仕送り", "事業経費", "事業原価", "事業投資", "寄付金", "雑費", "奨学金", "積立NISA・投信"] },
];

export const PAYMENTS = [
  { id: "card", name: "カード", icon: "💳", label: "クレジットカード" },
  { id: "cash", name: "現金", icon: "💴", label: "現金" },
  { id: "emoney", name: "電子マネー", icon: "📲", label: "電子マネー・QR（Suica・PayPayなど）" },
  { id: "bank", name: "口座", icon: "🏦", label: "口座引き落とし・振込" },
];

const BY_ID = Object.fromEntries(CATEGORY_TREE.map((c) => [c.id, c]));
export const categoryOf = (id) => BY_ID[id] ?? null;
export const isSub = (categoryId, subId) => Boolean(BY_ID[categoryId]?.subs.includes(subId));
export const defaultSub = (categoryId) => BY_ID[categoryId]?.main ?? null;
export const isPayment = (id) => PAYMENTS.some((p) => p.id === id);
export const paymentOf = (id) => PAYMENTS.find((p) => p.id === id) ?? null;

// ---------------- 以前の形（費目1階層）からの移行 ----------------
// 書き込みはしない純粋な関数。サーバーの予算の読み込み・レポートの集計どちらからも呼べる。

// 以前の費目id → 新しい分類id と、その分類で使う費目
const OLD_TO_NEW = { allowance: { categoryId: "cash", subId: "おこずかい" } };

/** 支出1件を新しい形に（すでに新しい形ならそのまま返す） */
export function migrateExpense(e) {
  if (!e) return e;
  const moved = OLD_TO_NEW[e.categoryId];
  // 費目が入っている支出は新しい形（設定画面で足した費目は初期の一覧に無いので、ここで書き換えない）
  if (e.subId != null && !moved) return e.payment === null || isPayment(e.payment) ? e : { ...e, payment: null };
  const categoryId = moved?.categoryId ?? e.categoryId;
  const subId = isSub(categoryId, e.subId) ? e.subId : (moved?.subId ?? defaultSub(categoryId) ?? e.subId ?? null);
  const payment = isPayment(e.payment) ? e.payment : null; // 以前の入力は支払方法が不明
  if (categoryId === e.categoryId && subId === e.subId && payment === (e.payment ?? null)) return e;
  return { ...e, categoryId, subId, payment };
}

/** 費目の学習1件を新しい形に */
export function migrateRule(r) {
  if (!r) return r;
  const moved = OLD_TO_NEW[r.categoryId];
  if (!moved) return r;
  const categoryId = moved?.categoryId ?? r.categoryId;
  return { ...r, categoryId, subId: isSub(categoryId, r.subId) ? r.subId : (moved?.subId ?? null) };
}

// 新しい分類の行（予算0）
const lineFor = (c, budget = 0, note = "") => ({ id: c.id, name: c.name, icon: c.icon, group: "living", budget, note });

/**
 * 予算を新しい形に。生活費の行を分類ごとにそろえ（名前・アイコンはMFに合わせる）、無い分類は予算0で足す。
 * 固定費の行はそのまま。並びは「生活費（MFの順）→ 固定費（今までの順）」。
 */
export function migrateBudget(budget) {
  if (!budget || budget.v >= 2) return budget;
  const old = budget.categories ?? [];
  const living = new Map();
  for (const l of old.filter((x) => x.group !== "fixed")) {
    const id = OLD_TO_NEW[l.id]?.categoryId ?? l.id;
    const prev = living.get(id);
    // おこづかいを「現金・カード」に移すときは、予算を足し合わせる
    living.set(id, prev ? { ...prev, budget: prev.budget + l.budget, note: [prev.note, l.note || l.name].filter(Boolean).join("・") } : { ...l, id, note: l.note || (l.id !== id ? l.name : "") });
  }
  const lines = CATEGORY_TREE.map((c) => {
    const l = living.get(c.id);
    living.delete(c.id);
    return lineFor(c, l?.budget ?? 0, l?.note ?? "");
  });
  // 分類に無い生活費の行（独自に足した行）は消さずに残す
  return { ...budget, v: 2, categories: [...lines, ...living.values(), ...old.filter((x) => x.group === "fixed")] };
}

/** その月の予算と支出をまとめて新しい形に（予算と支出のどちらが古くても可） */
export function migrateMonth(budget, expenses) {
  return { budget: migrateBudget(budget), expenses: (expenses ?? []).map(migrateExpense) };
}

// ---------------- 費目の4区分と、設定画面で変えられる分類・費目 ----------------
// 費目ごとに区分を持つ（ホームは 生活費・固定費・臨時費・投資・立替 に分けて出す。2026-12-05 サカイさん）:
//   living  … 生活費。毎月の予算（分類ごと）で予実を見る
//   fixed   … 固定費。住宅ローン・車のローンなど毎月ほぼ決まった額。毎月の予算（費目ごと）で予実を見る
//   special … 臨時費。帰省・プレゼント・固定資産税など、その月特有の出費。年間予算を月別に割り当て、生活費とは別枠で見る
//   invest  … 投資。収入から生活費・臨時費を引いた余りのうち、投資に回した分
// 区分は支出には保存せず、読むときに費目から決める（費目の区分を変えると過去の支出もその区分で集計される）。
export const KINDS = [
  { id: "living", name: "生活費", short: "生活" },
  { id: "fixed", name: "固定費", short: "固定" },
  { id: "special", name: "臨時費", short: "臨時" },
  { id: "invest", name: "投資", short: "投資" },
];
export const isKind = (k) => KINDS.some((x) => x.id === k);

// 立替の費目（MFの「特別な支出 > 立替払い」）。支出でも収入でもない（2026-12-02 サカイさん）。
// 支出として入れても立替として保存し、以前に支出として入ったものも集計に入れない（区分 "advance" として扱う）
export const ADVANCE_SUB = { categoryId: "special", subId: "立替払い" };
export const isAdvanceSub = (cid, sid) => cid === ADVANCE_SUB.categoryId && sid === ADVANCE_SUB.subId;

// 初期の区分（ここに無い費目は生活費）
const DEFAULT_KINDS = {
  "housing/ローン返済": "fixed",
  "car/自動車ローン": "fixed",
  "transport/帰省": "special",
  "transport/飛行機": "special",
  "social/プレゼント代": "special",
  "social/冠婚葬祭": "special",
  "hobby/旅行": "special",
  "special/家具・家電": "special",
  "special/その他特別な支出": "special",
  "car/車両": "special",
  "special/住宅・リフォーム": "special",
  "car/車検・整備": "special",
  "car/自動車保険": "special",
  "car/税金": "special",
  "tax/固定資産税": "special",
  "other/積立NISA・投信": "invest",
  "other/事業投資": "invest",
};

/**
 * 分類・費目の一覧（設定画面で変えたものは DynamoDB の PK=SETTINGS, SK=TREE に保存）。
 *   { v: 1, cats: [{ id, name, icon, main, deleted?, subs: [{ id, name, kind, deleted? }] }] }
 * 費目の id は、初期の費目は名前そのもの（以前の支出の subId と同じ）、設定画面で足した費目は "n-xxxxxx"。
 * 名前を変えても id は変わらないので、過去の支出はそのまま新しい名前で表示される。
 * 消した分類・費目は deleted を付けて残す（過去の支出の名前を出すため。入力の選択肢には出さない）。
 */
export function defaultTree() {
  return upgradeKinds(pruneTree({
    v: 1,
    cats: CATEGORY_TREE.map((c) => ({
      id: c.id,
      name: c.name,
      icon: c.icon,
      main: c.main,
      subs: c.subs.map((n) => ({ id: n, name: n, kind: DEFAULT_KINDS[`${c.id}/${n}`] ?? "living" })),
    })),
  }));
}

// あとから臨時費にした費目（2026-12-01 サカイさん: 車の購入・その他特別な支出は臨時費で見る）。
// 保存済みの一覧にも1回だけ当てる（kindsV を付ける。その後に設定画面で生活費へ戻したものは変えない）
// 2026-12-05 サカイさん: 住宅ローン・車のローンは固定費（MFでは車のローンも「住宅 > ローン返済」に入っている）
const KIND_UPDATES = [
  { v: 1, set: { "car/車両": "special", "special/その他特別な支出": "special" } },
  { v: 2, set: { "housing/ローン返済": "fixed", "car/自動車ローン": "fixed" } },
];
export const KINDS_VERSION = KIND_UPDATES.at(-1).v;
export function upgradeKinds(tree) {
  if (!tree?.cats) return tree;
  const todo = KIND_UPDATES.filter((u) => u.v > (tree.kindsV ?? 0));
  if (!todo.length) return tree;
  const set = Object.assign({}, ...todo.map((u) => u.set));
  const cats = tree.cats.map((c) => ({ ...c, subs: c.subs.map((x) => (set[`${c.id}/${x.id}`] ? { ...x, kind: set[`${c.id}/${x.id}`] } : x)) }));
  return { ...tree, kindsV: KINDS_VERSION, cats };
}

// 家計簿Excelの「予実」（2026年1〜10月）で実績が無かった費目（2026-12-01 サカイさんの依頼で入力の一覧から外す）。
// ただし予算を立てている費目（帰省・車検・整備・自動車保険・自動車の税金）と、固定資産税は残す。
// 消すときは deleted を付けるだけなので、過去の支出の名前は出るし、設定画面からいつでも足し直せる。
export const UNUSED_SUBS = {
  food: ["朝ご飯", "昼ご飯", "夜ご飯", "カフェ"],
  daily: ["おこづかい", "タバコ", "その他日用品"],
  hobby: ["アウトドア", "スポーツ", "本", "秘密の趣味"],
  social: ["交際費", "冠婚葬祭", "その他交際費"],
  transport: ["交通費", "バス", "飛行機", "その他交通費"],
  clothes: ["アクセサリー", "その他衣服・美容"],
  medical: ["フィットネス", "ボディケア", "薬", "その他健康・医療"],
  car: ["自動車ローン", "その他自動車", "ガソリン・高速"],
  education: ["新聞・雑誌", "塾", "その他教養・教育"],
  special: ["住宅・リフォーム"],
  cash: ["ATM引き出し", "カード引き落とし", "使途不明金", "その他現金・カード"],
  utility: ["光熱費", "その他水道・光熱費"],
  phone: ["固定電話", "宅配便・運送", "その他通信費"],
  housing: ["住宅", "家賃・地代", "地震・火災保険", "その他住宅"],
  tax: ["所得税・住民税", "年金保険料", "健康保険"],
  insure: ["医療保険"],
  other: ["仕送り", "事業経費", "事業原価", "雑費"],
};

/**
 * 実績の無い費目を一覧から外す（1回だけ。pruned を付けて、その後に設定画面で足し直したものは消さない）。
 * 名前を変えた費目・設定画面で足した費目はそのまま。分類の「いつもの費目」が消えたら、残った生活費の費目の先頭にする。
 */
export function pruneTree(tree) {
  if (!tree?.cats || tree.pruned) return tree;
  const cats = tree.cats.map((c) => {
    const drop = new Set(UNUSED_SUBS[c.id] ?? []);
    const subs = c.subs.map((x) => (drop.has(x.id) && x.name === x.id && !x.deleted ? { ...x, deleted: true } : x));
    const live = subs.filter((x) => !x.deleted);
    if (!live.length) return c; // 全部消えるなら触らない
    const main = live.some((x) => x.id === c.main) ? c.main : (live.find((x) => x.kind === "living") ?? live[0]).id;
    return { ...c, main, subs };
  });
  return { ...tree, pruned: true, cats };
}

/** 分類・費目の一覧から、引きやすい形を作る（画面とサーバーの両方で使う） */
export function treeIndex(tree) {
  const all = (tree?.cats?.length ? tree : defaultTree()).cats;
  const byId = new Map(all.map((c) => [c.id, c]));
  const subOf = (cid, sid) => byId.get(cid)?.subs.find((s) => s.id === sid) ?? null;
  const active = all.filter((c) => !c.deleted).map((c) => ({ ...c, subs: c.subs.filter((s) => !s.deleted) }));
  const activeById = new Map(active.map((c) => [c.id, c]));
  return {
    all,
    cats: active,
    cat: (id) => byId.get(id) ?? null,
    activeCat: (id) => activeById.get(id) ?? null,
    sub: subOf,
    isSub: (cid, sid) => Boolean(activeById.get(cid)?.subs.some((s) => s.id === sid)),
    // 分類のいつもの費目（MFの代表の費目 → 先頭の生活費の費目 → 先頭の費目）
    defaultSub: (cid) => {
      const c = activeById.get(cid);
      if (!c) return null;
      const living = (s) => s.kind === "living";
      return (c.subs.find((s) => s.id === c.main && living(s)) ?? c.subs.find(living) ?? c.subs.find((s) => s.id === c.main) ?? c.subs[0])?.id ?? null;
    },
    kindOf: (cid, sid) => (isAdvanceSub(cid, sid) ? "advance" : subOf(cid, sid)?.kind ?? "living"),
    subName: (cid, sid) => subOf(cid, sid)?.name ?? sid ?? "",
    // 生活費の予算の行を持つ分類（生活費の費目が1つでもある分類）
    hasLiving: (c) => c.subs.some((s) => !s.deleted && s.kind === "living"),
    // 固定費の費目（"分類id/費目id" の一覧。予算は費目ごと）
    fixedKeys: () => active.flatMap((c) => c.subs.filter((s) => s.kind === "fixed").map((s) => `${c.id}/${s.id}`)),
  };
}

/**
 * 月の予算を、今の分類・費目にそろえる（読むたびに行う。書き込みはしない）。
 * - 生活費の行: 生活費の費目がある分類ごと（名前・アイコンは設定に合わせる）。新しい分類は予算0で足す
 * - 消した分類・生活費の費目が無くなった分類の行は外す（設定に無い独自の行は残す）
 * - 固定費の予算（fixed: {"分類id/費目id": 円}）は、今の固定費の費目ごとにそろえる（無い費目は0）
 * - 以前（2026-11-30まで）の「固定費・積立」の行（group: "fixed"）は、行き先の費目が固定費ならその費目の固定費の予算へ、
 *   生活費ならその分類の生活費の予算に足す。行き先の費目が臨時費・投資のもの（固定資産税・NISA積立・賃貸物件）と、投資の行は外す
 */
export function normalizeBudget(budget, ix) {
  if (!budget) return budget;
  const lines = budget.categories ?? [];
  const stored = new Map(lines.filter((l) => l.group !== "fixed").map((l) => [l.id, { ...l }]));
  const add = new Map(); // 分類id → { budget, names }
  const fixedAdd = {};
  for (const l of lines.filter((l) => l.group === "fixed")) {
    const t = fixedTarget(l, ix);
    if (!t) continue;
    if (t.fixed) {
      fixedAdd[t.fixed] = (fixedAdd[t.fixed] ?? 0) + l.budget;
      continue;
    }
    const cid = t.cid;
    const a = add.get(cid) ?? { budget: 0, names: [] };
    a.budget += l.budget;
    if (l.budget) a.names.push(l.name);
    add.set(cid, a);
  }
  const living = ix.cats.filter(ix.hasLiving).map((c) => {
    const l = stored.get(c.id);
    const a = add.get(c.id);
    const note = [l?.note, a?.names.length ? `${a.names.join("・")}込み` : ""].filter(Boolean).join("・").slice(0, 60);
    return { id: c.id, name: c.name, icon: c.icon, group: "living", budget: (l?.budget ?? 0) + (a?.budget ?? 0), note };
  });
  const custom = [...stored.values()].filter((l) => !ix.cat(l.id));
  const fixed = Object.fromEntries(ix.fixedKeys().map((key) => [key, (budget.fixed?.[key] ?? 0) + (fixedAdd[key] ?? 0)]));
  return { ...budget, v: 4, categories: [...living, ...custom], fixed };
}

// 以前の固定費の行 → 行き先の費目（初期の行）。それ以外の行は、名前が同じ費目 → 「その他」へ
const FIXED_TO = { loan: "housing/ローン返済", mgmt: "housing/管理費・積立金", rental: "other/事業投資", proptax: "tax/固定資産税", insurance: "insure/生命保険", nisa: "other/積立NISA・投信" };
function fixedTarget(l, ix) {
  if (l.kind === "invest" || l.id === "nisa") return null;
  let [cid, sid] = (FIXED_TO[l.id] ?? "").split("/");
  if (!cid) {
    const c = ix.cats.find((c) => c.subs.some((x) => x.name === l.name));
    [cid, sid] = c ? [c.id, c.subs.find((x) => x.name === l.name).id] : ["other", null];
  }
  if (sid && ix.isSub(cid, sid) && ix.kindOf(cid, sid) === "fixed") return { fixed: `${cid}/${sid}` };
  if (sid && ix.sub(cid, sid) && ix.kindOf(cid, sid) !== "living") return null; // 臨時費・投資の費目は生活費の予算に入れない
  const c = ix.activeCat(cid);
  return c && ix.hasLiving(c) ? { cid } : null;
}

/**
 * 1か月の支出を4区分に分けて集計する（画面とサーバーで同じ計算をする）
 * 戻り値: { living: {分類id: 円}, fixed/special/invest: {"分類/費目": 円}, livingTotal, fixedTotal, specialTotal, investTotal }
 */
export function splitByKind(expenses, ix) {
  const out = { living: {}, fixed: {}, special: {}, invest: {}, livingTotal: 0, fixedTotal: 0, specialTotal: 0, investTotal: 0 };
  for (const e of expenses ?? []) {
    const kind = ix.kindOf(e.categoryId, e.subId);
    if (kind === "advance") continue; // 立替は数えない
    if (!(`${kind}Total` in out)) continue;
    if (kind === "living") out.living[e.categoryId] = (out.living[e.categoryId] ?? 0) + e.amount;
    else {
      const k = `${e.categoryId}/${e.subId ?? ""}`;
      out[kind][k] = (out[kind][k] ?? 0) + e.amount;
    }
    out[`${kind}Total`] += e.amount;
  }
  return out;
}

/** 生活費の予算の合計（normalizeBudget のあとの予算。固定費の行はもう無い） */
export function budgetTotal(budget) {
  return (budget?.categories ?? []).filter((l) => l.group !== "fixed").reduce((a, l) => a + l.budget, 0);
}

/** 固定費の予算の合計（normalizeBudget のあとの予算） */
export function fixedBudgetTotal(budget) {
  return Object.values(budget?.fixed ?? {}).reduce((a, v) => a + v, 0);
}
