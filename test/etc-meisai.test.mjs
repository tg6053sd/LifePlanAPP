import { test } from "node:test";
import assert from "node:assert/strict";
import { parse } from "parse5";

process.env.APP_PASSCODE = "aikotoba";
delete process.env.TABLE_NAME;
const { handler, setEtcFetchForTest, storeForTest: store } = await import("../src/server/index.mjs");
const { parseMeisai, fetchMeisai, MeisaiError } = await import("../src/server/etc-meisai.mjs");
const { encryptSecret, decryptSecret } = await import("../src/server/auth.mjs");

// 公式の手引きの画面（https://www.etc-meisai.jp/tebiki/tebiki_03.html）の並びをまねた架空の明細
const row = ({ d1 = "31/03/17", t1 = "00:40", ic1 = "テスト東", d2 = "31/03/17", t2 = "01:20", ic2 = "テスト西", toll = "(2,130)<br>(-640)<br>1,490", pay = "0<br>1,490", note = "確認中<br>(深夜)" } = {}) =>
  `<tr><td><input type="checkbox" name="hakkoMeisai"></td><td>${d1}<br>${t1}<br>${ic1}</td><td>${d2}<br>${t2}<br>${ic2}</td><td>${toll}</td><td>${pay}</td><td>1<br>1234<br>********12345678</td><td>${note}</td></tr>`;
const page = (rows, extra = "") => `<html><body><a onclick="goPage('/etc/R?funccode=logout')">ログアウト</a><form name="frm"><input type="hidden" name="p" value="tok2"><p>明細期間 2031年03月01日 〜 2031年03月31日</p>${extra}
<table><tr><td><table><tr><th>対象</th><th>利用年月日<br>時分</th><th>通行料金</th><th>還元額適用料金<br>後納料金</th><th>車種</th><th>備考</th></tr>${rows}</table></td></tr></table></form></body></html>`;
const LOGIN = `<html><body><form name="frm"><input type="text" name="risLoginId" value=""><input type="password" name="risPassword" value=""><input type="button" name="focusTarget" value="x"><input type="hidden" name="p" value="tok1"></form></body></html>`;

test("明細の表を読む（還元額・料金なしの行・入口なし・欄のまとまり方の違い）", () => {
  const { rows, bad } = parseMeisai(
    parse(
      page(
        row() +
          row({ t2: "9:05", toll: "1,000", pay: "300<br>700", note: "確定" }) +
          row({ toll: "-", pay: "-<br>-" }) +
          row({ d1: "", t1: "", ic1: "", d2: "31/03/18 07:40", t2: "", ic2: "首都 テスト", toll: "950", pay: "0<br>950" })
      )
    )
  );
  assert.equal(bad, 0);
  assert.deepEqual(rows, [
    { date: "2031-03-17", time: "01:20", from: "テスト東", to: "テスト西", amount: 1490, fixed: false, card: "5678" },
    { date: "2031-03-17", time: "09:05", from: "テスト東", to: "テスト西", amount: 700, fixed: true, card: "5678" },
    { date: "2031-03-18", time: "07:40", from: "", to: "首都 テスト", amount: 950, fixed: false, card: "5678" },
  ]);
});

test("金額の欄のつじつまが合わない行は、推測せずに読めなかった行とする", () => {
  assert.deepEqual(parseMeisai(parse(page(row({ toll: "1,490", pay: "0<br>1,000" })))), { rows: [], bad: 1 });
});

// 架空のサイト: ログイン → 当月 → 前月 → ログアウト
function site({ ok = true, month = page(row()), prev = page(row({ d2: "31/02/10" })) } = {}) {
  const log = [];
  const fetchImpl = async (url, opt) => {
    log.push({ url: String(url), method: opt.method, body: opt.body, cookie: opt.headers.cookie });
    const u = new URL(url);
    let html;
    if (u.searchParams.get("funccode") === "prev") html = prev;
    else if (u.searchParams.get("funccode") === "logout") html = "bye";
    else if (opt.method === "GET") html = LOGIN;
    else html = ok ? month : LOGIN;
    return new Response(html, { headers: { "content-type": "text/html; charset=utf-8", "set-cookie": "JSESSIONID=abc:1; Path=/; HttpOnly" } });
  };
  return { log, fetchImpl };
}

test("ログインして当月と前月を読み、最後にログアウトする", async () => {
  const s = site({ month: page(row(), `<input type="button" value="前月<<" onclick="submitPage('frm','/etc/R?funccode=prev');">`) });
  const rows = await fetchMeisai({ loginId: "tester", password: "pass-word+1", prevMonth: true, fetchImpl: s.fetchImpl });
  assert.deepEqual(rows.map((r) => r.date), ["2031-03-17", "2031-02-10"]);
  const sent = new URLSearchParams(s.log[1].body);
  assert.equal(sent.get("risLoginId"), "tester");
  assert.equal(sent.get("risPassword"), "pass-word+1");
  assert.equal(sent.get("p"), "tok1");
  assert.equal(s.log[1].cookie, "JSESSIONID=abc:1");
  assert.equal(new URLSearchParams(s.log[2].body).get("p"), "tok2");
  assert.match(s.log.at(-1).url, /logout/);
  assert.ok(s.log.every((x) => x.url.startsWith("https://www2.etc-meisai.jp/")));
});

