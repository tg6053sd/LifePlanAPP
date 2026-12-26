// Lambda 関数URL 1つで、画面（PWA）と API の両方を返す。
// API Gateway・S3・CloudFront を使わないので、AWS の「常時無料枠」だけで動く構成。
import { readFileSync, readdirSync } from "node:fs";
import { createStore, isBusy, newId } from "./store.mjs";
import { randomUUID } from "node:crypto";
import { DEFAULT_CATEGORIES, DEFAULT_FIXED, DEFAULT_INCOME, MEMBERS } from "./defaults.mjs";
import { checkPasscode, issueToken, verifyToken, cardKey, checkCardKey, encryptSecret, decryptSecret } from "./auth.mjs";
import { parseCardMail } from "../web/card-mail.mjs";
import { buildGmailScript } from "./gmail-script.mjs";
import { createHash } from "node:crypto";
import { shopKey, findDate, guessCategory } from "../web/receipt-parse.mjs";
import { readReceiptImage } from "./ocr.mjs";
import { createPhotoStore, normalize, matches, cleanItems } from "./receipts.mjs";
import { isPayment, isKind, isAdvanceSub, migrateBudget, migrateExpense, migrateRule, migrateMonth, defaultTree, pruneTree, upgradeKinds, KINDS_VERSION, treeIndex, normalizeBudget, splitByKind, budgetTotal, fixedBudgetTotal } from "../web/categories.mjs";
import { planImport } from "../web/mf-import.mjs";
import { validateRecurring, duePayments, dueDate, reminderMessage, validSubscription } from "./recurring.mjs";
import { fetchMeisai } from "./etc-meisai.mjs";
import { newVapidKeys, sendPush } from "./webpush.mjs";

// AIでのレシート読み取りは月にこの回数まで（1回 約2.5円 → 120回で約300円）
const OCR_MONTHLY_LIMIT = Number(process.env.OCR_MONTHLY_LIMIT || 120);

