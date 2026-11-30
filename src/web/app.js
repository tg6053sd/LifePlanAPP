// わが家の予算: 画面の処理（ビルド不要の素のJavaScript）
import { guessCategory } from "/receipt-parse.mjs";
import { PAYMENTS, categoryOf, defaultSub, isSub, isPayment, paymentOf } from "/categories.mjs";
const $ = (sel, el = document) => el.querySelector(sel);
const app = $("#app");
const yen = (n) => `¥${Math.round(n).toLocaleString("ja-JP")}`;
const man = (n) => `${(n / 10000).toLocaleString("ja-JP", { maximumFractionDigits: 1 })}万円`;
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const todayJst = () => new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10);

const state = {
  token: load("token"),
  month: todayJst().slice(0, 7),
  tab: "home",
  data: null,
  report: null, // 月次レポート（レポートのタブを開いたときだけ読む）
};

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
  if (!res.ok) throw new Error(data.error ?? "通信に失敗しました");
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
    const [data, report] = await Promise.all([
      api(`/api/month?m=${state.month}`),
      state.tab === "report" ? api(`/api/report?m=${state.month}${thisMonth ? `&d=${Number(todayJst().slice(8, 10))}` : ""}`) : null,
    ]);
    state.data = data;
    state.report = report;
    render();
  } catch (e) {
    if (state.token) toast(e.message, true);
  }
}

function summarize(d) {
  const spent = {};
  for (const e of d.expenses) spent[e.categoryId] = (spent[e.categoryId] ?? 0) + e.amount;
  const cats = d.budget.categories.map((c) => {
    const s = spent[c.id] ?? 0;
    const ratio = c.budget > 0 ? s / c.budget : s > 0 ? 2 : 0;
    return { ...c, spent: s, rest: c.budget - s, ratio, level: ratio > 1 ? "over" : ratio >= 0.8 ? "warn" : "" };
  });
  const living = cats.filter((c) => c.group !== "fixed");
  const fixed = cats.filter((c) => c.group === "fixed");
  const sum = (arr, k) => arr.reduce((a, c) => a + c[k], 0);
  return { cats, living, fixed, livingBudget: sum(living, "budget"), livingSpent: sum(living, "spent"), fixedBudget: sum(fixed, "budget"), fixedSpent: sum(fixed, "spent") };
}

