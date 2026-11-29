// ローカル確認用サーバー（データはメモリ上）: APP_PASSCODE=test node scripts/dev-server.mjs
import { createServer } from "node:http";
process.env.APP_PASSCODE ??= "test";
const { handler } = await import("../src/server/index.mjs");

createServer(async (req, res) => {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const url = new URL(req.url, "http://localhost");
  const r = await handler({
    rawPath: url.pathname,
    queryStringParameters: Object.fromEntries(url.searchParams),
    headers: { authorization: req.headers.authorization },
    requestContext: { http: { method: req.method } },
    body: chunks.length ? Buffer.concat(chunks).toString() : undefined,
  });
  res.writeHead(r.statusCode, r.headers);
  res.end(r.isBase64Encoded ? Buffer.from(r.body, "base64") : r.body);
}).listen(process.env.PORT ?? 8787, () => console.log(`http://localhost:${process.env.PORT ?? 8787}`));
