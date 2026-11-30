# わが家の予算（LifePlanAPP）

夫婦で使う、超かんたんな予算管理アプリです。毎月の予算を決めて、その中に収めることだけに絞っています。
将来は家計簿（CSV取り込み・OCR）やライフプランのシミュレーションに育てていく予定です。

## できること

- **生活費の残り**と「あと何日・1日あたりいくらまで使えるか」をホームに大きく表示
- マネーフォワードと同じ「分類（大項目）→ 費目（中項目）」の2階層（一覧は `src/web/categories.mjs`）。予算は分類ごと
- 分類ごとの残り予算。80%を超えると黄色、超えると赤で知らせる
- 画面内のテンキーで、金額 → 分類 → 「記録」の3タップで入力（誰が入れたかは自動）。費目は分類ごとに前回のものが選ばれ、違うときだけ1タップで直す
- 支払方法（カード・現金・電子マネー・口座）も記録。前回と同じものが選ばれた状態で開く
- **レシートで入力**: 写真を撮る（または写真を選ぶ）と、合計金額・日付・店名・支払方法を読み取り、分類と費目も自動で選ぶ
- **費目の学習**: 分類・費目を直して記録すると、その店名（メモ）を覚え、次から同じ店は直した分類・費目で入る。夫婦で共有
- **以前のデータの移行**: 1階層だった月を開くと、その月の予算と支出を自動で新しい形に直す（おこづかい → 現金・カード > おこずかい、費目はメモの店名から推測）
- 履歴の確認と削除
- 予算の編集（パパのみ）。翌月は前月の予算を自動でコピー
- iPhoneのホーム画面に置けるアプリ（PWA）。1分ごと・アプリに戻ったときに最新化して、夫婦の入力をすぐ反映

予算の初期値は、家計簿Excel分析の「12月予算案」です（生活費49.7万円・固定費と積立40.3万円・合計約90万円）。

## しくみ

```
iPhone（Safari / ホーム画面）
   │  HTTPS
   ▼
Lambda 関数URL（Node.js 22）… 画面のファイルとAPIを両方返す
   │
   ▼
DynamoDB（1テーブル）
```

- API Gateway・S3・CloudFront を使わず、AWSの常時無料枠に収まる構成です（費用は [docs/setup-iphone.md](docs/setup-iphone.md#費用の目安月)）
- レシートの読み取りは **AI（Amazon Bedrock の Claude、日本国内だけで処理する jp. 推論プロファイル、Converse API）** で行います。東京で使える Sonnet 系があればそれを、無ければ Claude Haiku 4.5 を使います。写真は読み取りに使うだけで保存しません。1枚約0.5〜2円、月120回まで（`infra/app.yaml` の `OCR_MONTHLY_LIMIT`）
- AIが使えないとき（上限に達した・通信エラー）は、iPhoneの中での読み取り（[Tesseract.js](https://github.com/naptha/tesseract.js)）に自動で切り替えます（精度は下がります）
- 費目の判定は「夫婦が直して覚えた店名」→「AIの判断」→「よくある店・言葉の一覧」（`src/web/receipt-parse.mjs`）の順。覚えた内容は DynamoDB の `PK=RULES` に保存
- ログインは夫婦共通の合言葉。端末に180日有効のトークンを保存します
- `main` に入ると GitHub Actions が AWS に自動デプロイします（鍵の保存が不要なOIDC方式）

## 公開手順

iPhoneだけで進められる手順を [docs/setup-iphone.md](docs/setup-iphone.md) にまとめています。

## 開発

```sh
npm test                 # APIのテスト
npm run dev              # http://localhost:8787 （合言葉: test、データはメモリ上）
npm run build            # dist/app.zip（Lambdaにアップロードするもの）
python3 scripts/make-icons.py  # アイコンを作り直す
```

| 場所 | 内容 |
| --- | --- |
| `src/server/` | Lambda（API・画面の配信・保存・認証）。`defaults.mjs` が予算の初期値 |
| `src/web/` | 画面（ビルド不要のHTML/CSS/JS） |
| `infra/bootstrap.yaml` | 初回だけ手で作る土台（デプロイ権限・予算アラート） |
| `infra/app.yaml` | アプリ本体（Lambda・関数URL・DynamoDB） |
| `.github/workflows/deploy.yml` | テストと自動デプロイ |
