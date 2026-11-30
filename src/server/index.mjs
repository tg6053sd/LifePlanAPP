// Lambda 関数URL 1つで、画面（PWA）と API の両方を返す。
// API Gateway・S3・CloudFront を使わないので、AWS の「常時無料枠」だけで動く構成。
import { readFileSync, readdirSync } from "node:fs";
import { createStore } from "./store.mjs";
import { DEFAULT_CATEGORIES, MEMBERS } from "./defaults.mjs";
import { checkPasscode, issueToken, verifyToken } from "./auth.mjs";
import { shopKey, findDate } from "../web/receipt-parse.mjs";
import { readReceiptImage } from "./ocr.mjs";

// AIでのレシート読み取りは月にこの回数まで（1回 約2.5円 → 120回で約300円）
const OCR_MONTHLY_LIMIT = Number(process.env.OCR_MONTHLY_LIMIT || 120);

const store = createStore();

// ---- 画面のファイル（起動時に一度だけ読み込む） ----
const WEB_DIR = new URL("../web/", import.meta.url);
const TYPES = {
  html: "text/html; charset=utf-8",
  js: "text/javascript; charset=utf-8",
  mjs: "text/javascript; charset=utf-8",
  css: "text/css; charset=utf-8",
  webmanifest: "application/manifest+json",
  png: "image/png",
  svg: "image/svg+xml",
};
const STATIC = Object.fromEntries(
  readdirSync(WEB_DIR).map((f) => [`/${f}`, { body: readFileSync(new URL(f, WEB_DIR)), type: TYPES[f.split(".").pop()] }])
);

export async function handler(event) {
  try {
    return await route(event);
  } catch (err) {
    if (err instanceof HttpError) return json(err.status, { error: err.message });
    console.error(err);
    return json(500, { error: "サーバーでエラーが起きました" });
  }
}

async function route(event) {
  const method = event.requestContext?.http?.method ?? "GET";
  const path = event.rawPath ?? "/";
  const q = event.queryStringParameters ?? {};

  if (!path.startsWith("/api/")) {
    const file = STATIC[path === "/" ? "/index.html" : path];
    if (!file) return { statusCode: 404, body: "Not found" };
    return {
      statusCode: 200,
      headers: {
        "content-type": file.type ?? "application/octet-stream",
        "cache-control": path === "/" || path.endsWith(".html") || path === "/sw.js" ? "no-cache" : "public, max-age=300",
      },
      body: file.body.toString("base64"),
      isBase64Encoded: true,
    };
  }

  const body = parseBody(event);

  if (method === "POST" && path === "/api/login") {
    const member = MEMBERS[body.member];
    if (!member) throw new HttpError(400, "誰が使うか選んでください");
    if (!checkPasscode(body.passcode)) {
      await new Promise((r) => setTimeout(r, 800)); // 総当たり対策
      throw new HttpError(401, "合言葉が違います");
    }
    return json(200, { token: issueToken(member.id), member });
  }

  const memberId = verifyToken((event.headers?.authorization ?? "").replace(/^Bearer /, ""));
  const me = MEMBERS[memberId];
  if (!me) throw new HttpError(401, "もう一度ログインしてください");

  if (method === "GET" && path === "/api/month") {
    const month = monthParam(q.m);
    const [budget, expenses, rules] = await Promise.all([budgetFor(month), store.listExpenses(month), store.listRules()]);
    return json(200, { month, me, members: Object.values(MEMBERS), budget, expenses, rules });
  }

  // 月次レポート: 選んだ月とその前の月々（既定6か月）について、費目ごとの支出と予算を返す
  if (method === "GET" && path === "/api/report") {
    const month = monthParam(q.m);
    const n = Math.min(12, Math.max(2, Number(q.n) || 6));
    const months = Array.from({ length: n }, (_, i) => shiftMonth(month, i - n + 1));
    const day = /^\d{1,2}$/.test(q.d ?? "") && q.d >= 1 && q.d <= 31 ? Number(q.d) : 0;
    const current = await budgetFor(month); // 表示する費目は選んだ月の予算に合わせる
    const rows = await Promise.all(
      months.map(async (m) => {
        const [budget, expenses] = await Promise.all([m === month ? current : store.getBudget(m), store.listExpenses(m)]);
        return monthReport(m, budget, expenses, day);
      })
    );
    return json(200, { month, categories: current.categories, months: rows });
  }

  if (method === "POST" && path === "/api/expenses") {
    const amount = Math.round(Number(body.amount));
    if (!Number.isFinite(amount) || amount === 0 || Math.abs(amount) > 10_000_000) throw new HttpError(400, "金額を入れてください");
    const date = /^\d{4}-\d{2}-\d{2}$/.test(body.date ?? "") ? body.date : todayJst();
    const month = date.slice(0, 7);
    const budget = await budgetFor(month);
    if (!budget.categories.some((c) => c.id === body.categoryId)) throw new HttpError(400, "費目を選んでください");
    const memo = String(body.memo ?? "").slice(0, 100);
    const exp = await store.addExpense(month, { amount, categoryId: body.categoryId, memo, date, by: me.id });
    // 費目の学習: メモ（店名）とレシートで読んだ店名を、選んだ費目と結びつけて覚える
    const keys = new Set([shopKey(memo), shopKey(body.shop)].filter((k) => k.length >= 2));
    for (const key of keys) await store.learnRule(key, body.categoryId, me.id);
    return json(201, { month, expense: exp });
  }

  if (method === "POST" && path === "/api/receipt") {
    const image = String(body.image ?? "");
    const mediaType = ["image/jpeg", "image/png", "image/webp"].includes(body.mediaType) ? body.mediaType : null;
    if (!mediaType || !image || image.length > 4_500_000 || !/^[A-Za-z0-9+/=]+$/.test(image)) throw new HttpError(400, "写真が読み込めませんでした");
    const today = todayJst();
    if (!(await store.countOcr(today.slice(0, 7), OCR_MONTHLY_LIMIT)))
      throw new HttpError(429, `今月のAI読み取り回数（${OCR_MONTHLY_LIMIT}回）を使い切りました。iPhoneの中での読み取りに切り替えます`);
    const budget = await budgetFor(today.slice(0, 7));
    const categories = budget.categories.filter((c) => c.group !== "fixed");
    let r;
    try {
      r = await readReceiptImage({ image, mediaType, categories, today });
    } catch (err) {
      console.error("receipt ocr failed", err?.status, err?.name, err?.message);
      // 原因が分かるよう、種類だけ画面に出す（403=権限、404=モデル、408/タイムアウト など）
      throw new HttpError(502, `AIでの読み取りに失敗しました（${err?.status ?? err?.name ?? "不明"}）`);
    }
    const total = Number.isInteger(r.total) && r.total > 0 && r.total < 10_000_000 ? r.total : null;
    const date = /^\d{4}-\d{2}-\d{2}$/.test(r.date ?? "") ? findDate([r.date], today) : null;
    const shop = String(r.store ?? "").trim().slice(0, 40);
    const categoryId = categories.some((c) => c.id === r.categoryId) ? r.categoryId : null;
    return json(200, { total, date, shop, categoryId, ai: true, model: r.model });
  }

  const del = path.match(/^\/api\/expenses\/([\w-]+)$/);
  if (method === "DELETE" && del) {
    const ok = await store.deleteExpense(monthParam(q.m), del[1]);
    return ok ? json(200, { ok }) : json(404, { error: "見つかりません" });
  }

  if (method === "PUT" && path === "/api/budget") {
    if (!me.admin) throw new HttpError(403, "予算の変更はパパだけができます");
    const month = monthParam(body.month);
    const categories = validateCategories(body.categories);
    await store.putBudget(month, { categories, updatedAt: new Date().toISOString(), updatedBy: me.id });
    return json(200, { month, budget: await store.getBudget(month) });
  }

  throw new HttpError(404, "Not found");
}

