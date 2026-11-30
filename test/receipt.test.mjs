import { test } from "node:test";
import assert from "node:assert/strict";
import { parseReceipt, guessCategory, guessPayment, shopKey } from "../src/web/receipt-parse.mjs";

const ids = ["food", "daily", "hobby", "social", "transport", "clothes", "medical", "car", "education"];

// iPhoneで撮った写真をTesseract.jsで読んだときの実際の出力に近い形（文字の間にすき間、¥が\、カンマが点）
const life = `ライ フ 流山 お お た か の 森 店
千葉 県 流山 市 お お た か の 森 南 1-2.3
TEL 04-7100-1234
領収 証
2026 年 11 月 28 日 ( 土 ) 18:42
牛乳 \\238
た ま ご 10 個 _ \\268
小計 \\1,296
(8% 対 象 \\1,296)
合計 \\1.399
お 預り \\2,000
お 釣り \\601
内 消費 税 等 \\103`;

test("スーパーのレシート: 合計・日付・店名を読む", () => {
  const r = parseReceipt(life, "2026-11-30");
  assert.equal(r.total, 1399);
  assert.equal(r.date, "2026-11-28");
  assert.equal(r.shop, "ライフ流山おおたかの森店");
  assert.deepEqual(guessCategory(r, [], ids), { categoryId: "food", subId: "食料品", reason: "keyword" });
  assert.equal(guessPayment(life), "cash");
});

test("コンビニ: 「合計 3点 ¥1,234」から点数でなく金額をとる", () => {
  const r = parseReceipt("セブン-イレブン\n流山おおたかの森店\n2026/11/29 7:58\nおにぎり ¥150\n合計 3点 ¥1,234\nお預り ¥2,000", "2026-11-30");
  assert.equal(r.total, 1234);
  assert.equal(r.date, "2026-11-29");
  assert.deepEqual(guessCategory(r, [], ids), { categoryId: "food", subId: "その他食費", reason: "keyword" });
});

test("合計の金額が次の行にある・全角数字・令和", () => {
  const r = parseReceipt("ウエルシア 流山店\n令和8年11月3日\nお買上計\n￥２，９８０\nお釣り ¥20", "2026-11-30");
  assert.equal(r.total, 2980);
  assert.equal(r.date, "2026-11-03");
  assert.equal(guessCategory(r, [], ids).categoryId, "daily");
});

test("「合計」が読めないときは ¥ つきの一番大きい金額（お預り・お釣りは除く）", () => {
  const r = parseReceipt("ENEOS\nレギュラー 30.5L\n¥5,490\nお預り ¥10,000", "2026-11-30");
  assert.equal(r.total, 5490);
  assert.equal(guessCategory(r, [], ids).categoryId, "car");
});

test("未来の日付や読み間違いの日付は使わない", () => {
  assert.equal(parseReceipt("2026年414月28日\n合計 ¥100", "2026-11-30").date, null);
  assert.equal(parseReceipt("2026/12/24\n合計 ¥100", "2026-11-30").date, null);
});

test("学習した費目がよくある店の判定より優先される", () => {
  const r = parseReceipt(life, "2026-11-30");
  const rules = [{ key: "ライフ", categoryId: "daily", subId: "子育て用品", count: 1 }];
  assert.deepEqual(guessCategory(r, rules, ids), { categoryId: "daily", subId: "子育て用品", reason: "learned", key: "ライフ" });
  // 費目を覚える前の学習（subId なし）は分類だけ
  assert.equal(guessCategory(r, [{ key: "ライフ", categoryId: "daily" }], ids).subId, null);
  // 今は使っていない費目に覚えていたら無視
  assert.equal(guessCategory(r, [{ key: "ライフ", categoryId: "gone" }], ids).reason, "keyword");
  // メモだけ（手入力）でも判定できる
  assert.equal(guessCategory({ shop: "ライフ", text: "" }, rules, ids).categoryId, "daily");
});

test("短い英字は単語として一致したときだけ（GU と GUITAR を区別）", () => {
  assert.equal(guessCategory({ shop: "GU 流山店", text: "" }, [], ids).categoryId, "clothes");
  assert.equal(guessCategory({ shop: "GUITAR SHOP", text: "" }, [], ids), null);
});

test("shopKey は空白・記号・全角半角の違いをそろえる", () => {
  assert.equal(shopKey("ｾﾌﾞﾝ-イレブン　流山店"), shopKey("セブンイレブン流山店"));
});

test("支払方法をレシートの言葉から推測する", () => {
  assert.equal(guessPayment("合計 ¥1,000\nクレジット ¥1,000\nVISA ****1234"), "card");
  assert.equal(guessPayment("合計 ¥500\n交通系電子マネー ¥500\nSuica残高 ¥1,200"), "emoney");
  assert.equal(guessPayment("合計 ¥800\nお預り ¥1,000\nお釣り ¥200"), "cash");
  assert.equal(guessPayment("合計 ¥800"), null);
});