const store = createStore();
// レシートの写真の置き場所（S3）。バケットが無い環境では null（写真は保存せず、読み取りだけ）
const photos = createPhotoStore();
export const photosForTest = photos;
// テスト用: 古い形のデータを直接入れるため
export const storeForTest = store;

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
  // 毎朝9時（日本時間）に EventBridge から呼ばれる: 今日が支払日の「毎月の支払い」をパパに通知する。
  // 関数URLからの呼び出しには requestContext が必ずつくので、外からこの形では呼べない
  if (!event?.requestContext && event?.source === "kakeibo.reminder") return await sendReminders();
  // 1日4回、EventBridge から呼ばれる: ETCの利用明細を取りに行く
  if (!event?.requestContext && event?.source === "kakeibo.etc") return await syncEtc({ auto: true });
  try {
    return await route(event);
  } catch (err) {
    if (err instanceof HttpError) return json(err.status, { error: err.message, ...err.extra });
    console.error(err);
    // データベースの読み書きの枠を超えた（取り込みなどでまとめて書いたとき）。少し待てば通る
    if (isBusy(err)) return json(503, { error: "書き込みが混み合っています。少し待ってからもう一度押してください" });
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

  // カード利用通知メール（Gmail のスクリプトから。合言葉の代わりに鍵で確かめる）
  if (method === "POST" && path === "/api/card-mail") {
    if (!checkCardKey(event.headers?.["x-card-key"])) {
      await new Promise((r) => setTimeout(r, 800));
      throw new HttpError(401, "鍵が違います。設定画面からスクリプトを貼り直してください");
    }
    return json(200, await receiveCardMails(body));
  }

  const memberId = verifyToken((event.headers?.authorization ?? "").replace(/^Bearer /, ""));
  const me = MEMBERS[memberId];
  if (!me) throw new HttpError(401, "もう一度ログインしてください");

  if (method === "GET" && path === "/api/month") {
    const month = monthParam(q.m);
    const [raw, tree] = await Promise.all([budgetFor(month), loadTree()]); // 古い形の月なら、ここで予算と支出を新しい形に直す
    const ix = treeIndex(tree);
    await moveAdvanceExpenses(month);
    const [expenses, rules, special, advances, incomes, income, fav] = await Promise.all([
      store.listExpenses(month),
      store.listRules(),
      specialFor(month.slice(0, 4)),
      store.listRecords(month, PREFIX.advance),
      me.admin ? store.listRecords(month, PREFIX.income) : null, // 収入はママには返さない
      me.admin ? incomeFor(month.slice(0, 4)) : null,
      store.getDoc("SETTINGS", `FAV#${me.id}`),
    ]);
    return json(200, {
      advances,
      favorites: (fav?.cats ?? []).filter((id) => ix.activeCat(id)), // 入力画面のよく使う分類（人ごと。未設定は空）
      ...(me.admin ? { incomes, incomeLines: income.lines.map(({ id, name, icon }) => ({ id, name, icon })), cardPending: (await loadQueue()).items.filter((x) => x.status === "pending").length, recurDue: await recurDue() } : {}),
      month,
      me,
      receipts: Boolean(photos), // レシートの保存・検索が使えるか
      members: Object.values(MEMBERS),
      tree,
      budget: normalizeBudget(raw, ix),
      special: { year: month.slice(0, 4), ...special },
      expenses: expenses.map(migrateExpense),
      rules: rules.map(migrateRule),
    });
  }

  // 年間: 1〜12月の 収入・生活費・固定費・臨時費・投資 の予算と実績。収入はパパにだけ返す
  if (method === "GET" && path === "/api/year") {
    const year = /^\d{4}$/.test(q.y ?? "") ? q.y : todayJst().slice(0, 4);
    return json(200, await yearReport(year, me));
  }

  // 設定: 入力画面のよく使う分類（3つ・大分類）。パパもママも自分の分を変えられる
  if (method === "PUT" && path === "/api/favorites") {
    const ix = treeIndex(await loadTree());
    const cats = [...new Set((Array.isArray(body.cats) ? body.cats : []).map(String))].filter((id) => ix.activeCat(id)).slice(0, 3);
    await store.putDoc("SETTINGS", `FAV#${me.id}`, { cats, updatedAt: new Date().toISOString() });
    return json(200, { favorites: cats });
  }

  // 設定: 分類・費目（名前・区分・追加・削除）。パパだけ
  if (method === "PUT" && path === "/api/tree") {
    if (!me.admin) throw new HttpError(403, "分類・費目の変更はパパだけができます");
    const tree = validateTree(body.tree, await loadTree());
    await store.putDoc("SETTINGS", "TREE", { ...tree, updatedAt: new Date().toISOString(), updatedBy: me.id });
    return json(200, { tree: await loadTree() });
  }

  // 設定: 臨時費の年間予算（費目ごとに月別の金額）。パパだけ
  if (method === "PUT" && path === "/api/special") {
    if (!me.admin) throw new HttpError(403, "臨時費の予算の変更はパパだけができます");
    const year = yearParam(body.year);
    const ix = treeIndex(await loadTree());
    const plan = {};
    const notes = {};
    for (const [key, months] of Object.entries(body.plan ?? {})) {
      const [cid, sid] = splitKey(key);
      if (!ix.sub(cid, sid)) throw new HttpError(400, "臨時費の費目が見つかりません。画面を開き直してください");
      const arr = twelve(months, false);
      if (arr.some((v) => v > 0)) plan[key] = arr;
    }
    for (const [key, note] of Object.entries(body.notes ?? {})) if (plan[key] && String(note ?? "").trim()) notes[key] = String(note).trim().slice(0, 60);
    if (Object.keys(plan).length > 200) throw new HttpError(400, "臨時費の費目が多すぎます");
    await store.putDoc(`YEAR#${year}`, "SPECIAL", { plan, notes, updatedAt: new Date().toISOString(), updatedBy: me.id });
    return json(200, { year, ...(await specialFor(year)) });
  }

  if (method === "GET" && path === "/api/income") {
    if (!me.admin) throw new HttpError(403, "収入はパパだけが見られます");
    const year = /^\d{4}$/.test(q.y ?? "") ? q.y : todayJst().slice(0, 4);
    return json(200, { year, ...(await incomeFor(year)) });
  }

  // 設定: 収入の予定と実績。パパだけ（ママには見せない）
  if (method === "PUT" && path === "/api/income") {
    if (!me.admin) throw new HttpError(403, "収入はパパだけが扱えます");
    const year = yearParam(body.year);
    const prev = await incomeFor(year);
    const known = new Set(prev.lines.map((l) => l.id));
    if (!Array.isArray(body.lines) || body.lines.length > 20) throw new HttpError(400, "収入の行が正しくありません");
    const ids = new Set();
    const lines = body.lines.map((l) => {
      const name = String(l.name ?? "").trim().slice(0, 20);
      if (!name) throw new HttpError(400, "収入の名前を入れてください");
      let id = known.has(l.id) && !ids.has(l.id) ? l.id : `i-${randomUUID().slice(0, 6)}`;
      ids.add(id);
      return { id, name, icon: [...String(l.icon ?? "")].slice(0, 2).join(""), plan: twelve(l.plan, false), actual: twelve(l.actual, true) };
    });
    // 取り込んだ欄の記録（取り消し用）は残す
    const imported = (await store.getDoc(`YEAR#${year}`, "INCOME"))?.imported;
    await store.putDoc(`YEAR#${year}`, "INCOME", { lines, ...(imported ? { imported } : {}), updatedAt: new Date().toISOString(), updatedBy: me.id });
    return json(200, { year, ...(await incomeFor(year)) });
  }

  // 月次レポート: 選んだ月とその前の月々（既定6か月）について、分類・費目・支払方法ごとの支出と予算を返す
  if (method === "GET" && path === "/api/report") {
    const month = monthParam(q.m);
    const n = Math.min(12, Math.max(2, Number(q.n) || 6));
    const months = Array.from({ length: n }, (_, i) => shiftMonth(month, i - n + 1));
    const day = /^\d{1,2}$/.test(q.d ?? "") && q.d >= 1 && q.d <= 31 ? Number(q.d) : 0;
    const [raw, tree] = await Promise.all([budgetFor(month), loadTree()]); // 表示する費目は選んだ月の予算に合わせる
    const ix = treeIndex(tree);
    const current = normalizeBudget(raw, ix);
    const years = [...new Set(months.map((m) => m.slice(0, 4)))];
    const specials = Object.fromEntries(await Promise.all(years.map(async (y) => [y, await specialFor(y)])));
    const rows = await Promise.all(
      months.map(async (m) => {
        const [budget, expenses] = await Promise.all([m === month ? raw : store.getBudget(m), store.listExpenses(m)]);
        // 過去の月は書き換えずに、読むときだけ新しい形（分類・費目・支払方法）にそろえる
        const mm = migrateMonth(budget, expenses);
        return monthReport(m, normalizeBudget(mm.budget, ix), mm.expenses, day, ix, specials[m.slice(0, 4)]);
      })
    );
    return json(200, { month, tree, categories: current.categories, months: rows });
  }

  // 取り込み: マネーフォワードの明細（家計簿Excelの月別シートと同じ列）。パパだけ
  //   step=check … 下見（何も書かない）。月ごとの件数・金額、取り込み済み・アプリで入力済みの件数、費目の対応、入れられない明細
  //   step=apply … months の月だけ書く。同じ明細（同じ id）がすでにあれば書かない。収入は実績が空の欄だけ埋める
  //   step=undo  … months の月の、取り込んだ支出（src=mf）と取り込んだ収入の実績を消す。アプリで入力したものには触らない
  if (method === "POST" && path === "/api/import") {
    if (!me.admin) throw new HttpError(403, "取り込みはパパだけができます");
    return json(200, await runImport(body, me));
  }

  // 記録の追加。type: expense（支出・既定）/ advance（立替）/ income（収入・パパだけ）
  if (method === "POST" && path === "/api/expenses") {
    let type = entryType(body.type);
    const entry = await validateEntry(type, body, me);
    if (type === "expense" && isAdvanceSub(entry.categoryId, entry.subId)) (type = "advance"), (entry.dir = "out"); // 立替払いの費目は立替として残す
    const month = entry.date.slice(0, 7);
    // 読み込んだレシートとつなぐ（収入にはつけない）
    const receipt = type !== "income" && body.receiptId ? await getReceipt(String(body.receiptId)) : null;
    const rid = receipt ? { receiptId: receipt.id } : {};
    let saved;
    if (type === "expense") {
      await budgetFor(month); // その月の予算を作っておく（前の月からコピー）
      saved = await store.addExpense(month, { ...entry, ...rid, by: me.id });
    } else {
      saved = { id: newId(), type, ...entry, ...rid, by: me.id, createdAt: new Date().toISOString() };
      await store.putRecord(month, PREFIX[type], saved);
      if (type === "income") await bumpIncome(saved.date, saved.lineId, saved.amount, me);
    }
    if (receipt) await linkReceipt(receipt, { month, type, id: saved.id }, saved, body.shop);
    await learn(type, entry, body.shop, me);
    return json(201, { month, type, expense: saved });
  }

  // 記録を直す（支出⇔立替⇔収入の切り替え・別の月への移動もできる）。?m=今の月&t=今の種類
  const put = path.match(/^\/api\/expenses\/([\w-]+)$/);
  if (method === "PUT" && put) {
    const fromMonth = monthParam(q.m);
    const fromType = entryType(q.t);
    let type = entryType(body.type ?? fromType);
    if ((fromType === "income" || type === "income") && !me.admin) throw new HttpError(403, "収入はパパだけが扱えます");
    const old = (await store.listRecords(fromMonth, PREFIX[fromType])).find((x) => x.id === put[1]);
    if (!old) throw new HttpError(404, "見つかりません。画面を開き直してください");
    const entry = await validateEntry(type, body, me);
    if (type === "expense" && isAdvanceSub(entry.categoryId, entry.subId)) (type = "advance"), (entry.dir = "out");
    const month = entry.date.slice(0, 7);
    // 取り込んだ明細は、取り込み直したときに二重にならないよう、同じ月の中でだけ動かせる
    if (old.src === "mf" && month !== fromMonth) throw new HttpError(400, "取り込んだ明細は、同じ月の中でだけ日付を変えられます");
    const { amount, categoryId, subId, payment, memo, date, dir, lineId, type: _t, check: _c, ...keep } = old; // id・createdAt・by・src などは残す
    const saved = { ...keep, ...(type === "expense" ? {} : { type }), ...entry, updatedAt: new Date().toISOString(), updatedBy: me.id };
    if (type === "income") delete saved.receiptId; // 収入にはレシートをつけない
    if (type === "expense") await budgetFor(month);
    await store.deleteRecord(fromMonth, PREFIX[fromType], old);
    await store.putRecord(month, PREFIX[type], saved);
    // つながっているレシートの日付・金額・行き先（月・種類）を合わせる
    const receipt = old.receiptId ? await getReceipt(old.receiptId) : null;
    if (receipt) await (saved.receiptId ? linkReceipt(receipt, { month, type, id: saved.id }, saved, null) : putReceipt({ ...receipt, entry: null }));
    if (fromType === "income") await bumpIncome(old.date, old.lineId, -old.amount, me);
    if (type === "income") await bumpIncome(saved.date, saved.lineId, saved.amount, me);
    if (categoryId !== entry.categoryId || subId !== entry.subId) await learn(type, entry, null, me); // 費目を直したらお店の費目も覚え直す
    return json(200, { month, type, expense: saved });
  }

  // レシートの写真を読む。写真は先に S3 に保存し（AIで読めなくても残す）、読んだ日付・店名・金額・品目と一緒に記録する
  if (method === "POST" && path === "/api/receipt") {
    const image = String(body.image ?? "");
    const mediaType = ["image/jpeg", "image/png", "image/webp"].includes(body.mediaType) ? body.mediaType : null;
    if (!mediaType || !image || image.length > 4_500_000 || !/^[A-Za-z0-9+/=]+$/.test(image)) throw new HttpError(400, "写真が読み込めませんでした");
    const thumb = typeof body.thumb === "string" && body.thumb.length <= 400_000 && /^[A-Za-z0-9+/=]+$/.test(body.thumb) ? body.thumb : null;
    const today = todayJst();
    // body.save === false は、デプロイ時の見本レシートでの確認用（保存しない）
    const receipt = photos && body.save !== false ? await saveReceiptPhoto({ image, mediaType, thumb, today, me }) : null;
    const extra = receipt ? { receiptId: receipt.id } : {};
    if (!(await store.countOcr(today.slice(0, 7), OCR_MONTHLY_LIMIT)))
      throw new HttpError(429, `今月のAI読み取り回数（${OCR_MONTHLY_LIMIT}回）を使い切りました。iPhoneの中での読み取りに切り替えます`, extra);
    const ix = treeIndex(await loadTree());
    // AIには「分類/費目」の組から選ばせる（今ある分類・費目のうち、投資の費目以外）
    const categories = ix.cats.map((c) => ({ ...c, subs: c.subs.filter((x) => x.kind !== "invest") })).filter((c) => c.subs.length);
    let r;
    try {
      r = await readReceiptImage({ image, mediaType, categories, today });
    } catch (err) {
      console.error("receipt ocr failed", err?.status, err?.name, err?.message);
      // 原因が分かるよう、種類だけ画面に出す（403=権限、404=モデル、408/タイムアウト など）
      throw new HttpError(502, `AIでの読み取りに失敗しました（${err?.status ?? err?.name ?? "不明"}）`, extra);
    }
    const total = Number.isInteger(r.total) && r.total > 0 && r.total < 10_000_000 ? r.total : null;
    const date = /^\d{4}-\d{2}-\d{2}$/.test(r.date ?? "") ? findDate([r.date], today) : null;
    const shop = String(r.store ?? "").trim().slice(0, 40);
    const [catId, sub] = splitKey(String(r.category ?? ""));
    const ok = categories.some((c) => c.id === catId && c.subs.some((x) => x.id === sub));
    const payment = isPayment(r.payment) ? r.payment : null;
    const items = cleanItems(r.items);
    const read = { total, date, shop, categoryId: ok ? catId : null, subId: ok ? sub : null, payment };
    if (receipt) await putReceipt({ ...receipt, date: date ?? "", total, store: shop, items, categoryId: read.categoryId, subId: read.subId, payment, model: r.model });
    return json(200, { ...read, items, ai: true, model: r.model, ...extra });
  }

  // レシートを探す: q=言葉（店名・品目・メモ。空白区切りはすべてを含む）、from/to=日付（YYYY-MM-DD）、min/max=金額
  if (method === "GET" && path === "/api/receipts") {
    if (!photos) throw new HttpError(503, "レシートの保存はまだ準備中です");
    return json(200, await searchReceipts(q));
  }

  const rcpt = path.match(/^\/api\/receipts\/([\w-]+)$/);
  if (rcpt && (method === "GET" || method === "DELETE")) {
    if (!photos) throw new HttpError(503, "レシートの保存はまだ準備中です");
    const r = await getReceipt(rcpt[1]);
    if (!r) throw new HttpError(404, "レシートが見つかりません");
    if (method === "GET") return json(200, { receipt: { ...receiptView(r), items: r.items ?? [] }, imageUrl: await photos.url(r.key) });
    await photos.remove([r.key, r.thumbKey].filter(Boolean));
    await store.deleteDoc(rcptPk(r.id), rcptSk(r.id));
    if (r.entry) await detachFromEntry(r.entry, r.id);
    return json(200, { ok: true });
  }

  const del = path.match(/^\/api\/expenses\/([\w-]+)$/);
  if (method === "DELETE" && del) {
    const type = entryType(q.t);
    const month = monthParam(q.m);
    if (type === "expense") {
      const old = (await store.listExpenses(month)).find((x) => x.id === del[1]);
      const ok = await store.deleteExpense(month, del[1]);
      if (ok && old?.receiptId) await unlinkReceipt(old.receiptId); // レシートの写真は残す（検索から開ける）
      return ok ? json(200, { ok }) : json(404, { error: "見つかりません" });
    }
    if (type === "income" && !me.admin) throw new HttpError(403, "収入はパパだけが扱えます");
    const old = (await store.listRecords(month, PREFIX[type])).find((x) => x.id === del[1]);
    if (!old) return json(404, { error: "見つかりません" });
    await store.deleteRecord(month, PREFIX[type], old);
    if (old.receiptId) await unlinkReceipt(old.receiptId);
    if (type === "income") await bumpIncome(old.date, old.lineId, -old.amount, me);
    return json(200, { ok: true });
  }

  // カード明細の確認（パパだけ）: 確認待ちの明細と自動の突合の結果 / 決定の反映
  if (path === "/api/card-review" && (method === "GET" || method === "POST")) {
    if (!me.admin) throw new HttpError(403, "パパだけが使えます");
    return json(200, method === "GET" ? await cardReview() : await applyCardReview(body, me));
  }

  // 毎月の支払い（パパだけ）: 一覧・登録待ち・この月に登録した分・通知の設定
  if (path === "/api/recurring" && (method === "GET" || method === "PUT")) {
    if (!me.admin) throw new HttpError(403, "パパだけが使えます");
    if (method === "PUT") {
      const prev = (await store.getDoc("SETTINGS", "RECUR"))?.items ?? [];
      let items;
      try {
        items = validateRecurring(body.items, treeIndex(await loadTree()), prev, { newId, isPayment });
      } catch (e) {
        throw new HttpError(400, e.message);
      }
      await store.putDoc("SETTINGS", "RECUR", { items });
    }
    return json(200, await recurringState(me));
  }

  // 登録待ちの支払いを 登録（add）・見送り（skip）・取り消し（undo）する。{ itemId, month, action, amount, date }
  if (method === "POST" && path === "/api/recurring/pay") {
    if (!me.admin) throw new HttpError(403, "パパだけが使えます");
    await payRecurring(body, me);
    return json(200, await recurringState(me));
  }

  // この端末に通知する（POST）・やめる（DELETE）・試しに送る（POST /api/push/test）
  if (path === "/api/push" && (method === "POST" || method === "DELETE")) {
    if (!me.admin) throw new HttpError(403, "パパだけが使えます");
    const doc = (await store.getDoc("SETTINGS", `PUSH#${me.id}`)) ?? { subs: [] };
    if (method === "POST") {
      const sub = validSubscription(body.subscription);
      if (!sub) throw new HttpError(400, "この端末の通知の登録が読めませんでした");
      doc.subs = [...doc.subs.filter((x) => x.endpoint !== sub.endpoint), { ...sub, device: String(body.device ?? "").slice(0, 40), at: new Date().toISOString() }].slice(-5);
      const keys = await vapidKeys();
      await store.putDoc("SETTINGS", "VAPID", { ...keys, subject: `https://${event.headers?.host ?? "localhost"}` });
    } else doc.subs = doc.subs.filter((x) => x.endpoint !== body.endpoint);
    await store.putDoc("SETTINGS", `PUSH#${me.id}`, doc);
    return json(200, { devices: doc.subs.length });
  }
  if (method === "POST" && path === "/api/push/test") {
    if (!me.admin) throw new HttpError(403, "パパだけが使えます");
    const r = await pushTo(me.id, { title: "🔔 通知のテスト", body: "毎月の支払いの日に、このように届きます", url: "/?open=recur", tag: "test" });
    if (!r.sent) throw new HttpError(400, r.devices ? "通知を送れませんでした。この端末で通知をオンにし直してください" : "通知する端末がありません");
    return json(200, r);
  }

  // カード自動取り込みの設定（パパだけ）: Gmail に貼るスクリプトと、最近の受信のようす
  if (method === "GET" && path === "/api/card-setup") {
    if (!me.admin) throw new HttpError(403, "パパだけが使えます");
    const host = event.headers?.host ?? "";
    const url = `https://${host}/`;
    const status = (await store.getDoc("CARD", "STATUS")) ?? null;
    const by = MEMBERS[q.by] ? q.by : "husband";
    return json(200, { status, script: buildGmailScript({ url, key: cardKey(), by }) });
  }

  // ETCの自動取り込み（パパだけ）: ようす / ログイン情報の保存（すぐに1回取りに行く） / 今すぐ取りに行く / 登録をやめる
  if (path === "/api/etc" && ["GET", "PUT", "POST", "DELETE"].includes(method)) {
    if (!me.admin) throw new HttpError(403, "パパだけが使えます");
    if (method === "PUT") {
      const loginId = String(body.loginId ?? "").trim();
      const password = String(body.password ?? "");
      if (!/^[\x21-\x7e]{4,12}$/.test(loginId)) badRequest("ユーザーIDは半角4〜12文字です");
      if (!/^[\x21-\x7e]{8,32}$/.test(password)) badRequest("パスワードは半角8〜32文字です");
      await store.putDoc("ETC", "LOGIN", { secret: encryptSecret({ loginId, password }), at: new Date().toISOString() });
      await store.deleteDoc("ETC", "STATUS");
    }
    if (method === "DELETE") {
      await store.deleteDoc("ETC", "LOGIN");
      await store.deleteDoc("ETC", "STATUS");
    }
    if (method === "PUT" || method === "POST") await syncEtc({ auto: false });
    return json(200, await etcState());
  }

  if (method === "PUT" && path === "/api/budget") {
    if (!me.admin) throw new HttpError(403, "予算の変更はパパだけができます");
    const month = monthParam(body.month);
    const categories = validateCategories(body.categories);
    const fixed = validateFixed(body.fixed);
    await store.putBudget(month, { v: 2, categories, ...(fixed ? { fixed } : {}), updatedAt: new Date().toISOString(), updatedBy: me.id });
    return json(200, { month, budget: await store.getBudget(month) });
  }

  throw new HttpError(404, "Not found");
}

