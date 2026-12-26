// データ保存。本番は DynamoDB（1テーブル）、ローカル開発・テストはメモリ上に保存する。
//
// テーブル設計（将来の家計簿機能も同じテーブルに足していける形）
//   PK = "MONTH#2026-12"  SK = "BUDGET"                 … その月の予算（費目と金額）
//   PK = "MONTH#2026-12"  SK = "EXP#<日時>#<id>"          … 支出1件（分類 categoryId・費目 subId・支払方法 payment）
//   PK = "MONTH#2026-12"  SK = "ADV#<日時>#<id>"          … 立替1件（費目つき。収入にも支出にも入れない。dir=out 立て替えた / back 返ってきた）
//   PK = "MONTH#2026-12"  SK = "INC#<日時>#<id>"          … 収入1件（収入の行 lineId。パパだけ。YEAR#/INCOME の実績にも足す）
//   PK = "RULES"          SK = "SHOP#<店名など>"            … 費目の学習（この店ならこの分類・費目）
//   PK = "USAGE"          SK = "OCR#2026-12"                … その月のAI読み取り回数（費用の上限管理）
//   PK = "SETTINGS"       SK = "TREE"                       … 分類・費目と費目の区分（設定画面で変える）
//   PK = "YEAR#2026"      SK = "SPECIAL"                    … 臨時費の年間予算（費目ごとに月別の金額）
//   PK = "YEAR#2026"      SK = "INCOME"                     … 収入の予定と実績（パパだけが見る）
//   PK = "ETC"            SK = "LOGIN" / "STATUS"          … ETC利用照会サービスのログイン情報（合言葉から作った鍵で暗号化）と、最後に取りに行ったようす
//   PK = "RCPT#2026"      SK = "R#<id>"                     … 保存したレシート1枚（読み込んだ年ごと。写真は S3、ここは日付・店名・金額・品目と支出とのつながり）
import { randomUUID } from "node:crypto";

export function createStore() {
  return process.env.TABLE_NAME ? dynamoStore(process.env.TABLE_NAME) : memoryStore();
}

