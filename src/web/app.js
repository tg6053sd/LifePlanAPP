// わが家の予算: 画面の処理（ビルド不要の素のJavaScript）
import { guessCategory } from "/receipt-parse.mjs";
import { PAYMENTS, KINDS, ADVANCE_SUB, isAdvanceSub, isPayment, paymentOf, treeIndex, splitByKind, budgetTotal } from "/categories.mjs";
import { parseCsv, mfRecords } from "/mf-import.mjs";
const $ = (sel, el = document) => el.querySelector(sel);
const app = $("#app");
const yen = (n) => `${n < 0 ? "−" : ""}¥${Math.abs(Math.round(n)).toLocaleString("ja-JP")}`;
const man = (n) => `${(n / 10000).toLocaleString("ja-JP", { maximumFractionDigits: 1 })}万円`;
// 年間の表用: 万円で小数1桁（例 52.3）
const m1 = (n) => (n / 10000).toLocaleString("ja-JP", { minimumFractionDigits: 1, maximumFractionDigits: 1 });
const kindName = (k) => (k === "advance" ? "立替" : KINDS.find((x) => x.id === k)?.name ?? "");
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const todayJst = () => new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10);

const state = {
  token: load("token"),
  month: todayJst().slice(0, 7),
  tab: "home",
  data: null,
  report: null, // 月次レポート（レポートのタブを開いたときだけ読む）
  reportView: load("reportView") === "year" ? "year" : "month", // レポート: 月次 or 年間
  year: null, // 年間レポート（/api/year）
  setView: "budget", // 設定: budget（月の予算）・special（臨時費）・income（収入）・tree（分類・費目）
  draft: null, // 設定画面で編集中の内容（保存するまで画面の中だけ）
  listView: "entries", // 履歴: entries（入力した支出）・receipts（保存したレシートを探す）
  rq: { q: "", from: "", to: "", min: "", max: "" }, // レシート検索の条件
  rr: null, // レシート検索の結果
};
// 分類・費目の引き方（データを読み直したときに作り直す）
let ix = treeIndex(null);

function load(k) {
  try { return localStorage.getItem(k); } catch { return null; }
}
function save(k, v) {
  try { v == null ? localStorage.removeItem(k) : localStorage.setItem(k, v); } catch { /* 保存できない環境でも動かす */ }
}

async function api(path, opts = {}) {
  const res = await fetch(path, {
    ...opts,
    headers: { "content-type": "application/json", authorization: `Bearer ${state.token ?? ""}`, ...(opts.headers ?? {}) },
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && path !== "/api/login") {
    logout();
    throw new Error(data.error ?? "ログインし直してください");
  }
  if (!res.ok) throw Object.assign(new Error(data.error ?? "通信に失敗しました"), { data });
  return data;
}

// ---------------- ログイン ----------------
function renderLogin() {
  app.replaceChildren($("#tpl-login").content.cloneNode(true));
  let member = load("member");
  const btn = $("#login-btn");
  const pass = $("#passcode");
  const sync = () => {
    app.querySelectorAll("[data-member]").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.member === member)));
    btn.disabled = !member || !pass.value;
  };
  app.querySelectorAll("[data-member]").forEach((b) => b.addEventListener("click", () => { member = b.dataset.member; sync(); }));
  pass.addEventListener("input", sync);
  const go = async () => {
    if (btn.disabled) return;
    btn.disabled = true;
    try {
      const r = await api("/api/login", { method: "POST", body: { member, passcode: pass.value } });
      state.token = r.token;
      save("token", r.token);
      save("member", member);
      await refresh();
    } catch (e) {
      const el = $("#login-error");
      el.textContent = e.message;
      el.hidden = false;
      sync();
    }
  };
  btn.addEventListener("click", go);
  pass.addEventListener("keydown", (e) => e.key === "Enter" && go());
  sync();
}

function logout() {
  state.token = null;
  state.data = null;
  save("token", null);
  renderLogin();
}

// ---------------- データ取得と集計 ----------------
async function refresh() {
  if (!state.token) return renderLogin();
  try {
    const thisMonth = todayJst().slice(0, 7) === state.month;
    const monthly = state.tab === "report" && state.reportView === "month";
    const yearly = state.tab === "report" && state.reportView === "year";
    const [data, report, year] = await Promise.all([
      api(`/api/month?m=${state.month}`),
      monthly ? api(`/api/report?m=${state.month}${thisMonth ? `&d=${Number(todayJst().slice(8, 10))}` : ""}`) : null,
      yearly ? api(`/api/year?y=${state.month.slice(0, 4)}`) : null,
    ]);
    state.data = data;
    ix = treeIndex(data.tree);
    state.report = report;
    state.year = year;
    render();
  } catch (e) {
    if (state.token) toast(e.message, true);
  }
}

// 生活費は生活費の費目だけで集計する（固定費・臨時費・投資の費目と立替は別枠）
function summarize(d) {
  const k = splitByKind(d.expenses, ix);
  const spent = k.living;
  const cats = d.budget.categories.map((c) => {
    const s = spent[c.id] ?? 0;
    const ratio = c.budget > 0 ? s / c.budget : s > 0 ? 2 : 0;
    return { ...c, spent: s, rest: c.budget - s, ratio, level: ratio > 1 ? "over" : ratio >= 0.8 ? "warn" : "" };
  });
  const living = cats;
  const sum = (arr, k) => arr.reduce((a, c) => a + c[k], 0);
  // 臨時費: この月の予定（年間予算のこの月の分）と使った額を費目ごとに
  const mi = Number(d.month.slice(5)) - 1;
  const plan = d.special?.plan ?? {};
  const keys = new Set([...Object.keys(plan).filter((key) => plan[key][mi] > 0), ...Object.keys(k.special)]);
  const byPlan = (a, b) => b.plan - a.plan || b.spent - a.spent;
  const special = [...keys].map((key) => subItem(key, plan[key]?.[mi] ?? 0, k.special[key] ?? 0)).sort(byPlan);
  // 固定費: この月の予算（費目ごと）と払った額
  const fixedPlan = d.budget.fixed ?? {};
  const fixed = [...new Set([...Object.keys(fixedPlan), ...Object.keys(k.fixed)])]
    .map((key) => subItem(key, fixedPlan[key] ?? 0, k.fixed[key] ?? 0))
    .filter((x) => x.plan || x.spent)
    .sort(byPlan);
  // 投資（実績だけ）と立替（立て替えた・戻った。収入にも支出にも入らない）
  const invest = Object.keys(k.invest).map((key) => subItem(key, 0, k.invest[key])).sort(byPlan);
  const adv = d.advances ?? [];
  const advOut = adv.filter((e) => e.dir !== "back").reduce((a, e) => a + e.amount, 0);
  const advBack = adv.filter((e) => e.dir === "back").reduce((a, e) => a + e.amount, 0);
  return {
    cats, living, fixed, special, invest, k,
    livingBudget: sum(living, "budget"), livingSpent: sum(living, "spent"),
    fixedPlan: sum(fixed, "plan"), fixedSpent: k.fixedTotal,
    specialPlan: sum(special, "plan"), specialSpent: k.specialTotal,
    investSpent: k.investTotal, advOut, advBack, advCount: adv.length,
  };
}

// "分類id/費目id" の1行（ホームの固定費・臨時費・投資）
function subItem(key, plan, spent) {
  const [cid, sid] = splitKey(key);
  const c = ix.cat(cid);
  return { key, cid, sid, icon: c?.icon ?? "❓", catName: c?.name ?? "", name: ix.subName(cid, sid), plan, spent };
}

function splitKey(key) {
  const i = key.indexOf("/");
  return i < 0 ? [key, ""] : [key.slice(0, i), key.slice(i + 1)];
}

// ---------------- 画面 ----------------
function render() {
  const d = state.data;
  if (!d) return;
  const [y, m] = state.month.split("-");
  app.innerHTML = `
    <header class="top">
      <div class="month">
        <button data-act="prev" aria-label="前の月">‹</button>
        <h1>${Number(y)}年${Number(m)}月</h1>
        <button data-act="next" aria-label="次の月">›</button>
      </div>
      <span class="me">${esc(d.me.name)}</span>
    </header>
    <main class="page">${{ home: homeHtml, list: listHtml, report: reportHtml, settings: settingsHtml }[state.tab](d)}</main>
    ${state.tab === "home" || (state.tab === "list" && state.listView !== "receipts") ? `<button class="fab" data-act="add">＋ 支出を入れる</button>` : ""}
    <nav class="tabs">
      ${[["home", "🏠", "ホーム"], ["list", "🧾", "履歴"], ["report", "📊", "レポート"], ["settings", "⚙️", "設定"]]
        .map(([id, ic, label]) => `<button data-tab="${id}" ${state.tab === id ? 'aria-current="page"' : ""}><span>${ic}</span>${label}</button>`)
        .join("")}
    </nav>`;
  app.querySelectorAll("[data-tab]").forEach((b) =>
    b.addEventListener("click", () => {
      state.tab = b.dataset.tab;
      state.draft = null;
      scrollTo(0, 0);
      // レポートは開いたときに読み込む（それまでは「読み込み中」を表示）
      if (state.tab === "report" && !reportLoaded()) {
        render();
        refresh();
      } else if (state.tab === "settings") openSettings(state.setView);
      else render();
    })
  );
  app.querySelectorAll("[data-goto]").forEach((b) => b.addEventListener("click", () => { state.month = b.dataset.goto; refresh(); }));
  $('[data-act="prev"]').addEventListener("click", () => shiftMonth(-1));
  $('[data-act="next"]').addEventListener("click", () => shiftMonth(1));
  $('[data-act="add"]')?.addEventListener("click", () => openAdd());
  $('[data-act="recur"]')?.addEventListener("click", () => openFromPush("recur"));
  $('[data-act="card-review"]')?.addEventListener("click", () => {
    state.tab = "settings";
    state.draft = null;
    scrollTo(0, 0);
    openSettings("card");
  });
  app.querySelectorAll("[data-hist]").forEach((b) => b.addEventListener("click", () => openHistory(b.dataset.hist)));
  app.querySelectorAll("[data-del]").forEach((b) =>
    b.addEventListener("click", (ev) => {
      ev.stopPropagation();
      removeEntry(...b.dataset.del.split(":"));
    })
  );
  app.querySelectorAll("[data-edit]").forEach((el) => {
    const open = () => openEdit(...el.dataset.edit.split(":"));
    el.addEventListener("click", open);
    el.addEventListener("keydown", (ev) => (ev.key === "Enter" || ev.key === " ") && (ev.preventDefault(), open()));
  });
  app.querySelectorAll("[data-ymonth]").forEach((b) =>
    b.addEventListener("click", () => {
      state.month = b.dataset.ymonth;
      state.reportView = "month";
      save("reportView", "month");
      render();
      refresh();
    })
  );
  app.querySelectorAll("[data-rview]").forEach((b) =>
    b.addEventListener("click", () => {
      state.reportView = b.dataset.rview;
      save("reportView", state.reportView);
      render();
      if (!reportLoaded()) refresh();
    })
  );
  app.querySelectorAll("[data-lview]").forEach((b) =>
    b.addEventListener("click", () => {
      state.listView = b.dataset.lview;
      render();
      if (state.listView === "receipts" && !state.rr) searchReceipts();
    })
  );
  $("#logout")?.addEventListener("click", logout);
  if (state.tab === "settings") bindSettings();
  if (state.tab === "list" && state.listView === "receipts") bindReceipts();
}

function reportLoaded() {
  return state.reportView === "year" ? state.year?.year === state.month.slice(0, 4) : state.report?.month === state.month;
}

// ホームは生活費だけ（固定費・臨時費・投資と立替は「📊レポート」の「年間」で見る）
function homeHtml(d) {
  const s = summarize(d);
  const rest = s.livingBudget - s.livingSpent;
  const pct = s.livingBudget ? Math.min(100, (s.livingSpent / s.livingBudget) * 100) : 0;
  const lvl = rest < 0 ? "over" : s.livingSpent / s.livingBudget >= 0.8 ? "warn" : "";
  const over = s.living.filter((c) => c.level === "over");
  const warn = s.living.filter((c) => c.level === "warn");
  return `
    <section class="card summary">
      <h2>生活費の残り</h2>
      <div class="big num ${rest < 0 ? "over" : ""}">${rest < 0 ? "−" : ""}${yen(Math.abs(rest))}</div>
      <div class="sub num"><span>使った ${yen(s.livingSpent)}</span><span>予算 ${yen(s.livingBudget)}</span></div>
      <div class="bar ${lvl}"><span style="width:${pct}%"></span></div>
    </section>
    ${d.recurDue ? `<button class="alert card-pending" data-act="recur">🔔 毎月の支払い: ${esc(d.recurDue.names.join("・"))}${d.recurDue.count > d.recurDue.names.length ? ` ほか` : ""} の${d.recurDue.count}件が登録待ちです ›</button>` : ""}
    ${d.cardPending ? `<button class="alert card-pending" data-act="card-review">💳 カード明細が${d.cardPending}件 確認待ちです（同じ明細の入力がないか自動で調べました）›</button>` : ""}
    ${over.length ? `<div class="alert over">⚠️ 予算オーバー: ${over.map((c) => `${esc(c.name)}（${yen(-c.rest)}超え）`).join("、")}</div>` : ""}
    ${warn.length ? `<div class="alert warn">もうすぐ予算: ${warn.map((c) => `${esc(c.name)}（残り${yen(c.rest)}）`).join("、")}</div>` : ""}
    <section class="card">
      <h2>分類ごとの残り（タップで明細）</h2>
      <div class="cats">${s.living.filter((c) => c.budget > 0 || c.spent > 0).map(catHtml).join("")}</div>
    </section>`;
}

function catHtml(c) {
  const pct = c.budget ? Math.min(100, (c.spent / c.budget) * 100) : c.spent ? 100 : 0;
  return `
    <button class="cat" data-hist="${c.id}">
      <span class="ic">${c.icon}</span>
      <span class="nm">${esc(c.name)}</span>
      <span class="rest num ${c.level}">${c.rest < 0 ? `${yen(-c.rest)}超え` : `残り${yen(c.rest)}`}</span>
      <div class="bar ${c.level}"><span style="width:${pct}%"></span></div>
      <span class="meta num"><span>使った ${yen(c.spent)}</span><span>予算 ${yen(c.budget)}</span></span>
    </button>`;
}

// 履歴: 支出・立替・収入（収入はパパだけに届く）を日ごとに。行をタップすると直せる
function listHtml(d) {
  // レシートの保存が使えるときは、上に「入力した支出 / レシート」の切り替えを出す
  const seg = d.receipts
    ? `<div class="seg" role="tablist">${[["entries", "入力した支出"], ["receipts", "🧾 レシートを探す"]]
        .map(([id, label]) => `<button role="tab" data-lview="${id}" aria-selected="${state.listView === id}">${label}</button>`)
        .join("")}</div>`
    : "";
  if (d.receipts && state.listView === "receipts") return seg + receiptsHtml();
  return seg + entriesHtml(d);
}

function entriesHtml(d) {
  const advances = d.advances ?? [];
  const incomes = d.incomes ?? [];
  const all = [...d.expenses.map((e) => ({ ...e, type: "expense" })), ...advances.map((e) => ({ ...e, type: "advance" })), ...incomes.map((e) => ({ ...e, type: "income" }))];
  if (!all.length) return `<section class="card"><p class="empty">まだ入力がありません。<br>右下のボタンから入れてみましょう。</p></section>`;
  const cats = Object.fromEntries(d.budget.categories.map((c) => [c.id, c]));
  const names = Object.fromEntries(d.members.map((m) => [m.id, m.name]));
  const lines = Object.fromEntries((d.incomeLines ?? []).map((l) => [l.id, l]));
  const byDay = {};
  for (const e of all.sort((a, b) => (a.date === b.date ? (a.createdAt < b.createdAt ? 1 : -1) : a.date < b.date ? 1 : -1))) (byDay[e.date] ??= []).push(e);
  const sum = (arr) => arr.reduce((a, e) => a + e.amount, 0);
  const advOut = sum(advances.filter((e) => e.dir !== "back"));
  const advBack = sum(advances.filter((e) => e.dir === "back"));
  const row = (e) => {
    const pay = paymentOf(e.payment);
    const who = `<span class="who-badge">${esc(names[e.by] ?? "")}</span>`;
    let ic, title, amt, cls = "";
    if (e.type === "income") {
      const l = lines[e.lineId] ?? { icon: "💰", name: "収入" };
      ic = l.icon || "💰";
      title = `${esc(l.name)}<span class="kind-badge income">収入</span>`;
      amt = `+${yen(e.amount)}`;
      cls = "income";
    } else {
      const c = ix.cat(e.categoryId) ?? cats[e.categoryId] ?? { icon: "❓", name: "削除された分類" };
      const sub = ix.subName(e.categoryId, e.subId);
      const kind = ix.kindOf(e.categoryId, e.subId);
      ic = c.icon;
      title = `${esc(c.name)}${sub && sub !== c.name ? `<span class="sub-name"> › ${esc(sub)}</span>` : ""}`;
      if (e.type === "advance") {
        title += `<span class="kind-badge advance">${e.dir === "back" ? "立替が戻った" : "立替"}</span>`;
        amt = `${e.dir === "back" ? "+" : ""}${yen(e.amount)}`;
        cls = "advance";
      } else {
        if (kind !== "living") title += `<span class="kind-badge ${kind}">${kindName(kind)}</span>`;
        amt = yen(e.amount);
      }
    }
    return `<div class="exp ${cls}" data-edit="${e.type}:${esc(e.id)}" role="button" tabindex="0" aria-label="直す">
      <span class="ic">${ic}</span>
      <div class="t"><div>${title}${who}</div><div>${e.receiptId && d.receipts ? `<span class="pay-badge" title="レシートの写真あり">🧾</span>` : ""}${e.src === "card" ? `<span class="pay-badge" title="カード・ETCの明細から自動で記録">💳自動</span>` : pay && e.type !== "income" ? `<span class="pay-badge">${pay.icon}${esc(pay.name)}</span>` : ""}${esc(e.memo) || "&nbsp;"}</div></div>
      <span class="amt num">${amt}</span>
      <button class="del" data-del="${e.type}:${esc(e.id)}" aria-label="削除">✕</button>
    </div>`;
  };
  return `
    <section class="card">
      <h2>入力した支出（${d.expenses.length}件・${yen(sum(d.expenses))}）</h2>
      ${advances.length ? `<p class="list-note num">🔁 立替（収入・支出には入りません）: 立て替えた ${yen(advOut)}・戻った ${yen(advBack)}${advOut !== advBack ? `・<strong>まだ戻っていない ${yen(advOut - advBack)}</strong>` : ""}</p>` : ""}
      ${incomes.length ? `<p class="list-note num">💰 収入（パパだけに見えます）: ${yen(sum(incomes))}</p>` : ""}
      <p class="muted list-hint">行をタップすると直せます</p>
      ${Object.entries(byDay)
        .map(([day, list]) => {
          const dt = new Date(`${day}T00:00:00+09:00`);
          const label = `${dt.getMonth() + 1}/${dt.getDate()}（${"日月火水木金土"[dt.getDay()]}）`;
          return `<div class="day">${label}</div>${list.map(row).join("")}`;
        })
        .join("")}
    </section>`;
}

// ---------------- レシートを探す ----------------
// 保存したレシート（写真と、読み取った日付・店名・金額・品目）を、言葉・期間・金額で探す
const RQ_PERIODS = [
  ["month", "今月"],
  ["last", "先月"],
  ["3m", "3か月"],
  ["year", "今年"],
  ["all", "すべて"],
];
function periodRange(id) {
  const today = todayJst();
  const [y, m] = today.split("-").map(Number);
  const first = (yy, mm) => new Date(Date.UTC(yy, mm - 1, 1)).toISOString().slice(0, 10);
  const lastDay = (yy, mm) => new Date(Date.UTC(yy, mm, 0)).toISOString().slice(0, 10);
  if (id === "month") return [first(y, m), ""];
  if (id === "last") return [first(y, m - 1), lastDay(y, m - 1)];
  if (id === "3m") return [first(y, m - 2), ""];
  if (id === "year") return [`${y}-01-01`, ""];
  return ["", ""];
}