// その月の予算。まだ無ければ前の月をコピー（前の月も無ければ初期値）して保存する。
// 以前の形（費目1階層）の月は、ここで予算とその月の支出を新しい形（分類＋費目）に書き換える。
async function budgetFor(month) {
  const existing = await store.getBudget(month);
  if (existing?.v === 2) return existing;
  if (existing) {
    for (const e of await store.listExpenses(month)) {
      let m = migrateExpense(e);
      // 費目が無かった支出は、メモ（店名）から費目を推測する（分からなければ分類のいつもの費目のまま）
      if (!e.subId && e.memo) {
        const g = guessCategory({ shop: e.memo, text: "" }, [], [m.categoryId]);
        if (g?.subId && treeIndex(defaultTree()).isSub(m.categoryId, g.subId)) m = { ...m, subId: g.subId };
      }
      if (m !== e) await store.putExpense(month, m);
    }
    const migrated = { ...migrateBudget(existing), migratedAt: new Date().toISOString() };
    await store.putBudget(month, migrated);
    return migrated;
  }
  const prev = migrateBudget(await store.getBudget(prevMonth(month)));
  const fixed = prev ? prev.fixed : DEFAULT_FIXED; // 固定費の予算を立てる前の月からのコピーには付けない
  const created = { v: 2, categories: prev?.categories ?? DEFAULT_CATEGORIES, ...(fixed ? { fixed } : {}), updatedAt: new Date().toISOString(), copiedFrom: prev ? prevMonth(month) : "default" };
  await store.putBudget(month, created);
  return created;
}

// ---------------- レシートの保存と検索 ----------------
// id は「読み込んだ日-ランダム8文字」（例 20261206-1a2b3c4d）。記録は PK=RCPT#<読み込んだ年>、写真は S3 の receipts/<年>/<月>/<id>.jpg
const RECEIPT_ID = /^\d{8}-[0-9a-f]{8}$/;
const rcptPk = (id) => `RCPT#${id.slice(0, 4)}`;
const rcptSk = (id) => `R#${id}`;
const RECEIPTS_SINCE = 2026; // レシートの保存を始めた年
async function getReceipt(id) {
  return RECEIPT_ID.test(id ?? "") ? store.getDoc(rcptPk(id), rcptSk(id)) : null;
}
async function putReceipt(r) {
  await store.putDoc(rcptPk(r.id), rcptSk(r.id), { ...r, updatedAt: new Date().toISOString() });
}

async function saveReceiptPhoto({ image, mediaType, thumb, today, me }) {
  const id = `${today.replace(/-/g, "")}-${randomUUID().slice(0, 8)}`;
  const dir = `receipts/${today.slice(0, 4)}/${today.slice(5, 7)}`;
  const ext = mediaType.split("/")[1].replace("jpeg", "jpg");
  const key = `${dir}/${id}.${ext}`;
  const thumbKey = thumb ? `${dir}/${id}.thumb.jpg` : null;
  await photos.put(key, Buffer.from(image, "base64"), mediaType);
  if (thumbKey) await photos.put(thumbKey, Buffer.from(thumb, "base64"), "image/jpeg");
  const r = { id, key, thumbKey, mediaType, by: me.id, uploadedAt: new Date().toISOString(), date: "", total: null, store: "", items: [], entry: null };
  await putReceipt(r);
  return r;
}

// 支出（立替）に記録したら、レシートにも確定した日付・金額・費目と、どの記録かを残す
async function linkReceipt(receipt, entry, saved, shop) {
  await putReceipt({
    ...receipt,
    date: saved.date,
    total: Math.abs(saved.amount),
    store: receipt.store || String(shop ?? "").trim().slice(0, 40) || saved.memo || "",
    memo: saved.memo ?? "",
    categoryId: saved.categoryId ?? null,
    subId: saved.subId ?? null,
    payment: saved.payment ?? null,
    entry,
  });
}

async function unlinkReceipt(id) {
  const r = await getReceipt(id);
  if (r) await putReceipt({ ...r, entry: null });
}

// レシートを消したとき、つながっている記録から receiptId を外す
async function detachFromEntry({ month, type, id }, receiptId) {
  if (!PREFIX[type]) return;
  const e = (await store.listRecords(month, PREFIX[type])).find((x) => x.id === id);
  if (!e || e.receiptId !== receiptId) return;
  const { receiptId: _r, ...rest } = e;
  await store.putRecord(month, PREFIX[type], rest);
}

const receiptView = (r) => ({
  id: r.id,
  date: r.date || r.uploadedAt.slice(0, 10),
  total: r.total ?? null,
  store: r.store ?? "",
  memo: r.memo ?? "",
  categoryId: r.categoryId ?? null,
  subId: r.subId ?? null,
  payment: r.payment ?? null,
  by: r.by,
  uploadedAt: r.uploadedAt,
  itemCount: r.items?.length ?? 0,
  entry: r.entry ?? null,
});

