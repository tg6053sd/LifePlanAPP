import { test, mock } from "node:test";
import assert from "node:assert/strict";
import { createECDH, randomBytes } from "node:crypto";

process.env.APP_PASSCODE = "aikotoba";
delete process.env.TABLE_NAME;
const { handler, sendReminders } = await import("../src/server/index.mjs");
const { setPushFetchForTest, decrypt, encrypt } = await import("../src/server/webpush.mjs");
const { duePayments, dueDate, validSubscription, isBankHoliday } = await import("../src/server/recurring.mjs");

const call = async (method, path, { body, token, q } = {}) => {
  const r = await handler({
    rawPath: path,
    queryStringParameters: q,
    headers: { host: "example.lambda-url.ap-northeast-1.on.aws", ...(token ? { authorization: `Bearer ${token}` } : {}) },
    requestContext: { http: { method } },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: r.statusCode, data: JSON.parse(r.body) };
};
const login = async (member) => (await call("POST", "/api/login", { body: { member, passcode: "aikotoba" } })).data.token;
// 日本時間のその日の朝10時にする
const at = (date) => mock.timers.enable({ apis: ["Date"], now: new Date(`${date}T01:00:00Z`) });

test("支払日は月末を超えない（31日・月末は2月なら28日）", () => {
  assert.equal(dueDate({ day: 31 }, "2027-02"), "2027-02-28");
  assert.equal(dueDate({ day: 5 }, "2026-12"), "2026-12-05");
});

test("祝日・銀行の休業日（振替休日・国民の休日・年末年始も）", () => {
  for (const d of ["2026-01-01", "2026-01-12", "2026-02-11", "2026-02-23", "2026-03-20", "2026-04-29", "2026-05-06", "2026-07-20", "2026-08-11", "2026-09-21", "2026-09-22", "2026-09-23", "2026-10-12", "2026-11-03", "2026-11-23", "2026-12-31", "2027-01-02", "2027-01-03", "2027-03-21", "2027-03-22"])
    assert.ok(isBankHoliday(d), d);
  for (const d of ["2026-05-07", "2026-12-28", "2026-12-30", "2027-01-04", "2026-09-24"]) assert.equal(isBankHoliday(d), false, d);
});

test("土日祝に当たったら前後の平日にずらす。2か月に1回は奇数月・偶数月だけ", () => {
  // 2026-12-27 は日曜
  assert.equal(dueDate({ day: 27, shift: "none" }, "2026-12"), "2026-12-27");
  assert.equal(dueDate({ day: 27, shift: "after" }, "2026-12"), "2026-12-28");
  assert.equal(dueDate({ day: 27, shift: "before" }, "2026-12"), "2026-12-25");
  // 月末（2027-01-31 は日曜）を次の平日 → 2月1日。1月1日（祝日）を前に → 12月30日（12/31 は銀行休業日）
  assert.equal(dueDate({ day: 31, shift: "after" }, "2027-01"), "2027-02-01");
  assert.equal(dueDate({ day: 1, shift: "before" }, "2027-01"), "2026-12-30");
  // 敬老の日・国民の休日・秋分の日の連休（2026-09-19〜23）
  assert.equal(dueDate({ day: 20, shift: "after" }, "2026-09"), "2026-09-24");
  assert.equal(dueDate({ day: 10, cycle: "even" }, "2026-12"), "2026-12-10");
  assert.equal(dueDate({ day: 10, cycle: "even" }, "2027-01"), null);
  assert.equal(dueDate({ day: 10, cycle: "odd" }, "2027-01"), "2027-01-10");
});

test("前にずれて次の月の分が今月に来たら、今月のうちに登録待ちになる", () => {
  const items = [{ id: "n", name: "NHK", day: 1, shift: "before", cycle: "odd", amount: 2200, active: true, createdAt: "2026-12-01T00:00:00Z" }];
  const due = duePayments(items, {}, "2026-12-30", () => "2026-11", () => "2027-01");
  assert.deepEqual(due.map((x) => `${x.month}:${x.date}`), ["2027-01:2026-12-30"]);
});

test("登録待ちは支払日が来たものだけ。前の月の分は、その日より前に作った支払いだけ", () => {
  const prev = (m) => (m === "2027-01" ? "2026-12" : "2026-11");
  const next = () => "2027-02";
  const items = [
    { id: "a", name: "Netflix", day: 5, amount: 1490, active: true, createdAt: "2026-12-01T00:00:00Z" },
    { id: "b", name: "電気", day: 20, amount: null, active: true, createdAt: "2026-12-01T00:00:00Z" },
    { id: "c", name: "新しい", day: 3, amount: 100, active: true, createdAt: "2027-01-02T00:00:00Z" },
    { id: "d", name: "止めた", day: 1, amount: 100, active: false, createdAt: "2026-11-01T00:00:00Z" },
  ];
  const due = duePayments(items, { "2026-12": { done: { a: { status: "added" } } } }, "2027-01-05", prev, next);
  assert.deepEqual(due.map((x) => `${x.id}:${x.date}:${x.today}`), ["b:2026-12-20:false", "c:2027-01-03:false", "a:2027-01-05:true"]);
});

test("通知の宛先はブラウザの通知サーバーだけ", () => {
  const keys = { p256dh: Buffer.alloc(65, 4).toString("base64url"), auth: Buffer.alloc(16).toString("base64url") };
  assert.ok(validSubscription({ endpoint: "https://web.push.apple.com/QW", keys }));
  assert.ok(validSubscription({ endpoint: "https://fcm.googleapis.com/fcm/send/x", keys }));
  assert.equal(validSubscription({ endpoint: "https://evil.example.com/x", keys }), null);
  assert.equal(validSubscription({ endpoint: "http://web.push.apple.com/x", keys }), null);
});

test("暗号化した通知は、受け取る端末の鍵で読める", () => {
  const ua = createECDH("prime256v1");
  ua.generateKeys();
  const auth = randomBytes(16).toString("base64url");
  const uaPublic = ua.getPublicKey().toString("base64url");
  const data = encrypt("今日はNetflixの支払日です", { p256dh: uaPublic, auth });
  assert.equal(decrypt(data, { uaPrivate: ua.getPrivateKey().toString("base64url"), uaPublic, auth }), "今日はNetflixの支払日です");
});

test("毎月の支払い: 登録→支払日にホームでお知らせ→固定額は金額そのまま・変動は入力して登録→取り消し", async () => {
  at("2026-12-13");
  const t = await login("husband");
  const w = await login("wife");
  assert.equal((await call("GET", "/api/recurring", { token: w })).status, 403);
  const bad = await call("PUT", "/api/recurring", { token: t, body: { items: [{ name: "", day: 5, categoryId: "hobby" }] } });
  assert.equal(bad.status, 400);
  const put = await call("PUT", "/api/recurring", {
    token: t,
    body: {
      items: [
        { name: "Netflix", day: 15, amount: 1490, categoryId: "hobby", payment: "card" },
        { name: "電気代", day: 31, amount: "", categoryId: "utility", payment: "card" },
      ],
    },
  });
  assert.equal(put.status, 200, JSON.stringify(put.data));
  assert.equal(put.data.items.length, 2);
  assert.equal(put.data.items[1].amount, null);
  assert.equal(put.data.items[0].cycle, "monthly");
  assert.equal(put.data.items[0].shift, "none");
  assert.ok(put.data.items[0].subId, "費目は分類のいつもの費目");
  assert.equal(put.data.due.length, 0);
  assert.ok(put.data.push.publicKey);

  mock.timers.reset();
  at("2026-12-15");
  let m = await call("GET", "/api/month", { token: t, q: { m: "2026-12" } });
  assert.deepEqual(m.data.recurDue, { count: 1, names: ["Netflix"] });
  assert.equal((await call("GET", "/api/month", { token: w, q: { m: "2026-12" } })).data.recurDue, undefined);

  const nf = put.data.items[0];
  let r = await call("POST", "/api/recurring/pay", { token: t, body: { itemId: nf.id, month: "2026-12", action: "add" } });
  assert.equal(r.status, 200);
  assert.equal(r.data.due.length, 0);
  m = await call("GET", "/api/month", { token: t, q: { m: "2026-12" } });
  const e = m.data.expenses.find((x) => x.memo === "Netflix");
  assert.equal(e.amount, 1490);
  assert.equal(e.date, "2026-12-15");
  assert.equal(e.payment, "card");
  assert.equal(e.src, "recur");
  assert.equal(m.data.recurDue, null);
  // 2回目は断る
  assert.equal((await call("POST", "/api/recurring/pay", { token: t, body: { itemId: nf.id, month: "2026-12", action: "add" } })).status, 409);

  mock.timers.reset();
  at("2027-01-02");
  r = await call("GET", "/api/recurring", { token: t });
  assert.deepEqual(r.data.due.map((x) => `${x.name}:${x.date}`), ["電気代:2026-12-31"]);
  const el = put.data.items[1];
  assert.equal((await call("POST", "/api/recurring/pay", { token: t, body: { itemId: el.id, month: "2026-12", action: "add" } })).status, 400, "変動は金額が要る");
  r = await call("POST", "/api/recurring/pay", { token: t, body: { itemId: el.id, month: "2026-12", action: "add", amount: 8234 } });
  assert.equal(r.data.due.length, 0);
  m = await call("GET", "/api/month", { token: t, q: { m: "2026-12" } });
  assert.equal(m.data.expenses.find((x) => x.memo === "電気代").amount, 8234);
  // 取り消すと支出も消えて、また登録待ちに戻る
  r = await call("POST", "/api/recurring/pay", { token: t, body: { itemId: el.id, month: "2026-12", action: "undo" } });
  assert.equal(r.data.due.length, 1);
  m = await call("GET", "/api/month", { token: t, q: { m: "2026-12" } });
  assert.equal(m.data.expenses.find((x) => x.memo === "電気代"), undefined);
  // 見送り
  r = await call("POST", "/api/recurring/pay", { token: t, body: { itemId: el.id, month: "2026-12", action: "skip" } });
  assert.equal(r.data.due.length, 0);
  assert.equal(r.data.history.find((x) => x.itemId === el.id).status, "skipped");
  mock.timers.reset();
});

test("支払日の朝の通知: 端末を登録して、今日が支払日の分だけ送る。使えなくなった端末は外す", async () => {
  at("2027-03-10");
  const t = await login("husband");
  await call("PUT", "/api/recurring", { token: t, body: { items: [{ name: "Spotify", day: 10, amount: 980, categoryId: "hobby", payment: "card" }] } });
  const ua = createECDH("prime256v1");
  ua.generateKeys();
  const keys = { p256dh: ua.getPublicKey().toString("base64url"), auth: randomBytes(16).toString("base64url") };
  assert.equal((await call("POST", "/api/push", { token: t, body: { subscription: { endpoint: "https://evil.example.com/x", keys } } })).status, 400);
  assert.equal((await call("POST", "/api/push", { token: t, body: { subscription: { endpoint: "https://web.push.apple.com/AAA", keys }, device: "iPhone" } })).status, 200);
  assert.equal((await call("POST", "/api/push", { token: t, body: { subscription: { endpoint: "https://fcm.googleapis.com/fcm/send/BBB", keys }, device: "PC" } })).status, 200);

  const sent = [];
  setPushFetchForTest(async (url, opts) => {
    sent.push({ url, opts });
    return { ok: !url.includes("BBB"), status: url.includes("BBB") ? 410 : 201 };
  });
  // 外からの呼び出し（関数URL）は requestContext つきなので、通知は送れない
  const r = await handler({ source: "kakeibo.reminder" });
  assert.equal(r.sent, 1);
  assert.equal(sent.length, 2);
  const apple = sent.find((x) => x.url.includes("apple"));
  assert.match(apple.opts.headers.authorization, /^vapid t=.+, k=/);
  const msg = JSON.parse(decrypt(apple.opts.body, { uaPrivate: ua.getPrivateKey().toString("base64url"), uaPublic: keys.p256dh, auth: keys.auth }));
  assert.equal(msg.title, "💳 今日はSpotifyの支払日です");
  assert.match(msg.body, /Spotify ¥980/);
  // 410 だった PC は外れている
  const st = await call("GET", "/api/recurring", { token: t });
  assert.deepEqual(st.data.push.devices.map((x) => x.device), ["iPhone"]);

  // 次の日は今日の支払いが無いので送らない（登録待ちが残っていても毎朝は送らない）
  mock.timers.reset();
  at("2027-03-11");
  sent.length = 0;
  assert.equal((await sendReminders()).sent, 0);
  assert.equal(sent.length, 0);
  setPushFetchForTest(null);
  mock.timers.reset();
});

test("年をまたいでずれた支払い（1月分が12/30に来る）は、12月の支出として登録し、取り消せる", async () => {
  at("2026-12-30");
  const t = await login("husband");
  const put = await call("PUT", "/api/recurring", { token: t, body: { items: [{ name: "NHK", day: 1, cycle: "odd", shift: "before", amount: 2200, categoryId: "phone", payment: "card" }] } });
  assert.equal(put.status, 200);
  assert.equal(put.data.items[0].cycle, "odd");
  const st = await call("GET", "/api/recurring", { token: t });
  assert.deepEqual(st.data.due.map((x) => `${x.month}:${x.date}`), ["2027-01:2026-12-30"]);
  const id = put.data.items[0].id;
  await call("POST", "/api/recurring/pay", { token: t, body: { itemId: id, month: "2027-01", action: "add" } });
  let m = await call("GET", "/api/month", { token: t, q: { m: "2026-12" } });
  assert.equal(m.data.expenses.find((x) => x.memo === "NHK")?.date, "2026-12-30");
  const r = await call("POST", "/api/recurring/pay", { token: t, body: { itemId: id, month: "2027-01", action: "undo" } });
  assert.equal(r.data.due.length, 1);
  m = await call("GET", "/api/month", { token: t, q: { m: "2026-12" } });
  assert.equal(m.data.expenses.find((x) => x.memo === "NHK"), undefined);
  mock.timers.reset();
});