function receiptsHtml() {
  const q = state.rq;
  const cur = RQ_PERIODS.find(([id]) => periodRange(id).join() === [q.from, q.to].join())?.[0];
  return `
    <section class="card">
      <form id="rq-form" class="rq-form" autocomplete="off">
        <input type="search" name="q" placeholder="店名・品目・メモ（例: 牛乳 ライフ）" value="${esc(q.q)}" enterkeyhint="search">
        <div class="rq-chips" role="radiogroup" aria-label="期間">${RQ_PERIODS.map(([id, label]) => `<button type="button" class="chip" data-period="${id}" aria-pressed="${cur === id}">${label}</button>`).join("")}</div>
        <div class="rq-row"><span class="muted">期間</span><input type="date" name="from" value="${esc(q.from)}" aria-label="いつから"><span>〜</span><input type="date" name="to" value="${esc(q.to)}" aria-label="いつまで"></div>
        <div class="rq-row"><span class="muted">金額</span><input inputmode="numeric" name="min" placeholder="下限" value="${esc(q.min)}" aria-label="金額の下限"><span>〜</span><input inputmode="numeric" name="max" placeholder="上限" value="${esc(q.max)}" aria-label="金額の上限"></div>
        <button class="primary">🔍 探す</button>
      </form>
    </section>
    <section class="card" id="rq-results">${receiptResultsHtml()}</section>`;
}

// 検索の結果（ここだけ書き換えるので、入力中の検索欄は消えない）
function receiptResultsHtml() {
  const r = state.rr;
  const list = !r
    ? `<p class="empty">読み込み中…</p>`
    : !r.list.length
      ? `<p class="empty">見つかりませんでした。<br>言葉を短くするか、期間を「すべて」にしてみてください。</p>`
      : `<div class="rcpt-list">${r.list.map(receiptCardHtml).join("")}</div>${r.more ? `<p class="muted list-hint">新しい100枚だけを出しています。条件をしぼってください</p>` : ""}`;
  return `<h2>${r ? `見つかったレシート ${r.count}枚・合計 ${yen(r.total)}` : "レシート"}</h2>${list}`;
}

function receiptCardHtml(x) {
  const [yy, mm, dd] = x.date.split("-").map(Number);
  const day = `${yy}/${mm}/${dd}（${"日月火水木金土"[new Date(Date.UTC(yy, mm - 1, dd)).getUTCDay()]}）`;
  const cat = x.categoryId ? ix.cat(x.categoryId) : null;
  const sub = cat ? ix.subName(x.categoryId, x.subId) : "";
  return `<button type="button" class="rcpt" data-rcpt="${esc(x.id)}">
    <img src="${esc(x.thumbUrl ?? "")}" alt="" loading="lazy">
    <div class="rcpt-t">
      <div class="rcpt-top"><strong>${esc(x.store || x.memo || "店名なし")}</strong><span class="num">${x.total != null ? yen(x.total) : "金額なし"}</span></div>
      <div class="muted">${day}${cat ? ` ・ ${cat.icon} ${esc(sub && sub !== cat.name ? sub : cat.name)}` : ""}</div>
      ${x.hits?.length ? `<div class="rcpt-hits">${x.hits.map((h) => `<span>${esc(h)}</span>`).join("")}</div>` : x.itemCount ? `<div class="muted">品目 ${x.itemCount}件</div>` : ""}
      ${x.entry ? "" : `<div class="rcpt-unlinked">まだ支出に記録していません</div>`}
    </div>
  </button>`;
}

let rqSeq = 0; // 続けて探したとき、前の検索の結果で上書きしないための番号
async function searchReceipts() {
  const params = new URLSearchParams(Object.entries(state.rq).filter(([, v]) => String(v).trim() !== ""));
  const seq = ++rqSeq;
  let rr;
  try {
    rr = await api(`/api/receipts?${params}`);
  } catch (e) {
    rr = { count: 0, total: 0, list: [] };
    toast(e.message, true);
  }
  if (seq !== rqSeq) return;
  state.rr = rr;
  const box = $("#rq-results");
  if (!box || state.tab !== "list" || state.listView !== "receipts") return;
  box.innerHTML = receiptResultsHtml();
  bindReceiptResults();
}

function bindReceipts() {
  const form = $("#rq-form");
  if (!form) return;
  const read = () => {
    const f = new FormData(form);
    const num = (v) => String(v ?? "").replace(/[^\d]/g, "");
    state.rq = { q: String(f.get("q") ?? "").trim(), from: f.get("from") || "", to: f.get("to") || "", min: num(f.get("min")), max: num(f.get("max")) };
  };
  form.addEventListener("submit", (e) => {
    e.preventDefault();
    read();
    document.activeElement?.blur(); // iPhoneのキーボードを閉じる
    state.rr = null;
    render();
    searchReceipts();
  });
  form.querySelectorAll("[data-period]").forEach((b) =>
    b.addEventListener("click", () => {
      read();
      [state.rq.from, state.rq.to] = periodRange(b.dataset.period);
      state.rr = null;
      render();
      searchReceipts();
    })
  );
  bindReceiptResults();
}
function bindReceiptResults() {
  app.querySelectorAll("[data-rcpt]").forEach((b) => b.addEventListener("click", () => openReceipt(b.dataset.rcpt)));
}

// レシート1枚を開く: 写真（タップで原寸）・読み取った内容・品目。支出を開く／支出に記録する／消す
async function openReceipt(id, { fromEntry = false } = {}) {
  const bg = document.createElement("div");
  bg.className = "sheet-bg";
  bg.innerHTML = `<div class="sheet rcpt-sheet" role="dialog" aria-label="レシート">
    <div class="sheet-head"><button class="ghost" data-close>閉じる</button><strong>レシート</strong><span></span></div>
    <p class="empty">読み込み中…</p></div>`;
  document.body.append(bg);
  const close = () => bg.remove();
  bg.addEventListener("click", (e) => e.target === bg && close());
  $("[data-close]", bg).addEventListener("click", close);
  let r;
  try {
    r = await api(`/api/receipts/${encodeURIComponent(id)}`);
  } catch (e) {
    close();
    return toast(e.message, true);
  }
  const x = r.receipt;
  const cat = x.categoryId ? ix.cat(x.categoryId) : null;
  const sub = cat ? ix.subName(x.categoryId, x.subId) : "";
  const pay = paymentOf(x.payment);
  const names = Object.fromEntries(state.data.members.map((m) => [m.id, m.name]));
  const fromEdit = fromEntry || document.querySelectorAll(".sheet-bg").length > 1; // 入力を直す画面から開いたとき
  const sheet = $(".sheet", bg);
  sheet.innerHTML = `
    <div class="sheet-head"><button class="ghost" data-close>閉じる</button><strong>レシート</strong><button class="ghost danger" id="rcpt-del">🗑 消す</button></div>
    <a class="rcpt-photo" href="${esc(r.imageUrl)}" target="_blank" rel="noopener"><img src="${esc(r.imageUrl)}" alt="レシートの写真"></a>
    <p class="muted rcpt-hint">写真をタップすると大きく開きます（長押しで保存）</p>
    <dl class="rcpt-meta">
      <dt>お店</dt><dd>${esc(x.store || "—")}</dd>
      <dt>日付</dt><dd>${esc(x.date)}</dd>
      <dt>金額</dt><dd class="num">${x.total != null ? yen(x.total) : "—"}</dd>
      ${cat ? `<dt>費目</dt><dd>${cat.icon} ${esc(cat.name)}${sub && sub !== cat.name ? ` › ${esc(sub)}` : ""}</dd>` : ""}
      ${pay ? `<dt>支払</dt><dd>${pay.icon} ${esc(pay.name)}</dd>` : ""}
      ${x.memo ? `<dt>メモ</dt><dd>${esc(x.memo)}</dd>` : ""}
      <dt>読み込み</dt><dd>${esc(names[x.by] ?? "")} ${esc(x.uploadedAt.slice(0, 10))}</dd>
    </dl>
    ${x.items.length ? `<details class="rcpt-items" open><summary>品目（${x.items.length}件）</summary>${x.items.map((i) => `<div><span>${esc(i.name)}</span><span class="num">${i.price != null ? yen(i.price) : ""}</span></div>`).join("")}</details>` : ""}
    ${x.entry
      ? fromEdit ? "" : `<button class="primary" id="rcpt-open">この${TYPE_NAME[x.entry.type] ?? "支出"}を開く（${Number(x.entry.month.slice(5))}月）</button>`
      : `<button class="primary" id="rcpt-add">＋ この内容で支出に記録する</button>`}`;
  $("[data-close]", bg).addEventListener("click", close);
  $("#rcpt-open", bg)?.addEventListener("click", async () => {
    close();
    state.month = x.entry.month;
    state.tab = "list";
    state.listView = "entries";
    await refresh();
    if (entriesOf(x.entry.type).some((e) => e.id === x.entry.id)) openEdit(x.entry.type, x.entry.id);
    else toast("記録が見つかりませんでした", true);
  });
  $("#rcpt-add", bg)?.addEventListener("click", () => {
    close();
    openAdd(null, null, { fromReceipt: x });
  });
  $("#rcpt-del", bg).addEventListener("click", async () => {
    if (!confirm(`このレシートの写真を消しますか？${x.entry ? "（支出の記録は残ります）" : ""}`)) return;
    try {
      await api(`/api/receipts/${encodeURIComponent(id)}`, { method: "DELETE" });
      close();
      toast("レシートを消しました");
      if (fromEdit) document.querySelector(".sheet-bg")?.remove(); // 開いていた入力の画面も閉じる（レシートのボタンが古くなるため）
      state.rr = null;
      await refresh();
      if (state.tab === "list" && state.listView === "receipts") searchReceipts();
    } catch (e) {
      toast(e.message, true);
    }
  });
}

// ---------------- 月次レポート ----------------
// 生活費の費目について、月ごとの推移・前月比・予算対比を見る（臨時費・投資は別に出す）
function reportHtml(d) {
  const seg = `<div class="seg" role="tablist">${[["month", "月次（生活費）"], ["year", "年間の累計"]]
    .map(([id, label]) => `<button role="tab" data-rview="${id}" aria-selected="${state.reportView === id}">${label}</button>`)
    .join("")}</div>`;
  if (!reportLoaded()) return `${seg}<section class="card"><p class="empty">レポートを読み込み中…</p></section>`;
  return seg + (state.reportView === "year" ? yearHtml(d) : monthReportHtml());
}

function monthReportHtml() {
  const r = state.report;
  const living = r.categories;
  const ids = new Set(living.map((c) => c.id));
  const today = todayJst();
  const inProgress = today.slice(0, 7) === r.month;
  const day = Number(today.slice(8, 10));
  const [y, m] = r.month.split("-").map(Number);
  const lastDay = new Date(Date.UTC(y, m, 0)).getUTCDate();
  // 途中の月は「前月の同じ日まで」と比べる
  const used = (row, id) => (inProgress ? row.spentToDay?.[id] : row.spent[id]) ?? 0;
  const total = (row, pick = (x, id) => x.spent[id] ?? 0) => living.reduce((a, c) => a + pick(row, c.id), 0);
  const budgetOf = (row) => (row.budget ? living.reduce((a, c) => a + (row.budget[c.id] ?? 0), 0) : null);
  // 予算に無い費目（削除された費目）の分も合計に入れる
  const others = (row, src = row.spent) => Object.entries(src ?? {}).reduce((a, [id, v]) => a + (ids.has(id) || r.categories.some((c) => c.id === id) ? 0 : v), 0);

  const cur = r.months.at(-1);
  const prev = r.months.at(-2);
  const curTotal = total(cur) + others(cur);
  const curBudget = budgetOf(cur) ?? 0;
  const prevComparable = total(prev, used) + others(prev, inProgress ? prev.spentToDay : prev.spent);
  const prevHas = prev.count > 0;
  const diff = curTotal - prevComparable;
  const pace = inProgress ? (curBudget * day) / lastDay : curBudget;
  const paceDiff = curTotal - pace;

  // 推移グラフ（縦棒）: 棒=使った額、横線=その月の予算
  const series = r.months.map((row) => ({ month: row.month, spent: total(row) + others(row), budget: budgetOf(row), count: row.count }));
  const max = Math.max(1, ...series.map((x) => Math.max(x.spent, x.budget ?? 0)));
  const bars = series
    .map((x) => {
      const h = (x.spent / max) * 100;
      const bh = x.budget != null ? (x.budget / max) * 100 : null;
      const over = x.budget != null && x.spent > x.budget;
      const sel = x.month === r.month;
      const mm = Number(x.month.slice(5));
      const tip = `${Number(x.month.slice(0, 4))}年${mm}月 使った ${yen(x.spent)}${x.budget != null ? `／予算 ${yen(x.budget)}` : ""}`;
      return `<button class="tcol${sel ? " sel" : ""}" data-goto="${x.month}" title="${tip}" aria-label="${tip}">
        <span class="tval num">${x.count ? man(x.spent).replace("万円", "万") : "—"}</span>
        <span class="tplot">
          <span class="tbar${over ? " over" : ""}" style="height:${h}%"></span>
          ${bh != null ? `<span class="tbud" style="bottom:${bh}%"></span>` : ""}
        </span>
        <span class="tlab">${mm}月${over ? `<em>超</em>` : ""}</span>
      </button>`;
    })
    .join("");

  // 前月比に使う値（途中の月は先月の同じ日まで）
  const usedIn = (row, key, id) => (inProgress ? row[`${key}ToDay`]?.[id] : row[key]?.[id]) ?? 0;
  // 分類の中の費目（中項目）: 今月か先月に使ったものだけ、多い順
  const subsOf = (c) => {
    const pre = `${c.id}/`;
    const names = new Set([...(ix.cat(c.id)?.subs ?? []).map((x) => pre + x.id), ...Object.keys(cur.subs ?? {}), ...Object.keys(prev.subs ?? {})].filter((k) => k.startsWith(pre)));
    return [...names]
      .map((k) => ({ name: ix.subName(c.id, k.slice(pre.length)) || "（費目なし）", s: cur.subs?.[k] ?? 0, p: usedIn(prev, "subs", k) }))
      .filter((x) => x.s || x.p)
      .sort((a, b) => b.s - a.s || b.p - a.p);
  };

  // 分類ごと: 使った額の多い順（予算も支出も無い分類は出さない）
  const rows = living
    .map((c) => {
      const s = cur.spent[c.id] ?? 0;
      const b = cur.budget?.[c.id] ?? c.budget;
      const p = used(prev, c.id);
      const ratio = b > 0 ? s / b : s > 0 ? 2 : 0;
      const level = ratio > 1 ? "over" : ratio >= 0.8 ? "warn" : "";
      const hist = r.months.map((row) => row.spent[c.id] ?? 0);
      return { c, s, b, p, ratio, level, hist, subs: subsOf(c) };
    })
    .filter((x) => x.s || x.b || x.p)
    .sort((a, b) => b.s - a.s || b.b - a.b);
  const delta = (v, has = true) =>
    !has ? `<span class="muted">—</span>` : v === 0 ? `<span class="muted">±0</span>` : `<span class="${v > 0 ? "up" : "down"}">${v > 0 ? "▲" : "▼"}${yen(Math.abs(v))}</span>`;
  const hmax = (arr) => Math.max(1, ...arr);

  return `
    <section class="card summary">
      <h2>${m}月の生活費${inProgress ? `（${day}日まで）` : ""}</h2>
      <div class="big num ${curBudget && curTotal > curBudget ? "over" : ""}">${yen(curTotal)}</div>
      <div class="sub num"><span>予算 ${yen(curBudget)}</span><span>${curBudget ? `${Math.round((curTotal / curBudget) * 100)}%` : ""}</span></div>
      <div class="bar ${curBudget && curTotal > curBudget ? "over" : curBudget && curTotal >= curBudget * 0.8 ? "warn" : ""}"><span style="width:${curBudget ? Math.min(100, (curTotal / curBudget) * 100) : 0}%"></span>${inProgress && curBudget ? `<i class="pace-mark" style="left:${(day / lastDay) * 100}%"></i>` : ""}</div>
      <div class="kpis">
        <div><small>${inProgress ? "先月の同じ日までより" : "先月より"}</small><strong class="num">${delta(diff, prevHas)}</strong>${prevHas && prevComparable ? `<small class="num">（${yen(prevComparable)}）</small>` : ""}</div>
        <div><small>${inProgress ? "予算のペースより" : "予算より"}</small><strong class="num">${curBudget ? delta(paceDiff) : "—"}</strong>${inProgress && curBudget ? `<small>縦線が今日のペース</small>` : ""}</div>
      </div>
    </section>
    <section class="card">
      <h2>生活費の推移（タップでその月へ）</h2>
      <div class="trend">${bars}</div>
      <p class="legend muted"><span class="lg-bar"></span>使った額 <span class="lg-bud"></span>予算</p>
    </section>
    <section class="card">
      <h2>分類ごと（${inProgress ? "前月比は先月の同じ日まで" : "前月比は先月の合計"}と）</h2>
      <div class="rhead muted"><span>分類</span><span>使った／予算</span><span>前月比</span></div>
      ${rows
        .map(
          (x) => `<details class="rrow">
        <summary>
          <span class="nm">${x.c.icon} ${esc(x.c.name)}</span>
          <span class="amt num"><span>${yen(x.s)}</span><small class="${x.level}">${x.b ? `${Math.round(x.ratio * 100)}%` : "予算なし"}</small></span>
          <span class="dl num">${delta(x.s - x.p, prevHas)}</span>
          <span class="bar mini ${x.level}"><span style="width:${x.b ? Math.min(100, x.ratio * 100) : x.s ? 100 : 0}%"></span></span>
        </summary>
        ${x.subs.length ? `<div class="subs">${x.subs.map((u) => `<div class="srow"><span>${esc(u.name)}</span><span class="num">${yen(u.s)}</span><span class="dl num">${delta(u.s - u.p, prevHas)}</span></div>`).join("")}</div>` : ""}
        <div class="spark">${x.hist
          .map((v, i) => `<span title="${Number(r.months[i].month.slice(5))}月 ${yen(v)}"><i style="height:${(v / hmax(x.hist)) * 100}%"></i><small>${Number(r.months[i].month.slice(5))}月</small><small class="num">${v ? man(v).replace("万円", "万") : "0"}</small></span>`)
          .join("")}</div>
      </details>`
        )
        .join("")}
      <p class="muted" style="font-size:12px;margin:10px 0 0">分類をタップすると、費目ごとの内訳と${r.months.length}か月の推移が出ます。臨時費・投資の費目はここに入りません。予算は「⚙️設定」で変えられます。</p>
    </section>
    ${payHtml()}
    ${specialHtml()}`;

  // この月の臨時費（生活費とは別枠）: 費目ごとの予定と使った額
  function specialHtml() {
    const keys = new Set([...Object.keys(cur.specialPlan ?? {}), ...Object.keys(cur.special ?? {})]);
    if (!keys.size) return "";
    const list = [...keys]
      .map((key) => {
        const [cid, sid] = splitKey(key);
        return { c: ix.cat(cid), name: ix.subName(cid, sid), plan: cur.specialPlan?.[key] ?? 0, s: cur.special?.[key] ?? 0 };
      })
      .sort((a, b) => b.s - a.s || b.plan - a.plan);
    const plan = list.reduce((a, x) => a + x.plan, 0);
    const spent = list.reduce((a, x) => a + x.s, 0);
    return `<section class="card">
      <h2>${m}月の臨時費（生活費とは別枠）</h2>
      <div class="sp-total num"><span>使った <strong class="${spent > plan ? "over" : ""}">${yen(spent)}</strong></span><span class="muted">予定 ${yen(plan)}</span></div>
      ${list
        .map(
          (x) => `<div class="prow">
        <span class="nm">${x.c?.icon ?? "❓"} ${esc(x.name)}<span class="sub-name"> ${esc(x.c?.name ?? "")}</span></span>
        <span class="amt num">${yen(x.s)}<small class="${x.s > x.plan ? "over" : ""}">予定 ${yen(x.plan)}</small></span>
        <span class="dl num">${x.plan ? delta(x.s - x.plan) : `<span class="muted">予定なし</span>`}</span>
      </div>`
        )
        .join("")}
    </section>`;
  }

  // 支払方法ごと（カード・現金など）。以前の入力は支払方法が無いので「未設定」にまとめる
  function payHtml() {
    const list = [...PAYMENTS, { id: "unknown", name: "未設定", icon: "❔", label: "支払方法を選ぶ前の入力" }]
      .map((p) => ({ p, s: cur.pay?.[p.id] ?? 0, prevV: usedIn(prev, "pay", p.id) }))
      .filter((x) => x.s || x.prevV);
    if (!list.length) return "";
    const sum = list.reduce((a, x) => a + x.s, 0) || 1;
    return `<section class="card">
      <h2>支払方法ごと</h2>
      ${list
        .map(
          (x) => `<div class="prow">
        <span class="nm" title="${esc(x.p.label)}">${x.p.icon} ${esc(x.p.name)}</span>
        <span class="amt num">${yen(x.s)}<small>${Math.round((x.s / sum) * 100)}%</small></span>
        <span class="dl num">${delta(x.s - x.prevV, prevHas)}</span>
        <span class="bar mini"><span style="width:${(x.s / sum) * 100}%"></span></span>
      </div>`
        )
        .join("")}
    </section>`;
  }
}

