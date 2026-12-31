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

test("12月の予算は初期値（生活費54.0万＋固定費14.7万。住宅・車のローンは固定費、管理費・保険は生活費）で始まる", async () => {
  const t = await login("wife");
  const { data } = await call("GET", "/api/month", { token: t, q: { m: "2026-12" } });
  const sum = (g) => data.budget.categories.filter((c) => c.group === g).reduce((a, c) => a + c.budget, 0);
  assert.equal(sum("living"), 540000);
  assert.equal(sum("fixed"), 0); // 固定費は行ではなく fixed に費目ごと
  assert.equal(data.budget.categories.find((c) => c.id === "housing").budget, 42000);
  assert.deepEqual(data.budget.fixed, { "housing/ローン返済": 147000 }); // 自動車ローンの費目は一覧から外してある（MFでは車のローンも住宅 > ローン返済）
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
  assert.equal(data.budget.v, 4);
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
  let reply = { total: 1399, date: "2026-11-28", store: "ライフ 流山おおたかの森店", category: "food/食料品", payment: "card", items: [{ name: "牛乳", price: 238 }] };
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
  assert.match(r.data.receiptId, /^\d{8}-[0-9a-f]{8}$/);
  const { receiptId: _id, ...read } = r.data;
  assert.deepEqual(read, { total: 1399, date: "2026-11-28", shop: "ライフ 流山おおたかの森店", categoryId: "food", subId: "食料品", payment: "card", items: [{ name: "牛乳", price: 238 }], ai: true, model: "converse:ap-northeast-1/jp.anthropic.claude-haiku-4-5-20251001-v1:0" });
  assert.equal(sent.output_config.format.schema.required.includes("items"), true);
  assert.equal(sent.model, "jp.anthropic.claude-haiku-4-5-20251001-v1:0");
  assert.equal(sent.messages[0].content[0].source.data, body.image);
  // 費目は生活費の「分類/費目」だけから選ばせる（固定費やATM引き出しは選ばせない）
  const ids = sent.output_config.format.schema.properties.category.enum;
  assert.ok(ids.includes("food/食料品") && ids.includes("daily/子育て用品") && !ids.some((x) => x.startsWith("loan")) && !ids.includes("cash/ATM引き出し"));
  assert.deepEqual(sent.output_config.format.schema.properties.payment.enum, ["card", "cash", "emoney", "bank", ""]);

  // おかしな値（未来の日付・存在しない費目・分類に無い費目・負の金額・知らない支払方法）は使わない
  reply = { total: -5, date: "2099-01-01", store: "", category: "food/ガソリン", payment: "bitcoin" };
  const bad = await call("POST", "/api/receipt", { token: t, body: { ...body, save: false } });
  assert.deepEqual(bad.data, { total: null, date: null, shop: "", categoryId: null, subId: null, payment: null, items: [], ai: true, model: "converse:ap-northeast-1/jp.anthropic.claude-haiku-4-5-20251001-v1:0" });

  // AIの呼び出しが失敗したら 502（画面はiPhone内の読み取りに切り替える）。写真は保存済みで、そのidを返す
  reply = null;
  const failed = await call("POST", "/api/receipt", { token: t, body });
  assert.equal(failed.status, 502);
  assert.match(failed.data.receiptId, /^\d{8}-/);

  // 月の上限（テストでは3回）を超えたら断る（写真は保存する）
  const over = await call("POST", "/api/receipt", { token: t, body });
  assert.equal(over.status, 429);
  assert.ok(over.data.receiptId);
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
    total: 1399, date: "2026-11-28", store: "ライフ", category: "food/食料品", payment: "cash", items: [],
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
  assert.equal(m.data.budget.v, 4);
  // 以前の固定費（ローン返済）は、ローン返済の固定費の予算に入る
  assert.equal(m.data.budget.categories.find((c) => c.id === "housing").budget, 0);
  assert.equal(m.data.budget.fixed["housing/ローン返済"], 147000);
  assert.ok(!m.data.budget.categories.some((c) => c.group === "fixed"));
  const got = Object.fromEntries(m.data.expenses.map((e) => [e.id, e]));
  assert.equal(got[e1.id].subId, "その他食費");
  assert.equal(got[e2.id].categoryId, "cash");
  assert.equal(got[e2.id].subId, "おこずかい");
  // 保存されたデータそのものも新しい形
  const raw = await store.listExpenses("2026-10");
  assert.ok(raw.every((e) => e.subId));
  assert.equal((await store.getBudget("2026-10")).v, 2);
});

test("費目の3区分: 臨時費・投資の費目は生活費の集計に入らない", async () => {
  const t = await login("wife");
  const add = (b) => call("POST", "/api/expenses", { token: t, body: { amount: 1000, date: "2029-08-10", ...b } });
  await add({ categoryId: "food", subId: "外食", amount: 3000 });
  await add({ categoryId: "transport", subId: "帰省", amount: 40000 }); // 臨時費
  await add({ categoryId: "transport", subId: "電車", amount: 500 });
  await add({ categoryId: "other", subId: "積立NISA・投信", amount: 50000 }); // 投資
  const m = await call("GET", "/api/month", { token: t, q: { m: "2029-08" } });
  const kinds = Object.fromEntries(m.data.tree.cats.find((c) => c.id === "transport").subs.map((x) => [x.id, x.kind]));
  assert.equal(kinds["帰省"], "special");
  assert.equal(kinds["電車"], "living");
  const r = await call("GET", "/api/report", { token: t, q: { m: "2029-08" } });
  const aug = r.data.months.at(-1);
  assert.equal(aug.spent.transport, 500);
  assert.equal(aug.spent.other, undefined);
  assert.deepEqual(aug.special, { "transport/帰省": 40000 });
  assert.deepEqual(aug.invest, { "other/積立NISA・投信": 50000 });
});

