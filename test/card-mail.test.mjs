import { test } from "node:test";
import assert from "node:assert/strict";

process.env.APP_PASSCODE = "aikotoba";
delete process.env.TABLE_NAME;
const { handler } = await import("../src/server/index.mjs");
const { parseCardMail } = await import("../src/web/card-mail.mjs");
const { cardKey } = await import("../src/server/auth.mjs");

const call = async (method, path, { body, token, q, headers = {} } = {}) => {
  const r = await handler({
    rawPath: path,
    queryStringParameters: q,
    headers: { host: "example.lambda-url.ap-northeast-1.on.aws", ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers },
    requestContext: { http: { method } },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: r.statusCode, data: JSON.parse(r.body) };
};
const login = async (member) => (await call("POST", "/api/login", { body: { member, passcode: "aikotoba" } })).data.token;
const send = (mails, by = "husband", key = cardKey()) => call("POST", "/api/card-mail", { body: { by, mails }, headers: { "x-card-key": key } });

// 架空の例（実在の明細ではない）
const mailNow = (date, shop, amount, kind = "買物") => `テスト 様

いつも三井住友カードをご利用いただきありがとうございます。
お客様のカードご利用内容をお知らせいたします。

ご利用カード：三井住友カード

◇利用日：${date} 12:34
◇利用先：${shop}
◇利用取引：${kind}
◇利用金額：${amount}円

ご利用内容について、万が一身に覚えのない場合は…`;

test("いまの形のメールを読む（全角・カンマ・取消）", () => {
  assert.deepEqual(parseCardMail({ subject: "ご利用のお知らせ【三井住友カード】", body: mailNow("２０３１／０１／０５", "テストマート", "１，２３４") }), [{ date: "2031-01-05", shop: "テストマート", amount: 1234 }]);
  assert.deepEqual(parseCardMail({ subject: "ご利用のお知らせ", body: mailNow("2031/01/06", "テスト書店", "500", "取消") }), [{ date: "2031-01-06", shop: "テスト書店", amount: -500 }]);
  const store = mailNow("2031/01/07", "x", "1").replace("◇利用先：x", "◇ご利用先店名：テストカフェ");
  assert.equal(parseCardMail({ body: store })[0].shop, "テストカフェ");
});

test("以前の1行の形と、複数件のメールを読む", () => {
  const body = `ご利用カード：三井住友カード
◇ご利用日時：2031/02/01 10:00 テストストア 3,300円
◇ご利用日時：2031/02/02 11:00 テスト交通 220円`;
  assert.deepEqual(parseCardMail({ body }), [
    { date: "2031-02-01", shop: "テストストア", amount: 3300 },
    { date: "2031-02-02", shop: "テスト交通", amount: 220 },
  ]);
  assert.deepEqual(parseCardMail({ body: "関係ないメールです" }), []);
});

test("鍵が無い・違うと受け取らない", async () => {
  assert.equal((await send([], "husband", "wrong")).status, 401);
  assert.equal((await call("POST", "/api/card-mail", { body: { mails: [] } })).status, 401);
});

test("メールから支出を記録し、同じメールは二度入れない（消しても復活しない）", async () => {
  const r = await send([{ id: "m1", subject: "ご利用のお知らせ", body: mailNow("2031/03/01", "セブンイレブン", "450") }]);
  assert.equal(r.status, 200);
  assert.equal(r.data.added, 1);
  const t = await login("husband");
  let m = await call("GET", "/api/month", { token: t, q: { m: "2031-03" } });
  const e = m.data.expenses[0];
  assert.equal(e.src, "card");
  assert.equal(e.payment, "card");
  assert.equal(e.memo, "セブンイレブン");
  assert.equal(e.amount, 450);
  assert.equal(e.by, "husband");
  assert.notEqual(e.categoryId, "other"); // よくある店は費目が決まる

  assert.equal((await send([{ id: "m1", subject: "ご利用のお知らせ", body: mailNow("2031/03/01", "セブンイレブン", "450") }])).data.already, 1);
  await call("DELETE", `/api/expenses/${e.id}`, { token: t, q: { m: "2031-03" } });
  assert.equal((await send([{ id: "m1", subject: "x", body: mailNow("2031/03/01", "セブンイレブン", "450") }])).data.added, 0);
  m = await call("GET", "/api/month", { token: t, q: { m: "2031-03" } });
  assert.equal(m.data.expenses.length, 0);
});

test("分からない店は「その他」に印つきで入れ、直すと印が消えて次から覚えた費目になる", async () => {
  await send([{ id: "m2", subject: "x", body: mailNow("2031/04/02", "ナゾノミセ", "2,000") }], "wife");
  const t = await login("husband");
  let m = await call("GET", "/api/month", { token: t, q: { m: "2031-04" } });
  const e = m.data.expenses[0];
  assert.equal(e.categoryId, "other");
  assert.equal(e.check, true);
  assert.equal(e.by, "wife");
  const put = await call("PUT", `/api/expenses/${e.id}`, { token: t, q: { m: "2031-04", t: "expense" }, body: { amount: 2000, categoryId: "hobby", subId: "ゴルフ", payment: "card", memo: "ナゾノミセ", date: "2031-04-02" } });
  assert.equal(put.status, 200);
  assert.equal(put.data.expense.check, undefined);
  assert.equal(put.data.expense.src, "card");
  await send([{ id: "m3", subject: "x", body: mailNow("2031/04/09", "ナゾノミセ", "3,000") }]);
  m = await call("GET", "/api/month", { token: t, q: { m: "2031-04" } });
  const next = m.data.expenses.find((x) => x.amount === 3000);
  assert.equal(next.categoryId, "hobby");
  assert.equal(next.subId, "ゴルフ");
});

test("同じ日・同じ金額をアプリで入力済みなら入れない。読めないメールは設定画面に出す", async () => {
  const t = await login("wife");
  await call("POST", "/api/expenses", { token: t, body: { amount: 980, categoryId: "food", date: "2031-05-03" } });
  const r = await send([
    { id: "m4", subject: "x", body: mailNow("2031/05/03", "テストスーパー", "980") },
    { id: "m5", at: "2031-05-03T01:00:00.000Z", subject: "ご利用のお知らせ（形が違う）", body: "読めない本文" },
  ]);
  assert.equal(r.data.manual, 1);
  assert.equal(r.data.unread, 1);
  const p = await login("husband");
  const s = await call("GET", "/api/card-setup", { token: p });
  assert.equal(s.status, 200);
  assert.equal(s.data.status.unread[0].subject, "ご利用のお知らせ（形が違う）");
  assert.ok(s.data.script.includes(cardKey()));
  assert.ok(s.data.script.includes("https://example.lambda-url.ap-northeast-1.on.aws/"));
  assert.equal((await call("GET", "/api/card-setup", { token: t })).status, 403);
});

test("マネーフォワードの取り込みは、カード通知で入った同じ日・同じ金額の明細を入れない", async () => {
  await send([{ id: "m6", subject: "x", body: mailNow("2031/06/10", "セブンイレブン", "700") }]);
  const p = await login("husband");
  const rec = (mfId, amount, date = "2031-06-10") => ({ mfId, date, calc: true, transfer: false, content: "セブンイレブン", amount: -amount, inst: "三井住友カード", major: "食費", minor: "食料品", memo: "" });
  const records = [rec("a1", 700), rec("a2", 700), rec("a3", 1200)];
  const chk = await call("POST", "/api/import", { token: p, body: { step: "check", records } });
  assert.equal(chk.data.months[0].card, 1);
  const ap = await call("POST", "/api/import", { token: p, body: { step: "apply", months: ["2031-06"], records } });
  assert.equal(ap.data.months[0].added, 2);
  const m = await call("GET", "/api/month", { token: p, q: { m: "2031-06" } });
  assert.equal(m.data.expenses.length, 3);
});