// ---------------- 年間の累計 ----------------
// 収入 → 生活費 → 固定費 → 臨時費 → 余剰 → 投資 → 貯蓄 の流れを、今月までの累計と年間の予算で見る。
// 収入・余剰・投資・貯蓄はパパの画面だけ（サーバーもママには収入を返さない）
function yearHtml(d) {
  const Y = state.year;
  const admin = Y.months[0]?.budget.income !== undefined;
  // 累計の対象: 始まった月のうち、アプリで予算を立てていた月（使い始める前の月は数えない）
  const started = Y.months.filter((x) => x.started && x.hasBudget);
  const n = started.length;
  const sum = (rows, f) => rows.reduce((a, x) => a + f(x), 0);
  // 収入の実績が未入力の月は、予定の額で計算する（どの月かは注記に出す）
  const incomeA = (x) => x.actual.income ?? x.budget.income;
  const missing = admin ? started.filter((x) => x.actual.income == null && x.budget.income > 0).map((x) => Number(x.month.slice(5))) : [];
  const totals = (rows, pick) => {
    const t = { income: 0, daily: 0, fixed: 0, special: 0, invest: 0 };
    for (const x of rows) {
      const v = pick(x);
      for (const k of Object.keys(t)) t[k] += (k === "income" && pick === actualOf ? incomeA(x) : v[k]) ?? 0;
    }
    t.living = t.daily;
    t.surplus = t.income - t.living - t.fixed - t.special;
    t.saving = t.surplus - t.invest;
    return t;
  };
  const planOf = (x) => x.budget;
  const actualOf = (x) => x.actual;
  const P = totals(started, planOf);
  const A = totals(started, actualOf);
  const full = totals(Y.months, planOf);
  const yr = Number(Y.year);
  const mOf = (x) => Number(x.month.slice(5));
  const range = n ? (n === 1 ? `${mOf(started[0])}月` : `${mOf(started[0])}〜${mOf(started.at(-1))}月`) : "";

  // 差の色: 収入・余剰・貯蓄は多いほど良い、支出は少ないほど良い、投資は色を付けない
  const diffHtml = (v, better) => {
    if (!v) return `<span class="muted">±0</span>`;
    const good = better === "more" ? v > 0 : better === "less" ? v < 0 : null;
    return `<span class="${good == null ? "" : good ? "good" : "bad"}">${v > 0 ? "+" : "−"}${yen(Math.abs(v))}</span>`;
  };
  const line = (label, key, better, cls = "") =>
    `<div class="frow ${cls}"><span>${label}</span><span class="num">${yen(P[key])}</span><span class="num strong">${yen(A[key])}</span><span class="num">${diffHtml(A[key] - P[key], better)}</span></div>`;

  let flow = "";
  if (admin) {
    // 収入の使い道（実績）: 生活費・固定費・臨時費・投資・貯蓄の割合
    const base = Math.max(A.income, A.living + A.fixed + A.special + A.invest, 1);
    const seg = (v, cls, label) => (v > 0 ? `<span class="${cls}" style="width:${(v / base) * 100}%" title="${label} ${yen(v)}"></span>` : "");
    flow = `
    <section class="card summary">
      <h2>${yr}年の収支（${range || "まだ始まっていません"}の累計）</h2>
      <div class="big num ${A.saving < 0 ? "over" : ""}">${A.saving < 0 ? "−" : ""}${yen(Math.abs(A.saving))}</div>
      <div class="sub num"><span>貯蓄に残った額</span><span>予算では ${yen(P.saving)}</span></div>
      <div class="stack">${seg(A.living, "s-living", "生活費")}${seg(A.fixed, "s-fixed", "固定費")}${seg(A.special, "s-special", "臨時費")}${seg(A.invest, "s-invest", "投資")}${seg(Math.max(0, A.saving), "s-saving", "貯蓄")}</div>
      <p class="legend muted">${[["s-living", "生活費"], ["s-fixed", "固定費"], ["s-special", "臨時費"], ["s-invest", "投資"], ["s-saving", "貯蓄"]].map(([c, l]) => `<span class="lg"><i class="${c}"></i>${l}</span>`).join(" ")}${A.saving < 0 ? `<span class="bad">（収入を${yen(-A.saving)}上回り）</span>` : ""}</p>
      <div class="flow">
        <div class="frow head muted"><span></span><span>予算</span><span>実績</span><span>差</span></div>
        ${line("収入", "income", "more")}
        ${line("生活費", "living", "less")}
        ${line("固定費", "fixed", "less")}
        ${line("臨時費", "special", "less")}
        ${line("余剰", "surplus", "more", "total")}
        ${line("投資", "invest", null)}
        ${line("貯蓄", "saving", "more", "total")}
      </div>
      <p class="muted note">余剰 = 収入 − 生活費 − 固定費 − 臨時費、貯蓄 = 余剰 − 投資。予算は${range || "その年"}の分。${
        missing.length ? `<br>収入の実績が未入力の月（${missing.join("・")}月）は予定の額で計算しています。` : ""
      }</p>
      <details class="fixed annual">
        <summary><span>年間の予算（1〜12月）</span><span class="num">貯蓄 ${man(full.saving)}</span></summary>
        ${[["収入", "income"], ["生活費", "living"], ["固定費", "fixed"], ["臨時費", "special"], ["余剰", "surplus"], ["投資", "invest"], ["貯蓄", "saving"]]
          .map(([l, k]) => `<div class="row"><span>${l}</span><span class="num">${yen(full[k])}</span></div>`)
          .join("")}
      </details>
    </section>`;
  }

  // 生活費・固定費・臨時費と、それを足したもの（ママの画面にも出す）
  const specialYear = sum(Y.special, (x) => sum(x.plan, (v) => v));
  const specialUsed = sum(Y.special, (x) => sum(x.actual, (v) => v));
  const both = `
    <section class="card">
      <h2>生活費・固定費・臨時費（${range || "累計"}）</h2>
      <div class="flow">
        <div class="frow head muted"><span></span><span>予算</span><span>実績</span><span>差</span></div>
        ${line("生活費", "living", "less")}
        ${line("固定費", "fixed", "less")}
        ${line("臨時費", "special", "less")}
        <div class="frow total"><span>合計</span><span class="num">${yen(P.living + P.fixed + P.special)}</span><span class="num strong">${yen(A.living + A.fixed + A.special)}</span><span class="num">${diffHtml(A.living + A.fixed + A.special - P.living - P.fixed - P.special, "less")}</span></div>
      </div>
      <div class="sp-year">
        <div><small>臨時費の年間の枠</small><strong class="num">${yen(specialYear)}</strong></div>
        <div><small>使った（${yr}年）</small><strong class="num">${yen(specialUsed)}</strong></div>
        <div><small>残り</small><strong class="num ${specialUsed > specialYear ? "over" : ""}">${specialUsed > specialYear ? "−" : ""}${yen(Math.abs(specialYear - specialUsed))}</strong></div>
      </div>
    </section>`;

  // 月ごと（万円）。未来の月は予算を薄く表示
  const cols = admin
    ? [["income", "収入"], ["living", "生活"], ["fixed", "固定"], ["special", "臨時"], ["invest", "投資"], ["saving", "貯蓄"]]
    : [["living", "生活費"], ["fixed", "固定費"], ["special", "臨時費"], ["both", "合計"]];
  const monthVals = (x, src) => {
    const v = { ...src };
    if (src === x.actual) v.income = incomeA(x);
    v.living = v.daily;
    v.fixed ??= 0;
    v.both = v.living + v.fixed + v.special;
    v.saving = (v.income ?? 0) - v.living - v.fixed - v.special - v.invest;
    return v;
  };
  const table = `
    <section class="card">
      <h2>月ごと（万円・タップでその月へ）</h2>
      <div class="ytable" style="--cols:${cols.length}">
        <div class="yrow head muted"><span>月</span>${cols.map(([, l]) => `<span>${l}</span>`).join("")}</div>
        ${Y.months
          .map((x) => {
            const a = monthVals(x, x.actual);
            const p = monthVals(x, x.budget);
            const mm = Number(x.month.slice(5));
            const cell = ([k]) => {
              if (x.started && !x.hasBudget && k !== "income") return `<span class="muted">—</span>`; // アプリを使い始める前の月
              if (!x.started) return `<span class="num muted plan">${x.hasBudget || k === "special" || k === "income" ? m1(p[k]) : "—"}</span>`;
              // 固定費の予算を立てる前の月（ローンを生活費の予算に入れていた月）は、固定費だけでは赤にしない
              const over = k === "fixed" && !p.fixed ? false : ["living", "fixed", "special", "daily", "both"].includes(k) ? a[k] > p[k] : k === "saving" || k === "income" ? a[k] < p[k] : false;
              const est = k === "income" || k === "saving" ? x.actual.income == null && x.budget.income > 0 : false;
              return `<span class="num ${over ? "bad" : ""}" title="予算 ${yen(p[k])}">${m1(a[k])}${est ? "<sup>予</sup>" : ""}</span>`;
            };
            return `<button class="yrow${x.month === state.month ? " sel" : ""}" data-ymonth="${x.month}"><span>${mm}月</span>${cols.map(cell).join("")}</button>`;
          })
          .join("")}
      </div>
      <p class="muted note">赤字は予算を外れた月（支出は超えた、収入・貯蓄は届かなかった）。薄い数字はこれからの月の予算です。</p>
    </section>`;

  // 臨時費の費目ごと: 年間予算・使った・残り。タップで月ごとの予定と実績
  const items = [...Y.special].sort((a, b) => sum(b.plan, (v) => v) - sum(a.plan, (v) => v));
  const special = `
    <section class="card">
      <h2>臨時費の費目ごと（${yr}年）</h2>
      ${items.length ? `<div class="rhead muted"><span>費目</span><span>使った／年間予算</span><span>残り</span></div>` : `<p class="empty">臨時費の予算はまだありません。「⚙️設定」の「臨時費」で費目ごとに月別の予算を入れられます。</p>`}
      ${items
        .map((x) => {
          const plan = sum(x.plan, (v) => v);
          const used = sum(x.actual, (v) => v);
          const ratio = plan ? used / plan : used ? 2 : 0;
          const lvl = ratio > 1 ? "over" : ratio >= 0.8 ? "warn" : "";
          const months = x.plan.map((v, i) => ({ i, p: v, a: x.actual[i] })).filter((m) => m.p || m.a);
          return `<details class="rrow">
            <summary>
              <span class="nm">${x.icon} ${esc(x.name)}<span class="sub-name"> ${esc(x.catName)}</span></span>
              <span class="amt num"><span>${yen(used)}</span><small class="${lvl}">${plan ? `${yen(plan)}の${Math.round(ratio * 100)}%` : "予算なし"}</small></span>
              <span class="dl num ${used > plan ? "bad" : ""}">${used > plan ? "−" : ""}${yen(Math.abs(plan - used))}</span>
              <span class="bar mini ${lvl}"><span style="width:${plan ? Math.min(100, ratio * 100) : used ? 100 : 0}%"></span></span>
            </summary>
            <div class="subs">${months
              .map((m) => `<div class="srow"><span>${m.i + 1}月</span><span class="num">予定 ${yen(m.p)}</span><span class="num ${m.a > m.p ? "bad" : ""}">${yen(m.a)}</span></div>`)
              .join("")}${x.note ? `<div class="srow"><span>${esc(x.note)}</span></div>` : ""}</div>
          </details>`;
        })
        .join("")}
    </section>`;

  return flow + both + table + special;
}

// ---------------- 設定 ----------------
// 月の予算・臨時費（年間予算を月別に）・収入（パパだけ）・分類と費目（パパだけ）。
// 編集中の内容は state.draft に持ち、「保存」を押すまでサーバーには送らない
function settingViews(d) {
  return [["budget", "月の予算"], ["special", "臨時費"], ["fav", "よく使う分類"], ...(d.me.admin ? [["income", "収入"], ["tree", "分類・費目"], ["card", `カード明細${d.cardPending ? `(${d.cardPending})` : ""}`], ["recur", `毎月の支払い${d.recurDue ? `(${d.recurDue.count})` : ""}`], ["import", "取り込み"]] : [])];
}

function openSettings(view) {
  if (view === "card") cardRev.data = null; // 開くたびに突合し直す
  if (view === "recur" && !recur.dirty) recur.data = null; // 開くたびに登録待ちを読み直す
  state.setView = view;
  render();
}

function draftKey(view) {
  return `${view}:${view === "budget" ? state.month : view === "tree" || view === "fav" ? "" : state.month.slice(0, 4)}`;
}

// 編集用のコピーを作る（収入はサーバーから読む）
function ensureDraft(d) {
  const view = state.setView;
  const key = draftKey(view);
  if (state.draft?.key === key) return true;
  if (view === "card") return true; // カード明細は cardRev を使う
  if (view === "recur") return true; // 毎月の支払いは recur を使う
  if (view === "import") return true; // 取り込みは state.imp を使う（月を変えても選んだファイルは残す）
  if (view === "budget") state.draft = { key, data: { lines: structuredClone(d.budget.categories), fixed: { ...(d.budget.fixed ?? {}) } } };
  else if (view === "special") state.draft = { key, data: { plan: structuredClone(d.special.plan), notes: structuredClone(d.special.notes ?? {}) } };
  else if (view === "fav") state.draft = { key, data: favoriteCats() };
  else if (view === "tree") state.draft = { key, data: d.tree.cats.filter((c) => !c.deleted).map((c) => ({ ...c, subs: c.subs.filter((x) => !x.deleted).map((x) => ({ ...x })) })) };
  else if (view === "income") {
    if (state.draft?.loading === key) return false;
    state.draft = { key: null, loading: key };
    api(`/api/income?y=${key.slice(-4)}`)
      .then((r) => {
        if (state.draft?.loading !== key) return;
        state.draft = { key, data: r.lines };
        render();
      })
      .catch((e) => toast(e.message, true));
    return false;
  }
  return true;
}

const openKeys = new Set(); // 開いている折りたたみ（描き直しても開いたままにする）
const dk = (k) => `data-dk="${esc(k)}" ${openKeys.has(k) ? "open" : ""}`;

function settingsHtml(d) {
  const views = settingViews(d);
  if (!views.some(([id]) => id === state.setView)) state.setView = "budget";
  const seg = `<div class="seg" role="tablist">${views
    .map(([id, label]) => `<button role="tab" data-setview="${id}" aria-selected="${state.setView === id}">${label}</button>`)
    .join("")}</div>`;
  const ready = ensureDraft(d);
  const body = !ready
    ? `<section class="card"><p class="empty">読み込み中…</p></section>`
    : { budget: budgetForm, special: specialForm, fav: favForm, income: incomeForm, tree: treeForm, card: cardReviewForm, recur: recurForm, import: importForm }[state.setView](d);
  return `${seg}${body}<button class="ghost" id="logout">ログアウト</button>`;
}

const numVal = (v) => Number(String(v).replace(/[^\d]/g, "") || 0);
const saveRow = (d, label, id) =>
  d.me.admin ? `<button class="primary" id="${id}">${label}</button>` : `<p class="muted" style="font-size:13px;margin:0">変更はパパの画面からできます。</p>`;

// よく使う分類: 支出の入力画面の1行目に並ぶ3つ（大分類）。パパ・ママそれぞれ自分の分を選ぶ
function favForm(d) {
  const picks = state.draft.data;
  const opts = (sel) => ix.cats.map((c) => `<option value="${esc(c.id)}" ${c.id === sel ? "selected" : ""}>${c.icon} ${esc(c.name)}</option>`).join("");
  return `<section class="card">
    <h2>入力画面のよく使う分類（${esc(d.me.name)}）</h2>
    <p class="muted" style="font-size:13px;margin:0 0 10px">支出を入れる画面の1行目に、ここで選んだ3つと「他の費目」が並びます。</p>
    <div class="fav-rows">${[0, 1, 2].map((i) => `<label><span>${i + 1}つ目</span><select data-fav="${i}">${opts(picks[i])}</select></label>`).join("")}</div>
    <button class="primary" id="save-fav" style="margin-top:12px">保存する</button>
  </section>`;
}

// 月の予算: 生活費は分類ごと（名前は「分類・費目」で変える）、固定費は費目ごと（区分が「固定費」の費目）
function budgetForm(d) {
  const { lines, fixed } = state.draft.data;
  const dis = d.me.admin ? "" : "disabled";
  const fixedItems = Object.keys(fixed).map((key) => {
    const [cid, sid] = splitKey(key);
    return { key, icon: ix.cat(cid)?.icon ?? "❓", name: ix.subName(cid, sid), cat: ix.cat(cid)?.name ?? "" };
  });
  return `
    <section class="card">
      <h2>生活費の予算（分類ごと・毎月）</h2>
      ${lines
        .map((c, i) => `<div class="edit-row"><span>${c.icon}</span><label for="b-${i}">${esc(c.name)}${c.note ? `<small class="muted" style="display:block;font-size:11px">${esc(c.note)}</small>` : ""}</label>
        <input id="b-${i}" data-b="${i}" data-f="budget" inputmode="numeric" value="${c.budget}" ${dis}></div>`)
        .join("")}
      <div class="total-row"><span>生活費 計</span><span class="num" id="total-daily">${yen(budgetTotal({ categories: lines }))}</span></div>
      <p class="muted note">生活費の費目がある分類だけが並びます。臨時費は「臨時費」で年間の予算を立てます。投資（NISA積立など）は予算を立てず、実績だけを見ます。</p>
    </section>
    <section class="card">
      <h2>固定費の予算（費目ごと・毎月）</h2>
      ${fixedItems.length
        ? fixedItems
            .map((x) => `<div class="edit-row"><span>${x.icon}</span><label for="f-${esc(x.key)}">${esc(x.name)}<small class="muted" style="display:block;font-size:11px">${esc(x.cat)}</small></label>
        <input id="f-${esc(x.key)}" data-fx="${esc(x.key)}" inputmode="numeric" value="${fixed[x.key]}" ${dis}></div>`)
            .join("")
        : `<p class="empty">固定費の費目がありません。</p>`}
      <div class="total-row"><span>固定費 計</span><span class="num" id="total-fixed">${yen(Object.values(fixed).reduce((a, v) => a + v, 0))}</span></div>
      <p class="muted note">住宅ローン・車のローンなど、毎月ほぼ決まった額です。どの費目を固定費にするかは「分類・費目」の区分で選べます（MFでは車のローンも「住宅 › ローン返済」に入っています）。</p>
    </section>
    ${saveRow(d, "この月の予算を保存", "save-budget")}
    ${d.me.admin ? `<p class="muted" style="font-size:13px;margin:0">次の月を開くと、この月の予算が自動でコピーされます。</p>` : ""}`;
}

