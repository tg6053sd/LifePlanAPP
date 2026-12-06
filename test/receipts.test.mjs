import { test } from "node:test";
import assert from "node:assert/strict";

process.env.APP_PASSCODE = "aikotoba";
process.env.OCR_MONTHLY_LIMIT = "50";
delete process.env.TABLE_NAME;
delete process.env.RECEIPT_BUCKET;
const { handler, photosForTest } = await import("../src/server/index.mjs");
const { setOcrClientForTest } = await import("../src/server/ocr.mjs");
const { normalize, matches } = await import("../src/server/receipts.mjs");

const call = async (method, path, { body, token, q } = {}) => {
  const r = await handler({
    rawPath: path,
    queryStringParameters: q,
    headers: token ? { authorization: `Bearer ${token}` } : {},
    requestContext: { http: { method } },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: r.statusCode, data: JSON.parse(r.body) };
};
const login = async (member) => (await call("POST", "/api/login", { body: { member, passcode: "aikotoba" } })).data.token;

let reply;
setOcrClientForTest({
  messages: { create: async () => ({ stop_reason: "end_turn", content: [{ type: "text", text: JSON.stringify(reply) }] }) },
});
const photo = (s) => ({ image: Buffer.from(s).toString("base64"), mediaType: "image/jpeg", thumb: Buffer.from(`${s}-small`).toString("base64") });

test("検索用の文字そろえ（全角・半角、カタカナ・ひらがな、大文字・小文字）", () => {
  assert.equal(normalize("ｷﾞｭｳﾆｭｳ ＡＢＣ"), normalize("ぎゅうにゅうabc"));
  const r = { date: "2026-11-28", total: 1399, store: "ライフ 流山おおたかの森店", items: [{ name: "明治おいしい牛乳" }] };
  assert.ok(matches(r, { words: [normalize("らいふ")] }));
  assert.ok(matches(r, { words: [normalize("牛乳"), normalize("ライフ")] }));
  assert.ok(!matches(r, { words: [normalize("牛乳"), normalize("イオン")] }));
  assert.ok(matches(r, { from: "2026-11-01", to: "2026-11-30", min: 1000, max: 2000 }));
  assert.ok(!matches(r, { from: "2026-12-01" }));
  assert.ok(!matches(r, { max: 1000 }));
});

test("レシートを読むと写真（元と小さい写真）を保存し、読んだ内容と一緒に記録する。支出に記録するとつながる", async () => {
  const t = await login("wife");
  reply = { total: 1399, date: "2026-11-28", store: "ライフ 流山おおたかの森店", category: "food/食料品", payment: "card", items: [{ name: "明治おいしい牛乳", price: 238 }, { name: "食パン", price: 158 }] };
  const r = await call("POST", "/api/receipt", { token: t, body: photo("life") });
  assert.equal(r.status, 200);
  const id = r.data.receiptId;
  const yyyy = id.slice(0, 4);
  const mm = id.slice(4, 6);
  assert.ok(photosForTest.has(`receipts/${yyyy}/${mm}/${id}.jpg`));
  assert.ok(photosForTest.has(`receipts/${yyyy}/${mm}/${id}.thumb.jpg`));

  // まだ支出に記録していなくても、検索で見つかる
  let s = await call("GET", "/api/receipts", { token: t, q: { q: "牛乳 らいふ" } });
  assert.equal(s.data.count, 1);
  assert.equal(s.data.list[0].store, "ライフ 流山おおたかの森店");
  assert.deepEqual(s.data.list[0].hits, ["明治おいしい牛乳"]);
  assert.equal(s.data.list[0].entry, null);
  assert.match(s.data.list[0].thumbUrl, /^data:image\/jpeg;base64,/);

  // 金額を直して支出に記録 → 支出に receiptId、レシートに確定した金額と記録の場所
  const add = await call("POST", "/api/expenses", { token: t, body: { amount: 1299, categoryId: "food", subId: "食料品", memo: "ライフ", date: "2026-11-28", shop: "ライフ 流山おおたかの森店", receiptId: id } });
  assert.equal(add.status, 201);
  assert.equal(add.data.expense.receiptId, id);
  const m = await call("GET", "/api/month", { token: t, q: { m: "2026-11" } });
  assert.equal(m.data.receipts, true);
  assert.equal(m.data.expenses.find((e) => e.id === add.data.expense.id).receiptId, id);
  const one = await call("GET", `/api/receipts/${id}`, { token: t });
  assert.equal(one.data.receipt.total, 1299);
  assert.deepEqual(one.data.receipt.entry, { month: "2026-11", type: "expense", id: add.data.expense.id });
  assert.equal(one.data.receipt.items.length, 2);
  assert.match(one.data.imageUrl, /^data:image\/jpeg;base64,/);

  // 支出の日付を別の月に直すと、レシートの行き先も変わる
  const put = await call("PUT", `/api/expenses/${add.data.expense.id}`, { token: t, q: { m: "2026-11", t: "expense" }, body: { amount: 1299, categoryId: "food", subId: "食料品", memo: "ライフ", date: "2026-12-01" } });
  assert.equal(put.data.expense.receiptId, id);
  assert.deepEqual((await call("GET", `/api/receipts/${id}`, { token: t })).data.receipt.entry, { month: "2026-12", type: "expense", id: add.data.expense.id });

  // 支出を消してもレシートは残る（つながりだけ外れる）
  await call("DELETE", `/api/expenses/${add.data.expense.id}`, { token: t, q: { m: "2026-12" } });
  const left = await call("GET", `/api/receipts/${id}`, { token: t });
  assert.equal(left.status, 200);
  assert.equal(left.data.receipt.entry, null);
});

test("期間・金額・複数の言葉で探す。新しい順に並ぶ", async () => {
  const t = await login("husband");
  reply = { total: 3280, date: "2026-12-02", store: "イオン 流山おおたかの森店", category: "food/食料品", payment: "card", items: [{ name: "牛乳", price: 198 }, { name: "洗剤", price: 398 }] };
  await call("POST", "/api/receipt", { token: t, body: photo("aeon") });
  reply = { total: 550, date: "2026-12-04", store: "セブンイレブン", category: "food/その他食費", payment: "emoney", items: [{ name: "おにぎり", price: 150 }] };
  await call("POST", "/api/receipt", { token: t, body: photo("seven") });

  let s = await call("GET", "/api/receipts", { token: t });
  assert.deepEqual(s.data.list.map((x) => x.date), ["2026-12-04", "2026-12-02", "2026-12-01"]);
  s = await call("GET", "/api/receipts", { token: t, q: { q: "牛乳" } });
  assert.equal(s.data.count, 2);
  s = await call("GET", "/api/receipts", { token: t, q: { q: "牛乳 イオン" } });
  assert.deepEqual(s.data.list.map((x) => x.store), ["イオン 流山おおたかの森店"]);
  s = await call("GET", "/api/receipts", { token: t, q: { from: "2026-12-01", to: "2026-12-31", min: "1300" } });
  assert.deepEqual(s.data.list.map((x) => x.total), [3280]);
  assert.equal(s.data.total, 3280);
});

test("レシートを消すと写真と記録を消し、つながっている支出からも外す", async () => {
  const t = await login("wife");
  reply = { total: 880, date: "2026-12-05", store: "マツモトキヨシ", category: "daily/日用品", payment: "cash", items: [{ name: "歯ブラシ", price: 300 }] };
  const r = await call("POST", "/api/receipt", { token: t, body: photo("matsukiyo") });
  const id = r.data.receiptId;
  const add = await call("POST", "/api/expenses", { token: t, body: { amount: 880, categoryId: "daily", subId: "日用品", date: "2026-12-05", receiptId: id } });
  assert.equal((await call("DELETE", `/api/receipts/${id}`, { token: t })).status, 200);
  assert.equal((await call("GET", `/api/receipts/${id}`, { token: t })).status, 404);
  assert.ok(![...["jpg", "thumb.jpg"]].some((x) => photosForTest.has(`receipts/${id.slice(0, 4)}/${id.slice(4, 6)}/${id}.${x}`)));
  const m = await call("GET", "/api/month", { token: t, q: { m: "2026-12" } });
  const e = m.data.expenses.find((x) => x.id === add.data.expense.id);
  assert.ok(e && !("receiptId" in e));
});

test("知らないレシートidは無視して記録し、おかしなidは404", async () => {
  const t = await login("wife");
  const add = await call("POST", "/api/expenses", { token: t, body: { amount: 100, categoryId: "food", date: "2026-12-05", receiptId: "20261205-deadbeef" } });
  assert.equal(add.status, 201);
  assert.ok(!("receiptId" in add.data.expense));
  assert.equal((await call("GET", "/api/receipts/..%2F", { token: t })).status, 404);
  assert.equal((await call("GET", "/api/receipts/20261205-deadbeef", { token: t })).status, 404);
});

test("見本での確認（save: false）は保存しない", async () => {
  const t = await login("husband");
  reply = { total: 1, date: "2026-12-05", store: "見本", category: "", payment: "", items: [] };
  const before = (await call("GET", "/api/receipts", { token: t })).data.count;
  const r = await call("POST", "/api/receipt", { token: t, body: { ...photo("sample"), save: false } });
  assert.equal(r.status, 200);
  assert.ok(!("receiptId" in r.data));
  assert.equal((await call("GET", "/api/receipts", { token: t })).data.count, before);
});