function daysLeft(month) {
  const today = todayJst();
  const [y, m] = month.split("-").map(Number);
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  if (today.slice(0, 7) !== month) return today < month ? last : 0;
  return last - Number(today.slice(8, 10)) + 1;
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
    <main class="page">${{ home: homeHtml, list: listHtml, report: reportHtml, budget: budgetHtml }[state.tab](d)}</main>
    ${state.tab === "home" || state.tab === "list" ? `<button class="fab" data-act="add">＋ 支出を入れる</button>` : ""}
    <nav class="tabs">
      ${[["home", "🏠", "ホーム"], ["list", "🧾", "履歴"], ["report", "📊", "レポート"], ["budget", "⚙️", "予算"]]
        .map(([id, ic, label]) => `<button data-tab="${id}" ${state.tab === id ? 'aria-current="page"' : ""}><span>${ic}</span>${label}</button>`)
        .join("")}
    </nav>`;
  app.querySelectorAll("[data-tab]").forEach((b) =>
    b.addEventListener("click", () => {
      state.tab = b.dataset.tab;
      scrollTo(0, 0);
      // レポートは開いたときに読み込む（それまでは「読み込み中」を表示）
      if (state.tab === "report" && state.report?.month !== state.month) {
        state.report = null;
        render();
        refresh();
      } else render();
    })
  );
  app.querySelectorAll("[data-goto]").forEach((b) => b.addEventListener("click", () => { state.month = b.dataset.goto; refresh(); }));
  $('[data-act="prev"]').addEventListener("click", () => shiftMonth(-1));
  $('[data-act="next"]').addEventListener("click", () => shiftMonth(1));
  $('[data-act="add"]')?.addEventListener("click", () => openAdd());
  app.querySelectorAll("[data-cat]").forEach((b) => b.addEventListener("click", () => openAdd(b.dataset.cat)));
  app.querySelectorAll("[data-del]").forEach((b) => b.addEventListener("click", () => removeExpense(b.dataset.del)));
  $("#save-budget")?.addEventListener("click", saveBudget);
  $("#logout")?.addEventListener("click", logout);
  app.querySelectorAll(".edit-row input").forEach((i) => i.addEventListener("input", updateBudgetTotal));
}

function homeHtml(d) {
  const s = summarize(d);
  const rest = s.livingBudget - s.livingSpent;
  const left = daysLeft(state.month);
  const perDay = left > 0 ? Math.max(0, rest) / left : 0;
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
      ${left > 0 ? `<div class="pace">あと${left}日。1日あたり <strong class="num">${yen(perDay)}</strong> まで使えます</div>` : ""}
    </section>
    ${over.length ? `<div class="alert over">⚠️ 予算オーバー: ${over.map((c) => `${esc(c.name)}（${yen(-c.rest)}超え）`).join("、")}</div>` : ""}
    ${warn.length ? `<div class="alert warn">もうすぐ予算: ${warn.map((c) => `${esc(c.name)}（残り${yen(c.rest)}）`).join("、")}</div>` : ""}
    <section class="card">
      <h2>分類ごとの残り（タップで入力）</h2>
      <div class="cats">${s.living.filter((c) => c.budget > 0 || c.spent > 0).map(catHtml).join("")}</div>
    </section>
    <section class="card">
      <details class="fixed">
        <summary><span>固定費・積立（引き落とし）</span><span class="num">${man(s.fixedBudget)}</span></summary>
        ${s.fixed.map((c) => `<div class="row"><span>${c.icon} ${esc(c.name)}</span><span class="num">${yen(c.budget)}</span></div>`).join("")}
        <p class="muted" style="font-size:13px;margin:8px 0 0">決まった額が引き落とされる分です。入力は不要です。</p>
      </details>
    </section>
    <p class="muted" style="text-align:center;font-size:13px;margin:0">今月の合計予算 ${man(s.livingBudget + s.fixedBudget)}（生活費 ${man(s.livingBudget)}・固定費 ${man(s.fixedBudget)}）</p>`;
}

function catHtml(c) {
  const pct = c.budget ? Math.min(100, (c.spent / c.budget) * 100) : c.spent ? 100 : 0;
  return `
    <button class="cat" data-cat="${c.id}">
      <span class="ic">${c.icon}</span>
      <span class="nm">${esc(c.name)}</span>
      <span class="rest num ${c.level}">${c.rest < 0 ? `${yen(-c.rest)}超え` : `残り${yen(c.rest)}`}</span>
      <div class="bar ${c.level}"><span style="width:${pct}%"></span></div>
      <span class="meta num"><span>使った ${yen(c.spent)}</span><span>予算 ${yen(c.budget)}</span></span>
    </button>`;
}

