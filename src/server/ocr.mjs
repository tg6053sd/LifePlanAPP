// レシートの写真を Claude（Amazon Bedrock）に読ませて、合計金額・日付・店名・費目を返す。
// 費目は「分類/費目」（マネーフォワードの大項目/中項目）の組で選ばせ、支払方法（カード・現金など）も読む。
// 品目（商品名と金額）も読み、あとでレシートを品目で探せるようにする（写真の保存は receipts.mjs）。費用の上限を守るため、月の回数に上限を設ける。
// 呼び出し先は日本国内（東京 ap-northeast-1・大阪 ap-northeast-3）だけ。米国リージョンは使わない。
//
// 試す順番（「モデルが無い・使えない」ときだけ次へ進み、通ったものを覚えて使い続ける）
//   1) 東京で使える「jp.」推論プロファイル（日本国内だけで処理）のうち Sonnet 系（賢い順）… ListInferenceProfiles で調べる
//   2) 動作を確認済みの Claude Haiku 4.5（jp.）
// ※ このアカウントでは Claude in Amazon Bedrock（Messages API）は使えなかった（Sonnet 5 は東京に無い・Haiku 4.5 は 403）ため、
//    Converse API を使う（2026-11-30 の自動確認で確認）。
// 候補は環境変数 OCR_MODEL（「converse:リージョン/モデルID」または「mantle:リージョン/モデルID」のカンマ区切り）で固定できる。

import { categoryOf, PAYMENTS } from "../web/categories.mjs";

const KNOWN_GOOD = "converse:ap-northeast-1/jp.anthropic.claude-haiku-4-5-20251001-v1:0";
let OCR_MODELS = (process.env.OCR_MODEL ? process.env.OCR_MODEL.split(",") : [KNOWN_GOOD]).map((m) => m.trim()).filter(Boolean);
export const OCR_MODEL = OCR_MODELS[0];
// テスト用: 候補を差し替える
export function setOcrCandidatesForTest(list) {
  OCR_MODELS = list;
}
const failed = new Set();
let workingModel = null;

const clients = {};
let fakeClient = null;
// テスト用: Bedrock の代わりに使う偽物（messages.create を持つ）
export function setOcrClientForTest(c) {
  fakeClient = c;
  workingModel = null;
  failed.clear();
}

async function mantleClient(region) {
  if (fakeClient) return fakeClient;
  if (!clients[`m:${region}`]) {
    const { AnthropicBedrockMantle } = await import("@anthropic-ai/bedrock-sdk");
    clients[`m:${region}`] = new AnthropicBedrockMantle({ awsRegion: region, timeout: 50_000, maxRetries: 1 });
  }
  return clients[`m:${region}`];
}

async function runtimeClient(region) {
  if (!clients[`r:${region}`]) {
    const { BedrockRuntimeClient } = await import("@aws-sdk/client-bedrock-runtime");
    clients[`r:${region}`] = new BedrockRuntimeClient({ region, maxAttempts: 2 });
  }
  return clients[`r:${region}`];
}

async function controlClient(region) {
  const lib = await import("@aws-sdk/client-bedrock");
  return { c: new lib.BedrockClient({ region }), lib };
}

// 選ばせる「分類/費目」の一覧（例: food/食料品）。ATM引き出しなど、レシートに出ないものは除く
const NOT_ON_RECEIPT = new Set(["ATM引き出し", "カード引き落とし", "使途不明金", "おこずかい", "自動車ローン", "ローン返済", "積立NISA・投信"]);
// categories: [{ id, name, subs: [{ id, name }] }]（設定画面の分類・費目）。subs が無ければ初期の一覧を使う
export const categoryChoices = (categories) =>
  categories.flatMap((c) => {
    const subs = c.subs ?? (categoryOf(c.id)?.subs ?? []).map((n) => ({ id: n, name: n }));
    const name = c.name ?? categoryOf(c.id)?.name ?? c.id;
    return subs.filter((s) => !NOT_ON_RECEIPT.has(s.name)).map((s) => ({ value: `${c.id}/${s.id}`, label: `${name} > ${s.name}` }));
  });

const SCHEMA = (choices) => ({
  type: "object",
  properties: {
    total: { type: "integer", description: "支払った合計金額（税込、円）。読めなければ 0" },
    date: { type: "string", description: "購入日 YYYY-MM-DD。読めなければ空文字" },
    store: { type: "string", description: "店名（チェーン名＋店舗名。例: ライフ 流山おおたかの森店）。読めなければ空文字" },
    category: { type: "string", enum: [...choices, ""], description: "最も合う「分類/費目」。判断できなければ空文字" },
    payment: { type: "string", enum: [...PAYMENTS.map((p) => p.id), ""], description: "支払方法。読み取れなければ空文字" },
    items: {
      type: "array",
      description: "買った品目（レシートに書かれた順、最大60行）。値引き・小計・税・ポイントの行は入れない",
      items: {
        type: "object",
        properties: { name: { type: "string", description: "商品名（レシートの表記のまま）" }, price: { type: "integer", description: "その行の金額（円）" } },
        required: ["name", "price"],
        additionalProperties: false,
      },
    },
  },
  required: ["total", "date", "store", "category", "payment", "items"],
  additionalProperties: false,
});

