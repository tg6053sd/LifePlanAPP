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

// その月の支払日（31日・30日などはその月の最後の日にそろえる）
export function dueDate(item, month) {
  return `${month}-${String(Math.min(item.day, lastDayOf(month))).padStart(2, "0")}`;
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
    const old = before.get(x.id);
    return {
      id: old ? old.id : newId(),
      name,
      day,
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
 * 登録を待っている支払い（前の月と今の月で、支払日が来ていて、まだ登録も見送りもしていないもの）。
 * 前の月の分は、その支払日より前に作った支払いだけ（今月作った支払いで先月の分を求めない）。
 * done = { "2026-12": { done: {...} }, ... }
 */
export function duePayments(items, done, today, prevMonth) {
  const month = today.slice(0, 7);
  const out = [];
  for (const m of [prevMonth(month), month]) {
    for (const it of items) {
      if (!it.active) continue;
      const date = dueDate(it, m);
      if (date > today) continue;
      if (m !== month && date < (it.createdAt ?? "").slice(0, 10)) continue;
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