// 臨時費: 区分が「臨時費」の費目ごとに、年間予算を月別に割り当てる
function specialForm(d) {
  const { plan, notes } = state.draft.data;
  const year = state.month.slice(0, 4);
  const dis = d.me.admin ? "" : "disabled";
  const items = [];
  for (const c of ix.cats) for (const x of c.subs) if (x.kind === "special") items.push({ key: `${c.id}/${x.id}`, icon: c.icon, name: x.name, cat: c.name });
  // 予算があるのに臨時費の費目でなくなったもの（区分を変えた・消した）も、消せるように出す
  for (const key of Object.keys(plan)) {
    if (items.some((x) => x.key === key)) continue;
    const [cid, sid] = splitKey(key);
    items.push({ key, icon: ix.cat(cid)?.icon ?? "❓", name: ix.subName(cid, sid), cat: ix.cat(cid)?.name ?? "", stale: true });
  }
  const total = (key) => (plan[key] ?? []).reduce((a, v) => a + v, 0);
  const all = items.reduce((a, x) => a + total(x.key), 0);
  return `
    <section class="card">
      <h2>${Number(year)}年の臨時費（年間予算を月別に）</h2>
      <div class="sp-total num"><span>年間の枠</span><strong id="sp-all">${yen(all)}</strong></div>
      ${d.special.copiedFrom && d.special.year === year ? `<p class="muted note">${d.special.copiedFrom}年の予算を表示しています。保存すると${Number(year)}年の予算になります。</p>` : ""}
      <p class="muted note">帰省・プレゼント・固定資産税など、その月特有の出費の予算です。かかりそうな月に金額を入れておくと、その月のホームとレポートに出ます。生活費の予算とは別枠です。</p>
      ${items
        .map(
          (x) => `<details class="sp-item" ${dk(`sp:${x.key}`)}>
        <summary><span class="nm">${x.icon} ${esc(x.name)}<span class="sub-name"> ${esc(x.cat)}</span>${x.stale ? `<span class="kind-badge">臨時費ではない</span>` : ""}</span><span class="num" data-sptotal="${esc(x.key)}">${yen(total(x.key))}</span></summary>
        <div class="months">${Array.from({ length: 12 }, (_, i) => `<label><span>${i + 1}月</span><input inputmode="numeric" data-sp="${esc(x.key)}" data-i="${i}" value="${plan[x.key]?.[i] || ""}" placeholder="0" ${dis}></label>`).join("")}</div>
        <input type="text" class="sp-note" data-spnote="${esc(x.key)}" value="${esc(notes[x.key] ?? "")}" placeholder="メモ（例: お盆と年末の帰省）" maxlength="60" ${dis}>
      </details>`
        )
        .join("")}
      ${items.length ? "" : `<p class="empty">臨時費の費目がありません。「分類・費目」で費目の区分を「臨時費」にしてください。</p>`}
      ${d.me.admin ? `<p class="muted note">臨時費の費目を増やすには「分類・費目」で区分を「臨時費」にします。</p>` : ""}
    </section>
    ${saveRow(d, `${Number(year)}年の臨時費の予算を保存`, "save-special")}`;
}

// 収入（パパだけ）: 行ごとに月別の予定と実績
function incomeForm(d) {
  const lines = state.draft.data;
  const year = state.month.slice(0, 4);
  const thisMi = todayJst().slice(0, 4) === year ? Number(todayJst().slice(5, 7)) - 1 : -1;
  const sum = (arr) => arr.reduce((a, v) => a + (v ?? 0), 0);
  return `
    <section class="card">
      <h2>${Number(year)}年の収入（予定と実績）</h2>
      <div class="sp-total num"><span>年間の予定</span><strong id="inc-plan">${yen(lines.reduce((a, l) => a + sum(l.plan), 0))}</strong></div>
      <p class="muted note">ママの画面には出ません。予定は月ごとに入れ（賞与は支給月だけ）、入金があったら実績を入れます。実績が空の月は、年間の収支を予定の額で計算します。</p>
      ${lines
        .map(
          (l, li) => `<details class="sp-item" ${dk(`inc:${l.id ?? li}`)}>
        <summary><span class="nm">${esc(l.icon ?? "")} ${esc(l.name)}</span><span class="num" data-inctotal="${li}">${yen(sum(l.plan))}</span></summary>
        <div class="inc-name"><input type="text" data-inc="${li}" data-f="name" value="${esc(l.name)}" aria-label="名前" maxlength="20"><button class="del" data-delinc="${li}" aria-label="${esc(l.name)}を削除">✕</button></div>
        <div class="inc-grid">
          <span class="muted">月</span><span class="muted">予定</span><span class="muted">実績</span>
          ${Array.from({ length: 12 }, (_, i) => `<span class="${i === thisMi ? "now" : ""}">${i + 1}月</span>
            <input inputmode="numeric" data-inc="${li}" data-f="plan" data-i="${i}" value="${l.plan[i] || ""}" placeholder="0">
            <input inputmode="numeric" data-inc="${li}" data-f="actual" data-i="${i}" value="${l.actual[i] ?? ""}" placeholder="未入力">`).join("")}
        </div>
      </details>`
        )
        .join("")}
      <button class="ghost add" id="add-income">＋ 収入を追加</button>
    </section>
    <button class="primary" id="save-income">${Number(year)}年の収入を保存</button>`;
}

// 分類・費目（パパだけ）: 名前・アイコン・区分の変更、追加、削除
function treeForm() {
  const cats = state.draft.data;
  const kindSel = (ci, si, kind) =>
    `<select data-tc="${ci}" data-ts="${si}" data-f="kind" aria-label="区分">${KINDS.map((k) => `<option value="${k.id}" ${kind === k.id ? "selected" : ""}>${k.name}</option>`).join("")}</select>`;
  return `
    <section class="card">
      <h2>分類・費目</h2>
      <p class="muted note">費目ごとに区分（ホームのどこに出すか）を選びます。<b>生活費</b>は分類ごとの毎月の予算で、<b>固定費</b>（ローンなど）は費目ごとの毎月の予算で、<b>臨時費</b>は年間の予算を月別に割り当てて別枠で、<b>投資</b>は収支の中で投資として見ます。名前を変えても過去の支出はそのまま新しい名前で出ます。消した費目の過去の支出は残ります。</p>
      ${cats
        .map((c, ci) => {
          const count = (k) => c.subs.filter((x) => x.kind === k).length;
          const badges = KINDS.filter((k) => k.id !== "living" && count(k.id)).map((k) => `<span class="kind-badge ${k.id}">${k.short}${count(k.id)}</span>`).join("");
          return `<details class="tree-cat" ${dk(`tc:${c.id ?? `new${ci}`}`)}>
        <summary><span class="nm">${esc(c.icon)} ${esc(c.name)}</span><span class="muted">${c.subs.length}費目 ${badges}</span></summary>
        <div class="tc-head">
          <input type="text" class="icon-in" data-tc="${ci}" data-f="icon" value="${esc(c.icon)}" aria-label="アイコン" maxlength="4">
          <input type="text" data-tc="${ci}" data-f="name" value="${esc(c.name)}" aria-label="分類の名前" maxlength="20">
        </div>
        ${c.subs
          .map(
            (x, si) => `<div class="ts-row">
          <input type="text" data-tc="${ci}" data-ts="${si}" data-f="name" value="${esc(x.name)}" aria-label="費目の名前" maxlength="20">
          ${kindSel(ci, si, x.kind)}
          <button class="del" data-delsub="${ci}/${si}" aria-label="${esc(x.name)}を削除">✕</button>
        </div>`
          )
          .join("")}
        <div class="tc-actions"><button class="ghost add" data-addsub="${ci}">＋ 費目を追加</button><button class="ghost danger" data-delcat="${ci}">この分類を削除</button></div>
      </details>`;
        })
        .join("")}
      <button class="ghost add" id="add-cat">＋ 分類を追加</button>
    </section>
    <button class="primary" id="save-tree">分類・費目を保存</button>`;
}

// ---------------- 取り込み（マネーフォワードの明細CSV・家計簿Excelの月別シート） ----------------
// 1. CSVを選ぶ → 2. 下見（サーバーで費目を合わせ、件数・金額・取り込み済み・アプリで入力済みを月ごとに出す。何も書かない）
// 3. 月を選んで取り込む（1か月ずつ送る。同じ明細は二重にならない） 4. 必要なら月ごとに取り消す
const imp = { files: [], records: null, check: null, months: new Set(), income: true, busy: "", done: [] };
const ym = (m) => `${Number(m.slice(0, 4))}年${Number(m.slice(5))}月`;

function importForm() {
  const c = imp.check;
  const kindBadge = (k) => (k === "living" ? "" : `<span class="kind-badge ${k}">${kindName(k)}</span>`);
  const skipped = c ? Object.entries(c.skipped) : [];
  const incomeByMonth = new Map();
  for (const x of c?.income ?? []) (incomeByMonth.get(x.month) ?? incomeByMonth.set(x.month, []).get(x.month)).push(x);
  return `
    <section class="card">
      <h2>マネーフォワードの明細を取り込む</h2>
      <p class="muted note">マネーフォワードの「入出金明細」のCSV（家計簿Excelの月別シートと同じ列）を選ぶと、まず<b>下見</b>だけします。分類・費目は名前で合わせ、取り込むのは選んだ月だけです。同じ明細は何度取り込んでも二重になりません。取り込んだ分は月ごとに取り消せます（アプリで入力した支出には触りません）。</p>
      <label class="ghost add imp-file">📄 CSVファイルを選ぶ<input type="file" id="imp-file" accept=".csv,text/csv" multiple hidden></label>
      ${imp.files.length ? `<p class="muted note">${imp.files.map(esc).join("・")}（${imp.records?.length ?? 0}件）</p>` : ""}
      ${imp.busy ? `<p class="imp-busy">${esc(imp.busy)}</p>` : ""}
    </section>
    ${
      c
        ? `<section class="card">
      <h2>下見</h2>
      <label class="imp-opt"><input type="checkbox" id="imp-income" ${imp.income ? "checked" : ""}> 収入の実績も入れる（空の欄だけ。入っている欄は変えません）</label>
      <div class="imp-table">
        <span class="muted"></span><span class="muted">月</span><span class="muted num">件数</span><span class="muted num">支出</span><span class="muted">状態</span>
        ${c.months
          .map((m) => {
            const left = m.count - m.already;
            const st0 = m.count && !left ? "取り込み済み" : m.already ? `${m.already}件は取り込み済み` : m.appCount ? `⚠️ アプリで入力済み${m.appCount}件` : m.count ? "" : "収入だけ";
            const st = [st0, m.card ? `💳 カード通知で入力済みの${m.card}件は入れません` : ""].filter(Boolean).join("・");
            return `<input type="checkbox" data-impm="${m.month}" ${imp.months.has(m.month) ? "checked" : ""} aria-label="${ym(m.month)}を取り込む">
          <span>${ym(m.month)}</span><span class="num">${m.count}</span><span class="num">${yen(m.amount)}</span><span class="muted imp-state">${st}</span>`;
          })
          .join("")}
      </div>
      <p class="muted note">「アプリで入力済み」の月は、同じ支出が二重にならないか確かめてから選んでください（初めは選んでいません）。</p>
      ${skipped.length ? `<p class="muted note">取り込まない明細: ${skipped.map(([why, s]) => `${esc(why)} ${s.count}件（${yen(s.amount)}）`).join("・")}</p>` : ""}
      ${
        c.unknown.length
          ? `<div class="imp-warn"><b>費目が見つからない明細（取り込みません）</b>${c.unknown.map((u) => `<div>${esc(u.major)} › ${esc(u.minor)}　${u.count}件 ${yen(u.amount)}</div>`).join("")}<small>「分類・費目」で同じ名前の費目を足すと取り込めます。</small></div>`
          : `<p class="muted note">✅ すべての明細の分類・費目がアプリにあります。</p>`
      }
      <details class="sp-item" ${dk("imp:subs")}><summary><span class="nm">費目ごとの件数と金額</span><span class="muted">${c.subs.length}費目</span></summary>
        ${c.subs.map((x) => `<div class="imp-sub"><span>${x.icon ?? ""} ${esc(x.cat)} › ${esc(x.sub)} ${kindBadge(x.kind)}${x.hidden ? `<span class="kind-badge">一覧外</span>` : ""}</span><span class="num">${x.count}件</span><span class="num">${yen(x.amount)}</span></div>`).join("")}
      </details>
      ${
        incomeByMonth.size
          ? `<details class="sp-item" ${dk("imp:inc")}><summary><span class="nm">収入（パパだけに見えます）</span><span class="num">${yen((c.income ?? []).reduce((a, x) => a + x.amount, 0))}</span></summary>
        ${[...incomeByMonth].map(([m, list]) => `<div class="imp-inc"><b>${ym(m)}</b>${list.map((x) => `<div><span>${esc(x.name)}${x.filled != null && x.filled !== x.amount ? `<small class="muted">（入力済み ${yen(x.filled)} のまま）</small>` : ""}<small class="muted"> ${Object.entries(x.minors).map(([k, v]) => `${esc(k)} ${yen(v)}`).join("・")}</small></span><span class="num">${yen(x.amount)}</span></div>`).join("")}</div>`).join("")}
      </details>`
          : ""
      }
    </section>
    <button class="primary" id="imp-apply" ${imp.busy || !imp.months.size ? "disabled" : ""}>選んだ${imp.months.size}か月を取り込む</button>
    <button class="ghost danger" id="imp-undo" ${imp.busy || !imp.months.size ? "disabled" : ""}>選んだ月の取り込みを取り消す</button>`
        : ""
    }
    ${imp.done.length ? `<section class="card"><h2>結果</h2>${imp.done.map((t) => `<p class="note">${esc(t)}</p>`).join("")}</section>` : ""}`;
}

// ---------------- カード利用の自動反映（三井住友カードの利用通知メール → Gmail のスクリプト → アプリ） ----------------
const cardAuto = { setup: null, loading: false, by: "husband", copied: "" };

function loadCardSetup() {
  if (cardAuto.loading) return;
  cardAuto.loading = true;
  api(`/api/card-setup?by=${cardAuto.by}`)
    .then((r) => (cardAuto.setup = r))
    .catch((e) => toast(e.message, true))
    .finally(() => {
      cardAuto.loading = false;
      if (state.setView === "card") render();
    });
}

function cardAutoHtml() {
  if (!cardAuto.setup) {
    loadCardSetup();
    return `<section class="card"><h2>💳 カード利用の自動反映</h2><p class="empty">読み込み中…</p></section>`;
  }
  const st = cardAuto.setup.status;
  const when = (iso) => (iso ? new Date(iso).toLocaleString("ja-JP", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" }) : "");
  const stLine = st?.lastAt
    ? `✅ 最後に受け取った: ${when(st.lastAt)}（これまでに${st.total ?? 0}件）`
    : "まだメールを受け取っていません。";
  const unread = st?.unread?.length
    ? `<div class="imp-warn"><b>読み取れなかったメール</b>${st.unread.map((u) => `<div>${esc(when(u.at))} ${esc(u.subject)}</div>`).join("")}<small>形が違うメールです。1通を転送して見せてもらえれば対応します。</small></div>`
    : "";
  return `
    <details class="card card-setup" ${st?.lastAt && !openKeys.has("card:setup") ? "" : "open"} data-dk="card:setup">
      <summary><h2 style="display:inline">⚙️ メール連携の設定</h2></summary>
      <p class="muted note">三井住友カードの「ご利用のお知らせ」メールが届く Gmail で、下のスクリプトを1回設定すると、10分おきにメールを読んで、この画面の確認待ちに入れます（すぐには家計簿に入りません）。</p>
      <p class="note">${stLine}</p>
      ${unread}
      <div class="seg" role="radiogroup" aria-label="誰のGmail">${[["husband", "パパのGmail"], ["wife", "ママのGmail"]].map(([id, label]) => `<button role="radio" data-cardby="${id}" aria-checked="${cardAuto.by === id}" aria-selected="${cardAuto.by === id}">${label}</button>`).join("")}</div>
      <button class="primary" id="card-copy">📋 スクリプトをコピー</button>
      ${cardAuto.copied ? `<p class="note">${esc(cardAuto.copied)}</p>` : ""}
      <details class="sp-item" ${dk("card:how")}><summary><span class="nm">設定のしかた（PCで5分）</span></summary>
        <ol class="note">
          <li>通知メールが届く Google アカウントで <b>script.google.com</b> を開き「新しいプロジェクト」</li>
          <li>中身を全部消して、コピーしたスクリプトを貼り付けて 💾 保存</li>
          <li>上の関数の選び欄で <b>setup</b> を選んで ▶実行。「承認が必要」→ アカウントを選ぶ →「詳細」→「（安全ではないページ）に移動」→「許可」</li>
          <li>この画面に「最後に受け取った」が出れば完了です</li>
        </ol>
        <p class="muted note">Gmail 以外のアドレスに届いている場合は、そのメールから Gmail へ自動転送してください。合言葉を変えたときは、スクリプトを貼り直します。</p>
      </details>
    </details>`;
}

// ---------------- ETCの自動取り込み（ETC利用照会サービスの明細を、サーバーが1日4回取りに行く） ----------------
const etc = { data: null, loading: false, busy: false, id: "", pw: "", edit: false };

function loadEtc() {
  if (etc.loading) return;
  etc.loading = true;
  api("/api/etc")
    .then((r) => (etc.data = r))
    .catch((e) => toast(e.message, true))
    .finally(() => {
      etc.loading = false;
      if (state.setView === "card") render();
    });
}

function etcHtml() {
  if (!etc.data) {
    loadEtc();
    return `<section class="card"><h2>🛣️ ETCの自動取り込み</h2><p class="empty">読み込み中…</p></section>`;
  }
  const { registered, status: st, schedule } = etc.data;
  const when = (iso) => new Date(iso).toLocaleString("ja-JP", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });
  const form = !registered || etc.edit || st?.error?.kind === "auth";
  return `
    <details class="card card-setup" ${registered && !st?.error && !openKeys.has("card:etc") ? "" : "open"} data-dk="card:etc">
      <summary><h2 style="display:inline">🛣️ ETCの自動取り込み</h2></summary>
      <p class="muted note">ETC利用照会サービスの明細を${schedule ? "1日4回（7時・13時・19時・23時すぎ）" : ""}自動で取りに行き、上の確認待ちに入れます。明細が出るのは走行の4〜5時間後です。</p>
      ${st?.okAt ? `<p class="note">✅ 最後に取れた: ${when(st.okAt)}（これまでに${st.total ?? 0}件）</p>` : ""}
      ${st?.error ? `<div class="imp-warn"><b>${esc(st.error.message)}</b><small>${when(st.triedAt)} に試しました</small>${st.error.skeleton ? `<button class="ghost small" id="etc-skel">画面のつくりをコピー</button><small>数字と表の中の文字は伏せてあります。Claude に貼り付ければ直せます。</small>` : ""}</div>` : ""}
      ${registered && !st ? `<p class="note">登録済みです。まだ取りに行っていません。</p>` : ""}
      ${
        form
          ? `<label class="etc-f"><span class="muted">ユーザーID</span><input type="text" id="etc-id" value="${esc(etc.id)}" maxlength="12" autocapitalize="off" autocorrect="off" spellcheck="false" autocomplete="off"></label>
      <label class="etc-f"><span class="muted">パスワード</span><input type="password" id="etc-pw" value="${esc(etc.pw)}" maxlength="32" autocomplete="off"></label>
      <button class="primary" id="etc-save" ${etc.busy ? "disabled" : ""}>${etc.busy ? "明細を取りに行っています…" : "登録して、すぐに試す"}</button>
      <p class="muted note">まだの方は <a href="https://www.etc-meisai.jp/" target="_blank" rel="noopener">ETC利用照会サービス</a> で先に登録してください（ETCカード番号・車載器管理番号・車両番号・最近走った日が必要です）。パスワードは、ほかで使っていないものにしてください。暗号化して保存し、明細を読むためだけに使います。</p>`
          : `<button class="primary" id="etc-sync" ${etc.busy ? "disabled" : ""}>${etc.busy ? "明細を取りに行っています…" : "今すぐ取りに行く"}</button>
      <button class="ghost small" id="etc-edit">ログイン情報を入れ直す</button>`
      }
      ${registered ? `<button class="ghost small" id="etc-del">自動取り込みをやめる（ログイン情報を消す）</button>` : ""}
    </details>`;
}

function bindEtc() {
  $("#etc-id")?.addEventListener("input", (e) => (etc.id = e.target.value));
  $("#etc-pw")?.addEventListener("input", (e) => (etc.pw = e.target.value));
  const run = async (method, body, done) => {
    if (etc.busy) return;
    etc.busy = true;
    openKeys.add("card:etc");
    render();
    try {
      const before = etc.data?.status?.total ?? 0;
      etc.data = await api("/api/etc", { method, body });
      if (method !== "DELETE" && !etc.data.status?.error) {
        const n = (etc.data.status?.total ?? 0) - (method === "PUT" ? 0 : before);
        done = n ? `新しいETCの明細が${n}件ありました` : "新しいETCの明細はありませんでした";
      }
      if (etc.data.status?.error) toast(etc.data.status.error.message, true);
      else {
        Object.assign(etc, { id: "", pw: "", edit: false });
        toast(done);
      }
      cardRev.data = null; // 確認待ちを読み直す
    } catch (e) {
      toast(e.message, true);
    } finally {
      etc.busy = false;
      if (state.setView === "card") render();
    }
  };
  $("#etc-save")?.addEventListener("click", () => run("PUT", { loginId: etc.id, password: etc.pw }));
  $("#etc-sync")?.addEventListener("click", () => run("POST", {}));
  $("#etc-edit")?.addEventListener("click", () => {
    etc.edit = true;
    openKeys.add("card:etc");
    render();
  });
  $("#etc-del")?.addEventListener("click", () => run("DELETE", {}, "自動取り込みをやめました"));
  $("#etc-skel")?.addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(etc.data.status.error.skeleton);
      toast("コピーしました");
    } catch {
      toast("コピーできませんでした", true);
    }
  });
}