function listHtml(d) {
  if (!d.expenses.length) return `<section class="card"><p class="empty">まだ入力がありません。<br>右下のボタンから入れてみましょう。</p></section>`;
  const cats = Object.fromEntries(d.budget.categories.map((c) => [c.id, c]));
  const names = Object.fromEntries(d.members.map((m) => [m.id, m.name]));
  const byDay = {};
  for (const e of [...d.expenses].sort((a, b) => (a.date === b.date ? (a.createdAt < b.createdAt ? 1 : -1) : a.date < b.date ? 1 : -1))) (byDay[e.date] ??= []).push(e);
  const total = d.expenses.reduce((a, e) => a + e.amount, 0);
  return `
    <section class="card">
      <h2>入力した支出（${d.expenses.length}件・${yen(total)}）</h2>
      ${Object.entries(byDay)
        .map(([day, list]) => {
          const dt = new Date(`${day}T00:00:00+09:00`);
          const label = `${dt.getMonth() + 1}/${dt.getDate()}（${"日月火水木金土"[dt.getDay()]}）`;
          return `<div class="day">${label}</div>${list
            .map((e) => {
              const c = cats[e.categoryId] ?? { icon: "❓", name: "削除された分類" };
              const pay = paymentOf(e.payment);
              return `<div class="exp">
                <span class="ic">${c.icon}</span>
                <div class="t"><div>${esc(c.name)}${e.subId && e.subId !== c.name ? `<span class="sub-name"> › ${esc(e.subId)}</span>` : ""}<span class="who-badge">${esc(names[e.by] ?? "")}</span></div><div>${pay ? `<span class="pay-badge">${pay.icon}${esc(pay.name)}</span>` : ""}${esc(e.memo) || (pay ? "" : "&nbsp;")}</div></div>
                <span class="amt num">${yen(e.amount)}</span>
                <button class="del" data-del="${e.id}" aria-label="削除">✕</button>
              </div>`;
            })
            .join("")}`;
        })
        .join("")}
    </section>`;
}

// ---------------- 月次レポート ----------------
// 生活費（日々入力する費目）について、月ごとの推移・前月比・予算対比を見る。固定費は予算額のままなので対象外
function reportHtml() {
  const r = state.report;
  if (!r || r.month !== state.month) return `<section class="card"><p class="empty">レポートを読み込み中…</p></section>`;
  const living = r.categories.filter((c) => c.group !== "fixed");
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
    const names = new Set([...(categoryOf(c.id)?.subs ?? []).map((n) => pre + n), ...Object.keys(cur.subs ?? {}), ...Object.keys(prev.subs ?? {})].filter((k) => k.startsWith(pre)));
    return [...names]
      .map((k) => ({ name: k.slice(pre.length) || "（費目なし）", s: cur.subs?.[k] ?? 0, p: usedIn(prev, "subs", k) }))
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
      <p class="muted" style="font-size:12px;margin:10px 0 0">分類をタップすると、費目ごとの内訳と${r.months.length}か月の推移が出ます。予算は「⚙️予算」で変えられます。</p>
    </section>
    ${payHtml()}`;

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

function budgetHtml(d) {
  const s = summarize(d);
  const rows = (arr) =>
    arr.map((c) => `<div class="edit-row"><span>${c.icon}</span><label for="b-${c.id}">${esc(c.name)}${c.note ? `<small class="muted" style="display:block;font-size:11px">${esc(c.note)}</small>` : ""}</label>
      <input id="b-${c.id}" data-id="${c.id}" inputmode="numeric" value="${c.budget}" ${d.me.admin ? "" : "disabled"}></div>`).join("");
  return `
    <section class="card">
      <h2>生活費の予算（分類ごと）</h2>
      ${rows(s.living)}
      <div class="total-row"><span>生活費 計</span><span class="num" id="total-living">${yen(s.livingBudget)}</span></div>
    </section>
    <section class="card">
      <h2>固定費・積立</h2>
      ${rows(s.fixed)}
      <div class="total-row"><span>固定費 計</span><span class="num" id="total-fixed">${yen(s.fixedBudget)}</span></div>
    </section>
    ${d.me.admin ? `<button class="primary" id="save-budget">この月の予算を保存</button>
      <p class="muted" style="font-size:13px;margin:0">次の月を開くと、この月の予算が自動でコピーされます。</p>`
      : `<p class="muted" style="font-size:13px;margin:0">予算の変更はパパの画面からできます。</p>`}
    <button class="ghost" id="logout">ログアウト</button>`;
}

function updateBudgetTotal() {
  const s = summarize(state.data);
  const val = (c) => Number($(`#b-${c.id}`)?.value.replace(/[^\d]/g, "") || 0);
  $("#total-living").textContent = yen(s.living.reduce((a, c) => a + val(c), 0));
  $("#total-fixed").textContent = yen(s.fixed.reduce((a, c) => a + val(c), 0));
}

