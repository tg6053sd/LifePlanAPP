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

const review = async (t) => (await call("GET", "/api/card-review", { token: t })).data;
const decide = (t, items) => call("POST", "/api/card-review", { token: t, body: { items } });

test("メールはすぐ支出にせず確認待ちに入れる。同じメールは二度入れない", async () => {
  const r = await send([{ id: "m1", subject: "ご利用のお知らせ", body: mailNow("2031/03/01", "セブンイレブン", "450") }]);
  assert.equal(r.status, 200);
  assert.equal(r.data.queued, 1);
  assert.equal((await send([{ id: "m1", subject: "x", body: mailNow("2031/03/01", "セブンイレブン", "450") }])).data.already, 1);
  const p = await login("husband");
  const m = await call("GET", "/api/month", { token: p, q: { m: "2031-03" } });
  assert.equal(m.data.expenses.length, 0);
  assert.equal(m.data.cardPending, 1);
  const rv = await review(p);
  assert.equal(rv.pending.length, 1);
  assert.equal(rv.pending[0].match, "none");
  assert.notEqual(rv.pending[0].categoryId, "other"); // よくある店は費目の案がある
  // 登録 → 支出（カード・src=card）になり、確認待ちから消える。戻すと支出も消える
  const id = rv.pending[0].id;
  const ap = await decide(p, [{ id, action: "add" }]);
  assert.equal(ap.data.added, 1);
  assert.equal(ap.data.pending.length, 0);
  let e = (await call("GET", "/api/month", { token: p, q: { m: "2031-03" } })).data.expenses;
  assert.equal(e.length, 1);
  assert.equal(e[0].src, "card");
  assert.equal(e[0].payment, "card");
  assert.equal(e[0].memo, "セブンイレブン");
  const un = await decide(p, [{ id, action: "undo" }]);
  assert.equal(un.data.pending.length, 1);
  e = (await call("GET", "/api/month", { token: p, q: { m: "2031-03" } })).data.expenses;
  assert.equal(e.length, 0);
});

test("登録するときに日付を直し、メモを入れられる（月をまたいでも戻せる）", async () => {
  const p = await login("husband");
  await send([{ id: "d1", subject: "x", body: mailNow("2031/04/01", "テストベーカリー", "640") }]);
  const c = (await review(p)).pending.find((x) => x.shop === "テストベーカリー");
  const ap = await decide(p, [{ id: c.id, action: "add", categoryId: "food", subId: "食料品", date: "2031-03-30", memo: "  パン（子供の朝ごはん）  " }]);
  assert.equal(ap.data.added, 1);
  assert.equal((await call("GET", "/api/month", { token: p, q: { m: "2031-04" } })).data.expenses.filter((e) => e.id === c.id).length, 0);
  let e = (await call("GET", "/api/month", { token: p, q: { m: "2031-03" } })).data.expenses.find((x) => x.id === c.id);
  assert.equal(e.date, "2031-03-30");
  assert.equal(e.memo, "パン（子供の朝ごはん）");
  const done = ap.data.done.find((x) => x.id === c.id);
  assert.equal(done.entryDate, "2031-03-30");
  await decide(p, [{ id: c.id, action: "undo" }]);
  e = (await call("GET", "/api/month", { token: p, q: { m: "2031-03" } })).data.expenses.find((x) => x.id === c.id);
  assert.equal(e, undefined);
  // 明細から大きく離れた日付・形の違う日付は使わず、明細の日付で登録する
  await decide(p, [{ id: c.id, action: "add", categoryId: "food", date: "2030-01-01", memo: "" }]);
  e = (await call("GET", "/api/month", { token: p, q: { m: "2031-04" } })).data.expenses.find((x) => x.id === c.id);
  assert.equal(e.date, "2031-04-01");
  assert.equal(e.memo, "");
  await decide(p, [{ id: c.id, action: "undo" }]);
});

test("似た明細は、入力済みの支出の日付をカードの日付に直せる（月またぎ・戻す）。1件ずつ反映できる", async () => {
  const w = await login("wife");
  const p = await login("husband");
  const mama = (await call("POST", "/api/expenses", { token: w, body: { amount: 777, categoryId: "food", memo: "八百屋", date: "2031-07-01" } })).data.expense;
  await send([
    { id: "f1", subject: "x", body: mailNow("2031/06/29", "テスト八百屋", "777") },
    { id: "f2", subject: "x", body: mailNow("2031/06/29", "テスト文具", "330") },
  ]);
  const rv = await review(p);
  const c = rv.pending.find((x) => x.shop === "テスト八百屋");
  assert.equal(c.match, "near");
  // 1件だけ反映。もう1件は確認待ちに残る
  const ap = await decide(p, [{ id: c.id, action: "skip", targetId: c.target.id, fixDate: true }]);
  assert.equal(ap.data.skipped, 1);
  assert.ok(ap.data.pending.some((x) => x.shop === "テスト文具"));
  const month = async (m) => (await call("GET", "/api/month", { token: p, q: { m } })).data.expenses.find((x) => x.id === mama.id);
  assert.equal(await month("2031-07"), undefined);
  const moved = await month("2031-06");
  assert.equal(moved.date, "2031-06-29");
  assert.equal(moved.payment, "card");
  assert.equal(moved.memo, "八百屋");
  assert.equal(ap.data.done.find((x) => x.id === c.id).dateFixedFrom, "2031-07-01");
  // 戻すと日付も支払方法も元どおり
  await decide(p, [{ id: c.id, action: "undo" }]);
  assert.equal(await month("2031-06"), undefined);
  const back = await month("2031-07");
  assert.equal(back.date, "2031-07-01");
  assert.equal(back.payment, null);
  // fixDate なしなら日付はそのまま
  await decide(p, [{ id: c.id, action: "skip", targetId: c.target.id }]);
  assert.equal((await month("2031-07")).date, "2031-07-01");
  await decide(p, [{ id: c.id, action: "undo" }]);
});