// その月の予算。まだ無ければ前の月をコピー（前の月も無ければ初期値）して保存する。
async function budgetFor(month) {
  const existing = await store.getBudget(month);
  if (existing) return existing;
  const prev = await store.getBudget(prevMonth(month));
  const created = { categories: prev?.categories ?? DEFAULT_CATEGORIES, updatedAt: new Date().toISOString(), copiedFrom: prev ? prevMonth(month) : "default" };
  await store.putBudget(month, created);
  return created;
}

function validateCategories(list) {
  if (!Array.isArray(list) || list.length === 0 || list.length > 50) throw new HttpError(400, "費目が正しくありません");
  const ids = new Set();
  return list.map((c) => {
    const id = String(c.id ?? "").slice(0, 30);
    const name = String(c.name ?? "").trim().slice(0, 30);
    const budget = Math.round(Number(c.budget));
    if (!/^[\w-]+$/.test(id) || ids.has(id) || !name || !Number.isFinite(budget) || budget < 0) throw new HttpError(400, `費目「${name || id}」が正しくありません`);
    ids.add(id);
    return { id, name, icon: String(c.icon ?? "").slice(0, 4), group: c.group === "fixed" ? "fixed" : "living", budget, note: String(c.note ?? "").slice(0, 60) };
  });
}

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function json(statusCode, data) {
  return { statusCode, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" }, body: JSON.stringify(data) };
}

function parseBody(event) {
  if (!event.body) return {};
  const raw = event.isBase64Encoded ? Buffer.from(event.body, "base64").toString() : event.body;
  try {
    return JSON.parse(raw);
  } catch {
    throw new HttpError(400, "送信内容が読めません");
  }
}

export function todayJst() {
  return new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10);
}

function monthParam(m) {
  return /^\d{4}-(0[1-9]|1[0-2])$/.test(m ?? "") ? m : todayJst().slice(0, 7);
}

function shiftMonth(month, delta) {
  const [y, m] = month.split("-").map(Number);
  const d = new Date(Date.UTC(y, m - 1 + delta, 1));
  return d.toISOString().slice(0, 7);
}

// 1か月分の集計。budget が無い月（アプリを使い始める前など）は予算 null。
// day を渡すと、各月の1日〜day日までの費目別合計（途中の月を前月の同じ時期と比べる用）も返す
function monthReport(month, budget, expenses, day) {
  const spent = {};
  const spentToDay = day ? {} : undefined;
  for (const e of expenses) {
    spent[e.categoryId] = (spent[e.categoryId] ?? 0) + e.amount;
    if (day && Number(String(e.date ?? "").slice(8, 10)) <= day) spentToDay[e.categoryId] = (spentToDay[e.categoryId] ?? 0) + e.amount;
  }
  return {
    month,
    count: expenses.length,
    budget: budget ? Object.fromEntries(budget.categories.map((c) => [c.id, c.budget])) : null,
    spent,
    ...(day ? { spentToDay } : {}),
  };
}

function prevMonth(month) {
  const [y, m] = month.split("-").map(Number);
  return m === 1 ? `${y - 1}-12` : `${y}-${String(m - 1).padStart(2, "0")}`;
}