// 確認待ちの明細: 自動の突合の結果を見て、登録する・登録しない を決めて「反映」する（パパだけ）
const cardRev = { data: null, loading: false, dec: new Map(), busy: false, msg: "" };

function loadCardReview() {
  if (cardRev.loading) return;
  cardRev.loading = true;
  api("/api/card-review")
    .then(setCardReview)
    .catch((e) => toast(e.message, true))
    .finally(() => {
      cardRev.loading = false;
      if (state.setView === "card") render();
    });
}

function setCardReview(r) {
  cardRev.data = r;
  // 決定の初期値: 同じ・似た明細があれば「登録しない」、無ければ「登録する」（費目は案のまま）
  const keep = cardRev.dec;
  cardRev.dec = new Map(r.pending.map((c) => [c.id, keep.get(c.id) ?? { action: c.match === "none" ? "add" : "skip", key: c.guessed ? `${c.categoryId}/${c.subId}` : "", date: c.date, memo: c.shop ?? "", ...targetDec(c) }]));
  if (state.data) state.data.cardPending = r.pending.length;
}

// 「登録しない」でも、入力済みの支出（ママの入力も）の費目・日付を直せる（立替は履歴から直す）
const canEditTarget = (c) => Boolean(c.target && c.target.type !== "advance");
// 日付を選べる範囲: カードの日付から前後60日。MFの取り込みは同じ月の中だけ（再取り込みで二重にならないように）
function targetDateRange(c) {
  if (c.target?.src === "mf") {
    const m = c.target.date.slice(0, 7);
    return [`${m}-01`, shiftDay(`${shiftMonthStr(m, 1)}-01`, -1)];
  }
  return [shiftDay(c.date, -60), shiftDay(c.date, 60)];
}
// 初期値: 費目は入力済みのまま、日付は似た明細ならカードの日付（選べる範囲なら）
function targetDec(c) {
  if (!canEditTarget(c)) return { tKey: "", tDate: "" };
  const [lo, hi] = targetDateRange(c);
  return { tKey: `${c.target.categoryId}/${c.target.subId}`, tDate: c.match === "near" && c.date >= lo && c.date <= hi ? c.date : c.target.date };
}
const targetChanged = (c, dec) => canEditTarget(c) && (dec.tDate !== c.target.date || dec.tKey !== `${c.target.categoryId}/${c.target.subId}`);
const shiftMonthStr = (m, n) => {
  const d = new Date(Date.UTC(Number(m.slice(0, 4)), Number(m.slice(5, 7)) - 1 + n, 1));
  return d.toISOString().slice(0, 7);
};

function cardReviewForm(d) {
  if (!cardRev.data) {
    loadCardReview();
    return `<section class="card"><p class="empty">読み込み中…</p></section>${etcHtml()}${cardAutoHtml()}`;
  }
  const { pending, done } = cardRev.data;
  const ix = treeIndex(d.tree);
  const names = Object.fromEntries(d.members.map((m) => [m.id, m.name]));
  const md = (date) => `${Number(date.slice(5, 7))}/${Number(date.slice(8, 10))}`;
  const label = (cid, sid) => {
    const c = ix.cat(cid);
    const sub = ix.subName(cid, sid);
    return `${c?.icon ?? "❓"} ${esc(c?.name ?? "削除された分類")}${sub && sub !== c?.name ? ` › ${esc(sub)}` : ""}`;
  };
  // 選べる費目: 分類ごと（立替・投資の費目は下にまとめる）＋ 立替（いつでも選べる）＋ 投資の費目
  const opt = (sel, cid, sid, text) => `<option value="${esc(cid + "/" + sid)}" ${sel === `${cid}/${sid}` ? "selected" : ""}>${esc(text)}</option>`;
  const advKey = { cid: ADVANCE_SUB.categoryId, sid: ADVANCE_SUB.subId };
  const investSubs = ix.cats.flatMap((c) => c.subs.filter((x) => x.kind === "invest").map((x) => ({ c, x })));
  const options = (sel, noAdv = false) =>
    `<option value="" ${sel ? "" : "selected"} disabled>分類・費目を選んでください</option>` +
    ix.cats
      .map((c) => [c, c.subs.filter((x) => x.kind !== "invest" && !isAdvanceSub(c.id, x.id))])
      .filter(([, subs]) => subs.length)
      .map(([c, subs]) => `<optgroup label="${esc(c.icon + " " + c.name)}">${subs.map((x) => opt(sel, c.id, x.id, `${c.name} › ${x.name}`)).join("")}</optgroup>`)
      .join("") +
    (noAdv ? "" : `<optgroup label="🔁 立替">${opt(sel, advKey.cid, advKey.sid, "立替（あとで戻る・支出に入れない）")}</optgroup>`) +
    (investSubs.length ? `<optgroup label="📈 投資">${investSubs.map(({ c, x }) => opt(sel, c.id, x.id, `投資 › ${x.name}`)).join("")}</optgroup>` : "");
  const MATCH = {
    same: ["same", "✅ 同じ明細が入力済み"],
    near: ["near", "🤔 似た明細あり（日付が違う）"],
    none: ["none", "🆕 新しい明細"],
  };
  const row = (c) => {
    const dec = cardRev.dec.get(c.id);
    const [cls, text] = MATCH[c.match];
    const t = c.target;
    return `<div class="cr-row ${dec.action}">
      <div class="cr-head"><span class="cr-date num">${md(c.date)}</span><span class="cr-shop">${esc(c.shop || "（お店の名前なし）")}</span><span class="num cr-amt">${yen(c.amount)}</span></div>
      <div class="cr-match ${cls}">${text}${names[c.by] && c.by !== "husband" ? `<span class="who-badge">${esc(names[c.by])}のカード</span>` : ""}</div>
      ${t ? `<div class="cr-target">入力済み: ${md(t.date)} ${label(t.categoryId, t.subId)}${t.type === "advance" ? "（立替）" : ""} ${yen(t.amount)}${t.memo ? `「${esc(t.memo)}」` : ""}<span class="who-badge">${esc(names[t.by] ?? (t.src === "mf" ? "MF" : ""))}</span></div>` : ""}
      <div class="mode-seg cr-seg" role="radiogroup">
        <button type="button" role="radio" data-crdec="${esc(c.id)}:add" aria-pressed="${dec.action === "add"}">登録する</button>
        <button type="button" role="radio" data-crdec="${esc(c.id)}:skip" aria-pressed="${dec.action === "skip"}">登録しない</button>
      </div>
      ${
        dec.action === "add"
          ? `<select class="cr-cat" data-crcat="${esc(c.id)}" aria-label="分類・費目">${options(dec.key)}</select>${c.guessed ? "" : `<small class="muted">お店から費目が分からなかったので選んでください（次から覚えます）</small>`}
      <div class="cr-edit">
        <label><span class="muted">日付</span><input type="date" data-crdate="${esc(c.id)}" value="${esc(dec.date)}" min="${shiftDay(c.date, -60)}" max="${shiftDay(c.date, 60)}"></label>
        <label><span class="muted">メモ</span><input type="text" data-crmemo="${esc(c.id)}" value="${esc(dec.memo)}" maxlength="100" placeholder="メモ（空でもよい）"></label>
      </div>${dec.date !== c.date ? `<small class="muted">明細の日付 ${md(c.date)} を ${md(dec.date)} に直して登録します</small>` : ""}`
          : dec.action === "skip" && canEditTarget(c)
            ? `<div class="cr-fixbox">
        <small class="muted">入力済みの支出を直せます（二重には登録しません）</small>
        <select class="cr-cat" data-crtcat="${esc(c.id)}" aria-label="入力済みの支出の分類・費目">${options(dec.tKey, true)}</select>
        <div class="cr-edit"><label><span class="muted">日付</span><input type="date" data-crtdate="${esc(c.id)}" value="${esc(dec.tDate)}" min="${targetDateRange(c)[0]}" max="${targetDateRange(c)[1]}"></label></div>
        ${targetChanged(c, dec) ? `<small class="cr-change">→ ${[dec.tDate !== t.date ? `日付 ${md(t.date)} → ${md(dec.tDate)}` : "", dec.tKey !== `${t.categoryId}/${t.subId}` ? `費目 ${label(t.categoryId, t.subId)} → ${label(...splitCatKey(dec.tKey))}` : ""].filter(Boolean).join("、")} に直します</small>` : ""}
      </div>`
            : ""
      }
      <button class="ghost small cr-one" data-crone="${esc(c.id)}" ${cardRev.busy || (dec.action === "add" && !dec.key) ? "disabled" : ""}>この1件だけ反映（${dec.action === "add" ? "登録する" : targetChanged(c, dec) ? "登録しない・入力済みを直す" : "登録しない"}）</button>
    </div>`;
  };
  const adds = pending.filter((c) => cardRev.dec.get(c.id).action === "add").length;
  const unchosen = pending.filter((c) => cardRev.dec.get(c.id).action === "add" && !cardRev.dec.get(c.id).key).length;
  const doneRow = (c) => `<div class="cr-done"><span class="num">${md(c.date)}</span><span class="cr-shop">${esc(c.shop)}</span><span class="num">${yen(c.amount)}</span><span class="muted">${c.status === "skipped" && (c.dateFixedFrom || c.catFixedFrom) ? `登録しない（入力済みを直した: ${[c.dateFixedFrom ? `日付 ${md(c.dateFixedFrom)} → ${md(c.fixedTo ?? c.date)}` : "", c.catFixedFrom ? `費目 → ${label(c.categoryId, c.subId)}` : ""].filter(Boolean).join("、")}）` : c.status === "added" ? `登録 ${label(c.categoryId, c.subId)}${c.entryDate && c.entryDate !== c.date ? `（${md(c.entryDate)}に直した）` : ""}${c.entryMemo != null && c.entryMemo !== c.shop ? `「${esc(c.entryMemo)}」` : ""}` : "登録しない"}</span><button class="ghost small" data-crundo="${esc(c.id)}">戻す</button></div>`;
  return `
    <section class="card">
      <h2>💳 カード明細の確認（パパだけ）</h2>
      ${
        pending.length
          ? `<p class="muted note">利用通知メールとETCの明細です。すでに入力された支出（ママ・パパの手入力、マネーフォワードの取り込み）と、<b>同じ金額・3日以内</b>のものを自動で探しました。決め方を確かめて「反映」を押すと家計簿に入ります。</p>
        ${pending.map(row).join("")}
        ${unchosen ? `<p class="note cr-need">登録する明細のうち${unchosen}件は、分類・費目を選んでください。</p>` : ""}
        <button class="primary" id="cr-apply" ${cardRev.busy || unchosen ? "disabled" : ""}>まとめて${pending.length}件を反映（登録 ${adds}件・登録しない ${pending.length - adds}件）</button>`
          : `<p class="empty">確認待ちの明細はありません。</p>`
      }
      ${cardRev.msg ? `<p class="note">${esc(cardRev.msg)}</p>` : ""}
    </section>
    ${done.length ? `<details class="card" ${dk("card:done")}><summary><h2 style="display:inline">反映した明細（${done.length}件・戻せます）</h2></summary>${done.map(doneRow).join("")}</details>` : ""}
    ${etcHtml()}
    ${cardAutoHtml()}`;
}

function bindCardReview() {
  const redraw = () => {
    const y = scrollY;
    render();
    scrollTo(0, y);
  };
  app.querySelectorAll("[data-crdec]").forEach((b) =>
    b.addEventListener("click", () => {
      const [id, action] = b.dataset.crdec.split(":");
      cardRev.dec.get(id).action = action;
      redraw();
    })
  );
  app.querySelectorAll("[data-crcat]").forEach((el) =>
    el.addEventListener("change", () => {
      cardRev.dec.get(el.dataset.crcat).key = el.value;
      redraw();
    })
  );
  // 日付は変えたら案内を出し直す。メモは打っている途中で描き直さない
  app.querySelectorAll("[data-crdate]").forEach((el) =>
    el.addEventListener("change", () => {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(el.value)) return;
      cardRev.dec.get(el.dataset.crdate).date = el.value;
      redraw();
    })
  );
  app.querySelectorAll("[data-crtcat]").forEach((el) =>
    el.addEventListener("change", () => {
      cardRev.dec.get(el.dataset.crtcat).tKey = el.value;
      redraw();
    })
  );
  app.querySelectorAll("[data-crtdate]").forEach((el) =>
    el.addEventListener("change", () => {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(el.value)) return;
      cardRev.dec.get(el.dataset.crtdate).tDate = el.value;
      redraw();
    })
  );
  app.querySelectorAll("[data-crmemo]").forEach((el) => el.addEventListener("input", () => (cardRev.dec.get(el.dataset.crmemo).memo = el.value)));
  const send = async (items, msg) => {
    cardRev.busy = true;
    redraw();
    try {
      const r = await api("/api/card-review", { method: "POST", body: { items } });
      setCardReview(r);
      cardRev.msg = msg(r);
      refresh(); // 家計簿の表示を読み直す
    } catch (e) {
      toast(e.message, true);
    } finally {
      cardRev.busy = false;
      redraw();
    }
  };
  const itemOf = (c) => {
    const dec = cardRev.dec.get(c.id);
    const target = { id: c.id, action: dec.action, targetId: c.target?.id ?? null };
    if (dec.action === "skip") {
      if (!targetChanged(c, dec)) return target;
      const [categoryId, subId] = splitCatKey(dec.tKey);
      return { ...target, categoryId, subId, date: dec.tDate };
    }
    const [categoryId, subId] = splitCatKey(dec.key);
    return { ...target, categoryId, subId, date: dec.date, memo: dec.memo };
  };
  const done = (r) => `反映しました: 登録 ${r.added}件・登録しない ${r.skipped}件`;
  $("#cr-apply")?.addEventListener("click", () => send(cardRev.data.pending.map(itemOf), done));
  app.querySelectorAll("[data-crone]").forEach((b) =>
    b.addEventListener("click", () => {
      const c = cardRev.data.pending.find((x) => x.id === b.dataset.crone);
      if (c) send([itemOf(c)], (r) => `${c.shop || "明細"}を反映しました（${r.added ? "登録" : "登録しない"}）`);
    })
  );
  app.querySelectorAll("[data-crundo]").forEach((b) => b.addEventListener("click", () => send([{ id: b.dataset.crundo, action: "undo" }], () => "確認待ちに戻しました")));
  bindEtc();
  bindCardAuto();
}

// "YYYY-MM-DD" を n 日ずらす
const shiftDay = (d, n) => new Date(Date.parse(`${d}T00:00:00Z`) + n * 86400_000).toISOString().slice(0, 10);

const splitCatKey = (k) => {
  const i = k.indexOf("/");
  return [k.slice(0, i), k.slice(i + 1)];
};

function bindCardAuto() {
  app.querySelectorAll("[data-cardby]").forEach((b) =>
    b.addEventListener("click", () => {
      cardAuto.by = b.dataset.cardby;
      cardAuto.setup = null;
      cardAuto.copied = "";
      render();
    })
  );
  $("#card-copy")?.addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(cardAuto.setup.script);
      cardAuto.copied = "コピーしました。script.google.com に貼り付けてください。";
    } catch {
      cardAuto.copied = "コピーできませんでした。PCのブラウザで開き直してください。";
    }
    render();
  });
}

// CSVを読む（UTF-8 でなければ、MFのCSVの Shift_JIS として読む）
async function readCsvFile(file) {
  const buf = await file.arrayBuffer();
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(buf);
  } catch {
    return new TextDecoder("shift_jis").decode(buf);
  }
}

async function importCheck() {
  imp.busy = "下見しています…";
  render();
  try {
    imp.check = await api("/api/import", { method: "POST", body: { step: "check", records: imp.records } });
    // 初めは、まだ取り込んでいない分があり、アプリで入力した支出が無い月を選ぶ
    imp.months = new Set(imp.check.months.filter((m) => m.count > m.already && !m.appCount).map((m) => m.month));
  } catch (e) {
    toast(e.message, true);
  }
  imp.busy = "";
  render();
}

async function importRun(step) {
  const months = [...imp.months].sort();
  if (step === "undo" && !confirm(`${months.map(ym).join("・")}の、取り込んだ支出と収入の実績を消しますか？（アプリで入力した支出は残ります）`)) return;
  imp.done = [];
  try {
    for (const [i, m] of months.entries()) {
      imp.busy = `${step === "apply" ? "取り込んで" : "取り消して"}います… ${ym(m)}（${i + 1}/${months.length}）`;
      render();
      const records = step === "apply" ? imp.records.filter((r) => r.date.startsWith(m)) : undefined;
      const r = await api("/api/import", { method: "POST", body: { step, months: [m], records, income: imp.income } });
      if (step === "apply") {
        const x = r.months[0] ?? { added: 0, skipped: 0 };
        const inc = r.income.filter((y) => y.set).length;
        imp.done.push(`${ym(m)}: 支出${x.added}件を追加${x.skipped ? `（${x.skipped}件は取り込み済み）` : ""}${inc ? `・収入${inc}行` : ""}`);
      } else imp.done.push(`${ym(m)}: 支出${r.months[0]?.deleted ?? 0}件を取り消し${r.incomeCleared ? `・収入${r.incomeCleared}欄を空に` : ""}`);
    }
  } catch (e) {
    toast(e.message, true);
    imp.done.push(`止まりました: ${e.message}（もう一度押すと、続きから取り込みます）`);
  }
  imp.busy = "";
  await importCheck();
  await refresh();
}

