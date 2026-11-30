// レシートの写真を Claude（Amazon Bedrock）に読ませて、合計金額・日付・店名・費目を返す。
// 写真は保存しない（読み取りに使うだけ）。費用の上限を守るため、月の回数に上限を設ける。

// モデルは環境変数で切り替えられる（infra/app.yaml の OCR_MODEL、カンマ区切りで候補を並べる）。
// リージョンによって使えるモデルIDの形が違う（anthropic.〜 / global.anthropic.〜 / jp.anthropic.〜）ため、
// 「モデルが無い(404)・使えない(403)」ときは次の候補を試し、通ったものを覚えて使い続ける。
const DEFAULT_MODELS = [
  "anthropic.claude-sonnet-5",
  "global.anthropic.claude-sonnet-5",
  "jp.anthropic.claude-sonnet-5",
  "anthropic.claude-sonnet-5-5",
  "global.anthropic.claude-sonnet-5-5",
  "jp.anthropic.claude-sonnet-5-5",
  "anthropic.claude-haiku-4-5",
  "global.anthropic.claude-haiku-4-5",
  "jp.anthropic.claude-haiku-4-5",
];
export const OCR_MODELS = (process.env.OCR_MODEL ? process.env.OCR_MODEL.split(",") : DEFAULT_MODELS).map((m) => m.trim()).filter(Boolean);
export const OCR_MODEL = OCR_MODELS[0];
let workingModel = null;

let client;
let fakeClient = null;
// テスト用: Bedrock の代わりに使う偽物
export function setOcrClientForTest(c) {
  fakeClient = c;
}

async function getClient() {
  if (fakeClient) return fakeClient;
  if (!client) {
    const { AnthropicBedrockMantle } = await import("@anthropic-ai/bedrock-sdk");
    client = new AnthropicBedrockMantle({ awsRegion: process.env.AWS_REGION || "ap-northeast-1", timeout: 50_000, maxRetries: 1 });
  }
  return client;
}

const SCHEMA = (categoryIds) => ({
  type: "object",
  properties: {
    total: { type: "integer", description: "支払った合計金額（税込、円）。読めなければ 0" },
    date: { type: "string", description: "購入日 YYYY-MM-DD。読めなければ空文字" },
    store: { type: "string", description: "店名（チェーン名＋店舗名。例: ライフ 流山おおたかの森店）。読めなければ空文字" },
    categoryId: { type: "string", enum: [...categoryIds, ""], description: "最も合う費目のid。判断できなければ空文字" },
  },
  required: ["total", "date", "store", "categoryId"],
  additionalProperties: false,
});

export async function readReceiptImage(args) {
  const c = await getClient();
  const candidates = workingModel ? [workingModel, ...OCR_MODELS.filter((m) => m !== workingModel)] : OCR_MODELS;
  let lastErr;
  for (const model of candidates) {
    try {
      const result = await readWith(c, model, args);
      workingModel = model;
      return { ...result, model };
    } catch (err) {
      lastErr = err;
      if (err?.status !== 404 && err?.status !== 403) throw err;
      console.error("ocr model unavailable", model, err.status, String(err.message).slice(0, 200));
    }
  }
  throw lastErr;
}

async function readWith(c, model, { image, mediaType, categories, today }) {
  const catList = categories.map((x) => `- ${x.id}: ${x.name}${x.note ? `（${x.note}）` : ""}`).join("\n");
  // Haiku 4.5 は adaptive thinking と effort に非対応
  const old = /haiku-4-5/.test(model);
  const response = await c.messages.create({
    model,
    max_tokens: 8000,
    // 少し考えさせると、合計と小計・お預りの取り違えや日付の読み違いが減る
    thinking: old ? { type: "disabled" } : { type: "adaptive" },
    output_config: { ...(old ? {} : { effort: "medium" }), format: { type: "json_schema", schema: SCHEMA(categories.map((x) => x.id)) } },
    system:
      "あなたは日本の家計簿アプリのレシート読み取り係です。写真のレシートから、実際に支払った合計金額（税込）、購入日、店名を正確に読み取ります。" +
      "小計・お預り・お釣り・ポイント・税額は合計金額ではありません（「合計」「お買上計」「ご請求額」などの行の金額、またはクレジット・電子マネーでの支払額）。" +
      "かすれた数字は、品目の金額の合計や税額との整合で確かめます。和暦は西暦に直します。店名はレシート上部のロゴや店舗名から読み、住所や電話番号は含めません。" +
      "レシートでない写真や読めない項目は、空文字または0にします。",
    messages: [
      {
        role: "user",
        content: [
          { type: "image", source: { type: "base64", media_type: mediaType, data: image } },
          {
            type: "text",
            text: `今日は ${today} です。このレシートを読み取ってください。\n費目は次の中から、買った物やお店から最も合うものを選んでください。\n${catList}`,
          },
        ],
      },
    ],
  });
  if (response.stop_reason === "refusal") return { total: 0, date: "", store: "", categoryId: "" };
  const text = response.content.find((b) => b.type === "text")?.text ?? "{}";
  return JSON.parse(text);
}
