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

test("分類・費目・支払方法をつけて記録する（費目を省くと分類のいつもの費目）", async () => {
  const t = await login("wife");
  const a = await call("POST", "/api/expenses", { token: t, body: { amount: 980, categoryId: "food", subId: "外食", payment: "cash", date: "2026-12-04" } });
  assert.equal(a.status, 201);
  assert.equal(a.data.expense.subId, "外食");
  assert.equal(a.data.expense.payment, "cash");
  const b = await call("POST", "/api/expenses", { token: t, body: { amount: 300, categoryId: "daily", date: "2026-12-04" } });
  assert.equal(b.data.expense.subId, "日用品");
  assert.equal(b.data.expense.payment, null);
  // 分類に無い費目・知らない支払方法・固定費の行は断る
  assert.equal((await call("POST", "/api/expenses", { token: t, body: { amount: 100, categoryId: "food", subId: "ガソリン" } })).status, 400);
  assert.equal((await call("POST", "/api/expenses", { token: t, body: { amount: 100, categoryId: "food", payment: "bitcoin" } })).status, 400);
  assert.equal((await call("POST", "/api/expenses", { token: t, body: { amount: 100, categoryId: "loan" } })).status, 400);
  for (const e of [a, b]) await call("DELETE", `/api/expenses/${e.data.expense.id}`, { token: t, q: { m: "2026-12" } });
});