test("臨時費の年間予算（月別）と年間の累計。収入はパパだけ", async () => {
  const me = await login("husband");
  const wife = await login("wife");
  const plan = { "transport/帰省": [0, 0, 0, 0, 0, 0, 0, 80000, 0, 0, 0, 80000], "tax/固定資産税": [0, 0, 0, 0, 100000, 0, 0, 0, 0, 0, 0, 0] };
  assert.equal((await call("PUT", "/api/special", { token: wife, body: { year: "2029", plan } })).status, 403);
  const sp = await call("PUT", "/api/special", { token: me, body: { year: "2029", plan, notes: { "transport/帰省": "お盆と年末" } } });
  assert.equal(sp.status, 200);
  assert.equal(sp.data.plan["transport/帰省"][7], 80000);
  assert.equal((await call("PUT", "/api/special", { token: me, body: { year: "2029", plan: { "food/ない費目": Array(12).fill(1) } } })).status, 400);
  // 次の年は保存するまで前の年の予算をそのまま使う
  const next = await call("GET", "/api/month", { token: wife, q: { m: "2030-08" } });
  assert.equal(next.data.special.plan["transport/帰省"][7], 80000);
  assert.equal(next.data.special.copiedFrom, "2029");

  // 収入: ママは見られない・変えられない
  assert.equal((await call("GET", "/api/income", { token: wife, q: { y: "2029" } })).status, 403);
  const inc = await call("GET", "/api/income", { token: me, q: { y: "2029" } });
  assert.deepEqual(inc.data.lines.map((l) => l.name), ["給与", "賞与", "家賃収入", "その他の収入"]);
  const lines = inc.data.lines.map((l) => (l.id === "salary" ? { ...l, plan: Array(12).fill(500000), actual: [510000, ...Array(11).fill(null)] } : l));
  lines.push({ name: "副業", plan: Array(12).fill(10000), actual: Array(12).fill(null) });
  assert.equal((await call("PUT", "/api/income", { token: wife, body: { year: "2029", lines } })).status, 403);
  const saved = await call("PUT", "/api/income", { token: me, body: { year: "2029", lines } });
  assert.equal(saved.status, 200);
  assert.ok(saved.data.lines.at(-1).id.startsWith("i-"));

  // 年間: 8月は帰省40000（予定80000）、生活費3500、投資は入力した50000だけ（投資の予算は無い）
  const y = await call("GET", "/api/year", { token: me, q: { y: "2029" } });
  assert.equal(y.status, 200);
  const aug = y.data.months[7];
  assert.equal(aug.budget.special, 80000);
  assert.equal(aug.actual.special, 40000);
  assert.equal(aug.actual.daily, 3500);
  assert.equal(aug.budget.invest, 0);
  assert.equal(aug.actual.invest, 50000);
  assert.equal(y.data.months[0].budget.income, 510000);
  assert.equal(y.data.months[0].actual.income, 510000);
  assert.equal(y.data.months[1].actual.income, null); // 未入力
  const kisei = y.data.special.find((x) => x.key === "transport/帰省");
  assert.equal(kisei.name, "帰省");
  assert.equal(kisei.actual[7], 40000);
  assert.equal(kisei.note, "お盆と年末");
  // ママには収入を返さない
  const yw = await call("GET", "/api/year", { token: wife, q: { y: "2029" } });
  assert.equal(yw.data.income, undefined);
  assert.equal(yw.data.months[0].budget.income, undefined);
  assert.equal(yw.data.months[0].actual.income, undefined);
});

