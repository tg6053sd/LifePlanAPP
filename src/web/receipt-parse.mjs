// レシートの文字（OCRの結果）から 合計金額・日付・店名 を取り出し、費目を推測する。
// 画面（ブラウザ）とテスト（Node）の両方から使うので、DOM には触らない。

// OCR が入れる日本語の間のすき間を詰め、全角英数字を半角にそろえる
export function normalizeText(text) {
  return String(text ?? "")
    .normalize("NFKC")
    .replace(/[￥¥\\]/g, "¥")
    .split(/\r?\n/)
    .map((l) => l.replace(/(?<=[^\x00-\x7F])[ \t]+(?=[^\x00-\x7F])/g, "").replace(/[ \t]+/g, " ").trim())
    .filter(Boolean)
    .join("\n");
}

// 学習の見出し語（店名・メモ）: 空白や記号を除いて小文字に
export function shopKey(s) {
  return String(s ?? "")
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[\s()（）「」『』【】\[\]・,.、。:：;'"!！?？\-ー_〜~*＊#＃]/g, "")
    .slice(0, 40);
}

// 「1,399」「1.399」(OCRがカンマを点と読むことがある)「1 399」を数に
function toNumber(s) {
  const n = Number(s.replace(/[^\d]/g, ""));
  return Number.isFinite(n) ? n : NaN;
}

const AMOUNT = /¥?\s*(\d{1,3}(?:[,.]\d{3})+(?!\d)|\d{1,7}(?![\d,.]))/g;
const TOTAL_WORDS = /(合計|総計|総合計|お買上|お買い上げ|お買上げ|ご請求|お支払|支払金額|お会計|領収金額|税込計)/;
const NOT_TOTAL = /(小計|対象|お預|預り|預かり|釣|おつり|税等|内税|外税|消費税|ポイント|値引|割引|点数)/;

function amountsIn(line) {
  const out = [];
  for (const m of line.matchAll(AMOUNT)) {
    const after = line.slice(m.index + m[0].length);
    if (/^\s*(点|個|%|コ|ケ)/.test(after)) continue; // 「3点」「8%」は金額ではない
    const n = toNumber(m[1]);
    if (n > 0 && n < 10_000_000) out.push({ n, yen: m[0].includes("¥") || /^\s*円/.test(after) });
  }
  return out;
}

export function findTotal(lines) {
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (!TOTAL_WORDS.test(l) || NOT_TOTAL.test(l.replace(TOTAL_WORDS, ""))) continue;
    const here = amountsIn(l.replace(/.*?(合計|総計|お買上げ?|お買い上げ|ご請求|お支払|支払金額|お会計|領収金額|税込計)/, ""));
    if (here.length) return here.at(-1).n;
    const next = lines[i + 1] && amountsIn(lines[i + 1]);
    if (next?.length) return next.at(-1).n;
  }
  // 「合計」が読めなかったときは、お預り・お釣り以外で ¥ がついた一番大きい金額
  let best = 0;
  for (const l of lines) {
    if (/(お預|預り|預かり|釣|おつり)/.test(l)) continue;
    for (const a of amountsIn(l)) if (a.yen && a.n > best) best = a.n;
  }
  return best || null;
}

