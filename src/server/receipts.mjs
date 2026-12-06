// レシートの写真の置き場所。本番は S3（東京リージョン・非公開・暗号化。バケット名は環境変数 RECEIPT_BUCKET）、
// ローカル開発・テストはメモリ上に置く。写真を見るときは、15分だけ有効な署名つきURLを返す（バケットは公開しない）。
//
// 写真のキー: receipts/2026/12/<レシートid>.jpg（元の写真）と receipts/2026/12/<レシートid>.thumb.jpg（一覧用の小さい写真）
// レシートの記録（日付・店名・金額・品目など）は DynamoDB の PK = "RCPT#<読み込んだ年>"、SK = "R#<id>" に置く（store.mjs）。

const URL_TTL = 15 * 60; // 署名つきURLの有効期間（秒）

export function createPhotoStore() {
  const bucket = process.env.RECEIPT_BUCKET;
  if (bucket) return s3Store(bucket);
  // 本番（DynamoDB を使う）でバケットが無いときは、レシートの保存を止める（読み取りだけ動く）
  if (process.env.TABLE_NAME) return null;
  return memoryPhotos();
}

export function memoryPhotos() {
  const blobs = new Map();
  return {
    async put(key, bytes, type) {
      blobs.set(key, { bytes: Buffer.from(bytes), type });
    },
    async remove(keys) {
      for (const k of keys) blobs.delete(k);
    },
    // ローカル確認用: 写真そのものを data: URL で返す
    async url(key) {
      const b = blobs.get(key);
      return b ? `data:${b.type};base64,${b.bytes.toString("base64")}` : null;
    },
    has: (key) => blobs.has(key),
  };
}

function s3Store(bucket) {
  let libPromise;
  const lib = () =>
    (libPromise ??= (async () => {
      const s3 = await import("@aws-sdk/client-s3");
      const { getSignedUrl } = await import("@aws-sdk/s3-request-presigner");
      return { s3, getSignedUrl, client: new s3.S3Client({}) };
    })());
  return {
    async put(key, bytes, type) {
      const { s3, client } = await lib();
      await client.send(new s3.PutObjectCommand({ Bucket: bucket, Key: key, Body: bytes, ContentType: type, ServerSideEncryption: "AES256" }));
    },
    async remove(keys) {
      const { s3, client } = await lib();
      for (const Key of keys) await client.send(new s3.DeleteObjectCommand({ Bucket: bucket, Key }));
    },
    async url(key) {
      const { s3, client, getSignedUrl } = await lib();
      return getSignedUrl(client, new s3.GetObjectCommand({ Bucket: bucket, Key: key }), { expiresIn: URL_TTL });
    },
  };
}

// 検索用に文字をそろえる（全角・半角、大文字・小文字、カタカナ・ひらがなの違いを無くす）
export function normalize(s) {
  return String(s ?? "")
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[ァ-ヶ]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0x60))
    .replace(/\s+/g, "");
}

// 検索の条件に合うか。q は空白区切りのすべての言葉が、店名・品目・メモのどれかに含まれれば合う
export function matches(r, { words = [], from, to, min, max }) {
  const date = r.date || r.uploadedAt?.slice(0, 10) || "";
  if (from && date < from) return false;
  if (to && date > to) return false;
  const total = r.total ?? 0;
  if (min != null && total < min) return false;
  if (max != null && total > max) return false;
  if (!words.length) return true;
  const hay = normalize([r.store, r.memo, ...(r.items ?? []).map((x) => x.name)].join(" "));
  return words.every((w) => hay.includes(w));
}

// AIが読んだ品目を、保存する形にそろえる（名前40文字・金額は整数、最大60行）
export function cleanItems(list) {
  if (!Array.isArray(list)) return [];
  return list
    .map((x) => ({ name: String(x?.name ?? "").trim().slice(0, 40), price: Number.isFinite(Number(x?.price)) ? Math.round(Number(x.price)) : null }))
    .filter((x) => x.name)
    .slice(0, 60);
}