test("分類・費目の追加・名前の変更・区分の変更・削除（パパだけ）", async () => {
  const me = await login("husband");
  const wife = await login("wife");
  const { data } = await call("GET", "/api/month", { token: me, q: { m: "2029-09" } });
  const old = await call("POST", "/api/expenses", { token: wife, body: { amount: 700, categoryId: "daily", subId: "ドラッグストア", date: "2029-09-01" } });
  const cats = structuredClone(data.tree.cats);
  const food = cats.find((c) => c.id === "food");
  food.subs.find((x) => x.id === "外食").name = "レストラン";
  const daily = cats.find((c) => c.id === "daily");
  daily.subs = daily.subs.filter((x) => x.id !== "ドラッグストア"); // 削除
  cats.find((c) => c.id === "tax").subs.push({ name: "ふるさと納税", kind: "special" }); // 追加
  cats.find((c) => c.id === "hobby").subs.find((x) => x.id === "ゴルフ").kind = "special"; // 区分の変更
  cats.push({ name: "ペット", icon: "🐶", subs: [{ name: "フード", kind: "living" }, { name: "病院", kind: "special" }] }); // 分類の追加
  const without = cats.filter((c) => c.id !== "insure"); // 分類の削除

  assert.equal((await call("PUT", "/api/tree", { token: wife, body: { tree: { cats: without } } })).status, 403);
  const dup = structuredClone(without);
  dup[0].subs.push({ name: "食料品", kind: "living" });
  assert.equal((await call("PUT", "/api/tree", { token: me, body: { tree: { cats: dup } } })).status, 400); // 同じ名前の費目
  const r = await call("PUT", "/api/tree", { token: me, body: { tree: { cats: without } } });
  assert.equal(r.status, 200);
  const tree = r.data.tree;
  const by = (id) => tree.cats.find((c) => c.id === id);
  assert.equal(by("food").subs.find((x) => x.id === "外食").name, "レストラン"); // id はそのまま
  assert.equal(by("daily").subs.find((x) => x.id === "ドラッグストア").deleted, true); // 消した費目は残る
  assert.equal(by("insure").deleted, true);
  const furusato = by("tax").subs.find((x) => x.name === "ふるさと納税");
  assert.ok(furusato.id.startsWith("n-"));
  const pet = tree.cats.find((c) => c.name === "ペット");
  assert.ok(pet.id.startsWith("c-"));

  // 消した費目には入力できない。足した分類・費目には入力できる
  assert.equal((await call("POST", "/api/expenses", { token: wife, body: { amount: 100, categoryId: "daily", subId: "ドラッグストア", date: "2029-09-02" } })).status, 400);
  assert.equal((await call("POST", "/api/expenses", { token: wife, body: { amount: 100, categoryId: "insure", date: "2029-09-02" } })).status, 400);
  const p1 = await call("POST", "/api/expenses", { token: wife, body: { amount: 3000, categoryId: pet.id, date: "2029-09-02" } });
  assert.equal(p1.status, 201);
  assert.equal(p1.data.expense.subId, pet.subs[0].id);
  await call("POST", "/api/expenses", { token: wife, body: { amount: 8000, categoryId: pet.id, subId: pet.subs[1].id, date: "2029-09-03" } });
  await call("POST", "/api/expenses", { token: wife, body: { amount: 5000, categoryId: "tax", subId: furusato.id, date: "2029-09-03" } });

  // 予算: 新しい分類の行ができ、消した分類の行は消える。以前の支出は消えずに残る
  const m = await call("GET", "/api/month", { token: wife, q: { m: "2029-09" } });
  const lines = m.data.budget.categories;
  assert.ok(lines.some((l) => l.id === pet.id && l.group === "living"));
  assert.ok(!lines.some((l) => l.id === "insure"));
  assert.ok(m.data.expenses.some((e) => e.id === old.data.expense.id && e.subId === "ドラッグストア"));
  // レポート: ペットの病院・ふるさと納税は臨時費、ペットのフードは生活費
  const rep = await call("GET", "/api/report", { token: wife, q: { m: "2029-09" } });
  const sep = rep.data.months.at(-1);
  assert.equal(sep.spent[pet.id], 3000);
  assert.equal(sep.special[`${pet.id}/${pet.subs[1].id}`], 8000);
  assert.equal(sep.special[`tax/${furusato.id}`], 5000);

  // AIのレシート読み取りの選択肢も新しい一覧（消した費目は出ない、新しい費目は出る）
  const { categoryChoices } = await import("../src/server/ocr.mjs");
  const { treeIndex } = await import("../src/web/categories.mjs");
  const values = categoryChoices(treeIndex(tree).cats).map((x) => x.value);
  assert.ok(values.includes(`${pet.id}/${pet.subs[0].id}`) && !values.includes("daily/ドラッグストア") && !values.some((v) => v.startsWith("insure/")));

  // 元に戻す（ほかのテストに影響しないように）: 消した分類・費目も、送れば戻せる
  const restore = structuredClone(tree.cats).map((c) => ({ ...c, deleted: false, subs: c.subs.map((x) => ({ ...x, deleted: x.id === "ドラッグストア" ? false : x.deleted })) }));
  assert.equal((await call("PUT", "/api/tree", { token: me, body: { tree: { cats: restore } } })).status, 200);
});

