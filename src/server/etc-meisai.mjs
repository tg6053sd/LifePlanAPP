// ETC利用照会サービス（https://www.etc-meisai.jp/）に本人のユーザーIDでログインして、利用明細の画面を読む。
// CSVは「明細を選ぶ → 出力」と手順が多いので使わず、ログイン直後に出る当月の明細の表をそのまま読む。
// 画面のつくりが変わったら MeisaiError("layout") にして、文字を伏せた画面の骨組み（skeleton）を残す。
import { parse } from "parse5";

const ORIGIN = "https://www2.etc-meisai.jp";
const LOGIN_PATH = "/etc/R?funccode=1013000000&nextfunc=1013000000";
const REQUEST_TIMEOUT = 12_000;
const MAX_PAGES = 5;

/** kind: auth … ID・パスワード違い / unavailable … つながらない・制限・メンテナンス / layout … 画面が読めない */
export class MeisaiError extends Error {
  constructor(kind, message, skeleton = null) {
    super(message);
    this.kind = kind;
    this.skeleton = skeleton;
  }
}

// ---- HTML ----
const attr = (n, name) => n.attrs?.find((a) => a.name === name)?.value;
const isEl = (n, ...tags) => tags.includes(n.tagName);
const parents = (n) => (n.parentNode ? [n.parentNode, ...parents(n.parentNode)] : []);
function all(node, ...tags) {
  const out = [];
  for (const c of node.childNodes ?? []) {
    if (isEl(c, ...tags)) out.push(c);
    out.push(...all(c, ...tags));
  }
  return out;
}
const clean = (s) => s.normalize("NFKC").replace(/\s+/g, " ").trim();
// タグや改行で区切った文字の並び
function texts(node) {
  if (node.nodeName === "#text") return [clean(node.value)].filter(Boolean);
  if (isEl(node, "script", "style", "noscript")) return [];
  return (node.childNodes ?? []).flatMap(texts);
}
const label = (n) => clean(isEl(n, "input") ? attr(n, "value") ?? "" : [...texts(n), ...all(n, "img").map((i) => attr(i, "alt") ?? "")].join(""));

// 数字・英字と、表の中の文字を伏せた骨組み（読めなかったときに、画面のつくりだけを確かめるため）
export function skeleton(doc) {
  const keep = new Set(["name", "type", "class", "onclick", "href", "action", "colspan", "rowspan"]);
  const walk = (n) => {
    if (n.nodeName === "#text") {
      const t = clean(n.value);
      if (!t) return "";
      const inCell = parents(n).some((p) => isEl(p, "td"));
      return inCell ? t.replace(/\d/g, "9").replace(/[A-Za-z]/g, "a").replace(/[^\s\d\x21-\x7e]/g, "字") : t.replace(/\d/g, "9");
    }
    if (isEl(n, "script", "style", "noscript", "head") || n.nodeName === "#comment") return "";
    const inner = (n.childNodes ?? []).map(walk).join("");
    if (!n.tagName) return inner;
    const at = (n.attrs ?? []).filter((a) => keep.has(a.name)).map((a) => ` ${a.name}="${a.value.replace(/\d{5,}/g, (m) => (/^10\d{8}$/.test(m) ? m : "9".repeat(m.length)))}"`).join("");
    return `<${n.tagName}${at}>${inner}</${n.tagName}>`;
  };
  return walk(doc).slice(0, 40_000);
}

// ---- 明細の表 ----
const DATE = /^(\d{2}|\d{4})\/(\d{1,2})\/(\d{1,2})$/;
const TIME = /^\d{1,2}:\d{2}$/;
const MONEY = /^\(?[-+]?[¥\\]?[\d,]+円?\)?$/;
const NONE = /^[-ー−―‐]$/;
const toNum = (s) => Number(s.replace(/[^\d-]/g, ""));
const toDate = (s) => {
  const [, y, m, d] = s.match(DATE);
  return `${y.length === 2 ? `20${y}` : y}-${m.padStart(2, "0")}-${d.padStart(2, "0")}`;
};

/**
 * 明細の画面 → { rows: [{ date, time, from, to, amount, fixed, card }], bad: 読めなかった行の数 }
 * 1行の並び: 対象 / 利用年月日・時分・IC（自・至） / (割引前)(割引)通行料金 / 還元額適用料金・後納料金 / 車種・車両番号・カード番号 / 備考
 */
