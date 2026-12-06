import { test } from "node:test";
import assert from "node:assert/strict";
import { dynamoStore, isBusy } from "../src/server/store.mjs";

// DynamoDB の代わり: BatchWrite を受けて、枠を超えたふりをする
function fakeDynamo(script) {
  const written = [];
  let n = 0;
  class BatchWriteCommand {
    constructor(input) {
      this.input = input;
    }
  }
  const doc = {
    async send(cmd) {
      const reqs = cmd.input.RequestItems.t;
      const how = script[n++] ?? "ok";
      if (how === "throttle") throw Object.assign(new Error("throughput exceeded"), { name: "ProvisionedThroughputExceededException" });
      if (how === "boom") throw Object.assign(new Error("bad item"), { name: "ValidationException" });
      const take = how === "half" ? Math.ceil(reqs.length / 2) : reqs.length;
      written.push(...reqs.slice(0, take));
      return { UnprocessedItems: take < reqs.length ? { t: reqs.slice(take) } : {} };
    },
  };
  return { lib: { doc, d: { BatchWriteCommand } }, written };
}

const expenses = (k) => Array.from({ length: k }, (_, i) => ({ id: `mf-${i}`, createdAt: "2026-11-01T00:00:00.000Z", amount: 100 }));

test("まとめて書くとき、枠を超えて1件も書けなかった回（エラー）も待って書き直し、全件書く", async () => {
  const f = fakeDynamo(["throttle", "half", "ok", "throttle", "ok"]);
  await dynamoStore("t", f.lib).putExpenses("2026-11", expenses(40));
  assert.equal(f.written.length, 40);
  assert.equal(new Set(f.written.map((r) => r.PutRequest.Item.SK)).size, 40);
});

test("枠を超えた以外のエラーは書き直さずにそのまま返す", async () => {
  const f = fakeDynamo(["boom"]);
  await assert.rejects(dynamoStore("t", f.lib).putExpenses("2026-11", expenses(3)), /bad item/);
});

test("枠を超えたエラーを見分ける", () => {
  assert.ok(isBusy({ name: "ProvisionedThroughputExceededException" }));
  assert.ok(isBusy({ name: "ThrottlingException" }));
  assert.ok(isBusy({ busy: true }));
  assert.ok(!isBusy(new Error("x")));
});

test("store.mjs で使う DynamoDB の操作は、すべて Lambda の権限（infra/app.yaml）にある", async () => {
  const { readFileSync } = await import("node:fs");
  const src = readFileSync(new URL("../src/server/store.mjs", import.meta.url), "utf8");
  const yaml = readFileSync(new URL("../infra/app.yaml", import.meta.url), "utf8");
  const allowed = new Set([...yaml.matchAll(/dynamodb:(\w+)/g)].map((m) => m[1]));
  const ACTION = { Get: "GetItem", Put: "PutItem", Delete: "DeleteItem", Query: "Query", Update: "UpdateItem", BatchWrite: "BatchWriteItem", BatchGet: "BatchGetItem", Scan: "Scan", TransactWrite: "TransactWriteItems" };
  const used = [...new Set([...src.matchAll(/new d\.(\w+)Command/g)].map((m) => m[1]))];
  assert.ok(used.length > 0);
  for (const u of used) assert.ok(allowed.has(ACTION[u] ?? u), `${u}Command に必要な dynamodb:${ACTION[u] ?? u} が infra/app.yaml の権限にありません`);
});