test("以前の固定費の行は固定費・生活費の予算に移す（臨時費・投資の行は外す）。予算を保存すると固定費の行は残らない", async () => {
  const me = await login("husband");
  const store = (await import("../src/server/index.mjs")).storeForTest;
  const { DEFAULT_CATEGORIES } = await import("../src/server/defaults.mjs");
  const living = DEFAULT_CATEGORIES.map((c) => ({ ...c, budget: c.id === "housing" || c.id === "insure" ? 0 : c.budget }));
  const fixed = [
    { id: "loan", name: "ローン返済", icon: "🏠", group: "fixed", kind: "living", budget: 147000, note: "" },
    { id: "mgmt", name: "管理費・積立金", icon: "🏢", group: "fixed", kind: "living", budget: 42000, note: "" },
    { id: "rental", name: "賃貸物件のローン・管理費", icon: "🔑", group: "fixed", kind: "living", budget: 85000, note: "" },
    { id: "proptax", name: "固定資産税", icon: "🧾", group: "fixed", kind: "living", budget: 28000, note: "" },
    { id: "insurance", name: "生命保険", icon: "🛡️", group: "fixed", kind: "living", budget: 1000, note: "" },
    { id: "nisa", name: "NISA積立", icon: "📈", group: "fixed", kind: "invest", budget: 100000, note: "" },
    { id: "fx1", name: "ジム", icon: "📌", group: "fixed", kind: "living", budget: 8000, note: "" },
  ];
  await store.putBudget("2029-10", { v: 2, categories: [...living, ...fixed] });
  const m = await call("GET", "/api/month", { token: me, q: { m: "2029-10" } });
  const by = Object.fromEntries(m.data.budget.categories.map((c) => [c.id, c]));
  assert.equal(by.housing.budget, 42000); // 管理費は生活費
  assert.match(by.housing.note, /管理費・積立金込み/);
  assert.equal(m.data.budget.fixed["housing/ローン返済"], 147000); // ローンは固定費
  assert.equal(by.insure.budget, 1000);
  assert.equal(by.other.budget, 8000); // 費目に無い名前の行は「その他」へ
  assert.ok(!m.data.budget.categories.some((c) => c.group === "fixed"));
  const base = 497000; // 初期値の生活費（住宅・保険は0にした）
  assert.equal(m.data.budget.categories.reduce((a, c) => a + c.budget, 0), base + 42000 + 1000 + 8000);
  // 保存すると固定費の行は無くなり、固定費の予算は fixed に残る
  assert.equal((await call("PUT", "/api/budget", { token: me, body: { month: "2029-10", categories: m.data.budget.categories, fixed: m.data.budget.fixed } })).status, 200);
  const saved = await store.getBudget("2029-10");
  assert.ok(!saved.categories.some((c) => c.group === "fixed"));
  assert.equal(saved.fixed["housing/ローン返済"], 147000);
  const y = await call("GET", "/api/year", { token: me, q: { y: "2029" } });
  assert.equal(y.data.months[9].budget.invest, 0);
  assert.equal(y.data.months[9].budget.daily, base + 42000 + 1000 + 8000);
  assert.equal(y.data.months[9].budget.fixed, 147000);
});


test("Excelの予実で実績の無い費目は入力の一覧に出さない（過去の支出の名前は残る・足し直せる）", async () => {
  const { defaultTree, pruneTree, treeIndex } = await import("../src/web/categories.mjs");
  const ix = treeIndex(defaultTree());
  assert.ok(!ix.isSub("food", "朝ご飯") && !ix.isSub("daily", "タバコ") && !ix.isSub("other", "雑費"));
  assert.ok(ix.isSub("food", "食料品") && ix.isSub("transport", "帰省") && ix.isSub("car", "車検・整備") && ix.isSub("tax", "固定資産税"));
  assert.equal(ix.subName("daily", "タバコ"), "タバコ"); // 消した費目も名前は引ける
  // いつもの費目が消えた分類は、残った費目に
  assert.equal(ix.defaultSub("housing"), "管理費・積立金"); // ローン返済は固定費なので、生活費の費目を先に
  assert.equal(ix.defaultSub("other"), "寄付金");
  // 一度整理した一覧は、あとで足し直した費目を消さない
  const t = defaultTree();
  t.cats.find((c) => c.id === "food").subs.find((x) => x.id === "カフェ").deleted = false;
  assert.equal(pruneTree(t), t);
  // 消した費目には入力できない
  const wife = await login("wife");
  assert.equal((await call("POST", "/api/expenses", { token: wife, body: { amount: 100, categoryId: "food", subId: "朝ご飯", date: "2026-12-02" } })).status, 400);
});

// ---------------- 取り込み（マネーフォワードの明細） ----------------
const { parseCsv, mfRecords, importId } = await import("../src/web/mf-import.mjs");
const MF_CSV = `﻿計算対象,日付,内容,金額（円）,保有金融機関,大項目,中項目,メモ,振替,ID
1,2025/03/31,でんき,-10000,テストカード,水道・光熱費,電気代,,0,id-a
1,2025/03/30,"スーパー ""A""",-3000,財布,食費,食料品,特売,0,id-b
1,2025/03/29,ニトリ,-50000,テスト銀行,特別な支出,家具・家電,,0,id-c
1,2025/03/28,住宅ローン,-90000,テスト銀行,住宅,ローン返済,,0,id-d
0,2025/03/27,カード引き落とし,-80000,テスト銀行,未分類,未分類,,1,id-e
1,2025/03/25,給与,600000,テスト銀行,収入,給与,,0,id-f
1,2025/03/25,なぞ,-100,財布,謎の分類,謎,,0,id-g
1,2025/04/02,カフェ,-500,財布,食費,カフェ,,0,id-h
`;
const mfRows = () => mfRecords(parseCsv(MF_CSV));

test("取り込み: CSVを読む（くくり・BOM・振替）", () => {
  const r = mfRows();
  assert.equal(r.length, 8);
  assert.equal(r[1].content, 'スーパー "A"');
  assert.equal(r[1].date, "2025-03-30");
  assert.equal(r[4].transfer, true);
  assert.equal(importId("x"), importId("x"));
  assert.notEqual(importId("x"), importId("y"));
  assert.throws(() => mfRecords(parseCsv("a,b\n1,2")), /マネーフォワード/);
});