test("登録しないで、入力済みの支出（ママの入力）の費目と日付を直す。戻すと元どおり", async () => {
  const w = await login("wife");
  const p = await login("husband");
  const mama = (await call("POST", "/api/expenses", { token: w, body: { amount: 5555, categoryId: "food", memo: "", date: "2031-08-10" } })).data.expense;
  await send([{ id: "g1", subject: "x", body: mailNow("2031/08/10", "テストホームセンター", "5,555") }]);
  const c = (await review(p)).pending.find((x) => x.shop === "テストホームセンター");
  assert.equal(c.match, "same");
  const ap = await decide(p, [{ id: c.id, action: "skip", targetId: mama.id, categoryId: "daily", subId: "日用品", date: "2031-08-09" }]);
  assert.equal(ap.data.skipped, 1);
  assert.equal(ap.data.added, 0);
  const all = (await call("GET", "/api/month", { token: p, q: { m: "2031-08" } })).data.expenses;
  assert.equal(all.filter((x) => x.amount === 5555).length, 1); // 二重にならない
  const e = all.find((x) => x.id === mama.id);
  assert.equal(e.categoryId, "daily");
  assert.equal(e.subId, "日用品");
  assert.equal(e.date, "2031-08-09");
  assert.equal(e.payment, "card");
  assert.equal(e.by, "wife");
  await decide(p, [{ id: c.id, action: "undo" }]);
  const back = (await call("GET", "/api/month", { token: p, q: { m: "2031-08" } })).data.expenses.find((x) => x.id === mama.id);
  assert.equal(back.categoryId, "food");
  assert.equal(back.date, "2031-08-10");
  assert.equal(back.payment, null);
  // 立替の費目には付け替えない（費目はそのまま）
  await decide(p, [{ id: c.id, action: "skip", targetId: mama.id, categoryId: "special", subId: "立替払い" }]);
  assert.equal((await call("GET", "/api/month", { token: p, q: { m: "2031-08" } })).data.expenses.find((x) => x.id === mama.id).categoryId, "food");
  await decide(p, [{ id: c.id, action: "undo" }]);
});

test("ママには確認待ちが見えず、確認画面も使えない", async () => {
  const w = await login("wife");
  const m = await call("GET", "/api/month", { token: w, q: { m: "2031-03" } });
  assert.equal(m.data.cardPending, undefined);
  assert.equal((await call("GET", "/api/card-review", { token: w })).status, 403);
  assert.equal((await call("POST", "/api/card-review", { token: w, body: { items: [] } })).status, 403);
  assert.equal((await call("GET", "/api/card-setup", { token: w })).status, 403);
});

test("自動の突合: 同じ日・同じ金額は「同じ」、3日以内は「似た」、1件の入力は1件にだけ当てる", async () => {
  const w = await login("wife");
  const p = await login("husband");
  const mama = await call("POST", "/api/expenses", { token: w, body: { amount: 980, categoryId: "food", memo: "スーパー", date: "2031-05-03" } });
  await call("POST", "/api/expenses", { token: w, body: { amount: 1500, categoryId: "food", date: "2031-05-08" } });
  await send([
    { id: "s1", subject: "x", body: mailNow("2031/05/03", "テストスーパー", "980") },
    { id: "s2", subject: "x", body: mailNow("2031/05/03", "テストスーパー", "980") }, // 2回目の同じ金額（入力は1件だけ）
    { id: "s3", subject: "x", body: mailNow("2031/05/06", "テスト食堂", "1,500") },
    { id: "s4", subject: "x", body: mailNow("2031/05/20", "ナゾノミセ", "2,000") },
  ]);
  const rv = await review(p);
  const by = (shop, amount) => rv.pending.filter((c) => c.shop === shop && c.amount === amount);
  const sup = by("テストスーパー", 980).map((c) => c.match).sort();
  assert.deepEqual(sup, ["none", "same"]);
  assert.equal(by("テストスーパー", 980).find((c) => c.match === "same").target.id, mama.data.expense.id);
  assert.equal(by("テスト食堂", 1500)[0].match, "near");
  const nazo = by("ナゾノミセ", 2000)[0];
  assert.equal(nazo.match, "none");
  assert.equal(nazo.guessed, false);

  // 同じ明細は登録しない（ママの入力の支払方法が空ならカードにする）。新しい明細は費目を選んで登録 → お店を覚える
  const same = by("テストスーパー", 980).find((c) => c.match === "same");
  const items = rv.pending.filter((c) => c.date.startsWith("2031-05")).map((c) =>
    c === nazo ? { id: c.id, action: "add", categoryId: "hobby", subId: "ゴルフ" } : { id: c.id, action: c.match === "none" ? "add" : "skip", targetId: c.target?.id }
  );
  const ap = await decide(p, items);
  assert.equal(ap.data.added, 2);
  assert.equal(ap.data.skipped, 2);
  const ex = (await call("GET", "/api/month", { token: p, q: { m: "2031-05" } })).data.expenses;
  assert.equal(ex.length, 4); // ママ2件 + 登録2件
  assert.equal(ex.find((e) => e.id === mama.data.expense.id).payment, "card");
  assert.equal(ex.find((e) => e.memo === "ナゾノミセ").categoryId, "hobby");
  // 戻すと支払方法も元に戻る
  await decide(p, [{ id: same.id, action: "undo" }]);
  const ex2 = (await call("GET", "/api/month", { token: p, q: { m: "2031-05" } })).data.expenses;
  assert.equal(ex2.find((e) => e.id === mama.data.expense.id).payment, null);
  // 次の同じお店は覚えた費目が案になる
  await send([{ id: "s5", subject: "x", body: mailNow("2031/05/25", "ナゾノミセ", "3,000") }]);
  const next = (await review(p)).pending.find((c) => c.amount === 3000);
  assert.equal(next.categoryId, "hobby");
  assert.equal(next.subId, "ゴルフ");
});

