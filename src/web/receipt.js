// レシートの写真を iPhone の中で文字にする（Tesseract.js）。
// 写真はサーバーにもAWSにも送らないので、通信料・AWS費用はかからない。
// 初回だけ読み取り用のデータ（約5MB）をダウンロードし、2回目からは端末に保存したものを使う。
import { parseReceipt } from "/receipt-parse.mjs";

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

export async function readReceipt(file, progress = () => {}) {
  onProgress = progress;
  progress("写真を整えています", 0);
  const [worker, image] = await Promise.all([getWorker(), prepareImage(file)]);
  const { data } = await worker.recognize(image);
  return parseReceipt(data.text);
}
