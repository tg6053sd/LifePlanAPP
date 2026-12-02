// 夫婦で共有する「合言葉」でログインし、署名つきトークンを端末に保存する簡易認証。
// 合言葉を変えると、それまでのトークンはすべて無効になる。
import { createHash, createHmac, timingSafeEqual } from "node:crypto";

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
