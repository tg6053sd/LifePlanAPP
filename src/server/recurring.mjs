// 毎月の支払い（定期支払い）: カードの利用通知メールが来ない継続課金（Netflix など）・水光熱費を、
// 毎月の支払日に「登録してください」と知らせる。パパがカードのサイトで明細を確かめてから登録する。
//   PK = "SETTINGS"       SK = "RECUR"   … 登録した支払いの一覧 { items: [...] }
//   PK = "MONTH#2026-12"  SK = "RECUR"   … その月に登録・見送りした支払い { done: { <id>: { status, entryId, type, amount, at } } }
// 金額を決めてある支払い（固定）はボタン1つで、決めていない支払い（変動）は金額を入れて登録する。

export const MAX_ITEMS = 60;
export const LAST_DAY = 31; // 「月末」

export function lastDayOf(month) {
  const [y, m] = month.split("-").map(Number);
  return new Date(Date.UTC(y, m, 0)).getUTCDate();
}

// ---- 日本の祝日と銀行の休業日（土日・祝日・振替休日・国民の休日・12/31〜1/3） ----
const pad = (n) => String(n).padStart(2, "0");
const ymd = (y, m, d) => `${y}-${pad(m)}-${pad(d)}`;
const nthMonday = (y, m, n) => {
  const first = new Date(Date.UTC(y, m - 1, 1)).getUTCDay();
  return 1 + ((8 - first) % 7) + (n - 1) * 7;
};
const holidayCache = new Map();
// その年の祝日（"yyyy-mm-dd" の集合）。春分・秋分は1980〜2099年の近似式（国立天文台の発表と一致する範囲）
export function holidaysOf(y) {
  if (holidayCache.has(y)) return holidayCache.get(y);
  const base = [
    [1, 1], [1, nthMonday(y, 1, 2)], [2, 11], [2, 23], [3, Math.floor(20.8431 + 0.242194 * (y - 1980) - Math.floor((y - 1980) / 4))],
    [4, 29], [5, 3], [5, 4], [5, 5], [7, nthMonday(y, 7, 3)], [8, 11], [9, nthMonday(y, 9, 3)],
    [9, Math.floor(23.2488 + 0.242194 * (y - 1980) - Math.floor((y - 1980) / 4))], [10, nthMonday(y, 10, 2)], [11, 3], [11, 23],
  ];
  const set = new Set(base.map(([m, d]) => ymd(y, m, d)));
  const sorted = [...set].sort();
  // 国民の休日: 祝日にはさまれた平日（9月の敬老の日と秋分の日の間など）
  for (let i = 0; i + 1 < sorted.length; i++) {
    const a = new Date(`${sorted[i]}T00:00:00Z`);
    const mid = new Date(a.getTime() + 864e5);
    const after = new Date(a.getTime() + 2 * 864e5).toISOString().slice(0, 10);
    if (after === sorted[i + 1] && mid.getUTCDay() !== 0) set.add(mid.toISOString().slice(0, 10));
  }
  // 振替休日: 日曜の祝日の後の、最初の祝日でない日
  for (const h of [...set].sort()) {
    let d = new Date(`${h}T00:00:00Z`);
    if (d.getUTCDay() !== 0) continue;
    do d = new Date(d.getTime() + 864e5);
    while (set.has(d.toISOString().slice(0, 10)));
    set.add(d.toISOString().slice(0, 10));
  }
  holidayCache.set(y, set);
  return set;
}

// 銀行が休みの日（引き落とし・カードの支払いがずれる日）
export function isBankHoliday(date) {
  const d = new Date(`${date}T00:00:00Z`);
  const wd = d.getUTCDay();
  if (wd === 0 || wd === 6) return true;
  const md = date.slice(5);
  if (md === "12-31" || md === "01-02" || md === "01-03") return true;
  return holidaysOf(Number(date.slice(0, 4))).has(date);
}

// 支払う月か（毎月・2か月に1回の奇数月・偶数月）
export const CYCLES = ["monthly", "odd", "even"];
export function paysIn(item, month) {
  const m = Number(month.slice(5));
  return item.cycle === "odd" ? m % 2 === 1 : item.cycle === "even" ? m % 2 === 0 : true;
}

// その月の支払日（31日・30日などはその月の最後の日にそろえる）。土日祝に当たったら、設定に合わせて前後の平日にずらす。
// 支払わない月は null
export const SHIFTS = ["none", "before", "after"];
export function dueDate(item, month) {
  if (!paysIn(item, month)) return null;
  let date = `${month}-${pad(Math.min(item.day, lastDayOf(month)))}`;
  if (item.shift !== "before" && item.shift !== "after") return date;
  const step = item.shift === "before" ? -864e5 : 864e5;
  for (let i = 0; i < 10 && isBankHoliday(date); i++) date = new Date(new Date(`${date}T00:00:00Z`).getTime() + step).toISOString().slice(0, 10);
  return date;
}

