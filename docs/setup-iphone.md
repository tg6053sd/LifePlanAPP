# iPhoneだけでできる公開手順

所要時間は30〜40分ほどです。パソコンは不要で、iPhoneのSafariだけで進められます。
AWSの画面は「東京（ap-northeast-1）」リージョンがおすすめです（画面右上で切り替え）。別のリージョンで土台を作った場合も、公開時に自動でそのリージョンに合わせます。

## 1. AWSを有料プランに切り替える（最優先）

2025年7月以降に作ったAWSアカウントは「無料プラン」で始まり、6か月たつかクレジットを使い切ると**アカウントが止まります**。止まってから90日たつとアカウントとデータが削除されるので、先に切り替えます。

1. Safariで AWSマネジメントコンソールにログイン
2. 右上のアカウント名 →「請求とコスト管理（Billing and Cost Management）」
3. 「プランをアップグレード（Upgrade plan）」→ 内容を確認 →「アカウントをアップグレード（Upgrade account）」

- 残っているクレジットは、有料プランでもそのまま請求に充てられます。
- Lambda や DynamoDB の「常時無料（Always Free）」の枠は、有料プランでも毎月使えます。このアプリはその枠の中で動く作りです（下の「費用の目安」）。

## 2. 土台（デプロイ用の権限と予算アラート）を作る

1. Safariで GitHub にログインした状態で次のページを開く:
   `https://github.com/tg6053sd/LifePlanAPP/blob/main/infra/bootstrap.yaml`
   （PRをマージする前は `main` を `claude/project-thread-p1zlkz` に読み替え）
2. ファイル右上の「…」または ⬇（Download raw file）を押し、「ダウンロード」で保存（「ファイル」アプリの「ダウンロード」フォルダに入ります）
3. AWSコンソールで「CloudFormation」を検索して開く →「スタックの作成」→「新しいリソースを使用（標準）」
4. 「テンプレートファイルのアップロード」→「ファイルを選択」で、保存した `bootstrap.yaml` を選ぶ →「次へ」
5. スタック名: `kakeibo-bootstrap`
6. パラメータ
   - `AlertEmail`: 予算アラートを受け取るメールアドレス（すでにAWS Budgetsで月500円の予算を作っているなら空のまま）
   - `MonthlyLimitUSD`: `3`（約450〜500円）
   - `CreateOidcProvider`: 通常は `true`（「すでに存在する」というエラーが出たら `false` でやり直し）
7. 「次へ」→ 一番下の「AWS CloudFormation によって IAM リソースが作成される場合があることを承認します」にチェック →「送信」
8. 状態が `CREATE_COMPLETE` になったら「出力」タブを開き、`DeployRoleArn` の値（`arn:aws:iam::…:role/kakeibo-github-deploy`）を長押ししてコピー

AlertEmail を入れた場合は、AWSから届く確認メールのリンクを押しておきます。

## 3. GitHubに2つの秘密の値を登録する

1. Safariで `https://github.com/tg6053sd/LifePlanAPP/settings/secrets/actions` を開く（GitHubアプリではなくSafariで）
2. 「New repository secret」で次の2つを登録
   - Name: `AWS_ROLE_ARN` / Secret: 手順2でコピーした値
   - Name: `APP_PASSCODE` / Secret: 夫婦で使う合言葉（6文字以上。推測されにくいもの）

## 4. 公開する

1. プルリクエストを「Merge」すると、自動で公開が始まります（3〜5分）
   - マージ済みの場合は `https://github.com/tg6053sd/LifePlanAPP/actions/workflows/deploy.yml` →「Run workflow」
2. `Actions` タブで実行中の「Deploy」を開き、緑のチェックになったら画面下の **Summary** に表示される「アプリのURL」をコピー

## 5. iPhoneのホーム画面に置く（夫婦それぞれ）

1. アプリのURLをSafariで開く
2. 共有ボタン →「ホーム画面に追加」
3. ホーム画面の「わが家の予算」を開き、自分の名前を選んで合言葉を入れる

奥様には、アプリのURLと合言葉をLINEなどで送ってください。

## 費用の目安（月）

| 使うもの | 夫婦2人で使う量の目安 | 無料枠 | 費用 |
| --- | --- | --- | --- |
| Lambda（画面とAPI） | 数千回 | 100万回・40万GB秒（常時無料） | 0円 |
| Lambda 関数URL | ― | 追加料金なし | 0円 |
| DynamoDB（データ） | 数MB、読み書き5ユニット | 25GB・読み書き各25ユニット（常時無料） | 0円 |
| CloudWatch Logs | 数MB（14日で自動削除） | 5GB（常時無料） | 0円 |
| CloudFormation のテンプレート置き場（S3） | 数KB | ― | 1円未満 |
| GitHub Actions | 月数回のデプロイ | 無料枠内 | 0円 |

API Gateway・S3での画面配信・CloudFront は使っていないので、常時無料枠の範囲で動きます。万一アクセスが急増しても、手順2の予算アラート（3ドル）でメールが届きます。

## 合言葉を変えたいとき

GitHubの `APP_PASSCODE` を変更して、手順4の「Run workflow」をもう一度実行します。変更すると、夫婦とも再ログインが必要になります。
