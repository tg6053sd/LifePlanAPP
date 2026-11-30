import { test } from "node:test";
import assert from "node:assert/strict";

process.env.APP_PASSCODE = "aikotoba";
process.env.OCR_MONTHLY_LIMIT = "3";
delete process.env.TABLE_NAME;
const { handler } = await import("../src/server/index.mjs");
const { setOcrClientForTest } = await import("../src/server/ocr.mjs");

const call = async (method, path, { body, token, q } = {}) => {
  const r = await handler({
    rawPath: path,
    queryStringParameters: q,
    headers: token ? { authorization: `Bearer ${token}` } : {},
    requestContext: { http: { method } },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: r.statusCode, data: r.headers["content-type"].includes("json") ? JSON.parse(r.body) : r.body };
};
const login = async (member) => (await call("POST", "/api/login", { body: { member, passcode: "aikotoba" } })).data.token;

test("画面のファイルを返す", async () => {
  const r = await call("GET", "/");
  assert.equal(r.status, 200);
  assert.ok(Buffer.from(r.data, "base64").toString().includes("わが家の予算"));
});

test("合言葉が違うとログインできない", async () => {
  assert.equal((await call("POST", "/api/login", { body: { member: "wife", passcode: "x" } })).status, 401);
  assert.equal((await call("GET", "/api/month", { token: "bad.token" })).status, 401);
});

test("12月の予算は初期値（生活費49.7万・固定費40.3万）で始まる", async () => {
  const t = await login("wife");
  const { data } = await call("GET", "/api/month", { token: t, q: { m: "2026-12" } });
  const sum = (g) => data.budget.categories.filter((c) => c.group === g).reduce((a, c) => a + c.budget, 0);
  assert.equal(sum("living"), 497000);
  assert.equal(sum("fixed"), 403000);
});

test("支出の追加・一覧・削除", async () => {
  const t = await login("wife");
  const add = await call("POST", "/api/expenses", { token: t, body: { amount: 1280, categoryId: "food", memo: "スーパー", date: "2026-12-03" } });
  assert.equal(add.status, 201);
  assert.equal(add.data.month, "2026-12");
  let m = await call("GET", "/api/month", { token: t, q: { m: "2026-12" } });
  assert.equal(m.data.expenses.length, 1);
  assert.equal(m.data.expenses[0].by, "wife");
  assert.equal((await call("DELETE", `/api/expenses/${add.data.expense.id}`, { token: t, q: { m: "2026-12" } })).status, 200);
  m = await call("GET", "/api/month", { token: t, q: { m: "2026-12" } });
  assert.equal(m.data.expenses.length, 0);
});

test("不正な入力は断る", async () => {
  const t = await login("wife");
  assert.equal((await call("POST", "/api/expenses", { token: t, body: { amount: 0, categoryId: "food" } })).status, 400);
  assert.equal((await call("POST", "/api/expenses", { token: t, body: { amount: 100, categoryId: "nope" } })).status, 400);
});

test("予算の変更はパパだけ。翌月は前月の予算をコピー", async () => {
  const wife = await login("wife");
  const me = await login("husband");
  const { data } = await call("GET", "/api/month", { token: me, q: { m: "2027-01" } });
  const categories = data.budget.categories.map((c) => (c.id === "food" ? { ...c, budget: 90000 } : c));
  assert.equal((await call("PUT", "/api/budget", { token: wife, body: { month: "2027-01", categories } })).status, 403);
  assert.equal((await call("PUT", "/api/budget", { token: me, body: { month: "2027-01", categories } })).status, 200);
  const feb = await call("GET", "/api/month", { token: wife, q: { m: "2027-02" } });
  assert.equal(feb.data.budget.categories.find((c) => c.id === "food").budget, 90000);
});

test("費目を選んで記録すると、メモの店名と費目を覚える（直したら新しい費目に）", async () => {
  const t = await login("wife");
  const add = (categoryId) =>
    call("POST", "/api/expenses", { token: t, body: { amount: 500, categoryId, memo: "カフェ ことり", shop: "Cafe ことり 流山店", date: "2026-12-05" } });
  await add("food");
  let rules = (await call("GET", "/api/month", { token: t, q: { m: "2026-12" } })).data.rules;
  assert.equal(rules.find((r) => r.key === "カフェことり").categoryId, "food");
  assert.equal(rules.find((r) => r.key === "cafeことり流山店").categoryId, "food");
  await add("social");
  rules = (await call("GET", "/api/month", { token: t, q: { m: "2026-12" } })).data.rules;
  const cafe = rules.find((r) => r.key === "カフェことり");
  assert.equal(cafe.categoryId, "social");
  assert.equal(cafe.count, 1);
  await add("social");
  rules = (await call("GET", "/api/month", { token: t, q: { m: "2026-12" } })).data.rules;
  assert.equal(rules.find((r) => r.key === "カフェことり").count, 2);
});

test("レシートをAIで読む（モデルへの依頼内容・結果の検査・失敗時・月の回数上限）", async () => {
  const t = await login("wife");
  let sent;
  let reply = { total: 1399, date: "2026-11-28", store: "ライフ 流山おおたかの森店", categoryId: "food" };
  setOcrClientForTest({
    messages: {
      create: async (req) => {
        sent = req;
        if (!reply) throw new Error("boom");
        return { stop_reason: "end_turn", content: [{ type: "text", text: JSON.stringify(reply) }] };
      },
    },
  });
  const body = { image: Buffer.from("fake-jpeg").toString("base64"), mediaType: "image/jpeg" };
  const r = await call("POST", "/api/receipt", { token: t, body });
  assert.equal(r.status, 200);
  assert.deepEqual(r.data, { total: 1399, date: "2026-11-28", shop: "ライフ 流山おおたかの森店", categoryId: "food", ai: true, model: "converse:ap-northeast-1/jp.anthropic.claude-haiku-4-5-20251001-v1:0" });
  assert.equal(sent.model, "jp.anthropic.claude-haiku-4-5-20251001-v1:0");
  assert.equal(sent.messages[0].content[0].source.data, body.image);
  // 費目は生活費の費目だけから選ばせる（固定費は選ばせない）
  const ids = sent.output_config.format.schema.properties.categoryId.enum;
  assert.ok(ids.includes("food") && !ids.includes("loan"));

  // おかしな値（未来の日付・存在しない費目・負の金額）は使わない
  reply = { total: -5, date: "2099-01-01", store: "", categoryId: "loan" };
  const bad = await call("POST", "/api/receipt", { token: t, body });
  assert.deepEqual(bad.data, { total: null, date: null, shop: "", categoryId: null, ai: true, model: "converse:ap-northeast-1/jp.anthropic.claude-haiku-4-5-20251001-v1:0" });

  // AIの呼び出しが失敗したら 502（画面はiPhone内の読み取りに切り替える）
  reply = null;
  assert.equal((await call("POST", "/api/receipt", { token: t, body })).status, 502);

  // 月の上限（テストでは3回）を超えたら断る
  assert.equal((await call("POST", "/api/receipt", { token: t, body })).status, 429);
  // 写真でないものは断る
  assert.equal((await call("POST", "/api/receipt", { token: t, body: { image: "<script>", mediaType: "image/jpeg" } })).status, 400);
});

test("モデルIDが無い(404)ときは次の候補を試し、通ったものを使い続ける", async () => {
  const { readReceiptImage, setOcrCandidatesForTest } = await import("../src/server/ocr.mjs");
  setOcrCandidatesForTest(["mantle:ap-northeast-1/anthropic.claude-sonnet-5", "mantle:ap-northeast-1/anthropic.claude-sonnet-5-5", "mantle:ap-northeast-1/anthropic.claude-haiku-5-5"]);
  const tried = [];
  setOcrClientForTest({
    messages: {
      create: async (req) => {
        tried.push(req.model);
        if (req.model !== "anthropic.claude-haiku-5-5") throw Object.assign(new Error("does not exist"), { status: 404 });
        assert.ok(req.thinking.type === "adaptive" && req.output_config.effort === "medium");
        return { stop_reason: "end_turn", content: [{ type: "text", text: '{"total":100,"date":"","store":"","categoryId":""}' }] };
      },
    },
  });
  const args = { image: "aGk=", mediaType: "image/jpeg", categories: [{ id: "food", name: "食費" }], today: "2026-11-30" };
  const r = await readReceiptImage(args);
  assert.equal(r.model, "mantle:ap-northeast-1/anthropic.claude-haiku-5-5");
  assert.deepEqual(tried, ["anthropic.claude-sonnet-5", "anthropic.claude-sonnet-5-5", "anthropic.claude-haiku-5-5"]);
  // 2回目からは通ったモデルだけを使う
  tried.length = 0;
  await readReceiptImage(args);
  assert.deepEqual(tried, ["anthropic.claude-haiku-5-5"]);
});

test("Converse API の返答から JSON を取り出す（前後の文章や「1,399円」の形も許す）", async () => {
  const { parseLooseJson } = await import("../src/server/ocr.mjs");
  assert.deepEqual(parseLooseJson('読み取り結果です。\n{"total": "1,399円", "date": "2026-11-28", "store": "ライフ", "categoryId": "food"}\n以上'), {
    total: 1399, date: "2026-11-28", store: "ライフ", categoryId: "food",
  });
});

test("窓口が無いリージョン（接続エラー）も飛ばして次の候補を試す", async () => {
  const { readReceiptImage, setOcrCandidatesForTest } = await import("../src/server/ocr.mjs");
  setOcrCandidatesForTest(["mantle:ap-northeast-3/a", "mantle:ap-northeast-1/b"]);
  const tried = [];
  setOcrClientForTest({
    messages: {
      create: async (req) => {
        tried.push(req.model);
        if (tried.length === 1) throw Object.assign(new Error("Connection error."), { name: "APIConnectionError" });
        return { stop_reason: "end_turn", content: [{ type: "text", text: '{"total":100,"date":"","store":"","categoryId":""}' }] };
      },
    },
  });
  const r = await readReceiptImage({ image: "aGk=", mediaType: "image/jpeg", categories: [{ id: "food", name: "食費" }], today: "2026-11-30" });
  assert.equal(tried.length, 2);
  assert.equal(r.total, 100);
});

test("月次レポート: 6か月分の費目別合計と予算、途中の月は同じ日までの合計も返す", async () => {
  const t = await login("husband");
  const add = (amount, categoryId, date) => call("POST", "/api/expenses", { token: t, body: { amount, categoryId, date } });
  await add(3000, "hobby", "2028-02-03");
  await add(2000, "hobby", "2028-02-20");
  await add(4000, "hobby", "2028-03-02");
  await add(1000, "medical", "2028-03-25");
  const r = await call("GET", "/api/report", { token: t, q: { m: "2028-03", d: "10" } });
  assert.equal(r.status, 200);
  assert.deepEqual(r.data.months.map((x) => x.month), ["2027-10", "2027-11", "2027-12", "2028-01", "2028-02", "2028-03"]);
  const [feb, mar] = r.data.months.slice(-2);
  assert.equal(feb.spent.hobby, 5000);
  assert.equal(feb.spentToDay.hobby, 3000);
  assert.equal(mar.spent.medical, 1000);
  assert.equal(mar.spentToDay.medical, undefined);
  assert.equal(mar.budget.food, r.data.categories.find((c) => c.id === "food").budget);
  assert.equal(r.data.months[0].budget, null); // 予算を作っていない過去の月は null（勝手に作らない）
  assert.equal((await call("GET", "/api/report", { q: { m: "2028-03" } })).status, 401);
});
