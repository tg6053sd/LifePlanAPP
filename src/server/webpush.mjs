// Web Push（スマホ・PCのブラウザへの通知）を、外部のライブラリを使わずに送る。
// - 送り主の証明: VAPID（RFC 8292）。鍵はアプリが初めて使うときに作って DynamoDB に置く
// - 中身の暗号化: aes128gcm（RFC 8291）。通知の中身はブラウザの会社（Apple・Google）にも読めない
// iPhone は「ホーム画面に追加」したアプリからだけ通知を受け取れる（iOS 16.4 以降）。
import { createCipheriv, createDecipheriv, createECDH, createHmac, createPrivateKey, createSign, randomBytes } from "node:crypto";

const b64u = (buf) => Buffer.from(buf).toString("base64url");
const fromB64u = (s) => Buffer.from(String(s ?? ""), "base64url");
const hmac = (key, data) => createHmac("sha256", key).update(data).digest();

// VAPID の鍵を作る（publicKey は画面の pushManager.subscribe に渡す形 = 65バイトの生の公開鍵）
export function newVapidKeys() {
  const ecdh = createECDH("prime256v1");
  ecdh.generateKeys();
  return { publicKey: b64u(ecdh.getPublicKey()), privateKey: b64u(ecdh.getPrivateKey()) };
}

function vapidSigningKey({ publicKey, privateKey }) {
  const pub = fromB64u(publicKey);
  return createPrivateKey({
    key: { kty: "EC", crv: "P-256", d: b64u(fromB64u(privateKey)), x: b64u(pub.subarray(1, 33)), y: b64u(pub.subarray(33, 65)) },
    format: "jwk",
  });
}

// 通知を送る先（endpoint）ごとの「送ってよい」証明（12時間有効）
export function vapidAuth(endpoint, keys, subject, now = Date.now()) {
  const aud = new URL(endpoint).origin;
  const head = b64u(JSON.stringify({ typ: "JWT", alg: "ES256" }));
  const body = b64u(JSON.stringify({ aud, exp: Math.floor(now / 1000) + 12 * 3600, sub: subject }));
  const sig = createSign("SHA256").update(`${head}.${body}`).sign({ key: vapidSigningKey(keys), dsaEncoding: "ieee-p1363" });
  return `vapid t=${head}.${body}.${b64u(sig)}, k=${keys.publicKey}`;
}

// 中身を受け取る端末の鍵（subscription.keys の p256dh・auth）で暗号化する。salt・送り側の鍵はテスト用に渡せる
export function encrypt(payload, { p256dh, auth }, { salt = randomBytes(16), asKeys } = {}) {
  const uaPublic = fromB64u(p256dh);
  const authSecret = fromB64u(auth);
  if (uaPublic.length !== 65 || authSecret.length !== 16) throw new Error("通知の宛先の鍵が正しくありません");
  const ecdh = createECDH("prime256v1");
  if (asKeys) ecdh.setPrivateKey(fromB64u(asKeys.privateKey));
  else ecdh.generateKeys();
  const asPublic = ecdh.getPublicKey();
  const shared = ecdh.computeSecret(uaPublic);
  // RFC 8291 3.4: IKM = HKDF(auth_secret, ecdh_secret, "WebPush: info" || 0 || ua_public || as_public, 32)
  const ikm = hmac(hmac(authSecret, shared), Buffer.concat([Buffer.from("WebPush: info\0"), uaPublic, asPublic, Buffer.from([1])]));
  const prk = hmac(salt, ikm);
  const cek = hmac(prk, Buffer.from("Content-Encoding: aes128gcm\0\x01")).subarray(0, 16);
  const nonce = hmac(prk, Buffer.from("Content-Encoding: nonce\0\x01")).subarray(0, 12);
  const cipher = createCipheriv("aes-128-gcm", cek, nonce);
  // 1レコードだけ（最後のレコードの区切りは 0x02）
  const body = Buffer.concat([cipher.update(Buffer.concat([Buffer.from(payload), Buffer.from([2])])), cipher.final(), cipher.getAuthTag()]);
  const rs = Buffer.alloc(4);
  rs.writeUInt32BE(4096);
  return Buffer.concat([salt, rs, Buffer.from([asPublic.length]), asPublic, body]);
}

// テスト用: 受け取る端末の側で読み戻す
export function decrypt(data, { uaPrivate, uaPublic, auth }) {
  const salt = data.subarray(0, 16);
  const idlen = data[20];
  const asPublic = data.subarray(21, 21 + idlen);
  const ecdh = createECDH("prime256v1");
  ecdh.setPrivateKey(fromB64u(uaPrivate));
  const shared = ecdh.computeSecret(asPublic);
  const ikm = hmac(hmac(fromB64u(auth), shared), Buffer.concat([Buffer.from("WebPush: info\0"), fromB64u(uaPublic), asPublic, Buffer.from([1])]));
  const prk = hmac(salt, ikm);
  const cek = hmac(prk, Buffer.from("Content-Encoding: aes128gcm\0\x01")).subarray(0, 16);
  const nonce = hmac(prk, Buffer.from("Content-Encoding: nonce\0\x01")).subarray(0, 12);
  const rest = data.subarray(21 + idlen);
  const d = createDecipheriv("aes-128-gcm", cek, nonce);
  d.setAuthTag(rest.subarray(rest.length - 16));
  const plain = Buffer.concat([d.update(rest.subarray(0, rest.length - 16)), d.final()]);
  return plain.subarray(0, plain.lastIndexOf(2)).toString();
}

let fetchImpl = (...a) => fetch(...a);
export function setPushFetchForTest(f) {
  fetchImpl = f ?? ((...a) => fetch(...a));
}

// 1つの宛先に送る。戻り値 { ok, gone }（gone=その宛先はもう使えない → 消してよい）
export async function sendPush(sub, message, keys, subject) {
  const res = await fetchImpl(sub.endpoint, {
    method: "POST",
    headers: {
      authorization: vapidAuth(sub.endpoint, keys, subject),
      "content-encoding": "aes128gcm",
      "content-type": "application/octet-stream",
      ttl: String(24 * 3600), // 端末の電源が切れていても、1日以内につながれば届く
      urgency: "normal",
    },
    body: encrypt(JSON.stringify(message), sub.keys),
  });
  return { ok: res.ok, status: res.status, gone: res.status === 404 || res.status === 410 };
}