test("取り込み: 下見は何も書かず、費目の対応・入れない明細・収入を返す", async () => {
  const t = await login("husband");
  const r = await call("POST", "/api/import", { token: t, body: { step: "check", records: mfRows() } });
  assert.equal(r.status, 200);
  const mar = r.data.months.find((m) => m.month === "2025-03");
  assert.equal(mar.count, 4); // 電気代・食料品・家具家電・ローン返済（固定費という区別は無い）
  assert.equal(mar.amount, 153000);
  assert.equal(mar.special, 50000);
  assert.equal(r.data.skipped["固定費"], undefined);
  assert.equal(r.data.skipped["振替・計算対象外"].count, 1);
  assert.deepEqual(r.data.unknown.map((u) => u.major), ["謎の分類"]);
  assert.ok(r.data.subs.find((s) => s.sub === "カフェ").hidden); // 一覧から外した費目にも入る
  assert.equal(r.data.income[0].name, "給与");
  assert.equal(r.data.income[0].amount, 600000);
  const m = await call("GET", "/api/month", { token: t, q: { m: "2025-03" } });
  assert.equal(m.data.expenses.length, 0);
  // ママは取り込めない
  assert.equal((await call("POST", "/api/import", { token: await login("wife"), body: { step: "check", records: mfRows() } })).status, 403);
});

test("取り込み: 2回取り込んでも二重にならず、取り消しは取り込んだ分だけ消す", async () => {
  const t = await login("husband");
  await call("POST", "/api/expenses", { token: t, body: { amount: 777, categoryId: "food", date: "2025-03-15" } });
  const body = { step: "apply", months: ["2025-03"], records: mfRows(), income: true };
  const a = await call("POST", "/api/import", { token: t, body });
  assert.equal(a.data.months[0].added, 4);
  assert.equal(a.data.income.filter((x) => x.set).length, 1);
  const b = await call("POST", "/api/import", { token: t, body });
  assert.equal(b.data.months[0].added, 0);
  assert.equal(b.data.months[0].skipped, 4);
  let m = await call("GET", "/api/month", { token: t, q: { m: "2025-03" } });
  assert.equal(m.data.expenses.length, 5);
  const shop = m.data.expenses.find((e) => e.memo.startsWith("スーパー"));
  assert.equal(shop.payment, "cash");
  assert.equal(shop.subId, "食料品");
  assert.equal(shop.amount, 3000);
  assert.equal(m.data.expenses.find((e) => e.subId === "電気代").payment, "card");
  // 4月は選んでいないので入らない
  assert.equal((await call("GET", "/api/month", { token: t, q: { m: "2025-04" } })).data.expenses.length, 0);
  // 収入の実績（空の欄だけ）
  let inc = await call("GET", "/api/income", { token: t, q: { y: "2025" } });
  assert.equal(inc.data.lines.find((l) => l.id === "salary").actual[2], 600000);
  // 下見: 取り込み済み・アプリで入力済みの件数
  const c = await call("POST", "/api/import", { token: t, body: { step: "check", records: mfRows() } });
  const mar = c.data.months.find((x) => x.month === "2025-03");
  assert.equal(mar.already, 4);
  assert.equal(mar.appCount, 1);
  // 取り消し
  const u = await call("POST", "/api/import", { token: t, body: { step: "undo", months: ["2025-03"] } });
  assert.equal(u.data.months[0].deleted, 4);
  assert.equal(u.data.incomeCleared, 1);
  m = await call("GET", "/api/month", { token: t, q: { m: "2025-03" } });
  assert.deepEqual(m.data.expenses.map((e) => e.amount), [777]);
  inc = await call("GET", "/api/income", { token: t, q: { y: "2025" } });
  assert.equal(inc.data.lines.find((l) => l.id === "salary").actual[2], null);
});

test("取り込み: 収入の実績がもう入っている欄は変えない", async () => {
  const t = await login("husband");
  const cur = (await call("GET", "/api/income", { token: t, q: { y: "2024" } })).data.lines;
  cur.find((l) => l.id === "salary").actual[2] = 555;
  await call("PUT", "/api/income", { token: t, body: { year: "2024", lines: cur } });
  const rows = mfRows().map((r) => ({ ...r, date: r.date.replace("2025", "2024") }));
  const a = await call("POST", "/api/import", { token: t, body: { step: "apply", months: ["2024-03"], records: rows, income: true } });
  assert.equal(a.data.income[0].set, false);
  const inc = await call("GET", "/api/income", { token: t, q: { y: "2024" } });
  assert.equal(inc.data.lines.find((l) => l.id === "salary").actual[2], 555);
});

test("区分の更新: 車両・その他特別な支出は臨時費（保存済みの一覧にも1回だけ。戻したら変えない）", async () => {
  const { defaultTree, upgradeKinds } = await import("../src/web/categories.mjs");
  const kind = (t, c, s) => t.cats.find((x) => x.id === c).subs.find((x) => x.id === s).kind;
  const d = defaultTree();
  assert.equal(kind(d, "car", "車両"), "special");
  assert.equal(kind(d, "special", "その他特別な支出"), "special");
  // 以前に保存した一覧（kindsV なし）
  const old = { ...d, kindsV: undefined, cats: d.cats.map((c) => ({ ...c, subs: c.subs.map((x) => ({ ...x, kind: x.id === "車両" ? "living" : x.kind })) })) };
  assert.equal(kind(upgradeKinds(old), "car", "車両"), "special");
  // 更新後に生活費へ戻した一覧はそのまま
  const back = { ...old, kindsV: 1 };
  assert.equal(kind(upgradeKinds(back), "car", "車両"), "living");
});