function bindImport() {
  $("#imp-file")?.addEventListener("change", async (ev) => {
    const files = [...ev.target.files];
    if (!files.length) return;
    try {
      const all = [];
      for (const f of files) all.push(...mfRecords(parseCsv(await readCsvFile(f))));
      imp.files = files.map((f) => f.name);
      imp.records = [...new Map(all.map((r) => [r.mfId, r])).values()];
      imp.done = [];
      await importCheck();
    } catch (e) {
      toast(e.message, true);
    }
  });
  $("#imp-income")?.addEventListener("change", (ev) => (imp.income = ev.target.checked));
  app.querySelectorAll("[data-impm]").forEach((el) =>
    el.addEventListener("change", () => {
      el.checked ? imp.months.add(el.dataset.impm) : imp.months.delete(el.dataset.impm);
      render();
    })
  );
  $("#imp-apply")?.addEventListener("click", () => importRun("apply"));
  $("#imp-undo")?.addEventListener("click", () => importRun("undo"));
}

// 設定画面の入力・ボタン
// ---------------- 毎月の支払い（パパだけ） ----------------
// カードの利用通知メールが来ない継続課金（Netflix など）・水光熱費を登録しておき、支払日に知らせる。
// 金額を決めてある支払いはボタン1つで、変動する支払いは金額を入れて登録する（カードのサイトで明細を確かめてから）
const recur = { data: null, loading: false, items: null, dirty: false, amounts: new Map(), busy: false, thisDevice: null, pushMsg: "" };
const DAY_OPTIONS = [...Array.from({ length: 30 }, (_, i) => [i + 1, `${i + 1}日`]), [31, "月末"]];
const dayLabel = (day) => (day >= 31 ? "月末" : `${day}日`);
const CYCLE_OPTIONS = [["monthly", "毎月"], ["odd", "2か月に1回（奇数月: 1・3・5…月）"], ["even", "2か月に1回（偶数月: 2・4・6…月）"]];
const SHIFT_OPTIONS = [["none", "ずらさない"], ["before", "前の平日にずらす"], ["after", "次の平日にずらす"]];
const cycleLabel = (c) => (c === "odd" ? "奇数月" : c === "even" ? "偶数月" : "毎月");
const shiftLabel = (s) => (s === "before" ? "土日祝は前の平日" : s === "after" ? "土日祝は次の平日" : "");
const mdDate = (date) => `${Number(date.slice(5, 7))}/${Number(date.slice(8, 10))}`;

function loadRecur() {
  if (recur.loading) return;
  recur.loading = true;
  api("/api/recurring")
    .then(setRecur)
    .catch((e) => toast(e.message, true))
    .finally(() => {
      recur.loading = false;
      if (state.tab === "settings" && state.setView === "recur") render();
    });
}

function setRecur(r) {
  recur.data = r;
  if (!recur.dirty) recur.items = structuredClone(r.items);
  if (state.data) state.data.recurDue = r.due.length ? { count: r.due.length, names: r.due.slice(0, 3).map((x) => x.name) } : null;
  checkThisDevice();
}

// この端末で通知を受け取る設定になっているか（サーバーの一覧にこの端末の宛先があるか）
async function checkThisDevice() {
  try {
    const reg = "serviceWorker" in navigator ? await navigator.serviceWorker.getRegistration() : null;
    const sub = await reg?.pushManager?.getSubscription();
    const on = Boolean(sub && recur.data?.push.devices.some((x) => x.endpoint === sub.endpoint));
    if (on !== recur.thisDevice) {
      recur.thisDevice = on;
      if (state.tab === "settings" && state.setView === "recur") render();
    }
  } catch {
    recur.thisDevice = false;
  }
}

const b64uToBytes = (s) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4)), (c) => c.charCodeAt(0));
const isIos = () => /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
const isStandalone = () => matchMedia("(display-mode: standalone)").matches || navigator.standalone === true;
const deviceName = () => (isIos() ? (/iPad/.test(navigator.userAgent) ? "iPad" : "iPhone") : /Android/.test(navigator.userAgent) ? "Android" : /Mac/.test(navigator.userAgent) ? "Mac" : /Windows/.test(navigator.userAgent) ? "Windows" : "PC");

async function enablePush() {
  if (!("serviceWorker" in navigator) || !("PushManager" in window) || !("Notification" in window)) {
    recur.pushMsg = isIos() && !isStandalone() ? "iPhoneでは、Safariの共有ボタン →「ホーム画面に追加」で入れたアプリから開くと、通知をオンにできます。" : "このブラウザは通知に対応していません。";
    return render();
  }
  const perm = await Notification.requestPermission();
  if (perm !== "granted") {
    recur.pushMsg = isIos() ? "通知が許可されていません。iPhoneの「設定」→「通知」→「わが家の予算」で通知を許可してください。" : "通知が許可されていません。ブラウザのサイトの設定で通知を許可してください。";
    return render();
  }
  const reg = await navigator.serviceWorker.ready;
  const key = b64uToBytes(recur.data.push.publicKey);
  let sub = await reg.pushManager.getSubscription();
  // 前に別の鍵で登録した宛先は使えないので作り直す
  if (sub && sub.options?.applicationServerKey && new Uint8Array(sub.options.applicationServerKey).join() !== key.join()) {
    await sub.unsubscribe();
    sub = null;
  }
  sub ??= await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
  await api("/api/push", { method: "POST", body: { subscription: sub.toJSON(), device: deviceName() } });
  recur.pushMsg = "この端末に通知するようにしました。「テスト通知」で届くか確かめられます。";
  recur.thisDevice = null;
  loadRecur();
}

async function disablePush() {
  const reg = await navigator.serviceWorker.getRegistration();
  const sub = await reg?.pushManager.getSubscription();
  if (sub) {
    await api("/api/push", { method: "DELETE", body: { endpoint: sub.endpoint } });
    await sub.unsubscribe().catch(() => {});
  }
  recur.pushMsg = "この端末への通知をやめました。";
  recur.thisDevice = null;
  loadRecur();
}

function recurForm(d) {
  if (!recur.data) {
    loadRecur();
    return `<section class="card"><p class="empty">読み込み中…</p></section>`;
  }
  const { due, history, push, schedule } = recur.data;
  const items = recur.items;
  const label = (cid, sid) => {
    const c = ix.cat(cid);
    const sub = ix.subName(cid, sid);
    return `${c?.icon ?? "❓"} ${esc(c?.name ?? "削除された分類")}${sub && sub !== c?.name ? ` › ${esc(sub)}` : ""}`;
  };
  const payLabel = (p) => (p ? `${paymentOf(p)?.icon ?? ""} ${esc(paymentOf(p)?.name ?? "")}` : "");
  const dueRow = (x) => {
    const k = `${x.month}:${x.id}`;
    return `<div class="rc-row">
      <div class="cr-head"><span class="cr-date num">${mdDate(x.date)}</span><span class="cr-shop">${esc(x.name)}</span><span class="num cr-amt">${x.amount ? yen(x.amount) : "変動"}</span></div>
      <div class="muted rc-meta">${label(x.categoryId, x.subId)}　<span class="pay">${payLabel(x.payment)}</span>${x.cycle && x.cycle !== "monthly" ? `<span class="who-badge">${Number(x.month.slice(5))}月分</span>` : ""}${x.today ? `<span class="who-badge">今日</span>` : ""}</div>
      <div class="rc-act">
        <input inputmode="numeric" class="rc-amt" data-rcamt="${esc(k)}" placeholder="金額（円）" value="${esc(recur.amounts.get(k) ?? (x.amount ?? ""))}" aria-label="${esc(x.name)}の金額">
        <button class="primary small" data-rcpay="${esc(k)}:add" ${recur.busy ? "disabled" : ""}>登録</button>
        <button class="ghost small" data-rcpay="${esc(k)}:skip" ${recur.busy ? "disabled" : ""}>今月はなし</button>
      </div>
    </div>`;
  };
  const opt = (sel, cid, sid, text) => `<option value="${esc(cid + "/" + sid)}" ${sel === `${cid}/${sid}` ? "selected" : ""}>${esc(text)}</option>`;
  const catOptions = (sel) =>
    ix.cats
      .map((c) => [c, c.subs.filter((x) => !isAdvanceSub(c.id, x.id))])
      .filter(([, subs]) => subs.length)
      .map(([c, subs]) => `<optgroup label="${esc(c.icon + " " + c.name)}">${subs.map((x) => opt(sel, c.id, x.id, `${c.name} › ${x.name}${x.kind === "invest" ? "（投資）" : ""}`)).join("")}</optgroup>`)
      .join("");
  const itemRow = (x, i) => {
    const dkKey = `recur:${x.id ?? `new${i}`}`;
    return `<details class="sp-item rc-item ${x.active === false ? "off" : ""}" ${x.id && !x.open ? dk(dkKey) : `open data-dk="${esc(dkKey)}"`}>
      <summary><span class="nm">${esc(x.name || "（新しい支払い）")}</span><span class="num muted">${cycleLabel(x.cycle)}${dayLabel(x.day)}・${x.amount ? yen(x.amount) : "変動"}${x.active === false ? "・停止中" : ""}</span></summary>
      <div class="rc-fields">
        <label>名前<input data-rcf="${i}:name" value="${esc(x.name)}" maxlength="30" placeholder="Netflix・電気代など"></label>
        <label>支払う月<select data-rcf="${i}:cycle">${CYCLE_OPTIONS.map(([v, t]) => `<option value="${v}" ${(x.cycle ?? "monthly") === v ? "selected" : ""}>${t}</option>`).join("")}</select></label>
        <label>支払日<select data-rcf="${i}:day">${DAY_OPTIONS.map(([v, t]) => `<option value="${v}" ${Number(x.day) === v ? "selected" : ""}>${t}</option>`).join("")}</select></label>
        <label>土日・祝日・年末年始に当たったら<select data-rcf="${i}:shift">${SHIFT_OPTIONS.map(([v, t]) => `<option value="${v}" ${(x.shift ?? "none") === v ? "selected" : ""}>${t}</option>`).join("")}</select></label>
        <label>金額<input data-rcf="${i}:amount" inputmode="numeric" value="${x.amount ?? ""}" placeholder="空なら毎回入力（変動）"></label>
        <label>分類・費目<select data-rcf="${i}:cat">${catOptions(`${x.categoryId}/${x.subId}`)}</select></label>
        <label>支払方法<select data-rcf="${i}:payment">${PAYMENTS.map((p) => `<option value="${p.id}" ${x.payment === p.id ? "selected" : ""}>${p.icon} ${esc(p.label)}</option>`).join("")}</select></label>
        <label class="rc-check"><input type="checkbox" data-rcf="${i}:active" ${x.active === false ? "" : "checked"}> 支払日に知らせる</label>
        <button class="ghost danger small" data-rcdel="${i}">この支払いを消す</button>
      </div>
    </details>`;
  };
  const histRow = (h) => `<div class="cr-done"><span class="num">${h.date ? mdDate(h.date) : `${Number(h.month.slice(5))}月`}</span><span class="cr-shop">${esc(h.name)}</span><span class="num">${h.status === "added" ? yen(h.amount) : ""}</span><span class="muted">${h.status === "added" ? "登録しました" : "今月はなし"}</span><button class="ghost small" data-rcundo="${esc(h.month + ":" + h.itemId)}">取り消す</button></div>`;
  const pushNote = !schedule
    ? `<p class="note cr-need">毎朝の通知は、AWSの土台（kakeibo-bootstrap）を更新すると動きます。それまでは、アプリを開いたときにホームでお知らせします。</p>`
    : "";
  return `
    <section class="card">
      <h2>🔔 登録待ちの支払い</h2>
      ${
        due.length
          ? `<p class="muted note">支払日が来た支払いです。カードのサイトで明細を確かめてから「登録」を押すと、支払日の日付で支出に入ります。金額が違ったら直してから押してください。</p>${due.map(dueRow).join("")}`
          : `<p class="empty">登録待ちの支払いはありません。</p>`
      }
    </section>
    <section class="card">
      <h2>📲 支払日の通知</h2>
      <p class="muted note">支払日の朝9時に、この画面を開く通知が届きます（パパの端末だけ）。通知する端末: ${push.devices.length ? push.devices.map((x) => esc(x.device || "端末")).join("・") : "まだありません"}</p>
      ${pushNote}
      <div class="rc-push">
        ${recur.thisDevice ? `<button class="ghost" id="rc-push-off">この端末の通知をやめる</button><button class="ghost" id="rc-push-test">テスト通知</button>` : `<button class="primary" id="rc-push-on">この端末に通知する</button>`}
      </div>
      ${recur.pushMsg ? `<p class="note">${esc(recur.pushMsg)}</p>` : ""}
      ${isIos() && !isStandalone() ? `<p class="muted note">iPhoneは、ホーム画面に追加したアプリから開いたときだけ通知をオンにできます。</p>` : ""}
    </section>
    <section class="card">
      <h2>毎月の支払い（${items.length}件）</h2>
      <p class="muted note">カードの利用通知メールが来ないもの（Netflixなどの継続課金・水光熱費・通信費）を登録します。金額が毎月同じなら金額を、変わるなら空にしておくと、登録のときに入力します。水道・NHKのような2か月に1回の支払いは「支払う月」で奇数月か偶数月を選びます。</p>
      ${items.map(itemRow).join("") || `<p class="empty">まだありません。</p>`}
      <button class="ghost add" id="rc-add">＋ 支払いを足す</button>
      <button class="primary" id="rc-save" ${recur.dirty && !recur.busy ? "" : "disabled"}>${recur.dirty ? "保存する" : "保存済み"}</button>
    </section>
    ${history.length ? `<details class="card" ${dk("recur:hist")}><summary><h2 style="display:inline">最近登録した支払い（${history.length}件・取り消せます）</h2></summary>${history.map(histRow).join("")}</details>` : ""}`;
}

function bindRecur() {
  const redraw = () => {
    const y = scrollY;
    render();
    scrollTo(0, y);
  };
  const on = (sel, ev, fn) => app.querySelectorAll(sel).forEach((el) => el.addEventListener(ev, () => fn(el)));
  const markDirty = () => {
    recur.dirty = true;
    const b = $("#rc-save");
    if (b) (b.disabled = false), (b.textContent = "保存する");
  };
  on("[data-rcf]", "change", (el) => {
    const [i, f] = el.dataset.rcf.split(":");
    const x = recur.items[Number(i)];
    if (f === "name") x.name = el.value.trim();
    else if (f === "day") x.day = Number(el.value);
    else if (f === "cycle") x.cycle = el.value;
    else if (f === "shift") x.shift = el.value;
    else if (f === "amount") x.amount = numVal(el.value) || null;
    else if (f === "cat") [x.categoryId, x.subId] = el.value.split("/");
    else if (f === "payment") x.payment = el.value;
    else if (f === "active") x.active = el.checked;
    markDirty();
    if (f !== "name" && f !== "amount") redraw();
  });
  on("[data-rcf$=':name'], [data-rcf$=':amount']", "input", markDirty);
  on("[data-rcdel]", "click", (el) => {
    const x = recur.items[Number(el.dataset.rcdel)];
    if (x.id && !confirm(`「${x.name}」を消しますか？（登録済みの支出は残ります）`)) return;
    recur.items.splice(Number(el.dataset.rcdel), 1);
    recur.dirty = true;
    redraw();
  });
  $("#rc-add")?.addEventListener("click", () => {
    const [c, s] = ix.isSub("utility", "電気代") ? ["utility", "電気代"] : [ix.cats[0].id, ix.defaultSub(ix.cats[0].id)];
    recur.items.push({ id: null, name: "", day: 27, cycle: "monthly", shift: "after", amount: null, categoryId: c, subId: s, payment: "card", active: true, open: true });
    recur.dirty = true;
    redraw();
  });
  $("#rc-save")?.addEventListener("click", async () => {
    recur.busy = true;
    try {
      const r = await api("/api/recurring", { method: "PUT", body: { items: recur.items.map(({ open, ...x }) => x) } });
      recur.dirty = false;
      setRecur(r);
      toast("毎月の支払いを保存しました");
    } catch (e) {
      toast(e.message, true);
    } finally {
      recur.busy = false;
      redraw();
    }
  });
  on("[data-rcamt]", "input", (el) => recur.amounts.set(el.dataset.rcamt, el.value));
  on("[data-rcpay]", "click", async (el) => {
    const [month, itemId, action] = el.dataset.rcpay.split(":");
    const amount = numVal(recur.amounts.get(`${month}:${itemId}`) ?? $(`[data-rcamt="${month}:${itemId}"]`)?.value ?? "");
    if (action === "add" && !amount) return toast("金額を入れてください", true);
    if (recur.dirty) return toast("先に「毎月の支払い」を保存してください", true);
    recur.busy = true;
    try {
      const r = await api("/api/recurring/pay", { method: "POST", body: { itemId, month, action, amount } });
      recur.amounts.delete(`${month}:${itemId}`);
      setRecur(r);
      toast(action === "add" ? `${yen(amount)} を支出に登録しました` : "今月の分はなしにしました");
      if (action === "add") refresh();
    } catch (e) {
      toast(e.message, true);
    } finally {
      recur.busy = false;
      redraw();
    }
  });
  on("[data-rcundo]", "click", async (el) => {
    const [month, itemId] = el.dataset.rcundo.split(":");
    try {
      setRecur(await api("/api/recurring/pay", { method: "POST", body: { itemId, month, action: "undo" } }));
      toast("取り消しました（支出も消しました）");
      refresh();
    } catch (e) {
      toast(e.message, true);
    }
    redraw();
  });
  const guard = (fn) => async () => {
    try {
      await fn();
    } catch (e) {
      recur.pushMsg = e.message || "通知の設定に失敗しました";
      redraw();
    }
  };
  $("#rc-push-on")?.addEventListener("click", guard(enablePush));
  $("#rc-push-off")?.addEventListener("click", guard(disablePush));
  $("#rc-push-test")?.addEventListener("click", guard(async () => {
    await api("/api/push/test", { method: "POST" });
    recur.pushMsg = "テスト通知を送りました。数秒で届きます。";
    redraw();
  }));
}