export function dayLabel(day) {
  return day >= LAST_DAY ? "月末" : `${day}日`;
}

/**
 * 画面から送られた一覧を検査する。ix = treeIndex、prev = 今の一覧（作った日時を残す）
 * 1件: { id, name, day(1〜31、31=月末), amount(円 or null=変動), categoryId, subId, payment, active }
 */
export function validateRecurring(list, ix, prev, { newId, isPayment, now = new Date().toISOString() }) {
  if (!Array.isArray(list)) throw new Error("一覧がありません");
  if (list.length > MAX_ITEMS) throw new Error(`毎月の支払いは${MAX_ITEMS}件までです`);
  const before = new Map((prev ?? []).map((x) => [x.id, x]));
  return list.map((x, i) => {
    const name = String(x?.name ?? "").trim().slice(0, 30);
    if (!name) throw new Error(`${i + 1}件目: 名前を入れてください`);
    const day = Math.round(Number(x.day));
    if (!(day >= 1 && day <= LAST_DAY)) throw new Error(`${name}: 支払日を選んでください`);
    const amount = x.amount == null || x.amount === "" || Number(x.amount) === 0 ? null : Math.round(Number(x.amount));
    if (amount != null && !(amount > 0 && amount <= 10_000_000)) throw new Error(`${name}: 金額が正しくありません`);
    if (!ix.activeCat(x.categoryId)) throw new Error(`${name}: 分類を選んでください`);
    const subId = ix.isSub(x.categoryId, x.subId) ? x.subId : ix.defaultSub(x.categoryId);
    const payment = x.payment == null || x.payment === "" ? null : isPayment(x.payment) ? x.payment : null;
    const cycle = CYCLES.includes(x.cycle) ? x.cycle : "monthly";
    const shift = SHIFTS.includes(x.shift) ? x.shift : "none";
    const old = before.get(x.id);
    return {
      id: old ? old.id : newId(),
      name,
      day,
      cycle,
      shift,
      amount,
      categoryId: x.categoryId,
      subId,
      payment,
      active: x.active !== false,
      createdAt: old?.createdAt ?? now,
    };
  });
}

/**
 * 登録を待っている支払い（支払日が来ていて、まだ登録も見送りもしていないもの）。
 * 見るのは前の月・今の月・次の月の分（次の月の1日が休みで前にずれると、今月中に来ることがある）。
 * 今の月より前の分は、その支払日より前に作った支払いだけ（今月作った支払いで先月の分を求めない）。
 * done = { "2026-12": { done: {...} }, ... }
 */
export function duePayments(items, done, today, prevMonth, nextMonth) {
  const month = today.slice(0, 7);
  const out = [];
  for (const m of [prevMonth(month), month, nextMonth(month)]) {
    for (const it of items) {
      if (!it.active) continue;
      const date = dueDate(it, m);
      if (!date || date > today) continue;
      if (m < month && date < (it.createdAt ?? "").slice(0, 10)) continue;
      if (done[m]?.done?.[it.id]) continue;
      out.push({ ...it, month: m, date, today: date === today });
    }
  }
  return out.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : a.day - b.day));
}

// 支払日の朝の通知の文面。今日が支払日のものが無ければ null（毎朝しつこく送らない）
export function reminderMessage(due, yen) {
  const todays = due.filter((x) => x.today);
  if (!todays.length) return null;
  const names = todays.map((x) => (x.amount ? `${x.name} ${yen(x.amount)}` : `${x.name}（金額を入力）`));
  const rest = due.length - todays.length;
  return {
    title: `💳 今日は${todays.length === 1 ? todays[0].name : `${todays.length}件`}の支払日です`,
    body: `${names.join("、")}。カードの明細を確かめて登録してください${rest ? `（ほかに未登録 ${rest}件）` : ""}`,
    url: "/?open=recur",
    tag: `recur-${todays[0].date}`,
  };
}

// 通知を送ってよい宛先（ブラウザの会社の通知サーバー）だけを受け付ける
const PUSH_HOSTS = [/(^|\.)push\.apple\.com$/, /^fcm\.googleapis\.com$/, /^android\.googleapis\.com$/, /(^|\.)push\.services\.mozilla\.com$/, /\.notify\.windows\.com$/];
export function validSubscription(s) {
  try {
    const u = new URL(s?.endpoint);
    if (u.protocol !== "https:" || !PUSH_HOSTS.some((re) => re.test(u.hostname))) return null;
    const p256dh = String(s.keys?.p256dh ?? "");
    const auth = String(s.keys?.auth ?? "");
    if (Buffer.from(p256dh, "base64url").length !== 65 || Buffer.from(auth, "base64url").length !== 16) return null;
    return { endpoint: u.href, keys: { p256dh, auth } };
  } catch {
    return null;
  }
}