const SYSTEM =
  "あなたは日本の家計簿アプリのレシート読み取り係です。写真のレシートから、実際に支払った合計金額（税込）、購入日、店名を正確に読み取ります。" +
  "小計・お預り・お釣り・ポイント・税額は合計金額ではありません（「合計」「お買上計」「ご請求額」などの行の金額、またはクレジット・電子マネーでの支払額）。" +
  "かすれた数字は、品目の金額の合計や税額との整合で確かめます。和暦は西暦に直します。店名はレシート上部のロゴや店舗名から読み、住所や電話番号は含めません。" +
  "品目は、商品名とその行の金額をレシートの順に読みます（値引き・小計・税・ポイントの行は除く）。" +
  "レシートでない写真や読めない項目は、空文字または0（品目は空の配列）にします。";

const userText = (categories, today) =>
  `今日は ${today} です。このレシートを読み取ってください。\n` +
  `費目は次の「分類/費目」から、買った物やお店から最も合うものを1つ選んでください（左が答えに入れる値）。\n` +
  categoryChoices(categories).map((x) => `- ${x.value}: ${x.label}`).join("\n") +
  `\nこの家庭の付け方: スーパーの食材は food/食料品、レストラン・ファストフードは food/外食、コンビニやカフェは food/その他食費、` +
  `ドラッグストアの日用品は daily/日用品、家電量販店や家具は special/家具・家電。` +
  `\n支払方法は、レシートの「クレジット」「カード」「VISA」「iD」「QUICPay」「Apple Pay」等なら card、「お預り」「お釣り」「現金」なら cash、` +
  `「Suica」「PASMO」「PayPay」「楽天ペイ」「nanaco」「WAON」「電子マネー」なら emoney、分からなければ空文字にしてください。`;

const unavailable = (err) => {
  const s = err?.status ?? err?.$metadata?.httpStatusCode;
  // 大阪には Messages API の窓口が無く、接続エラー（APIConnectionError）になる。これも「使えない」として次へ
  return s === 404 || s === 403 || ["ResourceNotFoundException", "AccessDeniedException", "ValidationException", "APIConnectionError"].includes(err?.name) || err?.constructor?.name === "APIConnectionError";
};

export async function readReceiptImage(args) {
  let candidates = workingModel ? [workingModel] : [...OCR_MODELS];
  // 初回だけ、Haiku より賢い Sonnet 系の jp. プロファイルが使えるか調べて先に試す
  if (!workingModel && !fakeClient && !process.env.OCR_MODEL) {
    const sonnets = (await discoverJpProfiles()).filter((id) => /sonnet/.test(id)).map((id) => `converse:ap-northeast-1/${id}`);
    candidates = [...sonnets, ...candidates];
  }
  candidates = [...new Set(candidates)].filter((c) => !failed.has(c));
  if (workingModel && !candidates.includes(workingModel)) candidates = [...OCR_MODELS];
  let lastErr;
  for (const candidate of candidates) {
    try {
      const result = await readWith(candidate, args);
      workingModel = candidate;
      return { ...result, model: candidate };
    } catch (err) {
      lastErr = err;
      if (!unavailable(err)) throw err;
      failed.add(candidate);
      if (workingModel === candidate) workingModel = null;
      console.error("ocr model unavailable", candidate, err?.status ?? err?.name, String(err?.message).slice(0, 600));
    }
  }
  if (!fakeClient) await logDiagnostics();
  throw lastErr ?? new Error("使えるAIモデルがありません");
}

function parseCandidate(candidate) {
  const m = candidate.match(/^(?:(mantle|converse):)?(?:([a-z]{2}-[a-z]+-\d)\/)?(.+)$/);
  return { kind: m[1] ?? "mantle", region: m[2] ?? "ap-northeast-1", model: m[3] };
}

async function readWith(candidate, args) {
  const { kind, region, model } = parseCandidate(candidate);
  if (kind === "converse" && !fakeClient) return readWithConverse(region, model, args);
  return readWithMantle(region, model, args);
}