async function searchReceipts(q) {
  const day = (v) => (/^\d{4}-\d{2}-\d{2}$/.test(v ?? "") ? v : null);
  const yen = (v) => (v != null && v !== "" && Number.isFinite(Number(v)) ? Math.round(Number(v)) : null);
  const words = String(q.q ?? "").split(/[\s\u3000]+/).map(normalize).filter(Boolean).slice(0, 5);
  const cond = { words, from: day(q.from), to: day(q.to), min: yen(q.min), max: yen(q.max) };
  // 読み込んだ年ごとに記録があるので、探す期間の始まりの年から今年までを読む
  const first = Math.max(RECEIPTS_SINCE, Number(cond.from?.slice(0, 4) ?? RECEIPTS_SINCE));
  const last = Number(todayJst().slice(0, 4));
  const all = [];
  for (let y = first; y <= last; y++) all.push(...(await store.listDocs(`RCPT#${y}`, "R#")));
  const hit = all.filter((r) => matches(r, cond));
  hit.sort((a, b) => (receiptView(b).date + b.uploadedAt).localeCompare(receiptView(a).date + a.uploadedAt));
  const LIMIT = 100;
  const list = await Promise.all(
    hit.slice(0, LIMIT).map(async (r) => ({
      ...receiptView(r),
      // 言葉に合った品目（一覧で「どこが合ったか」を見せる）
      hits: words.length ? (r.items ?? []).filter((x) => words.some((w) => normalize(x.name).includes(w))).slice(0, 3).map((x) => x.name) : [],
      thumbUrl: await photos.url(r.thumbKey ?? r.key),
    }))
  );
  return { count: hit.length, total: hit.reduce((a, r) => a + (r.total ?? 0), 0), list, more: hit.length > LIMIT };
}

// ---------------- 支出・立替・収入の記録 ----------------
// 支出は SK=EXP#、立替は ADV#、収入は INC#（同じ月の PK に入れる。集計は支出だけを読むので、立替・収入は混ざらない）
const PREFIX = { expense: "EXP#", advance: "ADV#", income: "INC#" };
const entryType = (t) => (t == null || t === "" ? "expense" : PREFIX[t] ? t : badRequest("記録の種類が正しくありません"));
function badRequest(msg) {
  throw new HttpError(400, msg);
}

// 送られてきた1件を検査して、保存する項目だけにする
async function validateEntry(type, body, me) {
  const amount = Math.round(Number(body.amount));
  // 支出はマイナス（返品・返金）も入れられる。立替・収入はプラスだけ
  const okAmount = Number.isFinite(amount) && amount !== 0 && Math.abs(amount) <= 10_000_000 && (type === "expense" || amount > 0);
  if (!okAmount) throw new HttpError(400, "金額を入れてください");
  const date = /^\d{4}-\d{2}-\d{2}$/.test(body.date ?? "") ? body.date : todayJst();
  const memo = String(body.memo ?? "").slice(0, 100);
  if (type === "income") {
    if (!me.admin) throw new HttpError(403, "収入はパパだけが入れられます");
    const lines = (await incomeFor(date.slice(0, 4))).lines;
    if (!lines.some((l) => l.id === body.lineId)) throw new HttpError(400, "収入の種類を選んでください");
    return { amount, lineId: body.lineId, memo, date };
  }
  const ix = treeIndex(await loadTree());
  const categoryId = body.categoryId;
  if (!ix.activeCat(categoryId)) throw new HttpError(400, "分類を選んでください");
  // 費目（中項目）は分類に属するものだけ。送られてこなければ分類のいつもの費目にする
  let subId = body.subId ?? null;
  if (subId != null && !ix.isSub(categoryId, subId)) throw new HttpError(400, "費目を選び直してください");
  subId ??= ix.defaultSub(categoryId);
  if (body.payment != null && !isPayment(body.payment)) throw new HttpError(400, "支払方法を選び直してください");
  const payment = body.payment ?? null;
  if (type === "advance") {
    const dir = body.dir === "back" ? "back" : "out"; // out=立て替えた、back=返ってきた
    return { amount, dir, categoryId, subId, payment, memo, date };
  }
  return { amount, categoryId, subId, payment, memo, date };
}

// 費目の学習: メモ（店名）とレシートで読んだ店名を、選んだ分類・費目と結びつけて覚える（収入はしない）
async function learn(type, entry, shop, me) {
  if (type === "income") return;
  const keys = new Set([shopKey(entry.memo), shopKey(shop)].filter((k) => k.length >= 2));
  for (const key of keys) await store.learnRule(key, entry.categoryId, entry.subId, me.id);
}

// 収入を1件入れた・直した・消したときに、その月の収入の実績（年間の表）に足し引きする。0以下になったら未入力に戻す
// 以前に支出として入った「立替払い」を立替に移す（月を開いたとき。id・作成日時・取り込みの印はそのまま）
async function moveAdvanceExpenses(month) {
  for (const e of await store.listExpenses(month)) {
    if (!isAdvanceSub(e.categoryId, e.subId)) continue;
    await store.deleteRecord(month, PREFIX.expense, e);
    await store.putRecord(month, PREFIX.advance, { ...e, type: "advance", dir: e.amount < 0 ? "back" : "out", amount: Math.abs(e.amount) });
  }
}

async function bumpIncome(date, lineId, delta, me) {
  const y = date.slice(0, 4);
  const mi = Number(date.slice(5, 7)) - 1;
  const doc = (await store.getDoc(`YEAR#${y}`, "INCOME")) ?? { lines: (await incomeFor(y)).lines };
  const l = doc.lines.find((x) => x.id === lineId);
  if (!l) return; // 行を消したあと
  const v = (l.actual[mi] ?? 0) + delta;
  l.actual[mi] = v > 0 ? v : null;
  await store.putDoc(`YEAR#${y}`, "INCOME", { ...doc, updatedAt: new Date().toISOString(), updatedBy: me.id });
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
    return { id, name, icon: [...String(c.icon ?? "")].slice(0, 2).join(""), group: "living", budget, note: String(c.note ?? "").slice(0, 60) };
  });
}

// 固定費の予算 { "分類id/費目id": 円 }（無ければ undefined）
function validateFixed(obj) {
  if (obj == null) return undefined;
  if (typeof obj !== "object" || Array.isArray(obj) || Object.keys(obj).length > 100) throw new HttpError(400, "固定費の予算が正しくありません");
  return Object.fromEntries(
    Object.entries(obj).map(([key, v]) => {
      const n = Math.round(Number(v));
      if (!/^[\w-]+\/.{1,40}$/.test(key) || !Number.isFinite(n) || n < 0 || n > 100_000_000) throw new HttpError(400, "固定費の予算が正しくありません");
      return [key, n];
    })
  );
}

// ---------------- 分類・費目、臨時費、収入 ----------------
async function loadTree() {
  // 実績の無い費目を外す前に保存された一覧も、読むときに外す（設定画面で保存すると pruned 付きで残る）
  return upgradeKinds(pruneTree(await store.getDoc("SETTINGS", "TREE"))) ?? defaultTree();
}

// 送られてきた分類・費目を検査する。前の一覧にあって送られてこなかったものは「削除」として残す（過去の支出の名前を出すため）
function validateTree(input, prev) {
  if (!Array.isArray(input?.cats) || input.cats.length > 40) throw new HttpError(400, "分類が正しくありません");
  const prevCats = new Map(prev.cats.map((c) => [c.id, c]));
  const name20 = (v, what) => {
    const n = String(v ?? "").trim().slice(0, 20);
    if (!n) throw new HttpError(400, `${what}の名前を入れてください`);
    return n;
  };
  const seenCats = new Set();
  const cats = input.cats.map((c) => {
    const old = prevCats.get(c.id);
    const id = old && !seenCats.has(c.id) ? c.id : `c-${randomUUID().slice(0, 6)}`;
    seenCats.add(id);
    const name = name20(c.name, "分類");
    if (!Array.isArray(c.subs) || c.subs.length > 40) throw new HttpError(400, `「${name}」の費目が正しくありません`);
    const oldSubs = new Map((old?.subs ?? []).map((x) => [x.id, x]));
    const seenSubs = new Set();
    const subs = c.subs.map((x) => {
      const sid = oldSubs.has(x.id) && !seenSubs.has(x.id) ? x.id : `n-${randomUUID().slice(0, 6)}`;
      seenSubs.add(sid);
      const kind = isKind(x.kind) ? x.kind : "living";
      return { id: sid, name: name20(x.name, "費目"), kind, ...(x.deleted ? { deleted: true } : {}) };
    });
    // 前にあって送られてこなかった費目は、削除済みとして残す
    for (const x of old?.subs ?? []) if (!seenSubs.has(x.id)) subs.push({ ...x, deleted: true });
    const live = subs.filter((x) => !x.deleted);
    if (!c.deleted && !live.length) throw new HttpError(400, `「${name}」に費目を1つ以上入れてください`);
    const dup = live.find((x, i) => live.findIndex((y) => y.name === x.name) !== i);
    if (dup) throw new HttpError(400, `「${name}」に同じ名前の費目「${dup.name}」が2つあります`);
    return { id, name, icon: [...String(c.icon ?? "")].slice(0, 2).join("") || "📁", main: old?.main ?? live[0]?.id, subs, ...(c.deleted ? { deleted: true } : {}) };
  });
  for (const c of prev.cats) if (!seenCats.has(c.id)) cats.push({ ...c, deleted: true });
  const live = cats.filter((c) => !c.deleted);
  if (!live.length) throw new HttpError(400, "分類を1つ以上残してください");
  const dup = live.find((c, i) => live.findIndex((x) => x.name === c.name) !== i);
  if (dup) throw new HttpError(400, `同じ名前の分類「${dup.name}」が2つあります`);
  return { v: 1, pruned: true, kindsV: KINDS_VERSION, cats }; // 設定画面で選んだ区分をそのまま残す
}

// 臨時費の年間予算。まだ無い年は前の年の予定をそのまま使う（保存はしない。パパが保存したときに作る）
async function specialFor(year) {
  const own = await store.getDoc(`YEAR#${year}`, "SPECIAL");
  const doc = own ?? (await store.getDoc(`YEAR#${Number(year) - 1}`, "SPECIAL"));
  return { plan: doc?.plan ?? {}, notes: doc?.notes ?? {}, copiedFrom: own || !doc ? null : String(Number(year) - 1) };
}

// 収入の予定と実績。まだ無い年は前の年の行と予定をコピー（実績は空）
async function incomeFor(year) {
  const doc = await store.getDoc(`YEAR#${year}`, "INCOME");
  if (doc) return { lines: doc.lines };
  const prev = await store.getDoc(`YEAR#${Number(year) - 1}`, "INCOME");
  const lines = prev?.lines.map((l) => ({ ...l, actual: Array(12).fill(null) })) ?? DEFAULT_INCOME.map((l) => ({ ...l, plan: Array(12).fill(0), actual: Array(12).fill(null) }));
  return { lines };
}

// 12か月分の金額（0以上の整数）。allowNull なら未入力（null）も許す
function twelve(arr, allowNull) {
  if (!Array.isArray(arr) || arr.length !== 12) throw new HttpError(400, "12か月分の金額が正しくありません");
  return arr.map((v) => {
    if (allowNull && (v === null || v === "")) return null;
    const n = Math.round(Number(v));
    if (!Number.isFinite(n) || n < 0 || n > 100_000_000) throw new HttpError(400, "金額が正しくありません");
    return n;
  });
}

