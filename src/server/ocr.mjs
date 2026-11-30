// レシートの写真を Claude（Amazon Bedrock）に読ませて、合計金額・日付・店名・費目を返す。
// 写真は保存しない（読み取りに使うだけ）。費用の上限を守るため、月の回数に上限を設ける。

// モデルは環境変数 OCR_MODEL で指定できる（「リージョン/モデルID」をカンマ区切り）。
// Claude in Amazon Bedrock はリージョンごとに提供モデルが違う（東京では Sonnet 5 が「存在しない」と返る）ため、
// 「モデルが無い(404)・使えない(403)」ときは次の候補を試し、通ったものを覚えて使い続ける。
// 東京で使えなければ米国リージョンで読む（写真は読み取りに使うだけで保存されない）。
const REGIONS = ["ap-northeast-1", "us-east-1", "us-west-2"];
const MODELS = ["anthropic.claude-sonnet-5", "anthropic.claude-sonnet-5-5", "anthropic.claude-haiku-5-5", "anthropic.claude-haiku-4-5"];
const DEFAULT_CANDIDATES = REGIONS.flatMap((r) => MODELS.map((m) => `${r}/${m}`));
export const OCR_MODELS = (process.env.OCR_MODEL ? process.env.OCR_MODEL.split(",") : DEFAULT_CANDIDATES).map((m) => m.trim()).filter(Boolean);
export const OCR_MODEL = OCR_MODELS[0];
let workingModel = null;

const clients = {};
let fakeClient = null;
// テスト用: Bedrock の代わりに使う偽物
export function setOcrClientForTest(c) {
  fakeClient = c;
  workingModel = null;
}

async function getClient(region) {
  if (fakeClient) return fakeClient;
  if (!clients[region]) {
    const { AnthropicBedrockMantle } = await import("@anthropic-ai/bedrock-sdk");
    clients[region] = new AnthropicBedrockMantle({ awsRegion: region, timeout: 50_000, maxRetries: 1 });
  }
  return clients[region];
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
  const candidates = workingModel ? [workingModel, ...OCR_MODELS.filter((m) => m !== workingModel)] : OCR_MODELS;
  let lastErr;
  for (const candidate of candidates) {
    const [region, model] = candidate.includes("/") ? candidate.split("/") : [process.env.AWS_REGION || "ap-northeast-1", candidate];
    try {
      const result = await readWith(await getClient(region), model, args);
      workingModel = candidate;
      return { ...result, model: candidate };
    } catch (err) {
      lastErr = err;
      if (err?.status !== 404 && err?.status !== 403) throw err;
      console.error("ocr model unavailable", candidate, err.status, String(err.message).slice(0, 600));
    }
  }
  if (!fakeClient) await logAvailableModels();
  throw lastErr;
}

// どの候補も使えなかったとき、原因調査用に各リージョンで見えるモデルを記録する
async function logAvailableModels() {
  for (const region of REGIONS) {
    try {
      const c = await getClient(region);
      const page = await c.models.list();
      console.error("ocr models listed", region, JSON.stringify((page.data ?? []).map((m) => m.id)));
    } catch (err) {
      console.error("ocr models list failed", region, err?.status, String(err?.message).slice(0, 300));
    }
  }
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
