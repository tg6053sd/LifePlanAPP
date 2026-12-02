import { ADVANCE_SUB } from "./categories.mjs";
// マネーフォワード（MF）の家計簿の明細CSV（家計簿Excelの月別シート「01」〜「12」も同じ列）を、
// アプリの支出・収入の実績に変える。画面（ブラウザ）とサーバー（Node）の両方から使うので、DOM には触らない。
//
// 列: 計算対象, 日付, 内容, 金額（円）, 保有金融機関, 大項目, 中項目, メモ, 振替, ID
//
// 重複しないための決まり
//   - 支出の id と並び順の日時を MF の ID から決める（同じ明細は何度取り込んでも同じキー → 二重にならない）
//   - すでにある支出（同じ id）は上書きしない
//   - 取り込んだ支出には src: "mf" を付ける（取り消しはこれだけを消す。アプリで入力した支出には触らない）
//   - 立替（「特別な支出 > 立替払い」と「収入 > 立替経費」）は支出にも収入にも入れず、立替（type: "advance"）として入れる

// MF の収入の中項目 → アプリの収入の行（id）。ここに無いものは「その他の収入」
const INCOME_LINE = { 給与: "salary", ボーナス: "bonus", 賞与: "bonus", 不動産所得: "rent" };
export const incomeLineFor = (minor) => INCOME_LINE[minor] ?? "other";

/** CSV の文字列を行の配列に（"…" のくくり、"" のエスケープ、セル内の改行に対応） */
export function parseCsv(text) {
  const rows = [];
  let row = [];
  let cell = "";
  let q = false;
  const s = String(text ?? "").replace(/^﻿/, "");
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (q) {
      if (ch === '"' && s[i + 1] === '"') (cell += '"'), i++;
      else if (ch === '"') q = false;
      else cell += ch;
    } else if (ch === '"') q = true;
    else if (ch === ",") row.push(cell), (cell = "");
    else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && s[i + 1] === "\n") i++;
      row.push(cell), rows.push(row), (row = []), (cell = "");
    } else cell += ch;
  }
  if (cell || row.length) row.push(cell), rows.push(row);
  return rows.filter((r) => r.some((c) => c.trim() !== ""));
}

const COLS = { calc: "計算対象", date: "日付", content: "内容", amount: "金額", inst: "保有金融機関", major: "大項目", minor: "中項目", memo: "メモ", transfer: "振替", id: "ID" };

/** CSV の行（見出しつき）から明細の配列を作る。見出しが MF の形でなければ例外 */
export function mfRecords(rows) {
  const head = rows[0]?.map((h) => h.trim()) ?? [];
  const at = Object.fromEntries(Object.entries(COLS).map(([k, name]) => [k, head.findIndex((h) => h === name || h.startsWith(name))]));
  const missing = ["date", "amount", "major", "minor", "id"].filter((k) => at[k] < 0);
  if (missing.length) throw new Error(`マネーフォワードの明細CSVではないようです（${missing.map((k) => COLS[k]).join("・")} の列がありません）`);
  const get = (r, k) => (at[k] < 0 ? "" : String(r[at[k]] ?? "").trim());
  const out = [];
  for (const r of rows.slice(1)) {
    const date = normDate(get(r, "date"));
    const amount = Math.round(Number(get(r, "amount").replace(/[,円\s]/g, "")));
    if (!date || !Number.isFinite(amount) || !get(r, "id")) continue;
    out.push({
      mfId: get(r, "id"),
      date,
      calc: get(r, "calc") !== "0",
      transfer: get(r, "transfer") === "1",
      content: get(r, "content"),
      amount,
      inst: get(r, "inst"),
      major: get(r, "major"),
      minor: get(r, "minor"),
      memo: get(r, "memo"),
    });
  }
  return out;
}

function normDate(s) {
  const m = String(s).match(/^(\d{4})[/-](\d{1,2})[/-](\d{1,2})/);
  return m ? `${m[1]}-${m[2].padStart(2, "0")}-${m[3].padStart(2, "0")}` : null;
}