test("読めないメールは設定画面に件名を出す。スクリプトに鍵とURLが入る", async () => {
  await send([{ id: "u1", at: "2031-05-03T01:00:00.000Z", subject: "ご利用のお知らせ（形が違う）", body: "読めない本文" }]);
  const p = await login("husband");
  const s = await call("GET", "/api/card-setup", { token: p });
  assert.equal(s.status, 200);
  assert.equal(s.data.status.unread[0].subject, "ご利用のお知らせ（形が違う）");
  assert.ok(s.data.script.includes(cardKey()));
  assert.ok(s.data.script.includes("https://example.lambda-url.ap-northeast-1.on.aws/"));
});

test("マネーフォワードの取り込みは、カード明細で登録した同じ日・同じ金額の明細を入れない", async () => {
  await send([{ id: "m6", subject: "x", body: mailNow("2031/06/10", "セブンイレブン", "700") }]);
  const p = await login("husband");
  const c = (await review(p)).pending.find((x) => x.date === "2031-06-10");
  await decide(p, [{ id: c.id, action: "add" }]);
  const rec = (mfId, amount, date = "2031-06-10") => ({ mfId, date, calc: true, transfer: false, content: "セブンイレブン", amount: -amount, inst: "三井住友カード", major: "食費", minor: "食料品", memo: "" });
  const records = [rec("a1", 700), rec("a2", 700), rec("a3", 1200)];
  const chk = await call("POST", "/api/import", { token: p, body: { step: "check", records } });
  assert.equal(chk.data.months[0].card, 1);
  const ap = await call("POST", "/api/import", { token: p, body: { step: "apply", months: ["2031-06"], records } });
  assert.equal(ap.data.months[0].added, 2);
  const m = await call("GET", "/api/month", { token: p, q: { m: "2031-06" } });
  assert.equal(m.data.expenses.length, 3);
});

test("カード明細は投資の費目と立替でも登録できる（立替は設定で費目を消していても選べる）", async () => {
  const p = await login("husband");
  await send([
    { id: "v1", subject: "x", body: mailNow("2031/07/03", "テスト証券", "30,000") },
    { id: "v2", subject: "x", body: mailNow("2031/07/04", "テスト立替店", "5,000") },
  ]);
  // 立替払いの費目を設定画面で消した状態にする
  const tree = (await call("GET", "/api/month", { token: p, q: { m: "2031-07" } })).data.tree;
  const cats = tree.cats.filter((c) => !c.deleted).map((c) => ({ ...c, subs: c.subs.filter((x) => !x.deleted && x.id !== "立替払い") }));
  assert.equal((await call("PUT", "/api/tree", { token: p, body: { tree: { cats } } })).status, 200);
  const rv = await review(p);
  const of = (shop) => rv.pending.find((c) => c.shop === shop);
  const ap = await decide(p, [
    { id: of("テスト証券").id, action: "add", categoryId: "other", subId: "積立NISA・投信" },
    { id: of("テスト立替店").id, action: "add", categoryId: "special", subId: "立替払い" },
  ]);
  assert.equal(ap.data.added, 2);
  const d = (await call("GET", "/api/month", { token: p, q: { m: "2031-07" } })).data;
  assert.equal(d.expenses.find((e) => e.memo === "テスト証券").subId, "積立NISA・投信");
  assert.ok(!d.expenses.some((e) => e.memo === "テスト立替店"));
  assert.equal(d.advances.find((e) => e.memo === "テスト立替店").dir, "out");
});