test("支出を直す: 金額・費目・日付（別の月へ）を変えられる。誰が入れたかは残る", async () => {
  const w = await login("wife");
  const h = await login("husband");
  const a = await call("POST", "/api/expenses", { token: w, body: { amount: 500, categoryId: "food", subId: "外食", date: "2027-03-10" } });
  const id = a.data.expense.id;
  const r = await call("PUT", `/api/expenses/${id}`, { token: h, q: { m: "2027-03", t: "expense" }, body: { amount: 650, categoryId: "daily", subId: "日用品", payment: "cash", memo: "直した", date: "2027-04-02" } });
  assert.equal(r.status, 200);
  assert.equal(r.data.month, "2027-04");
  assert.equal((await call("GET", "/api/month", { token: w, q: { m: "2027-03" } })).data.expenses.length, 0);
  const apr = (await call("GET", "/api/month", { token: w, q: { m: "2027-04" } })).data.expenses;
  assert.equal(apr.length, 1);
  assert.equal(apr[0].id, id);
  assert.equal(apr[0].amount, 650);
  assert.equal(apr[0].subId, "日用品");
  assert.equal(apr[0].by, "wife");
  assert.equal(apr[0].updatedBy, "husband");
  assert.equal(apr[0].createdAt, a.data.expense.createdAt);
  // 見つからない・不正な内容
  assert.equal((await call("PUT", `/api/expenses/nope`, { token: w, q: { m: "2027-04" }, body: { amount: 1, categoryId: "food", date: "2027-04-02" } })).status, 404);
  assert.equal((await call("PUT", `/api/expenses/${id}`, { token: w, q: { m: "2027-04" }, body: { amount: 0, categoryId: "food", date: "2027-04-02" } })).status, 400);
  await call("DELETE", `/api/expenses/${id}`, { token: w, q: { m: "2027-04" } });
});

test("立替: 費目つきで入れられるが、生活費・臨時費・年間の累計・レポートには入らない。支出との切り替えもできる", async () => {
  const w = await login("wife");
  const out = await call("POST", "/api/expenses", { token: w, body: { type: "advance", amount: 12000, categoryId: "social", subId: "飲み会", memo: "幹事", date: "2027-05-08" } });
  assert.equal(out.status, 201);
  assert.equal(out.data.expense.dir, "out");
  const back = await call("POST", "/api/expenses", { token: w, body: { type: "advance", dir: "back", amount: 10000, categoryId: "social", subId: "飲み会", date: "2027-05-09" } });
  assert.equal(back.data.expense.dir, "back");
  assert.equal((await call("POST", "/api/expenses", { token: w, body: { type: "advance", amount: -5, categoryId: "social", date: "2027-05-09" } })).status, 400);
  let m = (await call("GET", "/api/month", { token: w, q: { m: "2027-05" } })).data;
  assert.equal(m.expenses.length, 0);
  assert.equal(m.advances.length, 2);
  const h = await login("husband");
  const y = (await call("GET", "/api/year", { token: h, q: { y: "2027" } })).data.months[4];
  assert.deepEqual([y.actual.daily, y.actual.special, y.count], [0, 0, 0]);
  const rep = (await call("GET", "/api/report", { token: h, q: { m: "2027-05" } })).data.months.at(-1);
  assert.equal(rep.spent.social, undefined);
  // 立替 → 支出に直すと、生活費に入る
  const id = out.data.expense.id;
  assert.equal((await call("PUT", `/api/expenses/${id}`, { token: w, q: { m: "2027-05", t: "advance" }, body: { type: "expense", amount: 12000, categoryId: "social", subId: "飲み会", date: "2027-05-08" } })).status, 200);
  m = (await call("GET", "/api/month", { token: w, q: { m: "2027-05" } })).data;
  assert.equal(m.expenses.length, 1);
  assert.equal(m.expenses[0].id, id);
  assert.equal(m.expenses[0].type, undefined);
  assert.equal(m.advances.length, 1);
  // 支出 → 立替に戻す
  await call("PUT", `/api/expenses/${id}`, { token: w, q: { m: "2027-05", t: "expense" }, body: { type: "advance", amount: 12000, categoryId: "social", subId: "飲み会", date: "2027-05-08" } });
  m = (await call("GET", "/api/month", { token: w, q: { m: "2027-05" } })).data;
  assert.equal(m.expenses.length, 0);
  assert.equal(m.advances.length, 2);
  for (const e of m.advances) assert.equal((await call("DELETE", `/api/expenses/${e.id}`, { token: w, q: { m: "2027-05", t: "advance" } })).status, 200);
});