/** 保有金融機関の名前から支払方法（分からなければ null） */
export function paymentFromInst(inst) {
  const s = String(inst ?? "");
  if (/カード|Amazon|Yahoo|楽天|ヤフー/i.test(s)) return "card";
  if (/銀行|信金|信用金庫|ゆうちょ/.test(s)) return "bank";
  if (/財布|現金/.test(s)) return "cash";
  if (/Suica|PASMO|PayPay|nanaco|WAON|楽天Edy|電子マネー/i.test(s)) return "emoney";
  return null;
}

// MF の ID から、アプリの支出の id（英数字16けた）を決める。同じ ID なら毎回同じ
export function importId(mfId) {
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (const ch of String(mfId)) {
    const c = ch.codePointAt(0);
    h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ c, 0x5bd1e995) >>> 0;
  }
  return `mf-${h1.toString(16).padStart(8, "0")}${h2.toString(16).padStart(8, "0")}`;
}

/**
 * 明細を、アプリの支出・収入に振り分ける（書き込みはしない）
 *   ix: treeIndex（分類・費目は名前で合わせる。一覧から外した費目にも入れる）
 * 戻り値:
 *   expenses: [{ month, item }]  … item は保存する支出そのもの
 *   income:   [{ month, line, minor, amount }]
 *   skipped:  { 理由: { count, amount } }
 *   unknown:  [{ major, minor, count, amount }] … 分類・費目が見つからず入れられない明細
 */
export function planImport(records, ix) {
  const expenses = [];
  const income = [];
  const skipped = {};
  const unknown = new Map();
  const skip = (why, r) => {
    const s = (skipped[why] ??= { count: 0, amount: 0 });
    s.count++;
    s.amount += -r.amount;
  };
  const catByName = new Map();
  for (const c of ix.all) if (!catByName.has(c.name) || catByName.get(c.name).deleted) catByName.set(c.name, c);
  const seen = new Set();
  for (const r of records) {
    if (seen.has(r.mfId)) continue;
    seen.add(r.mfId);
    if (!r.calc || r.transfer) {
      skip("振替・計算対象外", r);
      continue;
    }
    if (r.amount === 0) continue;
    const month = r.date.slice(0, 7);
    const memo0 = [r.content, r.memo].filter(Boolean).join(" ").slice(0, 100);
    // 立替: 立て替えた（支出側）・返ってきた（会社などからの精算の入金）
    if ((r.major === "収入" && r.minor === "立替経費") || (r.major === "特別な支出" && r.minor === "立替払い")) {
      expenses.push({
        month,
        item: {
          id: importId(r.mfId),
          type: "advance",
          dir: r.amount > 0 ? "back" : "out", // MF は入金がプラス
          amount: Math.abs(r.amount),
          categoryId: ADVANCE_SUB.categoryId,
          subId: ADVANCE_SUB.subId,
          payment: paymentFromInst(r.inst),
          memo: memo0,
          date: r.date,
          by: "husband",
          createdAt: `${r.date}T00:00:00.000Z`,
          src: "mf",
        },
      });
      continue;
    }
    if (r.major === "収入") {
      income.push({ month, line: incomeLineFor(r.minor), minor: r.minor, amount: r.amount });
      continue;
    }
    const c = catByName.get(r.major);
    const sub = c?.subs.find((x) => x.name === r.minor) ?? c?.subs.find((x) => x.id === r.minor);
    if (!c || !sub) {
      const k = `${r.major}/${r.minor}`;
      const u = unknown.get(k) ?? { major: r.major, minor: r.minor, count: 0, amount: 0 };
      u.count++;
      u.amount += -r.amount;
      unknown.set(k, u);
      continue;
    }
    const memo = [r.content, r.memo].filter(Boolean).join(" ").slice(0, 100);
    expenses.push({
      month,
      item: {
        id: importId(r.mfId),
        amount: -r.amount, // MF は支出がマイナス。返金（プラス）はマイナスの支出になる
        categoryId: c.id,
        subId: sub.id,
        payment: paymentFromInst(r.inst),
        memo,
        date: r.date,
        by: "husband",
        createdAt: `${r.date}T00:00:00.000Z`,
        src: "mf",
      },
    });
  }
  return { expenses, income, skipped, unknown: [...unknown.values()].sort((a, b) => b.amount - a.amount) };
}