// "分類id/費目id"（費目idに / は入らない。分類idは英数字）
function splitKey(key) {
  const i = key.indexOf("/");
  return i < 0 ? [key, ""] : [key.slice(0, i), key.slice(i + 1)];
}

function yearParam(y) {
  if (!/^\d{4}$/.test(String(y ?? ""))) throw new HttpError(400, "年が正しくありません");
  return String(y);
}

// 予算を勝手に作らずに読む: その月が無ければ前の月々をさかのぼって使う（まだ使い始める前の月は null）
async function peekBudgets(months) {
  const stored = await Promise.all(months.map((m) => store.getBudget(m)));
  let carry = null;
  for (let i = 1, m = prevMonth(months[0]); i <= 6 && !stored[0] && !carry; i++, m = prevMonth(m)) carry = await store.getBudget(m);
  return stored.map((b) => (carry = migrateBudget(b) ?? carry));
}

async function yearReport(year, me) {
  const months = Array.from({ length: 12 }, (_, i) => `${year}-${String(i + 1).padStart(2, "0")}`);
  const [tree, budgets, expenses, special, income] = await Promise.all([
    loadTree(),
    peekBudgets(months),
    Promise.all(months.map((m) => store.listExpenses(m))),
    specialFor(year),
    me.admin ? incomeFor(year) : null,
  ]);
  const ix = treeIndex(tree);
  const thisMonth = todayJst().slice(0, 7);
  const specialActual = {};
  const rows = months.map((m, i) => {
    const budget = normalizeBudget(budgets[i], ix);
    const daily = budgetTotal(budget);
    const k = splitByKind(expenses[i].map(migrateExpense), ix);
    for (const [key, v] of Object.entries(k.special)) (specialActual[key] ??= Array(12).fill(0))[i] += v;
    const started = m <= thisMonth;
    const specialPlan = Object.values(special.plan).reduce((a, arr) => a + (arr[i] ?? 0), 0);
    const row = {
      month: m,
      started,
      hasBudget: Boolean(budget),
      // 投資は予算を立てない（実績だけ）
      budget: { daily, fixed: fixedBudgetTotal(budget), special: specialPlan, invest: 0 },
      actual: { daily: k.livingTotal, fixed: k.fixedTotal, special: k.specialTotal, invest: k.investTotal },
      count: expenses[i].length,
    };
    if (income) {
      row.budget.income = income.lines.reduce((a, l) => a + (l.plan[i] ?? 0), 0);
      const entered = income.lines.filter((l) => l.actual[i] != null);
      row.actual.income = entered.length ? entered.reduce((a, l) => a + l.actual[i], 0) : null;
    }
    return row;
  });
  // 臨時費: 予算か実績がある費目ごと（分類・費目の名前つき）
  const keys = new Set([...Object.keys(special.plan), ...Object.keys(specialActual)]);
  const items = [...keys].map((key) => {
    const [cid, sid] = splitKey(key);
    const c = ix.cat(cid);
    return { key, catName: c?.name ?? "削除された分類", icon: c?.icon ?? "❓", name: ix.subName(cid, sid) || "（費目なし）", plan: special.plan[key] ?? Array(12).fill(0), actual: specialActual[key] ?? Array(12).fill(0), note: special.notes[key] ?? "" };
  });
  return { year, months: rows, special: items, ...(income ? { income: income.lines } : {}) };
}

// ---------------- 取り込み（マネーフォワードの明細） ----------------
const str = (v, n) => String(v ?? "").slice(0, n);

// ---------------- カード利用通知メールの取り込み（確認待ち → パパが確認して反映） ----------------
// メールはすぐには支出にせず、確認待ちの一覧（CARD/QUEUE）に入れる。パパが確認画面で
// 「自動の突合（同じ明細が入力済みか）」を見て、登録する・登録しない を決めてから反映する。
// 二重にしない: 一度読んだメール（id）は月ごとの SEEN に覚えて二度と一覧に入れない。
const QUEUE_KEEP_DAYS = 45; // 反映・見送りした行を一覧に残す日数（戻せる期間）

async function loadQueue() {
  return (await store.getDoc("CARD", "QUEUE")) ?? { items: [] };
}
async function saveQueue(q) {
  const limit = new Date(Date.now() - QUEUE_KEEP_DAYS * 864e5).toISOString();
  const items = q.items.filter((x) => x.status === "pending" || (x.doneAt ?? x.receivedAt) >= limit).slice(-1500);
  await store.putDoc("CARD", "QUEUE", { items });
}

async function receiveCardMails(body) {
  const mails = Array.isArray(body.mails) ? body.mails.slice(0, 60) : badRequest("mails がありません");
  const by = MEMBERS[body.by] ? body.by : "husband";
  const ix = treeIndex(await loadTree());
  const rules = (await store.listRules()).map(migrateRule);
  const catIds = ix.cats.filter((c) => c.subs.some((s) => s.kind !== "invest")).map((c) => c.id);
  const fallback = ix.activeCat("other") ? "other" : catIds[0];
  const result = { queued: 0, already: 0, unread: 0 };
  const seenDocs = new Map();
  const seenOf = async (month) => {
    if (!seenDocs.has(month)) seenDocs.set(month, { ids: new Set((await store.getDoc(`CARD#${month}`, "SEEN"))?.ids ?? []), dirty: false });
    return seenDocs.get(month);
  };
  const queue = await loadQueue();
  const unread = [];
  for (const m of mails) {
    const mailId = str(m?.id, 100);
    if (!mailId) continue;
    const list = parseCardMail({ subject: str(m.subject, 300), body: str(m.body, 20000) });
    if (!list.length) {
      result.unread++;
      unread.push({ at: str(m.at, 30), subject: str(m.subject, 80) });
      continue;
    }
    for (const [i, x] of list.entries()) {
      const id = "card-" + createHash("sha256").update(`${mailId}#${i}`).digest("hex").slice(0, 16);
      const seen = await seenOf(x.date.slice(0, 7));
      if (seen.ids.has(id)) {
        result.already++;
        continue;
      }
      seen.ids.add(id);
      seen.dirty = true;
      // 費目の案: 学習したお店 → よくあるお店。分からなければ「その他」（確認画面で選び直す）
      const g = guessCategory({ shop: x.shop, text: "" }, rules, catIds);
      const categoryId = g && ix.activeCat(g.categoryId) ? g.categoryId : fallback;
      const subId = g?.subId && ix.isSub(categoryId, g.subId) ? g.subId : !g && ix.isSub(categoryId, "雑費") ? "雑費" : ix.defaultSub(categoryId);
      queue.items.push({ id, date: x.date, shop: x.shop, amount: x.amount, by, categoryId, subId, guessed: Boolean(g), status: "pending", receivedAt: new Date().toISOString() });
      result.queued++;
    }
  }
  if (result.queued) await saveQueue(queue);
  for (const [month, s] of seenDocs) if (s.dirty) await store.putDoc(`CARD#${month}`, "SEEN", { ids: [...s.ids].slice(-3000) });
  const prev = (await store.getDoc("CARD", "STATUS")) ?? {};
  await store.putDoc("CARD", "STATUS", {
    lastAt: new Date().toISOString(),
    lastQueuedAt: result.queued ? new Date().toISOString() : prev.lastQueuedAt ?? null,
    total: (prev.total ?? 0) + result.queued,
    unread: [...unread, ...(prev.unread ?? [])].slice(0, 5),
  });
  return result;
}

// ---- ETCの利用明細（ETC利用照会サービス） ----
const ETC_SHOP = "ETC高速"; // 費目はこの名前で覚える（区間ごとには覚えない）
const etcShop = (r) => `${ETC_SHOP} ${[r.from, r.to].filter(Boolean).join("→")}`.trim().slice(0, 60);
let etcFetch = fetchMeisai;
export const setEtcFetchForTest = (f) => (etcFetch = f);

async function etcState() {
  const login = await store.getDoc("ETC", "LOGIN");
  return { registered: Boolean(login), status: (await store.getDoc("ETC", "STATUS")) ?? null, schedule: process.env.REMINDER_SCHEDULE === "on" };
}

// 明細を取りに行って確認待ちに入れる。金額が「確認中」から「確定」で変わったら、登録したあとでも直す
export async function syncEtc({ auto }) {
  const login = await store.getDoc("ETC", "LOGIN");
  if (!login) {
    if (auto) return { skipped: "not registered" };
    badRequest("先にユーザーIDとパスワードを登録してください");
  }
  const prev = (await store.getDoc("ETC", "STATUS")) ?? {};
  // ID・パスワード違いのまま何度も試すとロックされかねないので、入れ直すまで自動では試さない
  if (auto && prev.error?.kind === "auth") return { skipped: "auth" };
  const now = new Date().toISOString();
  const cred = decryptSecret(login.secret);
  let rows, error;
  if (!cred) error = { kind: "auth", message: "合言葉が変わったため、保存したログイン情報を読めません。もう一度入れてください" };
  else {
    try {
      // 金額が確定するのは翌月12日ごろまでなので、月の前半は前の月も見る
      rows = await etcFetch({ ...cred, prevMonth: Number(todayJst().slice(8, 10)) <= 15 });
    } catch (e) {
      error = { kind: e.kind ?? "unknown", message: e.kind ? e.message : "ETCの明細を読み込めませんでした", skeleton: e.skeleton ?? null };
      console.warn(`ETCの明細を取れませんでした: ${error.kind}`); // 明細の中身はログに出さない
    }
  }
  if (error) {
    const fails = (prev.fails ?? 0) + 1;
    await store.putDoc("ETC", "STATUS", { ...prev, triedAt: now, fails, error });
    // 一時的に止まっているだけのことが多いので、知らせるのは入れ直しが必要なときと、3回続いたときだけ
    if (auto && (error.kind === "auth" || fails === 3)) await pushTo("husband", { title: "🛣️ ETCの明細を取れませんでした", body: error.message, url: "/?open=card", tag: "etc" });
    return { error: error.kind };
  }
  const r = await receiveEtc(rows);
  await store.putDoc("ETC", "STATUS", { triedAt: now, okAt: now, fails: 0, error: null, read: rows.length, total: (prev.total ?? 0) + r.queued.length });
  if (auto && r.queued.length) {
    const sum = r.queued.reduce((a, x) => a + x.amount, 0);
    await pushTo("husband", {
      title: `🛣️ ETC ¥${sum.toLocaleString("ja-JP")}`,
      body: `${r.queued.length === 1 ? r.queued[0].shop : `${r.queued.length}件の利用`}が確認待ちです`,
      url: "/?open=card",
      tag: "etc",
    });
  }
  return { queued: r.queued.length, updated: r.updated };
}

