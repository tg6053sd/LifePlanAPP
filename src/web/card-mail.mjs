// 三井住友カードの「ご利用のお知らせ」メールから、利用日・お店・金額を読み取る（サーバーとテストで使う）。
// メールの形は2通りに対応する（全角は NFKC で半角にそろえてから読む）。
//   いまの形:  ◇利用日：2026/12/01 12:34 / ◇利用先：お店 (または ◇ご利用先店名：) / ◇利用取引：買物 / ◇利用金額：1,234円
//   以前の形:  ご利用日時：2022/10/01 12:34 お店 1,234円 （1行に全部）
// 取消のお知らせ（件名・本文・利用取引に「取消」）はマイナスの金額にする。

const DATE_RE = /(\d{4})[\/年.-](\d{1,2})[\/月.-](\d{1,2})日?(?:\s*\([日月火水木金土]\))?(?:\s+(\d{1,2}):(\d{2}))?/;
const AMOUNT_RE = /(-?[\d,]+)\s*円/;

const LABEL = {
  date: /^(?:ご)?利用日(?:時)?$/,
  shop: /^(?:ご)?利用(?:先|店|先店名|店名|場所)$/,
  kind: /^(?:ご)?利用取引$/,
  amount: /^(?:ご)?利用金額$/,
};

function labelOf(line) {
  const m = line.match(/^[\s◇◆■□●○・*＊>]*([^:]{2,8}?)\s*:\s*(.*)$/);
  if (!m) return null;
  for (const [k, re] of Object.entries(LABEL)) if (re.test(m[1].trim())) return { k, v: m[2].trim() };
  return null;
}

function toDate(s) {
  const m = String(s ?? "").match(DATE_RE);
  if (!m) return null;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  if (mo < 1 || mo > 12 || d < 1 || d > 31) return null;
  return { date: `${y}-${String(mo).padStart(2, "0")}-${String(d).padStart(2, "0")}`, rest: s.slice(m.index + m[0].length) };
}

function toAmount(s) {
  const m = String(s ?? "").match(AMOUNT_RE);
  if (!m) return null;
  const n = Number(m[1].replace(/,/g, ""));
  return Number.isFinite(n) && n !== 0 ? n : null;
}

/** 1通のメール → [{ date: "YYYY-MM-DD", shop, amount }]（読めなければ空の配列） */
export function parseCardMail({ subject = "", body = "" } = {}) {
  const text = String(body).normalize("NFKC").replace(/\r\n?/g, "\n");
  const cancelAll = /取消|取り消し/.test(String(subject).normalize("NFKC"));
  const lines = text.split("\n").map((l) => l.replace(/　/g, " ").trim());
  const out = [];
  let cur = null;
  const flush = () => {
    if (cur?.date && cur.amount) {
      const cancel = cancelAll || /取消|取り消し|返品/.test(cur.kind ?? "");
      const amount = cancel ? -Math.abs(cur.amount) : cur.amount;
      out.push({ date: cur.date, shop: (cur.shop ?? "").slice(0, 60), amount });
    }
    cur = null;
  };
  for (const line of lines) {
    const l = labelOf(line);
    if (!l) continue;
    if (l.k === "date") {
      flush();
      const d = toDate(l.v);
      if (!d) continue;
      cur = { date: d.date };
      // 以前の形: 日時のあとに「お店 金額円」が続く
      const tail = d.rest.trim();
      const amount = toAmount(tail);
      if (amount) {
        cur.amount = amount;
        cur.shop = tail.replace(/\s*-?[\d,]+\s*円.*$/, "").trim();
      }
      continue;
    }
    if (!cur) continue;
    if (l.k === "shop") cur.shop = l.v;
    else if (l.k === "kind") cur.kind = l.v;
    else if (l.k === "amount") cur.amount = toAmount(l.v);
  }
  flush();
  return out.filter((x) => Math.abs(x.amount) <= 10_000_000);
}