function bindSettings() {
  app.querySelectorAll("[data-setview]").forEach((b) => b.addEventListener("click", () => openSettings(b.dataset.setview)));
  app.querySelectorAll("details[data-dk]").forEach((el) => el.addEventListener("toggle", () => (el.open ? openKeys.add(el.dataset.dk) : openKeys.delete(el.dataset.dk))));
  if (state.setView === "import") return bindImport();
  if (state.setView === "card") return bindCardReview();
  if (state.setView === "recur") return bindRecur();
  const D = state.draft?.data;
  if (!D) return;
  const on = (sel, ev, fn) => app.querySelectorAll(sel).forEach((el) => el.addEventListener(ev, () => fn(el)));
  const redraw = () => {
    const y = scrollY;
    render();
    scrollTo(0, y);
  };

  if (state.setView === "budget") {
    on("[data-b]", "input", (el) => {
      D.lines[Number(el.dataset.b)].budget = numVal(el.value);
      $("#total-daily").textContent = yen(budgetTotal({ categories: D.lines }));
    });
    on("[data-fx]", "input", (el) => {
      D.fixed[el.dataset.fx] = numVal(el.value);
      $("#total-fixed").textContent = yen(Object.values(D.fixed).reduce((a, v) => a + v, 0));
    });
    $("#save-budget")?.addEventListener("click", () => saveSetting("/api/budget", { month: state.month, categories: D.lines, fixed: D.fixed }, "予算を保存しました"));
  }

  if (state.setView === "fav") {
    on("[data-fav]", "change", (el) => (D[Number(el.dataset.fav)] = el.value));
    $("#save-fav")?.addEventListener("click", () => {
      if (new Set(D).size < D.length) return toast("同じ分類が2つあります。別の分類を選んでください", true);
      saveSetting("/api/favorites", { cats: D }, "よく使う分類を保存しました");
    });
  }

  if (state.setView === "special") {
    const total = (key) => (D.plan[key] ?? []).reduce((a, v) => a + v, 0);
    on("[data-sp]", "input", (el) => {
      const key = el.dataset.sp;
      (D.plan[key] ??= Array(12).fill(0))[Number(el.dataset.i)] = numVal(el.value);
      app.querySelector(`[data-sptotal="${CSS.escape(key)}"]`).textContent = yen(total(key));
      $("#sp-all").textContent = yen(Object.keys(D.plan).reduce((a, k) => a + total(k), 0));
    });
    on("[data-spnote]", "input", (el) => (D.notes[el.dataset.spnote] = el.value));
    $("#save-special")?.addEventListener("click", () => saveSetting("/api/special", { year: state.month.slice(0, 4), ...D }, "臨時費の予算を保存しました"));
  }

  if (state.setView === "income") {
    on("[data-inc]", "input", (el) => {
      const l = D[Number(el.dataset.inc)];
      const f = el.dataset.f;
      if (f === "name") l.name = el.value;
      else l[f][Number(el.dataset.i)] = f === "actual" && el.value.trim() === "" ? null : numVal(el.value);
      if (f === "plan") {
        app.querySelector(`[data-inctotal="${el.dataset.inc}"]`).textContent = yen(l.plan.reduce((a, v) => a + v, 0));
        $("#inc-plan").textContent = yen(D.reduce((a, x) => a + x.plan.reduce((b, v) => b + v, 0), 0));
      }
    });
    on("[data-delinc]", "click", (el) => {
      const l = D[Number(el.dataset.delinc)];
      if (!confirm(`収入「${l.name}」を消しますか？（保存するまで反映されません）`)) return;
      D.splice(Number(el.dataset.delinc), 1);
      redraw();
    });
    $("#add-income")?.addEventListener("click", () => {
      D.push({ name: "新しい収入", icon: "💰", plan: Array(12).fill(0), actual: Array(12).fill(null) });
      openKeys.add(`inc:${D.length - 1}`);
      redraw();
    });
    $("#save-income")?.addEventListener("click", () => saveSetting("/api/income", { year: state.month.slice(0, 4), lines: D }, "収入を保存しました"));
  }

  if (state.setView === "tree") {
    on("[data-tc]", "input", (el) => {
      const c = D[Number(el.dataset.tc)];
      const target = el.dataset.ts != null ? c.subs[Number(el.dataset.ts)] : c;
      target[el.dataset.f] = el.value;
    });
    on("select[data-tc]", "change", () => redraw()); // 区分の数のバッジを更新
    on("[data-delsub]", "click", (el) => {
      const [ci, si] = el.dataset.delsub.split("/").map(Number);
      const c = D[ci];
      if (c.subs.length <= 1) return toast("分類には費目を1つ以上残してください。分類ごと消すときは「この分類を削除」", true);
      if (!confirm(`費目「${c.subs[si].name}」を消しますか？（これまでの支出は残ります。保存するまで反映されません）`)) return;
      c.subs.splice(si, 1);
      redraw();
    });
    on("[data-addsub]", "click", (el) => {
      const c = D[Number(el.dataset.addsub)];
      c.subs.push({ name: `新しい費目${c.subs.length + 1}`, kind: "living" });
      redraw();
      const inputs = app.querySelectorAll(`[data-tc="${el.dataset.addsub}"][data-ts][data-f="name"]`);
      inputs[inputs.length - 1]?.select();
    });
    on("[data-delcat]", "click", (el) => {
      const c = D[Number(el.dataset.delcat)];
      if (!confirm(`分類「${c.name}」と、その中の費目を消しますか？（これまでの支出は残ります。保存するまで反映されません）`)) return;
      D.splice(Number(el.dataset.delcat), 1);
      redraw();
    });
    $("#add-cat")?.addEventListener("click", () => {
      D.push({ name: "新しい分類", icon: "📁", subs: [{ name: "新しい費目", kind: "living" }] });
      openKeys.add(`tc:new${D.length - 1}`);
      redraw();
    });
    $("#save-tree")?.addEventListener("click", () => saveSetting("/api/tree", { tree: { cats: D } }, "分類・費目を保存しました"));
  }
}

async function saveSetting(path, body, done) {
  const btn = app.querySelector(".primary");
  if (btn) btn.disabled = true;
  try {
    await api(path, { method: "PUT", body });
    state.draft = null;
    toast(done);
    await refresh();
  } catch (e) {
    toast(e.message, true);
    if (btn) btn.disabled = false;
  }
}

function shiftMonth(delta) {
  const [y, m] = state.month.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1 + delta, 1));
  state.month = dt.toISOString().slice(0, 7);
  refresh();
}

const TYPE_NAME = { expense: "支出", advance: "立替", income: "収入" };
const entriesOf = (type) => ({ expense: state.data.expenses, advance: state.data.advances ?? [], income: state.data.incomes ?? [] })[type] ?? [];

async function removeEntry(type, id, ask = true) {
  const e = entriesOf(type).find((x) => x.id === id);
  if (!e || (ask && !confirm(`${TYPE_NAME[type]} ${yen(e.amount)} の入力を消しますか？`))) return false;
  try {
    await api(`/api/expenses/${id}?m=${e.date.slice(0, 7)}&t=${type}`, { method: "DELETE" });
    await refresh();
    return true;
  } catch (err) {
    toast(err.message, true);
    return false;
  }
}

function openEdit(type, id) {
  const rec = entriesOf(type).find((x) => x.id === id);
  if (rec) openAdd(rec.categoryId, rec.subId, { type, rec });
}

// ---------------- 分類の明細（ホームの分類をタップ） ----------------
// その月の生活費の支出を 費目（小分類）ごと → 日付の新しい順 に並べる。行をタップすると直せる
function openHistory(cid) {
  const c = ix.cat(cid);
  if (!c) return;
  const line = summarize(state.data).living.find((l) => l.id === cid);
  const names = Object.fromEntries(state.data.members.map((m) => [m.id, m.name]));
  const list = state.data.expenses.filter((e) => e.categoryId === cid && ix.kindOf(e.categoryId, e.subId) === "living");
  const order = (c.subs ?? []).map((x) => x.id);
  const groups = {};
  for (const e of list) (groups[e.subId ?? ""] ??= []).push(e);
  const pos = (sid) => (order.indexOf(sid) < 0 ? 999 : order.indexOf(sid));
  const subs = Object.keys(groups).sort((a, b) => pos(a) - pos(b));
  const byDate = (a, b) => (a.date === b.date ? (a.createdAt < b.createdAt ? 1 : -1) : a.date < b.date ? 1 : -1);
  const sum = (arr) => arr.reduce((a, e) => a + e.amount, 0);
  const row = (e) => {
    const dt = new Date(`${e.date}T00:00:00+09:00`);
    const pay = paymentOf(e.payment);
    return `<div class="exp hist-row" data-hedit="${esc(e.id)}" role="button" tabindex="0" aria-label="直す">
      <span class="h-date num">${dt.getMonth() + 1}/${dt.getDate()}<small>${"日月火水木金土"[dt.getDay()]}</small></span>
      <div class="t"><div>${esc(e.memo) || `<span class="muted">メモなし</span>`}</div><div>${e.src === "card" ? "💳自動" : pay ? `${pay.icon}${esc(pay.name)}` : ""} ${esc(names[e.by] ?? "")}</div></div>
      <span class="amt num">${yen(e.amount)}</span>
    </div>`;
  };
  const bg = document.createElement("div");
  bg.className = "sheet-bg";
  bg.innerHTML = `
    <div class="sheet hist-sheet" role="dialog" aria-label="${esc(c.name)}の明細">
      <div class="sheet-head"><button class="ghost" data-close>閉じる</button><strong>${c.icon} ${esc(c.name)}</strong><span></span></div>
      ${line ? `<div class="sub num hist-sum"><span>使った <strong>${yen(line.spent)}</strong></span><span class="${line.level}">${line.rest < 0 ? `${yen(-line.rest)}超え` : `残り${yen(line.rest)}`}</span><span class="muted">予算 ${yen(line.budget)}</span></div>` : ""}
      <div class="hist-list">${subs.length
        ? subs
            .map((sid) => {
              const arr = groups[sid].sort(byDate);
              return `<div class="hist-sub"><span>${esc(ix.subName(cid, sid) || c.name)}</span><span class="num muted">${arr.length}件 ${yen(sum(arr))}</span></div>${arr.map(row).join("")}`;
            })
            .join("")
        : `<p class="empty">今月の${esc(c.name)}の支出はまだありません</p>`}</div>
      <button class="primary" id="hist-add">＋ ${esc(c.name)}の支出を入れる</button>
    </div>`;
  document.body.append(bg);
  const close = () => bg.remove();
  bg.addEventListener("click", (e) => e.target === bg && close());
  $("[data-close]", bg).addEventListener("click", close);
  $("#hist-add", bg).addEventListener("click", () => {
    close();
    openAdd(cid);
  });
  bg.querySelectorAll("[data-hedit]").forEach((el) => {
    const open = () => {
      close();
      openEdit("expense", el.dataset.hedit);
    };
    el.addEventListener("click", open);
    el.addEventListener("keydown", (ev) => (ev.key === "Enter" || ev.key === " ") && (ev.preventDefault(), open()));
  });
}

// ---------------- 入力シート ----------------
// よく使う分類（3つ）: 設定で選んだもの（人ごと）。未設定なら、この端末と今月の入力で多い分類
function favoriteCats() {
  const fav = (state.data.favorites ?? []).filter((id) => ix.activeCat(id));
  if (fav.length) {
    for (const c of ix.cats) if (fav.length < 3 && !fav.includes(c.id)) fav.push(c.id);
    return fav.slice(0, 3);
  }
  let counts = {};
  try { counts = JSON.parse(load("quickCounts") || "{}"); } catch { counts = {}; }
  const byCat = {};
  for (const [k, n] of Object.entries(counts)) byCat[k.split("/")[0]] = (byCat[k.split("/")[0]] ?? 0) + n;
  for (const e of state.data.expenses) byCat[e.categoryId] = (byCat[e.categoryId] ?? 0) + 0.5;
  ["food", "daily", "clothes"].forEach((id, i) => (byCat[id] = (byCat[id] ?? 0) + (3 - i) / 100));
  const top = Object.entries(byCat).filter(([id]) => ix.activeCat(id)).sort((a, b) => b[1] - a[1]).slice(0, 3).map(([id]) => id);
  for (const c of ix.cats) if (top.length < 3 && !top.includes(c.id)) top.push(c.id);
  return top;
}
// よく使う費目（ワンタップで選べるボタン）。この端末で記録した回数＋今月の夫婦の入力で多い順に7つ、並びは設定の順で固定
const QUICK_DEFAULTS = ["food/食料品", "food/外食", "food/その他食費", "daily/日用品", "daily/子育て用品", "transport/電車", "clothes/衣服", "medical/医療費"];
function quickPicks(extra) {
  let counts = {};
  try { counts = JSON.parse(load("quickCounts") || "{}"); } catch { counts = {}; }
  for (const e of state.data.expenses) if (e.subId) counts[`${e.categoryId}/${e.subId}`] = (counts[`${e.categoryId}/${e.subId}`] ?? 0) + 0.5;
  QUICK_DEFAULTS.forEach((k, i) => (counts[k] = (counts[k] ?? 0) + (QUICK_DEFAULTS.length - i) / 100)); // 同じ回数なら初期の順
  const order = ix.cats.flatMap((c) => c.subs.map((x) => `${c.id}/${x.id}`));
  const live = new Set(order);
  const top = Object.entries(counts).filter(([k]) => live.has(k)).sort((a, b) => b[1] - a[1]).slice(0, 7).map(([k]) => k);
  if (extra && live.has(extra) && !top.includes(extra)) top[top.length < 7 ? top.length : 6] = extra; // 選んだ費目は必ず見えるように
  return top.sort((a, b) => order.indexOf(a) - order.indexOf(b));
}
function countQuick(key) {
  let counts = {};
  try { counts = JSON.parse(load("quickCounts") || "{}"); } catch { counts = {}; }
  counts[key] = (counts[key] ?? 0) + 1;
  save("quickCounts", JSON.stringify(counts));
}

