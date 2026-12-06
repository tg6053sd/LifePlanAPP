// レシートの写真を読む。
// 1) まずAI（サーバー経由でAmazon BedrockのClaude）で読む。写真はサーバーが S3 に保存し、あとで検索できる（receiptId が返る）。
// 2) AIが使えないとき（月の上限・通信エラーなど）は、iPhoneの中で文字にする（Tesseract.js、精度は下がる）。
//    初回だけ読み取り用のデータ（約5MB）をダウンロードし、2回目からは端末に保存したものを使う。
import { parseReceipt, guessPayment } from "/receipt-parse.mjs";

const TESSERACT_URL = "https://cdn.jsdelivr.net/npm/tesseract.js@5.1.1/dist/tesseract.min.js";
let workerPromise;

function loadScript(src) {
  return new Promise((resolve, reject) => {
    if (window.Tesseract) return resolve();
    const s = document.createElement("script");
    s.src = src;
    s.onload = () => resolve();
    s.onerror = () => reject(new Error("読み取りの準備に失敗しました。電波の良いところでもう一度お試しください"));
    document.head.append(s);
  });
}

let onProgress = () => {};
function getWorker() {
  workerPromise ??= (async () => {
    await loadScript(TESSERACT_URL);
    return window.Tesseract.createWorker("jpn", 1, {
      logger: (m) => {
        const label = m.status === "recognizing text" ? "文字を読んでいます" : "準備しています（初回は少し時間がかかります）";
        onProgress(label, m.progress ?? 0);
      },
    });
  })().catch((e) => {
    workerPromise = null;
    throw e;
  });
  return workerPromise;
}

// iPhoneの写真は大きいので、長い辺を2000pxまで縮めて白黒にする（速く・正確になる）
async function prepareImage(file) {
  const bmp = await createImageBitmap(file);
  const scale = Math.min(1, 2000 / Math.max(bmp.width, bmp.height));
  const w = Math.round(bmp.width * scale);
  const h = Math.round(bmp.height * scale);
  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  ctx.filter = "grayscale(1) contrast(1.4)";
  ctx.drawImage(bmp, 0, 0, w, h);
  bmp.close?.();
  return canvas;
}

// AIに送る写真: Claude が細部まで見られる最大サイズ（長い辺2576px・375万画素）に収めたJPEG。
// あわせて、レシート検索の一覧に出す小さい写真（長い辺480px）も作る
async function photoForAi(file) {
  const bmp = await createImageBitmap(file);
  const jpeg = (maxSide, maxPixels, quality) => {
    const scale = Math.min(1, maxSide / Math.max(bmp.width, bmp.height), Math.sqrt(maxPixels / (bmp.width * bmp.height)));
    const canvas = document.createElement("canvas");
    canvas.width = Math.round(bmp.width * scale);
    canvas.height = Math.round(bmp.height * scale);
    canvas.getContext("2d").drawImage(bmp, 0, 0, canvas.width, canvas.height);
    const dataUrl = canvas.toDataURL("image/jpeg", quality);
    return dataUrl.slice(dataUrl.indexOf(",") + 1);
  };
  const out = { image: jpeg(2576, 3_750_000, 0.9), thumb: jpeg(480, Infinity, 0.7), mediaType: "image/jpeg" };
  bmp.close?.();
  return out;
}

async function readOnDevice(file, progress) {
  onProgress = progress;
  progress("写真を整えています", 0);
  const [worker, image] = await Promise.all([getWorker(), prepareImage(file)]);
  const { data } = await worker.recognize(image);
  return { ...parseReceipt(data.text), payment: guessPayment(data.text), via: "device" };
}

// post: (path, body) => Promise<json>（ログイン済みのAPI呼び出し）
export async function readReceipt(file, progress = () => {}, post) {
  if (post) {
    try {
      progress("AIが読んでいます", 0.3);
      const r = await post("/api/receipt", await photoForAi(file));
      return { ...r, via: "ai" };
    } catch (e) {
      const r = await readOnDevice(file, progress);
      // AIで読めなくても、写真はサーバーに保存済みのことがある（その id を支出につなぐ）
      return { ...r, receiptId: e.data?.receiptId ?? null, note: `${e.message}。iPhoneの中で読み取りました（精度は下がります）` };
    }
  }
  return readOnDevice(file, progress);
}