test("収入: パパだけが入れられ、ママには見えない。年間の収入の実績に足し引きされる", async () => {
  const w = await login("wife");
  const h = await login("husband");
  assert.equal((await call("POST", "/api/expenses", { token: w, body: { type: "income", amount: 300000, lineId: "salary", date: "2028-06-25" } })).status, 403);
  const a = await call("POST", "/api/expenses", { token: h, body: { type: "income", amount: 300000, lineId: "salary", date: "2028-06-25" } });
  assert.equal(a.status, 201);
  assert.equal((await call("POST", "/api/expenses", { token: h, body: { type: "income", amount: 1, lineId: "nope", date: "2028-06-25" } })).status, 400);
  const mw = (await call("GET", "/api/month", { token: w, q: { m: "2028-06" } })).data;
  assert.equal(mw.incomes, undefined);
  assert.equal(mw.incomeLines, undefined);
  assert.equal(mw.expenses.length, 0);
  const mh = (await call("GET", "/api/month", { token: h, q: { m: "2028-06" } })).data;
  assert.equal(mh.incomes.length, 1);
  assert.ok(mh.incomeLines.some((l) => l.id === "salary"));
  const actual = async () => (await call("GET", "/api/income", { token: h, q: { y: "2028" } })).data.lines.find((l) => l.id === "salary").actual[5];
  assert.equal(await actual(), 300000);
  // ママは直せない・消せない
  const id = a.data.expense.id;
  assert.equal((await call("PUT", `/api/expenses/${id}`, { token: w, q: { m: "2028-06", t: "income" }, body: { amount: 1, lineId: "salary", date: "2028-06-25" } })).status, 403);
  assert.equal((await call("DELETE", `/api/expenses/${id}`, { token: w, q: { m: "2028-06", t: "income" } })).status, 403);
  // 直すと差額だけ、消すと未入力に戻る
  await call("PUT", `/api/expenses/${id}`, { token: h, q: { m: "2028-06", t: "income" }, body: { type: "income", amount: 320000, lineId: "salary", date: "2028-06-25" } });
  assert.equal(await actual(), 320000);
  await call("DELETE", `/api/expenses/${id}`, { token: h, q: { m: "2028-06", t: "income" } });
  assert.equal(await actual(), null);
});

test("取り込んだ明細を立替に直しても、取り込み直しで二重にならず、取り消しで消える", async () => {
  const h = await login("husband");
  const rec = { mfId: "adv-test-1", date: "2029-01-15", calc: true, transfer: false, content: "会食", amount: -8000, inst: "三井住友カード", major: "交際費", minor: "飲み会", memo: "" };
  await call("POST", "/api/import", { token: h, body: { step: "apply", months: ["2029-01"], records: [rec] } });
  const e = (await call("GET", "/api/month", { token: h, q: { m: "2029-01" } })).data.expenses[0];
  assert.equal(e.src, "mf");
  assert.equal((await call("PUT", `/api/expenses/${e.id}`, { token: h, q: { m: "2029-01" }, body: { type: "advance", amount: 8000, categoryId: "social", subId: "飲み会", date: "2029-02-01" } })).status, 400); // 別の月へは動かせない
  await call("PUT", `/api/expenses/${e.id}`, { token: h, q: { m: "2029-01" }, body: { type: "advance", amount: 8000, categoryId: "social", subId: "飲み会", date: "2029-01-15" } });
  const r = await call("POST", "/api/import", { token: h, body: { step: "apply", months: ["2029-01"], records: [rec] } });
  assert.equal(r.data.months[0].added, 0);
  let m = (await call("GET", "/api/month", { token: h, q: { m: "2029-01" } })).data;
  assert.deepEqual([m.expenses.length, m.advances.length, m.advances[0].src], [0, 1, "mf"]);
  await call("POST", "/api/import", { token: h, body: { step: "undo", months: ["2029-01"] } });
  m = (await call("GET", "/api/month", { token: h, q: { m: "2029-01" } })).data;
  assert.equal(m.advances.length, 0);
});

test("立替払いの費目は支出に入らない: 支出として入れても立替になり、以前の支出も月を開くと立替へ移る。取り込みの立替経費は収入に入れない", async () => {
  const h = await login("husband");
  const a = await call("POST", "/api/expenses", { token: h, body: { amount: 5000, categoryId: "special", subId: "立替払い", date: "2030-02-03" } });
  assert.equal(a.data.type, "advance");
  // 以前の形: 支出（EXP#）に立替払いが入っている
  const { storeForTest } = await import("../src/server/index.mjs");
  await storeForTest.putExpense("2030-02", { id: "old-adv", amount: 7000, categoryId: "special", subId: "立替払い", payment: "card", memo: "", date: "2030-02-04", by: "husband", createdAt: "2030-02-04T00:00:00.000Z" });
  const y = (await call("GET", "/api/year", { token: h, q: { y: "2030" } })).data.months[1];
  assert.deepEqual([y.actual.daily, y.actual.special], [0, 0]); // 開く前から集計には入らない
  const m = (await call("GET", "/api/month", { token: h, q: { m: "2030-02" } })).data;
  assert.equal(m.expenses.length, 0);
  assert.deepEqual(m.advances.map((e) => e.amount).sort(), [5000, 7000]);
  // 取り込み: 立替払い → 立て替えた、収入の立替経費 → 返ってきた（収入には入れない）
  const recs = [
    { mfId: "a1", date: "2030-03-10", calc: true, transfer: false, content: "会食", amount: -9000, inst: "三井住友カード", major: "特別な支出", minor: "立替払い", memo: "" },
    { mfId: "a2", date: "2030-03-25", calc: true, transfer: false, content: "振込", amount: 9000, inst: "みずほ銀行", major: "収入", minor: "立替経費", memo: "" },
  ];
  const r = await call("POST", "/api/import", { token: h, body: { step: "apply", months: ["2030-03"], records: recs, income: true } });
  assert.equal(r.data.income.length, 0);
  const mar = (await call("GET", "/api/month", { token: h, q: { m: "2030-03" } })).data;
  assert.equal(mar.expenses.length, 0);
  assert.deepEqual(mar.advances.map((e) => e.dir).sort(), ["back", "out"]);
  const again = await call("POST", "/api/import", { token: h, body: { step: "apply", months: ["2030-03"], records: recs, income: true } });
  assert.equal(again.data.months[0].added, 0);
});