async function receiveEtc(rows) {
  const ix = treeIndex(await loadTree());
  const rules = (await store.listRules()).map(migrateRule);
  const catIds = ix.cats.filter((c) => c.subs.some((s) => s.kind !== "invest")).map((c) => c.id);
  const queue = await loadQueue();
  const byId = new Map(queue.items.map((x) => [x.id, x]));
  const seen = new Map();
  const queued = [];
  let updated = 0;
  let dirty = false;
  for (const r of rows) {
    // 取扱番号は確定で変わることがあるので、出口の日時・出口・カードで見分ける
    const id = "etc-" + createHash("sha256").update([r.date, r.time, r.to, r.card].join("|")).digest("hex").slice(0, 16);
    const month = r.date.slice(0, 7);
    if (!seen.has(month)) seen.set(month, { ids: new Set((await store.getDoc(`CARD#${month}`, "SEEN"))?.ids ?? []), dirty: false });
    const s = seen.get(month);
    const old = byId.get(id);
    if (old && old.amount !== r.amount) {
      if (old.status === "added") await fixEtcAmount(old, r.amount);
      old.amount = r.amount;
      dirty = true;
      updated++;
    }
    if (s.ids.has(id) || old || r.amount <= 0) continue;
    s.ids.add(id);
    s.dirty = true;
    const g = guessCategory({ shop: ETC_SHOP, text: "" }, rules, catIds);
    const ok = g && ix.activeCat(g.categoryId) && ix.isSub(g.categoryId, g.subId);
    const categoryId = ok ? g.categoryId : ix.activeCat("other") ? "other" : catIds[0];
    const item = { id, date: r.date, shop: etcShop(r), learnAs: ETC_SHOP, amount: r.amount, by: "husband", categoryId, subId: ok ? g.subId : ix.defaultSub(categoryId), guessed: Boolean(ok), status: "pending", receivedAt: new Date().toISOString() };
    queue.items.push(item);
    queued.push(item);
    dirty = true;
  }
  if (dirty) await saveQueue(queue);
  for (const [month, s] of seen) if (s.dirty) await store.putDoc(`CARD#${month}`, "SEEN", { ids: [...s.ids].slice(-3000) });
  return { queued, updated };
}

// 登録した支出の金額を確定額に直す。履歴で金額を直していたら、そちらを残す
async function fixEtcAmount(item, amount) {
  const month = (item.entryDate ?? item.date).slice(0, 7);
  for (const prefix of [PREFIX.expense, PREFIX.advance]) {
    const e = (await store.listRecords(month, prefix)).find((x) => x.id === item.id);
    if (e && e.amount === item.amount) await store.putRecord(month, prefix, { ...e, amount });
  }
}

const dayDiff = (a, b) => Math.abs(Date.parse(a) - Date.parse(b)) / 864e5;
const monthsAround = (date) => [...new Set([-3, 0, 3].map((d) => new Date(Date.parse(date) + d * 864e5).toISOString().slice(0, 7)))];

// 自動の突合: 確認待ちの明細ごとに、すでにある支出・立替から「同じ明細」を探す（金額が同じものだけ）
//   same … 同じ日・同じ金額 → 登録しない を勧める
//   near … 3日以内・同じ金額（入力した日がずれた・店名が似ている）→ 登録しない を勧める（人が判断）
//   none … 見つからない → 登録する を勧める
// 1件の入力は1件の明細にしか当てない。お店の名前がメモに入っていれば優先する
async function matchQueue(pending) {
  const cache = new Map();
  const recordsOf = async (month) => {
    if (!cache.has(month)) {
      const [ex, adv] = await Promise.all([store.listExpenses(month), store.listRecords(month, PREFIX.advance)]);
      cache.set(month, [...ex.map((e) => ({ ...e, type: "expense" })), ...adv.map((e) => ({ ...e, type: "advance", amount: e.dir === "back" ? -e.amount : e.amount }))]);
    }
    return cache.get(month);
  };
  const used = new Set();
  const out = [];
  for (const c of [...pending].sort((a, b) => (a.date < b.date ? -1 : 1))) {
    const pool = (await Promise.all(monthsAround(c.date).map(recordsOf))).flat();
    const key = shopKey(c.shop);
    const scored = pool
      .filter((e) => !used.has(e.id) && e.id !== c.id && e.amount === c.amount && e.date && dayDiff(e.date, c.date) <= 3)
      .map((e) => {
        const mk = shopKey(e.memo);
        const shopHit = key.length >= 2 && mk.length >= 2 && (mk.includes(key) || key.includes(mk));
        return { e, score: (e.date === c.date ? 10 : 5 - dayDiff(e.date, c.date)) + (shopHit ? 3 : 0) };
      })
      .sort((a, b) => b.score - a.score);
    const hit = scored[0]?.e;
    if (hit) used.add(hit.id);
    out.push({
      ...c,
      match: hit ? (hit.date === c.date ? "same" : "near") : "none",
      target: hit ? { id: hit.id, type: hit.type, date: hit.date, amount: hit.amount, categoryId: hit.categoryId, subId: hit.subId, payment: hit.payment ?? null, memo: hit.memo ?? "", by: hit.by, src: hit.src ?? null } : null,
    });
  }
  return out;
}

async function cardReview(q) {
  const queue = await loadQueue();
  const pending = await matchQueue(queue.items.filter((x) => x.status === "pending"));
  const done = queue.items.filter((x) => x.status !== "pending").sort((a, b) => ((a.doneAt ?? "") < (b.doneAt ?? "") ? 1 : -1)).slice(0, 50);
  return { pending, done, status: (await store.getDoc("CARD", "STATUS")) ?? null };
}

// 確認画面の決定を反映する。items: [{ id, action: "add" | "skip" | "undo", categoryId, subId, date, memo }]
//   add  … 支出（支払方法=カード、src=card）として登録。立替払いの費目なら立替に
//          date・memo を送れば、その日付・メモで登録する（無ければ明細の日付・お店の名前）
//   skip … 登録しない（同じ明細がある）。同じ明細の支払方法が空ならカードにする
//          入力済みの支出（ママの入力も）を直せる: date … 日付、categoryId/subId … 費目
//          （fixDate: true は date=カードの日付 と同じ。以前の画面用）
//   undo … 反映・見送りを取り消して確認待ちに戻す（登録した支出は消す）
async function applyCardReview(body, me) {
  const list = Array.isArray(body.items) ? body.items.slice(0, 200) : badRequest("items がありません");
  const queue = await loadQueue();
  const byId = new Map(queue.items.map((x) => [x.id, x]));
  const ix = treeIndex(await loadTree());
  const result = { added: 0, skipped: 0, undone: 0 };
  for (const a of list) {
    const c = byId.get(a?.id);
    if (!c) continue;
    if (a.action === "undo") {
      if (c.status === "pending") continue;
      if (c.status === "added") {
        const month = (c.entryDate ?? c.date).slice(0, 7);
        for (const prefix of [PREFIX.expense, PREFIX.advance]) {
          const old = (await store.listRecords(month, prefix)).find((x) => x.id === c.id);
          if (old) await store.deleteRecord(month, prefix, old);
        }
      }
      if (c.status === "skipped" && c.linkedTo && (c.paySet || c.dateFixedFrom || c.catFixedFrom)) {
        let t = await findNearExpense(c.linkedTo, c.fixedTo ?? c.date);
        if (t && c.paySet && t.payment === "card") t = { ...t, payment: null };
        // 直したあとで履歴から別の費目に変えていたら、そちらを残す
        if (t && c.catFixedFrom && t.categoryId === c.categoryId && t.subId === c.subId) t = { ...t, ...c.catFixedFrom };
        if (t && c.dateFixedFrom && t.date === (c.fixedTo ?? c.date)) await moveExpense(t, c.dateFixedFrom);
        else if (t) await store.putExpense(t.date.slice(0, 7), t);
      }
      Object.assign(c, { status: "pending", doneAt: null, doneBy: null, linkedTo: null, paySet: false, dateFixedFrom: null, catFixedFrom: null, fixedTo: null, entryDate: null, entryMemo: null });
      result.undone++;
      continue;
    }
    if (c.status !== "pending") continue;
    if (a.action === "skip") {
      const t = a.targetId ? await findNearExpense(a.targetId, c.date) : null;
      const setPay = Boolean(t && t.payment == null);
      // 日付: マネーフォワードの取り込み明細は、再取り込みで二重にならないよう同じ月の中でだけ直す
      const want = okEntryDate(a.date, c.date) ? a.date : a.fixDate === true ? c.date : null;
      const fix = Boolean(t && want && t.date !== want && (t.src !== "mf" || t.date.slice(0, 7) === want.slice(0, 7)));
      // 費目: ふつうの分類の費目だけ（立替・投資への付け替えは履歴から）
      const cat = t && a.categoryId && ix.activeCat(a.categoryId) && ix.isSub(a.categoryId, a.subId) && !isAdvanceSub(a.categoryId, a.subId) && (a.categoryId !== t.categoryId || a.subId !== t.subId) ? { categoryId: a.categoryId, subId: a.subId } : null;
      if (t && (fix || cat || setPay)) {
        const next = { ...t, ...(setPay ? { payment: "card" } : {}), ...(cat ?? {}) };
        if (fix) await moveExpense(next, want);
        else await store.putExpense(t.date.slice(0, 7), next);
      }
      if (cat) await learn("expense", { ...cat, memo: c.learnAs ?? c.shop }, null, me);
      Object.assign(c, {
        status: "skipped",
        linkedTo: t?.id ?? a.targetId ?? null,
        paySet: setPay,
        dateFixedFrom: fix ? t.date : null,
        fixedTo: fix ? want : null,
        catFixedFrom: cat ? { categoryId: t.categoryId, subId: t.subId } : null,
        ...(cat ?? {}),
        doneAt: new Date().toISOString(),
        doneBy: me.id,
      });
      result.skipped++;
      continue;
    }
    if (a.action !== "add") badRequest("action が正しくありません");
    // 立替は設定で費目を消していても選べる（支出でも収入でもない記録として残す）
    const adv = isAdvanceSub(a.categoryId, a.subId);
    const categoryId = adv || ix.activeCat(a.categoryId) ? a.categoryId : c.categoryId;
    if (!adv && !ix.activeCat(categoryId)) badRequest("分類を選び直してください");
    const subId = adv ? a.subId : a.subId != null && ix.isSub(categoryId, a.subId) ? a.subId : categoryId === c.categoryId && ix.isSub(categoryId, c.subId) ? c.subId : ix.defaultSub(categoryId);
    // 日付は直せる（利用通知の日付と実際の日付がずれることがある）。明細の日付から前後60日まで
    const date = okEntryDate(a.date, c.date) ? a.date : c.date;
    const memo = a.memo == null ? c.shop : String(a.memo).trim().slice(0, 100);
    const month = date.slice(0, 7);
    await budgetFor(month);
    const e = { id: c.id, amount: c.amount, categoryId, subId, payment: "card", memo, date, by: c.by, createdAt: new Date().toISOString(), src: "card" };
    if (isAdvanceSub(categoryId, subId)) await store.putRecord(month, PREFIX.advance, { ...e, type: "advance", dir: e.amount < 0 ? "back" : "out", amount: Math.abs(e.amount) });
    else await store.putExpense(month, e);
    // 選び直した費目は、お店の名前と結びつけて覚える（次からの案になる）
    if (categoryId !== c.categoryId || subId !== c.subId || !c.guessed) await learn("expense", { categoryId, subId, memo: c.learnAs ?? c.shop }, null, me);
    Object.assign(c, { status: "added", categoryId, subId, entryDate: date, entryMemo: memo, doneAt: new Date().toISOString(), doneBy: me.id });
    result.added++;
  }
  await saveQueue(queue);
  return { ...result, ...(await cardReview()) };
}

