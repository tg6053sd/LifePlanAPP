// Gmail で動かす Google Apps Script（設定 › 取り込み でアプリのURLと鍵を入れた形でコピーできる）。
// 10分おきに三井住友カードの「ご利用のお知らせ」メールを探し、本文をアプリへ送る。
// 読み取り（利用日・お店・金額）はアプリ側で行うので、メールの形が変わってもこのスクリプトは直さなくてよい。
// 送り終えたメールには Gmail のラベルを付ける。同じメールを何度送ってもアプリ側で二重にならない。

export function buildGmailScript({ url, key, by }) {
  return `// わが家の予算: 三井住友カードの利用通知メールを自動で取り込む
// 使い方: この全文を https://script.google.com の新しいプロジェクトに貼り付けて保存し、
// 上の関数の選び欄で「setup」を選んで ▶実行 を1回押す（Googleの許可画面が出たら許可）。
// あとは10分おきに自動で動きます。止めるときは「stop」を実行します。

const APP_URL = ${JSON.stringify(url)};
const KEY = ${JSON.stringify(key)}; // アプリの合言葉を変えたら、設定画面から貼り直してください
const WHO = ${JSON.stringify(by)}; // husband=パパ / wife=ママ（誰のカードとして記録するか）
const LABEL = "家計簿取込済";
// 探すメール。届くアドレスや件名が違うときはここを直す
const QUERY = 'from:(vpass.ne.jp OR smbc-card.com) subject:(ご利用 OR 利用) newer_than:14d -label:' + LABEL;

function syncCardMails() {
  const label = GmailApp.getUserLabelByName(LABEL) || GmailApp.createLabel(LABEL);
  const threads = GmailApp.search(QUERY, 0, 30);
  if (!threads.length) return;
  const mails = [];
  for (const t of threads) {
    for (const m of t.getMessages()) {
      mails.push({ id: m.getId(), at: m.getDate().toISOString(), subject: m.getSubject(), body: m.getPlainBody().slice(0, 20000) });
    }
  }
  for (let i = 0; i < mails.length; i += 40) {
    const res = UrlFetchApp.fetch(APP_URL + "api/card-mail", {
      method: "post",
      contentType: "application/json",
      headers: { "x-card-key": KEY },
      payload: JSON.stringify({ by: WHO, mails: mails.slice(i, i + 40) }),
      muteHttpExceptions: true,
    });
    if (res.getResponseCode() !== 200) throw new Error("アプリへの送信に失敗しました: " + res.getResponseCode() + " " + res.getContentText().slice(0, 200));
    console.log(res.getContentText());
  }
  for (const t of threads) t.addLabel(label);
}

function setup() {
  stop();
  ScriptApp.newTrigger("syncCardMails").timeBased().everyMinutes(10).create();
  syncCardMails();
}

function stop() {
  for (const tr of ScriptApp.getProjectTriggers()) if (tr.getHandlerFunction() === "syncCardMails") ScriptApp.deleteTrigger(tr);
}
`;
}