// edit = { type, rec } なら、履歴の1件を直す（同じ画面に今の内容を入れて開く）
// edit = { fromReceipt } なら、保存済みのレシート（まだ支出に記録していないもの）から入れる
function openAdd(categoryId, subId, edit) {
  const fromReceipt = edit?.fromReceipt ?? null;
  if (fromReceipt) edit = null;
  const s = summarize(state.data);
  const admin = Boolean(state.data.me.admin);
  const rec = edit?.rec ?? null;
  // 種類: 支出（いつもはこれ）・立替（収入にも支出にも入らない）・収入（パパだけ）
  let mode = edit?.type ?? "expense";
  let dir = rec?.dir === "back" ? "back" : "out";
  const incomeLines = state.data.incomeLines ?? [];
  let lineId = rec?.lineId ?? (incomeLines.some((l) => l.id === load("lastLine")) ? load("lastLine") : incomeLines[0]?.id ?? null);
  // 分類は設定の一覧（今ある分類すべて）。生活費の予算の行があれば残りを出す
  const cats = ix.cats.map((c) => ({ ...c, line: s.living.find((l) => l.id === c.id) ?? null }));
  // 費目（中項目）: 分類ごとに前回選んだもの → 分類のいつもの費目
  const subFor = (cat) => {
    const last = load(`lastSub:${cat}`);
    return ix.isSub(cat, last) ? last : ix.defaultSub(cat);
  };
  // 最初に選ばれている費目: ホームでタップした分類 → 前回の費目 → よく使う費目の先頭
  let selected = categoryId ?? load("lastCat");
  if (!ix.activeCat(selected)) selected = null;
  let selectedSub = selected ? (ix.isSub(selected, subId) ? subId : subFor(selected)) : null;
  if (!selected && !rec) {
    const [c, x] = (quickPicks()[0] ?? "").split("/");
    if (ix.isSub(c, x)) [selected, selectedSub] = [c, x];
  }
  // 支払方法: 前回と同じ（初めてはカード）。ふだんは1つのボタンにたたんでおく
  let payment = rec ? (isPayment(rec.payment) ? rec.payment : null) : isPayment(load("lastPay")) ? load("lastPay") : "card";
  const thisMonth = todayJst().slice(0, 7) === state.month;
  const defaultDate = rec?.date ?? (thisMonth ? todayJst() : `${state.month}-01`);
  const sign = rec && rec.amount < 0 ? -1 : 1; // 返金（マイナスの支出）を直すときは符号を残す
  let digits = rec ? String(Math.abs(rec.amount)) : "";
  let userPicked = Boolean(categoryId) || Boolean(rec); // 費目を自分で選んだら、自動判定で上書きしない
  let ocrShop = "";
  let receiptId = rec?.receiptId ?? null; // 読み込んだレシート（保存した写真）の id。記録するとつながる

  // iPhoneのキーボードで画面が隠れないよう、金額は画面内のテンキーで入れる
  // 文字は大きく、操作は「金額 → 費目（よく使うものはワンタップ）→ 記録する」の3回
  const bg = document.createElement("div");
  bg.className = "sheet-bg";
  bg.innerHTML = `
    <div class="sheet add-sheet" role="dialog" aria-label="${rec ? "入力を直す" : "支出を入れる"}">
      <div class="sheet-head">
        <button class="ghost" data-close>閉じる</button>
        <strong id="sheet-title"></strong>
        ${rec ? `<button class="ghost danger" id="del-entry">🗑 消す</button>` : `<label class="ghost receipt-mini" title="レシートで入力">📷 レシート<input type="file" accept="image/*" id="receipt" hidden></label>`}
      </div>
      ${rec && receiptId && state.data.receipts ? `<button type="button" class="show-receipt" id="show-receipt">🧾 この支出のレシートを見る</button>` : ""}
      <div class="mode-seg" role="radiogroup" aria-label="種類">${[["expense", "支出"], ["advance", "🔁 立替"], ...(admin ? [["income", "💰 収入"]] : [])]
        .map(([id, label]) => `<button type="button" data-mode="${id}" aria-pressed="${id === mode}">${label}</button>`)
        .join("")}</div>
      <div class="dir-row" id="dir-row" role="radiogroup" aria-label="立替" hidden>
        <button type="button" data-dir="out" aria-pressed="${dir === "out"}">立て替えた</button>
        <button type="button" data-dir="back" aria-pressed="${dir === "back"}">返ってきた</button>
      </div>
      <div class="ocr-status" id="ocr-status" aria-live="polite" hidden></div>
      <div class="amount-box">
        <div class="amount num" id="amount" aria-live="polite">¥0</div>
        <div class="after num" id="after"></div>
      </div>
      <div class="q-title" id="q-title">何に使いましたか？</div>
      <div class="quick-grid" id="quick" aria-label="費目"></div>
      <div class="subs-acc" id="subs"></div>
      <div class="opt-row">
        <button type="button" class="opt" id="opt-pay" aria-expanded="false"></button>
        <label class="opt opt-date"><span id="date-label"></span><input type="date" id="date" value="${defaultDate}" aria-label="日付"></label>
        <button type="button" class="opt" id="opt-memo" aria-expanded="false"></button>
      </div>
      <div class="pay-row" id="pay-row" role="radiogroup" aria-label="支払方法" hidden>${PAYMENTS.map((p) => `<button type="button" data-pay="${p.id}" aria-pressed="${p.id === payment}" title="${esc(p.label)}">${p.icon}<br>${esc(p.name)}</button>`).join("")}</div>
      <div class="memo-row" id="memo-row" hidden>
        <input type="text" id="memo" placeholder="メモ・お店（なくてもOK）" maxlength="100" enterkeyhint="done" value="${esc(rec?.memo ?? "")}">
        <button type="button" class="memo-clear" id="memo-clear" aria-label="メモを消す" hidden>✕</button>
      </div>
      <div class="keypad">${["1", "2", "3", "4", "5", "6", "7", "8", "9", "00", "0", "⌫"]
        .map((k) => `<button type="button" data-key="${k}" ${k === "⌫" ? 'aria-label="1文字消す"' : ""}>${k}</button>`)
        .join("")}</div>
      <button class="primary save-big" id="save" disabled>記録する</button>
      ${rec?.src === "card" ? `<p class="muted" style="font-size:12px;margin:0;text-align:center">カード・ETCの明細から自動で記録した支出です</p>` : ""}
      ${rec?.src === "mf" ? `<p class="muted" style="font-size:12px;margin:0;text-align:center">マネーフォワードから取り込んだ明細です（日付は同じ月の中でだけ変えられます）</p>` : ""}
    </div>`;
  document.body.append(bg);
  const saveBtn = $("#save", bg);
  const close = () => bg.remove();
  const update = () => {
    const n = Number(digits || 0);
    $("#amount", bg).textContent = yen(n * sign);
    const ready = mode === "income" ? Boolean(lineId) : Boolean(selected);
    saveBtn.disabled = !n || !ready;
    const verb = rec ? "に直す" : mode === "expense" ? "を記録する" : `を${TYPE_NAME[mode]}で記録する`;
    saveBtn.textContent = !n ? "金額を入れてください" : !ready ? (mode === "income" ? "収入の種類を選んでください" : "何に使ったか選んでください") : `${yen(n * sign)} ${verb}`;
    const el = $("#after", bg);
    const fmt = (v) => (v < 0 ? `${yen(-v)}超え` : `残り${yen(v)}`);
    if (mode !== "expense") {
      el.textContent = mode === "income" ? "収入として記録します（ママには見えません）" : "立替は収入にも支出にも入りません（予算は減りません）";
      el.className = "after num";
      return;
    }
    const kind = selected ? ix.kindOf(selected, selectedSub) : null;
    // 生活費は分類の残り、固定費はこの月の予算の残り、臨時費はこの月の予定の残り、投資は残りを出さない
    let c = kind === "living" ? cats.find((x) => x.id === selected)?.line : kind === "special" || kind === "fixed" ? subLine(kind) : null;
    // 直すときは、今の入力の分を残りに戻して計算する
    if (c && rec && edit.type === "expense" && (kind === "living" ? rec.categoryId === selected && ix.kindOf(rec.categoryId, rec.subId) === "living" : rec.categoryId === selected && rec.subId === selectedSub)) c = { ...c, rest: c.rest + rec.amount };
    if (!c) {
      el.textContent = kind === "invest" ? "投資として記録します（生活費には入りません）" : "";
      el.className = "after num";
      return;
    }
    const after = c.rest - n * sign;
    el.textContent = `${kind === "special" || kind === "fixed" ? `${kindName(kind)} ` : ""}${c.name}: ${fmt(c.rest)}${n ? ` → ${fmt(after)}` : ""}`;
    el.className = `after num ${after < 0 ? "over" : after < c.budget * 0.2 ? "warn" : ""}`;
  };
  bg.addEventListener("click", (e) => e.target === bg && close());
  $("[data-close]", bg).addEventListener("click", close);
  bg.querySelectorAll("[data-key]").forEach((b) =>
    b.addEventListener("click", () => {
      const k = b.dataset.key;
      digits = k === "⌫" ? digits.slice(0, -1) : (digits + k).replace(/^0+/, "").slice(0, 8);
      update();
    })
  );
  // 固定費・臨時費の費目: この月の予算（予定）と使った額（無ければ0として残りを出す）
  const subLine = (kind) => {
    const x = s[kind].find((v) => v.cid === selected && v.sid === selectedSub);
    const plan = x?.plan ?? 0;
    return { name: ix.subName(selected, selectedSub), budget: plan, rest: plan - (x?.spent ?? 0) };
  };

  // よく使う分類（3つ・設定で選ぶ）＋「他の費目」を1行に。分類を押すとその費目（小分類）がアコーディオンで開き、もう一度押すと閉じる
  const OTHER = "__other";
  let openCat = null; // 開いている分類（OTHER なら「他の費目」の一覧）
  const subBtns = (c) => `<div class="pick-subs">${c.subs
    .map((x) => `<button type="button" data-ps="${esc(c.id)}/${esc(x.id)}" aria-pressed="${c.id === selected && x.id === selectedSub}">${esc(x.name)}${x.kind !== "living" ? `<span class="kind-badge ${x.kind}">${kindName(x.kind)}</span>` : ""}</button>`)
    .join("")}</div>`;
  const renderQuick = () => {
    if (mode === "income") {
      $("#subs", bg).innerHTML = "";
      $("#quick", bg).innerHTML = incomeLines
        .map((l) => `<button type="button" data-line="${esc(l.id)}" aria-pressed="${l.id === lineId}"><span class="q-ic">${l.icon || "💰"}</span><span class="q-name">${esc(l.name)}</span></button>`)
        .join("");
      $("#quick", bg).querySelectorAll("[data-line]").forEach((b) =>
        b.addEventListener("click", () => {
          lineId = b.dataset.line;
          renderQuick();
          update();
        })
      );
      return;
    }
    const favs = favoriteCats();
    const other = selected && !favs.includes(selected) ? ix.cat(selected) : null;
    $("#quick", bg).innerHTML =
      favs
        .map((cid) => {
          const c = ix.cat(cid);
          return `<button type="button" data-fc="${esc(cid)}" aria-pressed="${cid === selected}" aria-expanded="${openCat === cid}">
            <span class="q-ic">${c.icon}</span><span class="q-name">${esc(c.name)}</span>${cid === selected && selectedSub && selectedSub !== c.name ? `<span class="q-sub">${esc(ix.subName(cid, selectedSub))}</span>` : ""}</button>`;
        })
        .join("") +
      `<button type="button" class="q-more" data-fc="${OTHER}" aria-pressed="${Boolean(other)}" aria-expanded="${openCat === OTHER}">${other
        ? `<span class="q-ic">${other.icon}</span><span class="q-name">${esc(other.name)}</span><span class="q-sub">${esc(ix.subName(other.id, selectedSub))}</span>`
        : `<span class="q-ic">🔍</span><span class="q-name">他の費目</span>`}</button>`;
    // アコーディオン: よく使う分類なら費目を、「他の費目」なら残りの分類を（分類を押すと費目が開く）
    const acc = $("#subs", bg);
    if (openCat === OTHER) {
      acc.innerHTML = ix.cats
        .filter((c) => !favs.includes(c.id))
        .map((c) => `<details ${c.id === selected ? "open" : ""}><summary><span class="q-ic">${c.icon}</span>${esc(c.name)}${c.id === selected ? `<span class="q-sub">${esc(ix.subName(c.id, selectedSub))}</span>` : ""}</summary>${subBtns(c)}</details>`)
        .join("");
      // 1つ開いたら他は閉じる（長くならないように）
      acc.querySelectorAll("details").forEach((d) => d.addEventListener("toggle", () => d.open && acc.querySelectorAll("details").forEach((o) => o !== d && (o.open = false))));
    } else if (openCat && ix.activeCat(openCat)) acc.innerHTML = subBtns(ix.activeCat(openCat));
    else acc.innerHTML = "";
    acc.hidden = !acc.innerHTML;
    $("#quick", bg).querySelectorAll("[data-fc]").forEach((b) =>
      b.addEventListener("click", () => {
        const cid = b.dataset.fc;
        if (openCat === cid) openCat = null; // 開いていたら閉じる
        else {
          openCat = cid;
          if (cid !== OTHER && cid !== selected) {
            userPicked = true;
            return pick(cid); // 分類を押しただけでも、その分類のいつもの費目で記録できる
          }
        }
        renderQuick();
      })
    );
    acc.querySelectorAll("[data-ps]").forEach((b) =>
      b.addEventListener("click", () => {
        userPicked = true;
        const [cid, sid] = b.dataset.ps.split("/");
        pick(cid, sid);
        if (ocrShop || $("#memo", bg).value) status("費目を直しました。次からこのお店はこの費目で入ります");
      })
    );
  };
  const pick = (id, sub) => {
    selected = id;
    selectedSub = ix.isSub(id, sub) ? sub : subFor(id);
    // 「立替払い」を選んだら立替に切り替える（支出には入れない）
    if (mode === "expense" && isAdvanceSub(selected, selectedSub)) return setMode("advance");
    renderQuick();
    update();
  };

  // 支払方法・日付・メモは、ふだんは小さなボタン1列にたたむ（押すと開く）
  const toggle = (btnId, rowId, force) => {
    const row = $(rowId, bg);
    row.hidden = force === undefined ? !row.hidden : !force;
    $(btnId, bg).setAttribute("aria-expanded", String(!row.hidden));
  };
  const syncOpts = () => {
    const p = paymentOf(payment);
    $("#opt-pay", bg).innerHTML = p ? `${p.icon} ${esc(p.name)} <small>▾</small>` : `💳 支払方法 <small>▾</small>`;
    const d = $("#date", bg).value;
    const dt = new Date(`${d}T00:00:00+09:00`);
    const dayLabel = d === todayJst() ? "今日" : d ? `${dt.getMonth() + 1}/${dt.getDate()}` : "日付";
    $("#date-label", bg).innerHTML = `📅 ${dayLabel} <small>▾</small>`;
    $("#opt-memo", bg).innerHTML = $("#memo", bg).value ? "✏️ メモあり" : "✏️ メモ";
  };
  $("#opt-pay", bg).addEventListener("click", () => toggle("#opt-pay", "#pay-row"));
  // 日付: ボタンそのものが日付の入力欄（押すとすぐカレンダー）。パソコンでは showPicker で開く
  $("#date", bg).addEventListener("click", (e) => {
    if (!matchMedia("(pointer: fine)").matches) return; // スマホは押せばそのまま開く
    try {
      e.target.showPicker();
    } catch {}
  });
  $("#opt-memo", bg).addEventListener("click", () => {
    toggle("#opt-memo", "#memo-row");
    if (!$("#memo-row", bg).hidden) $("#memo", bg).focus();
  });
  $("#date", bg).addEventListener("change", syncOpts);
  $("#memo", bg).addEventListener("input", syncOpts);
  const pickPay = (id) => {
    payment = id;
    bg.querySelectorAll("[data-pay]").forEach((x) => x.setAttribute("aria-pressed", String(x.dataset.pay === id)));
    syncOpts();
  };
  bg.querySelectorAll("[data-pay]").forEach((b) =>
    b.addEventListener("click", () => {
      pickPay(b.dataset.pay);
      toggle("#opt-pay", "#pay-row", false); // 選んだらすぐ閉じる
    })
  );
  const status = (msg, bad = false) => {
    const el = $("#ocr-status", bg);
    el.hidden = !msg;
    el.textContent = msg ?? "";
    el.classList.toggle("over", bad);
  };
  const catName = (id) => ix.cat(id)?.name ?? "";
  const subName = () => ix.subName(selected, selectedSub);
  const label = () => (selectedSub && subName() !== catName(selected) ? `${catName(selected)} › ${subName()}` : catName(selected));
  // 分類・費目の決め方: 夫婦が直して覚えた店 → AIの判断 → よくある店の一覧
  const autoPick = (receipt) => {
    const g = guessCategory(receipt, state.data.rules, cats.map((c) => c.id));
    if (g?.reason === "learned") {
      pick(g.categoryId, g.subId);
      return `前回にならって「${label()}」にしました`;
    }
    if (receipt.categoryId && ix.activeCat(receipt.categoryId)) {
      pick(receipt.categoryId, receipt.subId);
      return `AIが「${label()}」と判断しました`;
    }
    if (!g) return "";
    pick(g.categoryId, g.subId);
    return `「${label()}」と判断しました`;
  };

  // メモの ✕ ボタン（文字があるときだけ表示）
  const syncClear = () => ($("#memo-clear", bg).hidden = !$("#memo", bg).value);
  $("#memo", bg).addEventListener("input", syncClear);
  $("#memo-clear", bg).addEventListener("click", () => {
    $("#memo", bg).value = "";
    ocrShop = "";
    syncClear();
    syncOpts();
    $("#memo", bg).focus();
  });

  // メモ（店名）を入れたら、覚えている費目に自動で切り替える
  $("#memo", bg).addEventListener("change", (e) => {
    if (userPicked || ocrShop) return;
    const msg = autoPick({ shop: e.target.value, text: "" });
    if (msg) status(msg);
  });

  // 読み取った内容（またはレシート検索から開いたレシートの内容）を入力欄に入れる
  const applyRead = (r) => {
    const filled = [];
    if (r.total) {
      digits = String(r.total);
      filled.push("金額");
    }
    if (r.date) {
      $("#date", bg).value = r.date;
      filled.push("日付");
      syncOpts();
    }
    if (isPayment(r.payment)) {
      pickPay(r.payment);
      filled.push("支払方法");
    }
    // 店名はAIで読めたときだけメモに入れる（iPhone内の読み取りの店名は崩れやすいので入れない）
    if (r.shop && r.via === "ai") {
      $("#memo", bg).value = r.shop;
      syncClear();
      syncOpts();
      ocrShop = r.shop;
    }
    userPicked = false;
    const how = autoPick(r);
    update();
    status(
      (r.note ? `${r.note}。` : "") +
      (filled.length || how
        ? `${filled.length ? `${r.via === "ai" ? "AIで" : ""}${filled.join("・")}を読み取りました。` : "金額が読めませんでした。テンキーで入れてください。"}${how ? `${how}。` : "費目を選んでください。"}違っていたら直してから「記録」を押してください`
        : "うまく読めませんでした。明るい所でレシート全体を撮り直すか、手で入れてください") +
        (receiptId && !r.fromSaved ? "（レシートの写真も保存しました。履歴の「レシートを探す」から見られます）" : ""),
      !r.total || (Boolean(r.note) && !r.fromSaved)
    );
  };

  // レシートの写真 → 金額・日付・店名・費目を自動入力
  $("#receipt", bg)?.addEventListener("change", async (e) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    const btn = $(".receipt-mini", bg);
    btn.classList.add("busy");
    try {
      const { readReceipt } = await import("/receipt.js");
      const r = await readReceipt(file, (label, p) => status(`${label}… ${Math.round(p * 100)}%`), (path, body) => api(path, { method: "POST", body }));
      receiptId = r.receiptId ?? null;
      applyRead(r);
    } catch (err) {
      status(err.message || "読み取りに失敗しました", true);
    } finally {
      btn.classList.remove("busy");
    }
  });
  saveBtn.addEventListener("click", async () => {
    saveBtn.disabled = true;
    const body =
      mode === "income"
        ? { type: "income", amount: Number(digits), lineId, memo: $("#memo", bg).value, date: $("#date", bg).value }
        : { type: mode, amount: Number(digits) * (mode === "expense" ? sign : 1), categoryId: selected, subId: selectedSub, payment, memo: $("#memo", bg).value, date: $("#date", bg).value, shop: ocrShop, ...(mode === "advance" ? { dir } : {}), ...(!rec && receiptId ? { receiptId } : {}) };
    try {
      const r = rec
        ? await api(`/api/expenses/${rec.id}?m=${rec.date.slice(0, 7)}&t=${edit.type}`, { method: "PUT", body })
        : await api("/api/expenses", { method: "POST", body });
      if (mode === "income") save("lastLine", lineId);
      else if (!rec) {
        save("lastCat", selected);
        if (selectedSub) save(`lastSub:${selected}`, selectedSub);
        save("lastPay", payment);
        if (selectedSub) countQuick(`${selected}/${selectedSub}`);
      }
      close();
      state.month = r.month;
      if (body.receiptId) state.rr = null; // レシート検索の「まだ記録していません」を消す
      await refresh();
      if (body.receiptId && state.tab === "list" && state.listView === "receipts") searchReceipts();
      if (rec) return toast(`直しました${r.month !== rec.date.slice(0, 7) ? `（${Number(r.month.slice(5))}月に移しました）` : ""}`);
      if (mode === "income") return toast("収入を記録しました");
      if (mode === "advance") return toast(dir === "back" ? "立替が戻ったと記録しました（収入には入りません）" : "立替として記録しました（支出には入りません）");
      const kind = ix.kindOf(selected, selectedSub);
      const after = summarize(state.data);
      if (kind === "invest") toast("投資として記録しました");
      else if (kind === "special" || kind === "fixed") {
        const x = after[kind].find((v) => v.cid === selected && v.sid === selectedSub);
        const rest = (x?.plan ?? 0) - (x?.spent ?? 0);
        const [kn, pl] = kind === "fixed" ? ["固定費", "予算"] : ["臨時費", "予定"];
        toast(rest < 0 ? `${kn}として記録しました。${subName()}は今月の${pl}を${yen(-rest)}超えています` : `${kn}として記録しました。${subName()} 今月の${pl}の残り${yen(rest)}`, rest < 0 && x?.plan > 0);
      } else {
        const c = after.cats.find((x) => x.id === selected);
        if (c) toast(c.rest < 0 ? `⚠️ ${c.name}が予算を${yen(-c.rest)}超えました` : `記録しました。${c.name} 残り${yen(c.rest)}`, c.rest < 0);
      }
    } catch (e) {
      toast(e.message, true);
      saveBtn.disabled = false;
    }
  });
  $("#show-receipt", bg)?.addEventListener("click", () => openReceipt(receiptId, { fromEntry: true }));
  $("#del-entry", bg)?.addEventListener("click", async () => {
    if (!confirm(`${TYPE_NAME[edit.type]} ${yen(rec.amount)} の入力を消しますか？`)) return;
    if (await removeEntry(edit.type, rec.id, false)) {
      close();
      toast("消しました");
    }
  });

  // 種類（支出・立替・収入）を切り替える。ふだんは支出のままなので、ママの入力の手順は変わらない
  const setMode = (m) => {
    mode = m;
    bg.querySelectorAll("[data-mode]").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.mode === m)));
    $("#sheet-title", bg).textContent = rec ? `${TYPE_NAME[m]}を直す` : `${TYPE_NAME[m]}を入れる`;
    $("#dir-row", bg).hidden = m !== "advance";
    $("#q-title", bg).textContent = m === "income" ? "何の収入ですか？" : m === "advance" ? "何を立て替えましたか？" : "何に使いましたか？";
    $("#opt-pay", bg).hidden = m === "income";
    if (m === "income") toggle("#opt-pay", "#pay-row", false);
    const receipt = $(".receipt-mini", bg);
    if (receipt) receipt.hidden = m === "income";
    bg.querySelector(".add-sheet").classList.toggle("is-income", m === "income");
    bg.querySelector(".add-sheet").classList.toggle("is-advance", m === "advance");
    renderQuick();
    update();
  };
  bg.querySelectorAll("[data-mode]").forEach((b) => b.addEventListener("click", () => setMode(b.dataset.mode)));
  bg.querySelectorAll("[data-dir]").forEach((b) =>
    b.addEventListener("click", () => {
      dir = b.dataset.dir;
      bg.querySelectorAll("[data-dir]").forEach((x) => x.setAttribute("aria-pressed", String(x.dataset.dir === dir)));
      update();
    })
  );
  $("#memo-clear", bg).hidden = !$("#memo", bg).value;
  syncOpts();
  setMode(mode);
  if (fromReceipt) {
    receiptId = fromReceipt.id;
    applyRead({ total: fromReceipt.total, date: fromReceipt.date, shop: fromReceipt.store, categoryId: fromReceipt.categoryId, subId: fromReceipt.subId, payment: fromReceipt.payment, via: "ai", fromSaved: true, note: "保存したレシートから入れました" });
  }
}

let toastTimer;
function toast(msg, bad = false) {
  document.querySelector(".toast")?.remove();
  const t = document.createElement("div");
  t.className = `toast${bad ? " over" : ""}`;
  t.textContent = msg;
  document.body.append(t);
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.remove(), 3000);
}

// アプリに戻ってきたとき・1分ごとに最新化（夫婦の入力をすぐ反映）
const canAutoRefresh = () => document.visibilityState === "visible" && state.token && state.tab !== "settings" && !(state.tab === "list" && state.listView === "receipts") && !document.querySelector(".sheet-bg");
document.addEventListener("visibilitychange", () => canAutoRefresh() && refresh());
setInterval(() => canAutoRefresh() && refresh(), 60_000);

const OPEN_VIEWS = ["recur", "card"]; // 通知から開ける設定の画面（毎月の支払い・カード明細）
function openFromPush(view) {
  state.tab = "settings";
  state.draft = null;
  scrollTo(0, 0);
  openSettings(view);
}

// 通知から開いたとき（/?open=recur・/?open=card）は、その画面にする
const openView = new URLSearchParams(location.search).get("open");
if (OPEN_VIEWS.includes(openView)) {
  state.tab = "settings";
  state.setView = openView;
  history.replaceState(null, "", "/");
}
if ("serviceWorker" in navigator) {
  navigator.serviceWorker.register("/sw.js").catch(() => {});
  // アプリを開いたまま通知をタップしたとき
  navigator.serviceWorker.addEventListener("message", (e) => {
    if (OPEN_VIEWS.includes(e.data?.open) && state.token && state.data) openFromPush(e.data.open);
  });
}
refresh();