export function findDate(lines, today = new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10)) {
  const thisYear = Number(today.slice(0, 4));
  const re = /(令和\s*(\d{1,2})|R\s*(\d{1,2})|(20\d{2})|(\d{2}))\s*[年\/.\-]\s*(\d{1,2})\s*[月\/.\-]\s*(\d{1,2})\s*日?/;
  for (const l of lines) {
    const m = l.match(re);
    if (!m) continue;
    const y = m[2] ? 2018 + Number(m[2]) : m[3] ? 2018 + Number(m[3]) : m[4] ? Number(m[4]) : 2000 + Number(m[5]);
    const mo = Number(m[6]);
    const d = Number(m[7]);
    if (Math.abs(y - thisYear) > 1 || mo < 1 || mo > 12 || d < 1 || d > 31) continue;
    const iso = `${y}-${String(mo).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
    if (iso > today) continue; // 未来の日付は読み間違い
    return iso;
  }
  return null;
}

const SKIP_SHOP = /(領収|レシート|receipt|いらっしゃい|ありがと|毎度|tel|電話|〒|県|都|府|市|区|町|丁目|登録番号|^t\d|\d{2,}[:\-]\d{2}|責|レジ|no\.?\d)/i;

export function findShop(lines) {
  const top = lines.slice(0, 8);
  const ok = (l) => !SKIP_SHOP.test(l) && (l.match(/[A-Za-z぀-ヿ一-鿿]/g)?.length ?? 0) >= 2 && !/^[\d¥\s,.\-:()]+$/.test(l);
  const withShop = top.find((l) => /(店|株式会社|\(株\)|商店|ストア|マート|薬局|クリニック|医院|食堂)/.test(l) && ok(l.replace(/(店|株式会社)/g, "")));
  const name = withShop ?? top.find(ok) ?? "";
  return name.replace(/株式会社|\(株\)/g, "").trim().slice(0, 40);
}

// レシート全体の読み取り結果
export function parseReceipt(text, today) {
  const lines = normalizeText(text).split("\n");
  return { total: findTotal(lines), date: findDate(lines, today), shop: findShop(lines), text: lines.join("\n") };
}

// 学習データが無いときに使う、よくある店・言葉と費目の対応
export const BUILTIN_KEYWORDS = {
  food: ["スーパー", "イオン", "ライフ", "ヤオコー", "マルエツ", "いなげや", "西友", "オーケー", "ベルク", "ベイシア", "成城石井", "業務スーパー", "コープ", "生協", "マミーマート", "とりせん", "カスミ",
    "セブンイレブン", "セブン-イレブン", "ローソン", "ファミリーマート", "ミニストップ", "デイリーヤマザキ", "ニューデイズ",
    "マクドナルド", "スターバックス", "ドトール", "タリーズ", "コメダ", "吉野家", "すき家", "松屋", "ガスト", "サイゼリヤ", "バーミヤン", "くら寿司", "スシロー", "はま寿司", "丸亀製麺", "モスバーガー", "ケンタッキー", "ミスタードーナツ",
    "ベーカリー", "精肉", "青果", "鮮魚", "惣菜", "弁当", "食品", "牛乳", "パン", "野菜", "肉", "卵", "たまご"],
  daily: ["マツモトキヨシ", "マツキヨ", "ウエルシア", "ツルハ", "スギ薬局", "ココカラファイン", "サンドラッグ", "カワチ", "クリエイト", "ドラッグ",
    "ダイソー", "セリア", "キャンドゥ", "ニトリ", "無印良品", "カインズ", "コーナン", "ジョイフル本田", "ホームセンター", "西松屋", "アカチャンホンポ", "バースデイ",
    "ペット", "ティッシュ", "トイレットペーパー", "洗剤", "おむつ"],
  medical: ["病院", "クリニック", "医院", "歯科", "調剤", "処方", "整骨院", "接骨院"],
  transport: ["JR", "Suica", "PASMO", "東武", "つくばエクスプレス", "首都圏新都市鉄道", "東京メトロ", "都営", "タクシー", "バス", "乗車券", "きっぷ", "新幹線"],
  car: ["ENEOS", "エネオス", "出光", "apollostation", "コスモ石油", "シェル", "ガソリン", "レギュラー", "駐車場", "パーキング", "タイムズ", "NEXCO", "オートバックス", "イエローハット", "洗車"],
  clothes: ["ユニクロ", "UNIQLO", "GU", "しまむら", "ZARA", "H&M", "ABCマート", "美容室", "ヘアサロン", "理容", "カット"],
  hobby: ["ゴルフ", "映画", "シネマ", "TOHO", "ゲーム", "カラオケ", "ボウリング", "遊園地", "レジャー", "入場券", "ヨドバシ", "ビックカメラ"],
  education: ["書店", "紀伊國屋", "紀伊国屋", "TSUTAYA", "蔦屋", "ブックオフ", "くもん", "公文", "学習塾", "スクール", "教室"],
  social: ["プレゼント", "ギフト", "花屋", "フラワー", "ケーキ"],
  utility: ["電気料金", "ガス料金", "水道料金", "東京電力", "東京ガス", "京葉ガス"],
  phone: ["ドコモ", "docomo", "ソフトバンク", "SoftBank", "楽天モバイル", "ahamo", "povo", "UQ"],
};

// 英字だけの短い言葉（GU, JR など）は、前後が英字でないときだけ一致とみなす
function contains(hay, key) {
  const i = hay.indexOf(key);
  if (i < 0) return false;
  if (!/^[a-z0-9&]+$/.test(key) || key.length > 4) return true;
  const re = new RegExp(`(^|[^a-z])${key.replace(/[&]/g, "\\&")}([^a-z]|$)`);
  return re.test(hay);
}

/**
 * 費目を推測する。
 * rules: [{ key, categoryId, count }]（夫婦が直した結果から学習したもの）
 * categoryIds: 今使える費目のid
 * 戻り値: { categoryId, reason: "learned" | "keyword", key } または null
 */
export function guessCategory({ shop, text }, rules, categoryIds) {
  const allowed = new Set(categoryIds);
  const shopK = shopKey(shop);
  const all = shopKey(`${shop ?? ""}\n${text ?? ""}`);
  // 1) 学習した店名（店名が一致 → レシートの中に含まれる、の順。長い言葉ほど優先）
  const learned = (rules ?? []).filter((r) => allowed.has(r.categoryId) && r.key?.length >= 2);
  const exact = learned.find((r) => r.key === shopK);
  if (exact) return { categoryId: exact.categoryId, reason: "learned", key: exact.key };
  const hit = learned
    .filter((r) => (shopK && contains(shopK, r.key)) || contains(all, r.key))
    .sort((a, b) => b.key.length - a.key.length || (b.count ?? 0) - (a.count ?? 0))[0];
  if (hit) return { categoryId: hit.categoryId, reason: "learned", key: hit.key };
  // 2) よくある店・言葉。店名に含まれるものを優先し、次にレシート全体で一番多く当たった費目
  const score = {};
  for (const [cat, words] of Object.entries(BUILTIN_KEYWORDS)) {
    if (!allowed.has(cat)) continue;
    for (const w of words) {
      const k = shopKey(w);
      if (shopK && contains(shopK, k)) score[cat] = (score[cat] ?? 0) + 10 + k.length;
      else if (contains(all, k)) score[cat] = (score[cat] ?? 0) + 1;
    }
  }
  const best = Object.entries(score).sort((a, b) => b[1] - a[1])[0];
  return best ? { categoryId: best[0], reason: "keyword" } : null;
}