test("予算はマネーフォワードの分類（大項目）ごと。生活費の合計は以前と同じ", async () => {
  const t = await login("wife");
  const { data } = await call("GET", "/api/month", { token: t, q: { m: "2026-12" } });
  const living = data.budget.categories.filter((c) => c.group === "living");
  assert.deepEqual(living.map((c) => c.name).slice(0, 4), ["食費", "日用品", "趣味・娯楽", "交際費"]);
  assert.equal(living.length, 17);
  assert.equal(living.find((c) => c.id === "cash").budget, 30000); // おこづかい → 現金・カード > おこずかい
  assert.equal(data.budget.v, 2);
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
  let reply = { total: 1399, date: "2026-11-28", store: "ライフ 流山おおたかの森店", category: "food/食料品", payment: "card" };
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
  assert.deepEqual(r.data, { total: 1399, date: "2026-11-28", shop: "ライフ 流山おおたかの森店", categoryId: "food", subId: "食料品", payment: "card", ai: true, model: "converse:ap-northeast-1/jp.anthropic.claude-haiku-4-5-20251001-v1:0" });
  assert.equal(sent.model, "jp.anthropic.claude-haiku-4-5-20251001-v1:0");
  assert.equal(sent.messages[0].content[0].source.data, body.image);
  // 費目は生活費の「分類/費目」だけから選ばせる（固定費やATM引き出しは選ばせない）
  const ids = sent.output_config.format.schema.properties.category.enum;
  assert.ok(ids.includes("food/食料品") && ids.includes("daily/子育て用品") && !ids.some((x) => x.startsWith("loan")) && !ids.includes("cash/ATM引き出し"));
  assert.deepEqual(sent.output_config.format.schema.properties.payment.enum, ["card", "cash", "emoney", "bank", ""]);

  // おかしな値（未来の日付・存在しない費目・分類に無い費目・負の金額・知らない支払方法）は使わない
  reply = { total: -5, date: "2099-01-01", store: "", category: "food/ガソリン", payment: "bitcoin" };
  const bad = await call("POST", "/api/receipt", { token: t, body });
  assert.deepEqual(bad.data, { total: null, date: null, shop: "", categoryId: null, subId: null, payment: null, ai: true, model: "converse:ap-northeast-1/jp.anthropic.claude-haiku-4-5-20251001-v1:0" });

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
  assert.deepEqual(parseLooseJson('読み取り結果です。\n{"total": "1,399円", "date": "2026-11-28", "store": "ライフ", "category": "food/食料品", "payment": "cash"}\n以上'), {
    total: 1399, date: "2026-11-28", store: "ライフ", category: "food/食料品", payment: "cash",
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

test("月次レポート: 費目（中項目）ごと・支払方法ごとにも集計する", async () => {
  const t = await login("wife");
  const add = (b) => call("POST", "/api/expenses", { token: t, body: { amount: 1000, categoryId: "food", date: "2028-05-04", ...b } });
  await add({ subId: "外食", payment: "card" });
  await add({ subId: "外食", payment: "cash", amount: 500 });
  await add({ subId: "食料品", payment: "card", amount: 2000 });
  await add({}); // 費目・支払方法を選ばなかった入力
  const r = await call("GET", "/api/report", { token: t, q: { m: "2028-05" } });
  const may = r.data.months.at(-1);
  assert.equal(may.spent.food, 4500);
  assert.equal(may.subs["food/外食"], 1500);
  assert.equal(may.subs["food/食料品"], 3000); // 選ばなかった分は分類の既定の費目（食料品）
  assert.deepEqual(may.pay, { card: 3000, cash: 500, unknown: 1000 });
});

test("以前の形（費目1階層）の月を開くと、予算・支出・学習が新しい形に移る", async () => {
  const { migrateBudget, migrateExpense, migrateRule } = await import("../src/web/categories.mjs");
  // 以前の初期値（13費目＋固定費）
  const old = {
    categories: [
      { id: "food", name: "食費", icon: "🍙", group: "living", budget: 100000, note: "" },
      { id: "daily", name: "日用品・子育て・ペット", icon: "🧻", group: "living", budget: 50000, note: "日用品2.0万" },
      { id: "utility", name: "水道光熱費", icon: "💡", group: "living", budget: 25000, note: "" },
      { id: "allowance", name: "おこづかい", icon: "👛", group: "living", budget: 30000, note: "" },
      { id: "loan", name: "ローン返済", icon: "🏠", group: "fixed", budget: 147000, note: "" },
    ],
  };
  const b = migrateBudget(old);
  assert.equal(b.v, 2);
  const byId = Object.fromEntries(b.categories.map((c) => [c.id, c]));
  assert.equal(byId.daily.name, "日用品");
  assert.equal(byId.daily.note, "日用品2.0万");
  assert.equal(byId.utility.name, "水道・光熱費");
  assert.equal(byId.cash.budget, 30000);
  assert.equal(byId.allowance, undefined);
  assert.equal(byId.housing.budget, 0);
  assert.equal(byId.loan.group, "fixed");
  assert.equal(migrateBudget(b), b); // 2回目は何もしない
  assert.deepEqual(migrateExpense({ id: "x", categoryId: "allowance", amount: 1 }), { id: "x", categoryId: "cash", subId: "おこずかい", payment: null, amount: 1 });
  assert.equal(migrateExpense({ categoryId: "food" }).subId, "食料品");
  const ok = { categoryId: "food", subId: "外食", payment: "card" };
  assert.equal(migrateExpense(ok), ok);
  assert.deepEqual(migrateRule({ key: "k", categoryId: "allowance" }), { key: "k", categoryId: "cash", subId: "おこずかい" });

  // サーバー: 古い予算の月を開くと、支出も書き換わる（メモの店名から費目を推測）
  const t = await login("husband");
  // 古い形のデータを直接入れる（2026-10）
  const store = (await import("../src/server/index.mjs")).storeForTest;
  await store.putBudget("2026-10", old);
  const e1 = await store.addExpense("2026-10", { amount: 500, categoryId: "food", memo: "セブン-イレブン", date: "2026-10-02", by: "wife" });
  const e2 = await store.addExpense("2026-10", { amount: 3000, categoryId: "allowance", memo: "", date: "2026-10-03", by: "wife" });
  const m = await call("GET", "/api/month", { token: t, q: { m: "2026-10" } });
  assert.equal(m.data.budget.v, 2);
  const got = Object.fromEntries(m.data.expenses.map((e) => [e.id, e]));
  assert.equal(got[e1.id].subId, "その他食費");
  assert.equal(got[e2.id].categoryId, "cash");
  assert.equal(got[e2.id].subId, "おこずかい");
  // 保存されたデータそのものも新しい形
  const raw = await store.listExpenses("2026-10");
  assert.ok(raw.every((e) => e.subId));
  assert.equal((await store.getBudget("2026-10")).v, 2);
});