async function readWithMantle(region, model, { image, mediaType, categories, today }) {
  const c = await mantleClient(region);
  // Haiku 4.5 は adaptive thinking と effort に非対応
  const old = /haiku-4-5/.test(model);
  const response = await c.messages.create({
    model,
    max_tokens: 8000,
    // 少し考えさせると、合計と小計・お預りの取り違えや日付の読み違いが減る
    thinking: old ? { type: "disabled" } : { type: "adaptive" },
    output_config: { ...(old ? {} : { effort: "medium" }), format: { type: "json_schema", schema: SCHEMA(categoryChoices(categories).map((x) => x.value)) } },
    system: SYSTEM,
    messages: [
      {
        role: "user",
        content: [
          { type: "image", source: { type: "base64", media_type: mediaType, data: image } },
          { type: "text", text: userText(categories, today) },
        ],
      },
    ],
  });
  if (response.stop_reason === "refusal") return { total: 0, date: "", store: "", category: "", payment: "", items: [] };
  const text = response.content.find((b) => b.type === "text")?.text ?? "{}";
  return JSON.parse(text);
}

// Converse API（日本国内の推論プロファイル）。構造化出力の代わりに JSON だけを返すよう指示して読み取る
async function readWithConverse(region, model, { image, mediaType, categories, today }) {
  const c = await runtimeClient(region);
  const { ConverseCommand } = await import("@aws-sdk/client-bedrock-runtime");
  const format = mediaType.split("/")[1] === "jpg" ? "jpeg" : mediaType.split("/")[1];
  const res = await c.send(
    new ConverseCommand({
      modelId: model,
      system: [{ text: `${SYSTEM}\n答えは次の形のJSONだけで返してください: {"total": 整数, "date": "YYYY-MM-DD または空文字", "store": "店名または空文字", "category": "分類/費目 または空文字", "payment": "card・cash・emoney・bank または空文字", "items": [{"name": "商品名", "price": 整数}]}` }],
      messages: [
        {
          role: "user",
          content: [{ image: { format, source: { bytes: Buffer.from(image, "base64") } } }, { text: userText(categories, today) }],
        },
      ],
      inferenceConfig: { maxTokens: 3000 }, // 品目の多いレシートでも途中で切れないように
    })
  );
  const text = (res.output?.message?.content ?? []).map((b) => b.text ?? "").join("");
  return parseLooseJson(text);
}

export function parseLooseJson(text) {
  const json = text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1);
  const r = JSON.parse(json || "{}");
  const total = Number.isInteger(r.total) ? r.total : Math.round(Number(String(r.total ?? "").replace(/[^\d]/g, "")) || 0);
  const items = Array.isArray(r.items) ? r.items : [];
  return { total, date: String(r.date ?? ""), store: String(r.store ?? ""), category: String(r.category ?? ""), payment: String(r.payment ?? ""), items };
}

// 東京で使える Claude の jp. 推論プロファイル（Sonnet → Haiku、新しいものから）
async function discoverJpProfiles() {
  try {
    const { c, lib } = await controlClient("ap-northeast-1");
    const r = await c.send(new lib.ListInferenceProfilesCommand({ maxResults: 100 }));
    const ids = (r.inferenceProfileSummaries ?? []).map((p) => p.inferenceProfileId).filter((id) => /^jp\.anthropic\.claude/.test(id));
    console.error("ocr models jp-profiles", JSON.stringify(ids));
    const rank = (id) => (/sonnet/.test(id) ? 0 : /haiku/.test(id) ? 1 : 2);
    return ids.sort((a, b) => rank(a) - rank(b) || (a < b ? 1 : -1));
  } catch (err) {
    console.error("ocr models list failed", "profiles", err?.name, String(err?.message).slice(0, 300));
    return [];
  }
}

// どの候補も使えなかったとき、原因調査用にアカウントの状態を記録する
async function logDiagnostics() {
  try {
    const { c, lib } = await controlClient("ap-northeast-1");
    const fm = await c.send(new lib.ListFoundationModelsCommand({ byProvider: "Anthropic" }));
    console.error("ocr models listed", "ap-northeast-1", JSON.stringify((fm.modelSummaries ?? []).map((m) => m.modelId)));
    try {
      const uc = await c.send(new lib.GetUseCaseForModelAccessCommand({}));
      console.error("ocr models usecase", uc.formData ? "submitted" : "none");
    } catch (err) {
      console.error("ocr models usecase", err?.name, String(err?.message).slice(0, 200));
    }
    for (const id of ["anthropic.claude-haiku-4-5-20251001-v1:0", "anthropic.claude-sonnet-4-5-20250929-v1:0"]) {
      try {
        const a = await c.send(new lib.GetFoundationModelAvailabilityCommand({ modelId: id }));
        console.error("ocr models availability", id, JSON.stringify({ agreement: a.agreementAvailability, auth: a.authorizationStatus, entitlement: a.entitlementAvailability, region: a.regionAvailability }));
      } catch (err) {
        console.error("ocr models availability", id, err?.name, String(err?.message).slice(0, 200));
      }
    }
  } catch (err) {
    console.error("ocr models list failed", "control", err?.name, String(err?.message).slice(0, 300));
  }
}