test("固定費: ローン返済は固定費（保存済みの一覧にも1回だけ）。集計・予算のコピー・年間累計で生活費とは別に数える", async () => {
  const { defaultTree, upgradeKinds, treeIndex, splitByKind } = await import("../src/web/categories.mjs");
  const kind = (t, c, s) => t.cats.find((x) => x.id === c).subs.find((x) => x.id === s).kind;
  assert.equal(kind(defaultTree(), "housing", "ローン返済"), "fixed");
  assert.equal(kind(defaultTree(), "housing", "管理費・積立金"), "living");
  // 以前に保存した一覧（kindsV: 1、ローン返済は生活費）→ 固定費に。その後に生活費へ戻したものは変えない
  const d = defaultTree();
  const old = { ...d, kindsV: 1, cats: d.cats.map((c) => ({ ...c, subs: c.subs.map((x) => ({ ...x, kind: x.id === "ローン返済" ? "living" : x.kind })) })) };
  const up = upgradeKinds(old);
  assert.equal(kind(up, "housing", "ローン返済"), "fixed");
  assert.equal(kind(upgradeKinds({ ...old, kindsV: 2 }), "housing", "ローン返済"), "living");
  const k = splitByKind(
    [
      { categoryId: "housing", subId: "ローン返済", amount: 103638 },
      { categoryId: "housing", subId: "管理費・積立金", amount: 42000 },
      { categoryId: "special", subId: "立替払い", amount: 5000 },
    ],
    treeIndex(up)
  );
  assert.deepEqual([k.livingTotal, k.fixedTotal, k.fixed["housing/ローン返済"]], [42000, 103638, 103638]);

  // サーバー: 予算の固定費は次の月にコピーされ、年間累計に固定費の予算と実績が出る
  const h = await login("husband");
  const w = await login("wife");
  await call("GET", "/api/month", { token: h, q: { m: "2031-01" } });
  const put = await call("PUT", "/api/budget", { token: h, body: { month: "2031-01", categories: (await call("GET", "/api/month", { token: h, q: { m: "2031-01" } })).data.budget.categories, fixed: { "housing/ローン返済": 150000 } } });
  assert.equal(put.status, 200);
  assert.equal((await call("PUT", "/api/budget", { token: h, body: { month: "2031-01", categories: [{ id: "food", name: "食費", budget: 1 }], fixed: { "bad key": 1 } } })).status, 400);
  await call("POST", "/api/expenses", { token: h, body: { amount: 103638, categoryId: "housing", subId: "ローン返済", date: "2031-02-27" } });
  const feb = await call("GET", "/api/month", { token: w, q: { m: "2031-02" } });
  assert.equal(feb.data.budget.fixed["housing/ローン返済"], 150000);
  const y = await call("GET", "/api/year", { token: w, q: { y: "2031" } });
  assert.equal(y.data.months[1].budget.fixed, 150000);
  assert.equal(y.data.months[1].actual.fixed, 103638);
  assert.equal(y.data.months[1].actual.daily, 0);
  assert.equal(y.data.months[1].budget.income, undefined); // 収入はママには出さない
});

test("よく使う分類は人ごとに3つまで保存でき、知らない分類は外す", async () => {
  const w = await login("wife");
  const h = await login("husband");
  assert.deepEqual((await call("GET", "/api/month", { token: w, q: { m: "2026-12" } })).data.favorites, []);
  const r = await call("PUT", "/api/favorites", { token: w, body: { cats: ["daily", "nope", "food", "daily", "medical", "clothes"] } });
  assert.equal(r.status, 200);
  assert.deepEqual(r.data.favorites, ["daily", "food", "medical"]);
  assert.deepEqual((await call("GET", "/api/month", { token: w, q: { m: "2026-12" } })).data.favorites, ["daily", "food", "medical"]);
  assert.deepEqual((await call("GET", "/api/month", { token: h, q: { m: "2026-12" } })).data.favorites, []); // パパの分は別
});

test("月次レポート: 収支に使う固定費の予算と収入を返す。収入はパパだけ", async () => {
  const h = await login("husband");
  const w = await login("wife");
  const add = (body) => call("POST", "/api/expenses", { token: h, body });
  await add({ amount: 103638, categoryId: "housing", subId: "ローン返済", date: "2032-04-27" });
  const rep = async (token, m = "2032-04") => (await call("GET", "/api/report", { token, q: { m } })).data;
  let r = await rep(h);
  assert.equal(r.months.at(-1).fixed["housing/ローン返済"], 103638);
  assert.ok(r.months.at(-1).fixedPlan["housing/ローン返済"] > 0);
  assert.equal(r.income.actual, null); // 未入力
  await add({ type: "income", amount: 400000, lineId: "salary", date: "2032-04-25" });
  r = await rep(h);
  assert.equal(r.income.actual, 400000);
  assert.equal(r.income.lines.find((l) => l.id === "salary").actual, 400000);
  assert.equal((await rep(h, "2032-05")).income.actual, null);
  assert.equal((await rep(w)).income, undefined);
});
