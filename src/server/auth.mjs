// 夫婦で共有する「合言葉」でログインし、署名つきトークンを端末に保存する簡易認証。
// 合言葉を変えると、それまでのトークンはすべて無効になる。
import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";

const TOKEN_DAYS = 180;

const key = () => createHash("sha256").update(`kakeibo-v1:${passcode()}`).digest();
const passcode = () => process.env.APP_PASSCODE || "";
const b64 = (s) => Buffer.from(s).toString("base64url");
const sign = (body) => createHmac("sha256", key()).update(body).digest("base64url");

export function checkPasscode(input) {
  const a = createHash("sha256").update(String(input ?? "")).digest();
  const b = createHash("sha256").update(passcode()).digest();
  return passcode().length > 0 && timingSafeEqual(a, b);
}

export function issueToken(memberId) {
  const body = b64(JSON.stringify({ m: memberId, exp: Date.now() + TOKEN_DAYS * 864e5 }));
  return `${body}.${sign(body)}`;
}

export function verifyToken(token) {
  if (!token || typeof token !== "string") return null;
  const [body, sig] = token.split(".");
  if (!body || !sig) return null;
  const expected = Buffer.from(sign(body));
  const given = Buffer.from(sig);
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) return null;
  try {
    const p = JSON.parse(Buffer.from(body, "base64url").toString());
    return p.exp > Date.now() ? p.m : null;
  } catch {
    return null;
  }
}

// カード利用通知メールを送ってくる Gmail のスクリプト用の鍵。合言葉から作るので、合言葉を変えると鍵も変わる
export function cardKey() {
  if (!passcode()) return "";
  return createHmac("sha256", key()).update("card-mail-v1").digest("base64url").slice(0, 32);
}

export function checkCardKey(input) {
  const want = cardKey();
  const a = createHash("sha256").update(String(input ?? "")).digest();
  const b = createHash("sha256").update(want).digest();
  return want.length > 0 && timingSafeEqual(a, b);
}

// 外部サービスのログイン情報を、合言葉から作った鍵で暗号化して保存する（AES-256-GCM）。
// 合言葉を変えると読めなくなるので、画面から入れ直してもらう
const secretKey = () => createHmac("sha256", key()).update("etc-secret-v1").digest();

export function encryptSecret(data) {
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", secretKey(), iv);
  const body = Buffer.concat([c.update(JSON.stringify(data), "utf8"), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), body]).toString("base64");
}

/** 復号できなければ null */
export function decryptSecret(text) {
  try {
    const b = Buffer.from(text, "base64");
    const d = createDecipheriv("aes-256-gcm", secretKey(), b.subarray(0, 12), { authTagLength: 16 });
    d.setAuthTag(b.subarray(12, 28));
    return JSON.parse(Buffer.concat([d.update(b.subarray(28)), d.final()]).toString("utf8"));
  } catch {
    return null;
  }
}