// カードの明細に当たった支出を探す（突合は前後3日なので、月をまたぐことがある）
async function findNearExpense(id, date) {
  const months = [...new Set([-3, 0, 3].map((n) => new Date(Date.parse(`${date}T00:00:00Z`) + n * 86400_000).toISOString().slice(0, 7)))];
  for (const m of months) {
    const t = (await store.listExpenses(m)).find((x) => x.id === id);
    if (t) return t;
  }
  return null;
}
// 支出の日付を変える（月が変わるなら、その月へ移す）
async function moveExpense(t, date) {
  const from = t.date.slice(0, 7);
  const to = date.slice(0, 7);
  if (from !== to) {
    await budgetFor(to);
    await store.deleteExpense(from, t.id);
  }
  await store.putExpense(to, { ...t, date });
}

function okEntryDate(v, base) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(v ?? "")) return false;
  const t = Date.parse(`${v}T00:00:00Z`);
  return Number.isFinite(t) && new Date(t).toISOString().slice(0, 10) === v && Math.abs(t - Date.parse(`${base}T00:00:00Z`)) <= 60 * 86400_000;
}

// ---- 毎月の支払い ----
async function recurItems() {
  return (await store.getDoc("SETTINGS", "RECUR"))?.items ?? [];
}
async function recurDone(months) {
  const docs = await Promise.all(months.map((m) => store.getDoc(`MONTH#${m}`, "RECUR")));
  return Object.fromEntries(months.map((m, i) => [m, docs[i] ?? { done: {} }]));
}
async function dueNow(items) {
  const today = todayJst();
  const month = today.slice(0, 7);
  const done = await recurDone([prevMonth(month), month, shiftMonth(month, 1)]);
  return { due: duePayments(items ?? (await recurItems()), done, today, prevMonth, (m) => shiftMonth(m, 1)), done };
}
// ホームのお知らせ用: 登録待ちの件数と名前
async function recurDue() {
  const items = await recurItems();
  if (!items.length) return null;
  const { due } = await dueNow(items);
  return due.length ? { count: due.length, names: due.slice(0, 3).map((x) => x.name) } : null;
}

async function recurringState(me) {
  const items = await recurItems();
  const { due, done } = await dueNow(items);
  const month = todayJst().slice(0, 7);
  const byId = new Map(items.map((x) => [x.id, x]));
  // この月と前の月に登録・見送りしたもの（取り消せるように）
  const history = Object.entries(done)
    .flatMap(([m, d]) => Object.entries(d.done ?? {}).map(([id, x]) => ({ itemId: id, month: m, name: byId.get(id)?.name ?? x.name ?? "（消した支払い）", ...x })))
    .sort((a, b) => (a.at < b.at ? 1 : -1));
  const push = (await store.getDoc("SETTINGS", `PUSH#${me.id}`)) ?? { subs: [] };
  return {
    items,
    due,
    history,
    month,
    push: { publicKey: (await vapidKeys()).publicKey, devices: push.subs.map((x) => ({ endpoint: x.endpoint, device: x.device, at: x.at })) },
    // 毎朝の通知の仕組み（EventBridge）があるか。無ければアプリを開いたときのお知らせだけ
    schedule: process.env.REMINDER_SCHEDULE === "on",
  };
}

async function payRecurring(body, me) {
  const items = await recurItems();
  const it = items.find((x) => x.id === body.itemId);
  const month = /^\d{4}-(0[1-9]|1[0-2])$/.test(body.month ?? "") ? body.month : badRequest("月が正しくありません");
  const doc = (await store.getDoc(`MONTH#${month}`, "RECUR")) ?? { done: {} };
  const cur = doc.done[body.itemId];
  if (body.action === "undo") {
    if (!cur) return;
    if (cur.status === "added" && cur.entryId) {
      if (cur.type === "advance") {
        const old = (await store.listRecords(cur.entryMonth ?? month, PREFIX.advance)).find((x) => x.id === cur.entryId);
        if (old) await store.deleteRecord(cur.entryMonth ?? month, PREFIX.advance, old);
      } else await store.deleteExpense(cur.entryMonth ?? month, cur.entryId);
    }
    delete doc.done[body.itemId];
    await store.putDoc(`MONTH#${month}`, "RECUR", doc);
    return;
  }
  if (!it) throw new HttpError(404, "その支払いは見つかりません。画面を開き直してください");
  if (cur) throw new HttpError(409, `${it.name}はこの月の分を登録済みです`);
  if (body.action === "skip") {
    doc.done[it.id] = { status: "skipped", name: it.name, at: new Date().toISOString(), by: me.id };
    await store.putDoc(`MONTH#${month}`, "RECUR", doc);
    return;
  }
  if (body.action !== "add") badRequest("action が正しくありません");
  const date = /^\d{4}-\d{2}-\d{2}$/.test(body.date ?? "") ? body.date : null;
  // 日付は支払日（土日祝でずれた日。前後の月にずれることもある）。支払わない月なら、その月の1日
  const entry = await validateEntry("expense", { amount: body.amount ?? it.amount, categoryId: it.categoryId, subId: it.subId, payment: it.payment, memo: it.name, date: date ?? dueDate(it, month) ?? `${month}-01` }, me);
  const entryMonth = entry.date.slice(0, 7); // 支出を入れる月（ずれて前後の月になることがある）
  await budgetFor(entryMonth);
  const e = { id: newId(), ...entry, by: me.id, createdAt: new Date().toISOString(), src: "recur", recurId: it.id };
  let type = "expense";
  if (isAdvanceSub(e.categoryId, e.subId)) {
    type = "advance";
    await store.putRecord(entryMonth, PREFIX.advance, { ...e, type, dir: "out" });
  } else await store.putExpense(entryMonth, e);
  doc.done[it.id] = { status: "added", entryId: e.id, entryMonth, type, amount: e.amount, date: e.date, name: it.name, at: e.createdAt, by: me.id };
  await store.putDoc(`MONTH#${month}`, "RECUR", doc);
}

// 通知の鍵（VAPID）。初めて使うときに作って保存する
async function vapidKeys() {
  const saved = await store.getDoc("SETTINGS", "VAPID");
  if (saved?.publicKey) return saved;
  const keys = newVapidKeys();
  await store.putDoc("SETTINGS", "VAPID", keys);
  return keys;
}

// その人の端末すべてに送る。もう使えない端末（アプリを消した・通知を切った）は一覧から外す
async function pushTo(memberId, message) {
  const doc = (await store.getDoc("SETTINGS", `PUSH#${memberId}`)) ?? { subs: [] };
  if (!doc.subs.length) return { devices: 0, sent: 0 };
  const keys = await vapidKeys();
  const subject = keys.subject ?? "https://example.invalid";
  let sent = 0;
  const gone = new Set();
  for (const sub of doc.subs) {
    try {
      const r = await sendPush(sub, message, keys, subject);
      if (r.ok) sent++;
      else {
        if (r.gone) gone.add(sub.endpoint);
        console.warn(`通知を送れませんでした: ${new URL(sub.endpoint).host} ${r.status}`);
      }
    } catch (err) {
      console.warn("通知を送れませんでした", err?.message);
    }
  }
  if (gone.size) await store.putDoc("SETTINGS", `PUSH#${memberId}`, { subs: doc.subs.filter((x) => !gone.has(x.endpoint)) });
  return { devices: doc.subs.length - gone.size, sent };
}

export async function sendReminders() {
  const items = await recurItems();
  if (!items.length) return { sent: 0, reason: "no items" };
  const { due } = await dueNow(items);
  const yenFmt = (n) => `¥${Math.round(n).toLocaleString("ja-JP")}`;
  const msg = reminderMessage(due, yenFmt);
  if (!msg) return { sent: 0, reason: "nothing due today", pending: due.length };
  const r = await pushTo("husband", msg);
  console.log(`毎月の支払いの通知: ${msg.title} → ${r.sent}/${r.devices}台`);
  return r;
}

function importRecords(list) {
  if (!Array.isArray(list) || list.length > 6000) throw new HttpError(400, "明細が多すぎます（1回6000件まで）");
  return list.map((r) => {
    const date = /^\d{4}-\d{2}-\d{2}$/.test(r?.date ?? "") ? r.date : null;
    const amount = Math.round(Number(r?.amount));
    if (!date || !Number.isFinite(amount) || Math.abs(amount) > 100_000_000 || !r.mfId) throw new HttpError(400, "明細の形が正しくありません");
    return { mfId: str(r.mfId, 80), date, calc: r.calc !== false, transfer: r.transfer === true, content: str(r.content, 100), amount, inst: str(r.inst, 60), major: str(r.major, 30), minor: str(r.minor, 30), memo: str(r.memo, 100) };
  });
}