async function saveBudget() {
  const categories = state.data.budget.categories.map((c) => ({ ...c, budget: Number($(`#b-${c.id}`).value.replace(/[^\d]/g, "") || 0) }));
  try {
    await api("/api/budget", { method: "PUT", body: { month: state.month, categories } });
    toast("予算を保存しました");
    await refresh();
  } catch (e) {
    toast(e.message, true);
  }
}

function shiftMonth(delta) {
  const [y, m] = state.month.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1 + delta, 1));
  state.month = dt.toISOString().slice(0, 7);
  refresh();
}

async function removeExpense(id) {
  const e = state.data.expenses.find((x) => x.id === id);
  if (!e || !confirm(`${yen(e.amount)} の入力を消しますか？`)) return;
  try {
    await api(`/api/expenses/${id}?m=${state.month}`, { method: "DELETE" });
    await refresh();
  } catch (err) {
    toast(err.message, true);
  }
}

// ---------------- 入力シート ----------------
function openAdd(categoryId) {
  const s = summarize(state.data);
  let selected = categoryId ?? load("lastCat") ?? s.living[0]?.id;
  if (!s.living.some((c) => c.id === selected)) selected = s.living[0]?.id;
  // 費目（中項目）: 分類ごとに前回選んだもの → 分類のいつもの費目
  const subFor = (cat) => {
    const last = load(`lastSub:${cat}`);
    return isSub(cat, last) ? last : defaultSub(cat);
  };
  let selectedSub = subFor(selected);
  // 支払方法: 前回と同じ（初めてはカード）
  let payment = isPayment(load("lastPay")) ? load("lastPay") : "card";
  // 予算のある分類だけ最初に並べ、残りは「ほかの分類」で開く（スマホで画面が長くならないように）
  const main = s.living.filter((c) => c.budget > 0 || c.spent > 0);
  const more = s.living.filter((c) => !main.includes(c));
  const catBtn = (c) => `<button type="button" data-pick="${c.id}" aria-pressed="${c.id === selected}"><span>${c.icon}</span>${esc(c.name)}</button>`;
  const thisMonth = todayJst().slice(0, 7) === state.month;
  const defaultDate = thisMonth ? todayJst() : `${state.month}-01`;
  let digits = "";
  let userPicked = Boolean(categoryId); // 費目を自分で選んだら、自動判定で上書きしない
  let ocrShop = "";

  // iPhoneのキーボードで画面が隠れないよう、金額は画面内のテンキーで入れる
  const bg = document.createElement("div");
  bg.className = "sheet-bg";
  bg.innerHTML = `
    <div class="sheet" role="dialog" aria-label="支出を入れる">
      <div class="sheet-head">
        <button class="ghost" data-close>閉じる</button>
        <strong>支出を入れる</strong>
        <button class="ghost strong" id="save" disabled>記録</button>
      </div>
      <label class="receipt-btn">📷 レシートで入力<input type="file" accept="image/*" id="receipt" hidden></label>
      <div class="ocr-status" id="ocr-status" aria-live="polite" hidden></div>
      <div class="amount num" id="amount" aria-live="polite">¥0</div>
      <div class="after num" id="after"></div>
      <div class="cat-grid">${main.map(catBtn).join("")}${more.length ? `<button type="button" class="more" id="more-cats" aria-expanded="false"><span>＋</span>ほかの分類</button>` : ""}</div>
      <div class="cat-grid" id="more-grid" hidden>${more.map(catBtn).join("")}</div>
      <div class="sub-row" id="sub-row" role="radiogroup" aria-label="費目"></div>
      <div class="pay-row" role="radiogroup" aria-label="支払方法">${PAYMENTS.map((p) => `<button type="button" data-pay="${p.id}" aria-pressed="${p.id === payment}" title="${esc(p.label)}">${p.icon} ${esc(p.name)}</button>`).join("")}</div>
      <div class="memo-row">
        <input type="text" id="memo" placeholder="メモ・お店（任意）" maxlength="100" enterkeyhint="done">
        <button type="button" class="memo-clear" id="memo-clear" aria-label="メモを消す" hidden>✕</button>
      </div>
      <div class="row2">
        <label for="date" class="muted">日付</label>
        <input type="date" id="date" value="${defaultDate}">
      </div>
      <div class="keypad">${["1", "2", "3", "4", "5", "6", "7", "8", "9", "00", "0", "⌫"]
        .map((k) => `<button type="button" data-key="${k}">${k}</button>`)
        .join("")}</div>
    </div>`;
  document.body.append(bg);
  const saveBtn = $("#save", bg);
  const close = () => bg.remove();
  const update = () => {
    const n = Number(digits || 0);
    $("#amount", bg).textContent = yen(n);
    saveBtn.disabled = !n;
    const c = s.living.find((x) => x.id === selected);
    const after = c.rest - n;
    const el = $("#after", bg);
    const fmt = (v) => (v < 0 ? `${yen(-v)}超え` : `残り${yen(v)}`);
    el.textContent = `${c.name}: ${fmt(c.rest)}${n ? ` → ${fmt(after)}` : ""}`;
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
  // 分類を選ぶと、その分類の費目が並ぶ（MFと同じ2段階）。費目は前回のものが選ばれた状態になる
  const renderSubs = () => {
    const subs = categoryOf(selected)?.subs ?? [];
    const row = $("#sub-row", bg);
    row.hidden = !subs.length;
    row.innerHTML = subs.map((n) => `<button type="button" data-sub="${esc(n)}" aria-pressed="${n === selectedSub}">${esc(n)}</button>`).join("");
    row.querySelectorAll("[data-sub]").forEach((b) =>
      b.addEventListener("click", () => {
        userPicked = true;
        pickSub(b.dataset.sub);
        if (ocrShop || $("#memo", bg).value) status("費目を直しました。次からこのお店はこの費目で入ります");
      })
    );
    row.querySelector('[aria-pressed="true"]')?.scrollIntoView({ block: "nearest", inline: "center" });
  };
  const pickSub = (name) => {
    selectedSub = name;
    $("#sub-row", bg).querySelectorAll("[data-sub]").forEach((x) => x.setAttribute("aria-pressed", String(x.dataset.sub === name)));
  };
  const pick = (id, sub) => {
    selected = id;
    selectedSub = isSub(id, sub) ? sub : subFor(id);
    bg.querySelectorAll("[data-pick]").forEach((x) => x.setAttribute("aria-pressed", String(x.dataset.pick === id)));
    if (more.some((c) => c.id === id)) showMore();
    renderSubs();
    update();
  };
  const showMore = () => {
    $("#more-grid", bg).hidden = false;
    $("#more-cats", bg)?.remove();
  };
  $("#more-cats", bg)?.addEventListener("click", showMore);
  bg.querySelectorAll("[data-pick]").forEach((b) =>
    b.addEventListener("click", () => {
      userPicked = true;
      pick(b.dataset.pick);
      if (ocrShop || $("#memo", bg).value) status("費目を直しました。次からこのお店はこの費目で入ります");
    })
  );
  const pickPay = (id) => {
    payment = id;
    bg.querySelectorAll("[data-pay]").forEach((x) => x.setAttribute("aria-pressed", String(x.dataset.pay === id)));
  };
  bg.querySelectorAll("[data-pay]").forEach((b) => b.addEventListener("click", () => pickPay(b.dataset.pay)));
  const status = (msg, bad = false) => {
    const el = $("#ocr-status", bg);
    el.hidden = !msg;
    el.textContent = msg ?? "";
    el.classList.toggle("over", bad);
  };
  const catName = (id) => s.living.find((c) => c.id === id)?.name ?? "";
  const label = () => (selectedSub && selectedSub !== catName(selected) ? `${catName(selected)} › ${selectedSub}` : catName(selected));
  // 分類・費目の決め方: 夫婦が直して覚えた店 → AIの判断 → よくある店の一覧
  const autoPick = (receipt) => {
    const g = guessCategory(receipt, state.data.rules, s.living.map((c) => c.id));
    if (g?.reason === "learned") {
      pick(g.categoryId, g.subId);
      return `前回にならって「${label()}」にしました`;
    }
    if (receipt.categoryId && s.living.some((c) => c.id === receipt.categoryId)) {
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
    $("#memo", bg).focus();
  });

  // メモ（店名）を入れたら、覚えている費目に自動で切り替える
  $("#memo", bg).addEventListener("change", (e) => {
    if (userPicked || ocrShop) return;
    const msg = autoPick({ shop: e.target.value, text: "" });
    if (msg) status(msg);
  });

  // レシートの写真 → 金額・日付・店名・費目を自動入力
  $("#receipt", bg).addEventListener("change", async (e) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    const btn = $(".receipt-btn", bg);
    btn.classList.add("busy");
    try {
      const { readReceipt } = await import("/receipt.js");
      const r = await readReceipt(file, (label, p) => status(`${label}… ${Math.round(p * 100)}%`), (path, body) => api(path, { method: "POST", body }));
      const filled = [];
      if (r.total) {
        digits = String(r.total);
        filled.push("金額");
      }
      if (r.date) {
        $("#date", bg).value = r.date;
        filled.push("日付");
      }
      if (isPayment(r.payment)) {
        pickPay(r.payment);
        filled.push("支払方法");
      }
      // 店名はAIで読めたときだけメモに入れる（iPhone内の読み取りの店名は崩れやすいので入れない）
      if (r.shop && r.via === "ai") {
        $("#memo", bg).value = r.shop;
        syncClear();
        ocrShop = r.shop;
      }
      userPicked = false;
      const how = autoPick(r);
      update();
      status(
        (r.note ? `${r.note}。` : "") +
        (filled.length || how
          ? `${filled.length ? `${r.via === "ai" ? "AIで" : ""}${filled.join("・")}を読み取りました。` : "金額が読めませんでした。テンキーで入れてください。"}${how ? `${how}。` : "費目を選んでください。"}違っていたら直してから「記録」を押してください`
          : "うまく読めませんでした。明るい所でレシート全体を撮り直すか、手で入れてください"),
        !r.total || Boolean(r.note)
      );
    } catch (err) {
      status(err.message || "読み取りに失敗しました", true);
    } finally {
      btn.classList.remove("busy");
    }
  });
  saveBtn.addEventListener("click", async () => {
    saveBtn.disabled = true;
    try {
      const r = await api("/api/expenses", {
        method: "POST",
        body: { amount: Number(digits), categoryId: selected, subId: selectedSub, payment, memo: $("#memo", bg).value, date: $("#date", bg).value, shop: ocrShop },
      });
      save("lastCat", selected);
      if (selectedSub) save(`lastSub:${selected}`, selectedSub);
      save("lastPay", payment);
      close();
      state.month = r.month;
      await refresh();
      const c = summarize(state.data).cats.find((x) => x.id === selected);
      if (c) toast(c.rest < 0 ? `⚠️ ${c.name}が予算を${yen(-c.rest)}超えました` : `記録しました。${c.name} 残り${yen(c.rest)}`, c.rest < 0);
    } catch (e) {
      toast(e.message, true);
      saveBtn.disabled = false;
    }
  });
  renderSubs();
  update();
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
const canAutoRefresh = () => document.visibilityState === "visible" && state.token && state.tab !== "budget" && !document.querySelector(".sheet-bg");
document.addEventListener("visibilitychange", () => canAutoRefresh() && refresh());
setInterval(() => canAutoRefresh() && refresh(), 60_000);

if ("serviceWorker" in navigator) navigator.serviceWorker.register("/sw.js").catch(() => {});
refresh();