export function parseMeisai(doc) {
  const hasDate = (tr) => texts(tr).some((t) => t.split(" ").some((x) => DATE.test(x)));
  const trs = all(doc, "tr").filter((tr) => hasDate(tr) && !all(tr, "tr").some(hasDate));
  const rows = [];
  let bad = 0;
  for (const tr of trs) {
    const cells = all(tr, "td", "th")
      .filter((c) => !all(c, "td", "th").length)
      // 日付と時刻が空白だけで区切られていても分ける。ICの名前の中の空白は残す
      .map((c) => texts(c).flatMap((t) => t.match(/\d+\/\d+\/\d+|\d{1,2}:\d{2}|(?:(?!\d+\/\d+\/\d+|\d{1,2}:\d{2}).)+/g).map((x) => x.trim()).filter(Boolean)));
    // 金額の欄は、日付の欄のあとで最初に金額（か「-」）だけでできている欄
    const lastDate = cells.findLastIndex((c) => c.some((t) => DATE.test(t)));
    const at = cells.findIndex((c, i) => i > lastDate && c.length > 0 && c.every((t) => MONEY.test(t) || NONE.test(t)));
    if (at < 0) {
      bad++;
      continue;
    }
    const trip = cells.slice(0, at).flat();
    const dates = trip.filter((t) => DATE.test(t)).map(toDate);
    const times = trip.filter((t) => TIME.test(t));
    const ics = trip.filter((t) => !DATE.test(t) && !TIME.test(t));
    const toll = cells[at].at(-1);
    if (NONE.test(toll)) continue; // 通過した料金所を示すだけの行（料金なし）
    const pay = cells[at + 1] ?? [];
    const rest = cells.slice(at + 2).flat().join(" ");
    const amount = toNum(pay.at(-1) ?? "");
    const back = pay.length > 1 ? toNum(pay.at(-2)) : 0;
    // 通行料金 = 還元額適用 + 後納 になっているかで、欄の読み違いを防ぐ
    if (!times.length || !pay.length || !pay.every((t) => MONEY.test(t)) || toNum(toll) !== amount + back) {
      bad++;
      continue;
    }
    rows.push({
      date: dates.at(-1),
      time: times.at(-1).padStart(5, "0"),
      from: ics.length > 1 ? ics[0] : "",
      to: ics.at(-1) ?? "",
      amount, // カードに請求される分（後納料金）
      fixed: /確定/.test(rest),
      card: rest.match(/\*+\s*(\d{4,})/)?.[1].slice(-4) ?? "",
    });
  }
  return { rows, bad };
}

// ---- 通信 ----
function client(fetchImpl) {
  const jar = new Map();
  return async function request(path, form) {
    let url = new URL(path, ORIGIN);
    let body = form ? new URLSearchParams(form).toString() : null;
    for (let hop = 0; hop < 5; hop++) {
      // ログイン情報や Cookie を、ほかのサイトには絶対に送らない
      if (url.origin !== ORIGIN) throw new MeisaiError("layout", "ETC利用照会サービスの外に移動しようとしたので止めました");
      let res, bytes;
      try {
        res = await fetchImpl(url, {
          method: body == null ? "GET" : "POST",
          redirect: "manual",
          headers: {
            "user-agent": "Mozilla/5.0 (compatible; personal-household-budget)",
            ...(jar.size ? { cookie: [...jar].map(([k, v]) => `${k}=${v}`).join("; ") } : {}),
            ...(body == null ? {} : { "content-type": "application/x-www-form-urlencoded" }),
          },
          body: body ?? undefined,
          signal: AbortSignal.timeout(REQUEST_TIMEOUT),
        });
        bytes = await res.arrayBuffer();
      } catch {
        throw new MeisaiError("unavailable", "ETC利用照会サービスにつながりませんでした");
      }
      for (const c of res.headers.getSetCookie()) {
        const m = c.match(/^([^=;]+)=([^;]*)/);
        if (m) jar.set(m[1].trim(), m[2]);
      }
      const to = res.headers.get("location");
      if (res.status >= 300 && res.status < 400 && to) {
        url = new URL(to, url);
        body = null;
        continue;
      }
      if (!res.ok) throw new MeisaiError("unavailable", `ETC利用照会サービスが応答しませんでした（${res.status}）`);
      const type = res.headers.get("content-type") ?? "";
      const html = new TextDecoder(/shift.?jis|windows-31j/i.test(type) ? "shift_jis" : /utf-?8/i.test(type) ? "utf-8" : "euc-jp").decode(bytes);
      return parse(html);
    }
    throw new MeisaiError("unavailable", "ETC利用照会サービスの画面の移動が終わりませんでした");
  };
}