async function runImport(body, me) {
  const step = body.step;
  if (!["check", "apply", "undo"].includes(step)) throw new HttpError(400, "step が正しくありません");
  const monthsWanted = Array.isArray(body.months) ? body.months.filter((m) => /^\d{4}-(0[1-9]|1[0-2])$/.test(m)) : null;
  if (step !== "check" && !monthsWanted?.length) throw new HttpError(400, "取り込む月を選んでください");
  if (step !== "check" && monthsWanted.length > 3) throw new HttpError(400, "一度に3か月までにしてください");

  if (step === "undo") {
    const out = [];
    for (const m of monthsWanted) {
      const mine = (await store.listExpenses(m)).filter((e) => e.src === "mf");
      await store.deleteExpenses(m, mine);
      // 取り込んだあとに立替へ直した明細も消す
      const adv = (await store.listRecords(m, PREFIX.advance)).filter((e) => e.src === "mf");
      for (const e of adv) await store.deleteRecord(m, PREFIX.advance, e);
      out.push({ month: m, deleted: mine.length + adv.length });
    }
    const incomeCleared = await undoIncome(monthsWanted, me);
    return { step, months: out, incomeCleared };
  }

  const ix = treeIndex(await loadTree());
  const plan = planImport(importRecords(body.records), ix);
  const byMonth = new Map();
  for (const x of plan.expenses) (byMonth.get(x.month) ?? byMonth.set(x.month, []).get(x.month)).push(x.item);
  const incomeMonths = new Set(plan.income.map((x) => x.month));
  const months = [...new Set([...byMonth.keys(), ...incomeMonths])].sort().filter((m) => !monthsWanted || monthsWanted.includes(m));

  if (step === "apply") {
    const out = [];
    for (const m of months) {
      const items = byMonth.get(m) ?? [];
      // 立替に直した明細（ADV#）も取り込み済みとして数える
      const have = new Set([...(await store.listExpenses(m)), ...(await store.listRecords(m, PREFIX.advance))].map((e) => e.id));
      const fresh = dropCardDup(items.filter((e) => !have.has(e.id)), await store.listExpenses(m));
      await store.putExpenses(m, fresh.filter((e) => e.type !== "advance"));
      for (const e of fresh.filter((e) => e.type === "advance")) await store.putRecord(m, PREFIX.advance, e);
      out.push({ month: m, added: fresh.length, skipped: items.length - fresh.length });
    }
    const income = body.income ? await applyIncome(plan.income.filter((x) => months.includes(x.month)), me) : [];
    return { step, months: out, income };
  }

  // 下見
  const rows = [];
  for (const m of months) {
    const items = byMonth.get(m) ?? [];
    const existing = await store.listExpenses(m);
    const have = new Set([...existing, ...(await store.listRecords(m, PREFIX.advance))].map((e) => e.id));
    const app = existing.filter((e) => e.src !== "mf" && e.src !== "card");
    const k = splitByKind(items, ix);
    rows.push({
      month: m,
      count: items.length,
      amount: items.reduce((a, e) => a + e.amount, 0),
      living: k.livingTotal,
      fixed: k.fixedTotal,
      special: k.specialTotal,
      invest: k.investTotal,
      already: items.filter((e) => have.has(e.id)).length,
      card: items.length - dropCardDup(items, existing).length,
      appCount: app.length,
      appAmount: app.reduce((a, e) => a + e.amount, 0),
    });
  }
  // 分類・費目ごとの件数と金額（どこに入るかの確認用）
  const subs = new Map();
  for (const { item: e } of plan.expenses) {
    if (monthsWanted && !monthsWanted.includes(e.date.slice(0, 7))) continue;
    const key = `${e.categoryId}/${e.subId}`;
    const s = subs.get(key) ?? { key, cat: ix.cat(e.categoryId)?.name, icon: ix.cat(e.categoryId)?.icon, sub: ix.subName(e.categoryId, e.subId), kind: ix.kindOf(e.categoryId, e.subId), hidden: !ix.isSub(e.categoryId, e.subId), count: 0, amount: 0 };
    s.count++;
    s.amount += e.amount;
    subs.set(key, s);
  }
  // 収入: 月ごと・行ごとの合計と、すでに実績が入っているか
  const income = [];
  for (const y of [...new Set([...incomeMonths].map((m) => m.slice(0, 4)))]) {
    const lines = (await incomeFor(y)).lines;
    for (const x of plan.income) {
      if (!x.month.startsWith(y) || (monthsWanted && !monthsWanted.includes(x.month))) continue;
      const l = pickIncomeLine(lines, x.line);
      const mi = Number(x.month.slice(5)) - 1;
      let row = income.find((r) => r.month === x.month && r.line === l?.id);
      if (!row) income.push((row = { month: x.month, line: l?.id ?? null, name: l?.name ?? "（収入の行がありません）", amount: 0, minors: {}, filled: l?.actual[mi] != null ? l.actual[mi] : null }));
      row.amount += x.amount;
      row.minors[x.minor] = (row.minors[x.minor] ?? 0) + x.amount;
    }
  }
  return {
    step,
    months: rows,
    subs: [...subs.values()].sort((a, b) => b.amount - a.amount),
    income: income.sort((a, b) => (a.month < b.month ? -1 : a.month > b.month ? 1 : 0)),
    skipped: plan.skipped,
    unknown: plan.unknown,
  };
}

// カード利用通知で自動で入った支出（src=card）と同じ日・同じ金額の明細は取り込まない（1件の通知につき1件だけ）
function dropCardDup(items, existing) {
  const left = existing.filter((e) => e.src === "card");
  return items.filter((e) => {
    if (e.type === "advance") return true;
    const i = left.findIndex((c) => c.date === e.date && c.amount === e.amount);
    if (i < 0) return true;
    left.splice(i, 1);
    return false;
  });
}

// 収入の行: MF の中項目に合う行（給与・賞与・家賃収入）→ 無ければ「その他の収入」→ 最後の行
function pickIncomeLine(lines, id) {
  return lines.find((l) => l.id === id) ?? lines.find((l) => l.id === "other") ?? lines.at(-1) ?? null;
}

// 収入の実績を、空の欄だけ埋める。埋めた欄は imported に覚えておく（取り消し用）
async function applyIncome(list, me) {
  const out = [];
  for (const y of [...new Set(list.map((x) => x.month.slice(0, 4)))]) {
    const doc = (await store.getDoc(`YEAR#${y}`, "INCOME")) ?? { lines: (await incomeFor(y)).lines };
    const imported = doc.imported ?? {};
    const sums = new Map();
    for (const x of list.filter((x) => x.month.startsWith(y))) {
      const l = pickIncomeLine(doc.lines, x.line);
      if (!l) continue;
      const key = `${l.id}|${Number(x.month.slice(5)) - 1}`;
      sums.set(key, (sums.get(key) ?? 0) + x.amount);
    }
    let changed = false;
    for (const [key, amount] of sums) {
      const [id, mi] = key.split("|");
      const l = doc.lines.find((x) => x.id === id);
      if (l.actual[mi] != null) {
        out.push({ month: `${y}-${String(Number(mi) + 1).padStart(2, "0")}`, line: l.name, amount, set: false });
        continue;
      }
      l.actual[mi] = Math.max(0, amount);
      (imported[id] ??= {})[mi] = l.actual[mi];
      changed = true;
      out.push({ month: `${y}-${String(Number(mi) + 1).padStart(2, "0")}`, line: l.name, amount, set: true });
    }
    if (changed) await store.putDoc(`YEAR#${y}`, "INCOME", { ...doc, imported, updatedAt: new Date().toISOString(), updatedBy: me.id });
  }
  return out;
}

// 取り込んだ収入の実績を消す（取り込んだあとに手で直した欄は残す）
async function undoIncome(months, me) {
  let n = 0;
  for (const y of [...new Set(months.map((m) => m.slice(0, 4)))]) {
    const doc = await store.getDoc(`YEAR#${y}`, "INCOME");
    if (!doc?.imported) continue;
    for (const m of months.filter((m) => m.startsWith(y))) {
      const mi = String(Number(m.slice(5)) - 1);
      for (const [id, cells] of Object.entries(doc.imported)) {
        if (!(mi in cells)) continue;
        const l = doc.lines.find((x) => x.id === id);
        if (l && l.actual[mi] === cells[mi]) (l.actual[mi] = null), n++;
        delete cells[mi];
      }
    }
    await store.putDoc(`YEAR#${y}`, "INCOME", { ...doc, updatedAt: new Date().toISOString(), updatedBy: me.id });
  }
  return n;
}

class HttpError extends Error {
  constructor(status, message, extra = {}) {
    super(message);
    this.status = status;
    this.extra = extra;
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
// 生活費の集計（spent/subs/pay）は生活費の費目だけ。臨時費・投資は special/invest に分けて返す
function monthReport(month, budget, expenses, day, ix, special) {
  // spent=分類ごと、subs=費目ごと（キーは "分類id/費目id"）、pay=支払方法ごと（不明は "unknown"）
  const all = { spent: {}, subs: {}, pay: {} };
  const k = splitByKind(expenses, ix);
  const mi = Number(month.slice(5)) - 1;
  const specialPlan = Object.fromEntries(Object.entries(special?.plan ?? {}).filter(([, arr]) => arr[mi] > 0).map(([key, arr]) => [key, arr[mi]]));
  expenses = expenses.filter((e) => ix.kindOf(e.categoryId, e.subId) === "living");
  const toDay = day ? { spent: {}, subs: {}, pay: {} } : null;
  const addTo = (t, e) => {
    const inc = (o, k) => (o[k] = (o[k] ?? 0) + e.amount);
    inc(t.spent, e.categoryId);
    inc(t.subs, `${e.categoryId}/${e.subId ?? ""}`);
    inc(t.pay, e.payment ?? "unknown");
  };
  for (const e of expenses) {
    addTo(all, e);
    if (toDay && Number(String(e.date ?? "").slice(8, 10)) <= day) addTo(toDay, e);
  }
  return {
    month,
    count: expenses.length,
    budget: budget ? Object.fromEntries(budget.categories.map((c) => [c.id, c.budget])) : null,
    ...all,
    fixed: k.fixed,
    special: k.special,
    specialPlan,
    invest: k.invest,
    ...(toDay ? { spentToDay: toDay.spent, subsToDay: toDay.subs, payToDay: toDay.pay } : {}),
  };
}

function prevMonth(month) {
  const [y, m] = month.split("-").map(Number);
  return m === 1 ? `${y - 1}-12` : `${y}-${String(m - 1).padStart(2, "0")}`;
}