test("ログインできない・つながらない・つくりが違う を見分ける", async () => {
  const run = (o) => fetchMeisai({ loginId: "tester", password: "password1", ...o });
  await assert.rejects(run({ fetchImpl: site({ ok: false }).fetchImpl }), (e) => e instanceof MeisaiError && e.kind === "auth");
  await assert.rejects(run({ fetchImpl: async () => new Response("no", { status: 403 }) }), (e) => e.kind === "unavailable");
  await assert.rejects(run({ fetchImpl: site({ month: "<html><body><table><tr><td>山田 1234</td></tr></table></body></html>" }).fetchImpl }), (e) => {
    assert.equal(e.kind, "layout");
    assert.match(e.skeleton, /<td>字字 9999<\/td>/); // 表の中身は伏せる
    return true;
  });
  // ほかのサイトへの移動にはついていかない
  const urls = [];
  await assert.rejects(run({ fetchImpl: async (u) => (urls.push(String(u)), new Response(null, { status: 302, headers: { location: "https://evil.example/" } })) }), (e) => e.kind === "layout");
  assert.equal(urls.length, 1);
});

test("ログイン情報は暗号化され、合言葉が違うと読めない", () => {
  const enc = encryptSecret({ loginId: "tester", password: "secret-pass" });
  assert.ok(!Buffer.from(enc, "base64").toString("latin1").includes("secret-pass"));
  assert.deepEqual(decryptSecret(enc), { loginId: "tester", password: "secret-pass" });
  process.env.APP_PASSCODE = "betsuno";
  assert.equal(decryptSecret(enc), null);
  process.env.APP_PASSCODE = "aikotoba";
});

const call = async (method, path, { body, token } = {}) => {
  const r = await handler({ rawPath: path, headers: { authorization: `Bearer ${token}` }, requestContext: { http: { method } }, body: body ? JSON.stringify(body) : undefined });
  return { status: r.statusCode, data: JSON.parse(r.body) };
};
const login = async (member) => (await call("POST", "/api/login", { body: { member, passcode: "aikotoba" } })).data.token;
const auto = () => handler({ source: "kakeibo.etc" });

test("登録 → 確認待ち → 反映 → 確定で金額が変わったら直す。二重に入れない。ママには見せない", async () => {
  const papa = await login("husband");
  const mama = await login("wife");
  let calls = 0;
  let rows = [{ date: "2031-03-17", time: "01:20", from: "テスト東", to: "テスト西", amount: 1490, fixed: false, card: "5678" }];
  setEtcFetchForTest(async (c) => {
    calls++;
    if (c.password !== "password1") throw new MeisaiError("auth", "ログインできませんでした");
    return rows;
  });
  assert.deepEqual(await auto(), { skipped: "not registered" });
  assert.equal(calls, 0);
  for (const m of ["GET", "PUT", "POST", "DELETE"]) assert.equal((await call(m, "/api/etc", { token: mama, body: m === "GET" ? undefined : {} })).status, 403);

  // パスワード違い: 自動では二度と試さない
  let r = await call("PUT", "/api/etc", { token: papa, body: { loginId: "tester", password: "wrong-pass" } });
  assert.equal(r.data.status.error.kind, "auth");
  assert.ok(!JSON.stringify(r.data).includes("wrong-pass"));
  assert.ok(!JSON.stringify(await store.getDoc("ETC", "LOGIN")).includes("wrong-pass"));
  assert.equal(calls, 1);
  assert.deepEqual(await auto(), { skipped: "auth" });
  assert.equal(calls, 1);

  r = await call("PUT", "/api/etc", { token: papa, body: { loginId: "tester", password: "password1" } });
  assert.equal(r.data.status.error, null);
  assert.equal(r.data.status.total, 1);
  assert.deepEqual(await auto(), { queued: 0, updated: 0 });

  let rev = (await call("GET", "/api/card-review", { token: papa })).data;
  assert.equal(rev.pending.length, 1);
  const c = rev.pending[0];
  assert.deepEqual([c.shop, c.amount, c.categoryId, c.subId, c.match], ["ETC高速 テスト東→テスト西", 1490, "car", "道路料金", "none"]);

  await call("POST", "/api/card-review", { token: papa, body: { items: [{ id: c.id, action: "add", categoryId: "car", subId: "ガソリン" }] } });
  // 費目は区間ごとではなく「ETC高速」で覚える。確定で金額が変わったら支出も直す
  rows = [{ ...rows[0], amount: 1750, fixed: true }, { ...rows[0], date: "2031-03-20", to: "テスト南", amount: 500 }];
  assert.deepEqual(await auto(), { queued: 1, updated: 1 });
  rev = (await call("GET", "/api/card-review", { token: papa })).data;
  assert.deepEqual(rev.pending.map((x) => [x.amount, x.subId]), [[500, "ガソリン"]]);
  assert.deepEqual((await store.listExpenses("2031-03")).map((e) => e.amount), [1750]);

  // 手で直した金額は残す
  const e = (await store.listExpenses("2031-03"))[0];
  await store.putExpense("2031-03", { ...e, amount: 999 });
  rows = [{ ...rows[0], amount: 1800 }];
  await auto();
  assert.deepEqual((await store.listExpenses("2031-03")).map((x) => x.amount), [999]);

  await call("DELETE", "/api/etc", { token: papa, body: {} });
  assert.deepEqual(await auto(), { skipped: "not registered" });
  assert.equal(await store.getDoc("ETC", "LOGIN"), null);
});