// 画面のボタン・リンク（onclick="submitPage('frm','/etc/R?...')"）を探す
function findButton(doc, re) {
  for (const n of all(doc, "a", "input", "button")) {
    if (attr(n, "disabled") !== undefined || !re.test(label(n))) continue;
    const m = (attr(n, "onclick") ?? "").match(/submitPage\(\s*['"]([^'"]+)['"]\s*,\s*['"]([^'"]+)['"]/);
    if (m) return { form: m[1], url: m[2] };
    const go = (attr(n, "onclick") ?? "").match(/goPage\(\s*['"]([^'"]+)['"]/);
    if (go) return { form: null, url: go[1] };
  }
  return null;
}
function formValues(doc, name) {
  const form = all(doc, "form").find((f) => attr(f, "name") === name);
  const out = [];
  for (const n of form ? all(form, "input", "select", "textarea") : []) {
    const key = attr(n, "name");
    const type = (attr(n, "type") ?? "text").toLowerCase();
    if (!key || attr(n, "disabled") !== undefined || ["button", "submit", "image", "reset", "file"].includes(type)) continue;
    if (isEl(n, "select")) {
      const opts = all(n, "option");
      const o = opts.find((x) => attr(x, "selected") !== undefined) ?? opts[0];
      if (o) out.push([key, attr(o, "value") ?? label(o)]);
    } else if (isEl(n, "textarea")) out.push([key, texts(n).join("\n")]);
    else if (!["checkbox", "radio"].includes(type) || attr(n, "checked") !== undefined) out.push([key, attr(n, "value") ?? (type === "checkbox" ? "on" : "")]);
  }
  return out;
}

const hasLogin = (doc) => all(doc, "input").some((n) => attr(n, "name") === "risPassword");
const isMeisai = (doc) => {
  const t = texts(doc).join("");
  return /後納料金/.test(t) || /明細期間/.test(t) || /利用明細(が|は)(ありません|存在しません)|該当する.{0,12}(ありません|ございません)/.test(t);
};

/** ログインして当月（prevMonth: true なら前月も）の明細を読む → rows */
export async function fetchMeisai({ loginId, password, prevMonth = false, fetchImpl = fetch }) {
  const request = client(fetchImpl);
  const press = (doc, b) => request(b.url, b.form ? formValues(doc, b.form) : null);
  const loginDoc = await request(LOGIN_PATH);
  if (!hasLogin(loginDoc)) throw new MeisaiError("unavailable", "ETC利用照会サービスのログイン画面が出ませんでした（メンテナンス中かもしれません）");
  const values = formValues(loginDoc, "frm").filter(([k]) => k !== "risLoginId" && k !== "risPassword");
  let doc = await request(LOGIN_PATH, [["risLoginId", loginId], ["risPassword", password], ...values]);
  if (hasLogin(doc)) throw new MeisaiError("auth", "ETC利用照会サービスにログインできませんでした。ユーザーIDとパスワードを確かめてください");
  const logoutFrom = doc;
  try {
    // 検索の画面が先に出たときは、そのままの条件で検索する
    if (!isMeisai(doc)) {
      const b = findButton(doc, /^(検索|利用明細の表示)$/);
      if (b) doc = await press(doc, b);
    }
    const rows = [];
    const readMonth = async (first) => {
      let cur = first;
      for (let i = 0; i < MAX_PAGES; i++) {
        if (!isMeisai(cur)) throw new MeisaiError("layout", "利用明細の画面が見つかりませんでした", skeleton(cur));
        const r = parseMeisai(cur);
        if (r.bad) throw new MeisaiError("layout", `利用明細のうち${r.bad}行を読み取れませんでした`, skeleton(cur));
        rows.push(...r.rows);
        const next = findButton(cur, /次頁|次の頁/);
        if (!next) return cur;
        cur = await press(cur, next);
      }
      return cur;
    };
    doc = await readMonth(doc);
    if (prevMonth) {
      const b = findButton(doc, /前月/);
      if (b) doc = await readMonth(await press(doc, b));
    }
    // 同じ行を2回読んでも1件にする（最後の頁の「次頁」で同じ画面が返るときなど）
    return [...new Map(rows.map((r) => [[r.date, r.time, r.to, r.card].join("|"), r])).values()];
  } finally {
    const out = findButton(doc, /ログアウト/) ?? findButton(logoutFrom, /ログアウト/);
    if (out) await press(doc, out).catch(() => {});
  }
}