export function memoryStore() {
  const items = new Map(); // key: PK|SK
  const k = (pk, sk) => `${pk}|${sk}`;
  return {
    async getDoc(p, s) {
      return structuredClone(items.get(k(p, s))?.data ?? null);
    },
    async putDoc(p, s, data) {
      items.set(k(p, s), { data: structuredClone(data) });
    },
    async deleteDoc(p, s) {
      items.delete(k(p, s));
    },
    // PK が p で SK が prefix で始まるものすべて
    async listDocs(p, prefix) {
      return [...items.entries()].filter(([key]) => key.startsWith(`${p}|${prefix}`)).map(([, v]) => structuredClone(v.data));
    },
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
    // 移行用: 既存の支出を同じキーのまま書き換える
    async putExpense(month, e) {
      items.set(k(pk(month), sk(e)), { data: structuredClone(e) });
    },
    // 取り込み用: 支出をまとめて書く・消す（キーは支出の createdAt と id から決まる）
    async putExpenses(month, list) {
      for (const e of list) items.set(k(pk(month), sk(e)), { data: structuredClone(e) });
    },
    async deleteExpenses(month, list) {
      for (const e of list) items.delete(k(pk(month), sk(e)));
    },
    async listRules() {
      return [...items.entries()].filter(([key]) => key.startsWith("RULES|")).map(([, v]) => structuredClone(v.data));
    },
    async learnRule(key, categoryId, subId, by) {
      const prev = items.get(k("RULES", `SHOP#${key}`))?.data;
      items.set(k("RULES", `SHOP#${key}`), { data: newRule(prev, key, categoryId, subId, by) });
    },
    // 上限未満なら1増やして true、上限に達していたら false
    async countOcr(month, limit) {
      const key = k("USAGE", `OCR#${month}`);
      const n = items.get(key)?.data?.count ?? 0;
      if (n >= limit) return false;
      items.set(key, { data: { count: n + 1 } });
      return true;
    },
    // 立替・収入など、支出以外の記録（prefix = "ADV#" / "INC#"。"EXP#" なら支出）
    async listRecords(month, prefix) {
      const p = `${pk(month)}|${prefix}`;
      return [...items.entries()].filter(([key]) => key.startsWith(p)).map(([, v]) => structuredClone(v.data));
    },
    async putRecord(month, prefix, e) {
      items.set(k(pk(month), rk(prefix, e)), { data: structuredClone(e) });
    },
    async deleteRecord(month, prefix, e) {
      items.delete(k(pk(month), rk(prefix, e)));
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

// DynamoDB の読み書きの枠を超えたときのエラー（少し待てば通る）
const BUSY = new Set(["ProvisionedThroughputExceededException", "ThrottlingException", "RequestLimitExceeded"]);
export const isBusy = (err) => err?.busy === true || BUSY.has(err?.name);

// libForTest: テストで DynamoDB の代わりを渡す（{ doc, d }）
export function dynamoStore(table, libForTest) {
  let clientPromise = libForTest ? Promise.resolve(libForTest) : undefined;
  const lib = () =>
    (clientPromise ??= (async () => {
      const { DynamoDBClient } = await import("@aws-sdk/client-dynamodb");
      const d = await import("@aws-sdk/lib-dynamodb");
      // 枠を超えたときは SDK も待って送り直す（既定の3回では、まとめて書く取り込みで足りないことがある）
      return { doc: d.DynamoDBDocumentClient.from(new DynamoDBClient({ maxAttempts: 6 })), d };
    })());

  // 25件ずつまとめて書く。書ききれなかった分（書き込みの枠を超えたとき）は少し待って書き直す。
  // 1件も書けなかったときは BatchWrite がエラー（ProvisionedThroughputExceededException）になるので、それも待って書き直す
  async function batchWrite(requests) {
    const { doc, d } = await lib();
    for (let i = 0; i < requests.length; i += 25) {
      let pending = requests.slice(i, i + 25);
      for (let tries = 0; pending.length; tries++) {
        if (tries > 8) throw Object.assign(new Error("書き込みが混み合っています。少し待ってからもう一度押してください"), { busy: true });
        if (tries) await new Promise((r) => setTimeout(r, Math.min(3000, 200 * 2 ** tries)));
        try {
          const r = await doc.send(new d.BatchWriteCommand({ RequestItems: { [table]: pending } }));
          pending = r.UnprocessedItems?.[table] ?? [];
        } catch (err) {
          if (!isBusy(err)) throw err;
        }
      }
    }
  }

  return {
    async getDoc(p, s) {
      const { doc, d } = await lib();
      const r = await doc.send(new d.GetCommand({ TableName: table, Key: { PK: p, SK: s } }));
      return r.Item?.data ?? null;
    },
    async putDoc(p, s, data) {
      const { doc, d } = await lib();
      await doc.send(new d.PutCommand({ TableName: table, Item: { PK: p, SK: s, data } }));
    },
    async deleteDoc(p, s) {
      const { doc, d } = await lib();
      await doc.send(new d.DeleteCommand({ TableName: table, Key: { PK: p, SK: s } }));
    },
    async listDocs(p, prefix) {
      const { doc, d } = await lib();
      const out = [];
      let ExclusiveStartKey;
      do {
        const r = await doc.send(
          new d.QueryCommand({ TableName: table, KeyConditionExpression: "PK = :pk AND begins_with(SK, :sk)", ExpressionAttributeValues: { ":pk": p, ":sk": prefix }, ExclusiveStartKey })
        );
        out.push(...r.Items.map((i) => i.data));
        ExclusiveStartKey = r.LastEvaluatedKey;
      } while (ExclusiveStartKey);
      return out;
    },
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
    async putExpense(month, e) {
      const { doc, d } = await lib();
      await doc.send(new d.PutCommand({ TableName: table, Item: { PK: pk(month), SK: sk(e), data: e } }));
    },
    async putExpenses(month, list) {
      await batchWrite(list.map((e) => ({ PutRequest: { Item: { PK: pk(month), SK: sk(e), data: e } } })));
    },
    async deleteExpenses(month, list) {
      await batchWrite(list.map((e) => ({ DeleteRequest: { Key: { PK: pk(month), SK: sk(e) } } })));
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
    async learnRule(key, categoryId, subId, by) {
      const { doc, d } = await lib();
      const Key = { PK: "RULES", SK: `SHOP#${key}` };
      const prev = (await doc.send(new d.GetCommand({ TableName: table, Key }))).Item?.data;
      await doc.send(new d.PutCommand({ TableName: table, Item: { ...Key, data: newRule(prev, key, categoryId, subId, by) } }));
    },
    async countOcr(month, limit) {
      const { doc, d } = await lib();
      try {
        await doc.send(
          new d.UpdateCommand({
            TableName: table,
            Key: { PK: "USAGE", SK: `OCR#${month}` },
            UpdateExpression: "ADD #c :one",
            ConditionExpression: "attribute_not_exists(#c) OR #c < :limit",
            ExpressionAttributeNames: { "#c": "count" },
            ExpressionAttributeValues: { ":one": 1, ":limit": limit },
          })
        );
        return true;
      } catch (e) {
        if (e.name === "ConditionalCheckFailedException") return false;
        throw e;
      }
    },
    async listRecords(month, prefix) {
      const { doc, d } = await lib();
      const out = [];
      let ExclusiveStartKey;
      do {
        const r = await doc.send(
          new d.QueryCommand({ TableName: table, KeyConditionExpression: "PK = :pk AND begins_with(SK, :sk)", ExpressionAttributeValues: { ":pk": pk(month), ":sk": prefix }, ExclusiveStartKey })
        );
        out.push(...r.Items.map((i) => i.data));
        ExclusiveStartKey = r.LastEvaluatedKey;
      } while (ExclusiveStartKey);
      return out;
    },
    async putRecord(month, prefix, e) {
      const { doc, d } = await lib();
      await doc.send(new d.PutCommand({ TableName: table, Item: { PK: pk(month), SK: rk(prefix, e), data: e } }));
    },
    async deleteRecord(month, prefix, e) {
      const { doc, d } = await lib();
      await doc.send(new d.DeleteCommand({ TableName: table, Key: { PK: pk(month), SK: rk(prefix, e) } }));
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
const rk = (prefix, e) => `${prefix}${e.createdAt}#${e.id}`;

export function newId() {
  return randomUUID().slice(0, 8);
}

function newExpense({ amount, categoryId, subId, payment, memo, date, by, receiptId }) {
  return { id: newId(), amount, categoryId, subId, payment, memo, date, by, ...(receiptId ? { receiptId } : {}), createdAt: new Date().toISOString() };
}

// 同じ費目が続けば回数を増やし、別の費目に直されたら新しい費目に切り替える（最後に直した結果を優先）
function newRule(prev, key, categoryId, subId, by) {
  const same = prev?.categoryId === categoryId && (prev?.subId ?? subId) === subId;
  const count = same ? (prev.count ?? 1) + 1 : 1;
  return { key, categoryId, subId, count, by, updatedAt: new Date().toISOString() };
}
