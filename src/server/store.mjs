// データ保存。本番は DynamoDB（1テーブル）、ローカル開発・テストはメモリ上に保存する。
//
// テーブル設計（将来の家計簿機能も同じテーブルに足していける形）
//   PK = "MONTH#2026-12"  SK = "BUDGET"                 … その月の予算（費目と金額）
//   PK = "MONTH#2026-12"  SK = "EXP#<日時>#<id>"          … 支出1件
//   PK = "RULES"          SK = "SHOP#<店名など>"            … 費目の学習（この店ならこの費目）
import { randomUUID } from "node:crypto";

export function createStore() {
  return process.env.TABLE_NAME ? dynamoStore(process.env.TABLE_NAME) : memoryStore();
}

export function memoryStore() {
  const items = new Map(); // key: PK|SK
  const k = (pk, sk) => `${pk}|${sk}`;
  return {
    async getBudget(month) {
      return structuredClone(items.get(k(pk(month), "BUDGET"))?.data ?? null);
    },
    async putBudget(month, data) {
      items.set(k(pk(month), "BUDGET"), { data: structuredClone(data) });
    },
    async listExpenses(month) {
      const prefix = `${pk(month)}|EXP#`;
      return [...items.entries()]
        .filter(([key]) => key.startsWith(prefix))
        .map(([, v]) => structuredClone(v.data))
        .sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));
    },
    async addExpense(month, exp) {
      const e = newExpense(exp);
      items.set(k(pk(month), sk(e)), { data: e });
      return structuredClone(e);
    },
    async listRules() {
      return [...items.entries()].filter(([key]) => key.startsWith("RULES|")).map(([, v]) => structuredClone(v.data));
    },
    async learnRule(key, categoryId, by) {
      const prev = items.get(k("RULES", `SHOP#${key}`))?.data;
      items.set(k("RULES", `SHOP#${key}`), { data: newRule(prev, key, categoryId, by) });
    },
    async deleteExpense(month, id) {
      for (const key of items.keys()) {
        if (key.startsWith(`${pk(month)}|EXP#`) && key.endsWith(`#${id}`)) {
          items.delete(key);
          return true;
        }
      }
      return false;
    },
  };
}

function dynamoStore(table) {
  let clientPromise;
  const lib = () =>
    (clientPromise ??= (async () => {
      const { DynamoDBClient } = await import("@aws-sdk/client-dynamodb");
      const d = await import("@aws-sdk/lib-dynamodb");
      return { doc: d.DynamoDBDocumentClient.from(new DynamoDBClient({})), d };
    })());

  return {
    async getBudget(month) {
      const { doc, d } = await lib();
      const r = await doc.send(new d.GetCommand({ TableName: table, Key: { PK: pk(month), SK: "BUDGET" } }));
      return r.Item?.data ?? null;
    },
    async putBudget(month, data) {
      const { doc, d } = await lib();
      await doc.send(new d.PutCommand({ TableName: table, Item: { PK: pk(month), SK: "BUDGET", data } }));
    },
    async listExpenses(month) {
      const { doc, d } = await lib();
      const out = [];
      let ExclusiveStartKey;
      do {
        const r = await doc.send(
          new d.QueryCommand({
            TableName: table,
            KeyConditionExpression: "PK = :pk AND begins_with(SK, :sk)",
            ExpressionAttributeValues: { ":pk": pk(month), ":sk": "EXP#" },
            ScanIndexForward: false,
            ExclusiveStartKey,
          })
        );
        out.push(...r.Items.map((i) => i.data));
        ExclusiveStartKey = r.LastEvaluatedKey;
      } while (ExclusiveStartKey);
      return out;
    },
    async addExpense(month, exp) {
      const { doc, d } = await lib();
      const e = newExpense(exp);
      await doc.send(new d.PutCommand({ TableName: table, Item: { PK: pk(month), SK: sk(e), data: e } }));
      return e;
    },
    async listRules() {
      const { doc, d } = await lib();
      const out = [];
      let ExclusiveStartKey;
      do {
        const r = await doc.send(
          new d.QueryCommand({ TableName: table, KeyConditionExpression: "PK = :pk", ExpressionAttributeValues: { ":pk": "RULES" }, ExclusiveStartKey })
        );
        out.push(...r.Items.map((i) => i.data));
        ExclusiveStartKey = r.LastEvaluatedKey;
      } while (ExclusiveStartKey);
      return out;
    },
    async learnRule(key, categoryId, by) {
      const { doc, d } = await lib();
      const Key = { PK: "RULES", SK: `SHOP#${key}` };
      const prev = (await doc.send(new d.GetCommand({ TableName: table, Key }))).Item?.data;
      await doc.send(new d.PutCommand({ TableName: table, Item: { ...Key, data: newRule(prev, key, categoryId, by) } }));
    },
    async deleteExpense(month, id) {
      const { doc, d } = await lib();
      const list = await this.listExpenses(month);
      const e = list.find((x) => x.id === id);
      if (!e) return false;
      await doc.send(new d.DeleteCommand({ TableName: table, Key: { PK: pk(month), SK: sk(e) } }));
      return true;
    },
  };
}

const pk = (month) => `MONTH#${month}`;
const sk = (e) => `EXP#${e.createdAt}#${e.id}`;

function newExpense({ amount, categoryId, memo, date, by }) {
  return { id: randomUUID().slice(0, 8), amount, categoryId, memo, date, by, createdAt: new Date().toISOString() };
}

// 同じ費目が続けば回数を増やし、別の費目に直されたら新しい費目に切り替える（最後に直した結果を優先）
function newRule(prev, key, categoryId, by) {
  const count = prev?.categoryId === categoryId ? (prev.count ?? 1) + 1 : 1;
  return { key, categoryId, count, by, updatedAt: new Date().toISOString() };
}
