# Payment Log

支払った瞬間に、数秒で記録できる個人向け支払いログです。企画書のMVP方針に沿い、金額と支払い方法だけで登録でき、名目・グループは必要なときだけ追加できます。

## 開発

Node.js 26.13.1 (LTS)とpnpm 11.21.0はプロジェクトの `mise.toml` で固定しています。

```bash
mise install
mise exec -- pnpm install
mise exec -- pnpm dev
```

ブラウザで `http://localhost:3000` を開いてください。初回起動時に支払い方法の初期値（現金、Suica、PayPay、Visa、Mastercard、QUICPay）がIndexedDBへ作成されます。

## Proxmox LXC / Docker Compose での運用（Issue #36）

非特権LXC（または互換性のあるVM）向けに、Node.js 26.13.1 / pnpm 11.21.0 のマルチステージイメージ、PostgreSQL 17の永続Volume、明示実行するDrizzleマイグレーションを用意しています。初回起動の概要は以下のとおりです。

```bash
cp .env.docker.example .env.docker
chmod 600 .env.docker
# .env.docker のパスワード、DATABASE_URL、APP_IMAGE_TAGなどを編集
docker compose --env-file .env.docker config -q
docker compose --env-file .env.docker build app migrate scheduler
docker compose --env-file .env.docker up -d --wait db
docker compose --env-file .env.docker run --rm migrate
docker compose --env-file .env.docker up -d --no-build --wait app scheduler
```

ポートは初期状態では `127.0.0.1:3000` にのみ公開され、DBのポートはホストに公開しません。既存リバースプロキシからのHTTPS公開とGoogle OAuthは別途設定が必要です。**実運用に入る前に** [LXCデプロイ・更新・バックアップ/復元手順](docs/deployment-lxc.md) を確認してください。通常の更新で `docker compose down -v` は実行しません。

既存LXCの更新は、初回の `.env.docker` 設定が済んでいれば `./deploy.sh` で自動化できます。最新の `main` を取得し、コミットSHAでDockerイメージをタグ付け、DBの検証済みバックアップ・マイグレーション・`app` と `scheduler` の起動確認、およびschedulerの単発実行によるDB処理の成功確認を行います。実行前の確認には `./deploy.sh --dry-run` を使用してください。詳細・失敗時の扱いは[更新手順](docs/deployment-lxc.md#5-更新とロールバック)にあります。

## Tailscale限定・ログインなしの同期（Issue #38）

`AUTH_MODE=trusted-proxy-single-user` を明示すると、Googleログインを使わず、**Tailnet参加端末だけ**が同じ固定ユーザーIDで同期できます。Local Only と Google OAuth の既存モードも利用できます。これはパスワード不要の公開サービスではありません。**Tailscaleのアクセス制御・同一LXC内の信頼済みHTTPSプロキシ・秘密ヘッダー**が認証境界になります。

1. `.env.docker` に `AUTH_MODE=trusted-proxy-single-user`、`SINGLE_USER_ID`（固定UUID）、`TRUSTED_PROXY_TOKEN`（32バイト以上の乱数をbase64url化）、`TRUSTED_PROXY_ORIGIN`（`https://payments.example.com` のような完全なHTTPS Origin）を設定。Google/E2Eの認証変数は空にする。
2. DB migrationの後、`docker compose --env-file .env.docker run --rm migrate node scripts/bootstrap-single-user.mjs` で固定ユーザーを作成。既存ユーザーのIDを自動転用・統合しない。
3. 同じLXC内のリバースプロキシのみから `127.0.0.1:3000` に接続し、外部からの秘密ヘッダーを**必ず上書き**する。HTTPSの443はTailscale IPにのみbindし、Split DNSとDNS-01証明書、Tailnet ACLを設定する。

詳細な [Tailscale + Nginx設定・疎通試験・復旧手順](docs/deployment-lxc.md#tailscale限定の単一ユーザー同期-issue-38) を必ず確認してください。端末で初めて同期する時は明示確認が必要で、既存の別IDに紐づく端末は自動的に切り替わりません。

## 0円の支払い（Issue #80）

全額割引・ポイント充当・無料取得も、金額欄に明示的に `0` を入力して1件の支払いとして記録できます。通常の登録・編集、プリセットの定義/実行、定期ルールの固定額・見込み額・確認時の実額に対応します。空欄は0円ではありません（変動額ルールの見込み額は従来どおり省略可）。金額は0以上9,007,199,254,740,991以下の安全整数です。 個別金額は従来どおり数値として保存し、合計は任意精度の整数で計算するため複数明細の合算がこの上限を超えても正しく表示されます。

0円は履歴・検索・件数に含まれ、金額の合計には0円として寄与します。最大金額を0として絞り込めます。0円の定期記録はスキップと異なり、Paymentを実際に1件以上作成し、その予定回を再生成しません。JSON v6/CSV、Push/Pullも0を保持します。

**更新時は migration `0013_nonnegative_amounts` を適用し、全同期端末を更新してから0円記録を使用してください。** 旧版は0円を含むPullやJSONを拒否し得ます（データ形式のバージョンは変更していません）。先にDBバックアップを取得し、新しいアプリ・scheduler起動前にmigrationを適用します。既存金額を保持したままPostgreSQLの金額列をbigintへ拡張するため、テーブルの書き換え・排他ロックに備えてメンテナンス時間を確保してください。

## 定期支払い（Issue #44、#66、#67）

設定画面の「定期支払い」で、日・週・月・年単位のルールを作成・編集・停止できます。間隔は1〜9999の整数で、例えば「2」「週ごと」を選ぶと隔週になります。保存前に次回予定を確認できます。支払い方法は必須で、GroupとCategoryは任意です。

- 開始日と終了日は日本時間の暦日で、両端を含みます。開始日を含む週・月・年から間隔を数え、開始日より前の候補を除きます。
- 週は月曜始まりです。曜日は複数選べ、未選択なら開始日と同じ曜日です。例えば水曜開始の「2週ごと、月・木」は初週の木曜、2週間後の月曜・木曜の順になります。
- 月は開始日と同じ日、指定日（1〜31日）、月末から選べます。30日指定なら2月は28日か29日、3月は30日です。月末指定なら3月は31日です。年単位で2月29日開始なら平年は2月28日、閏年には2月29日に戻ります。
- 条件を変更すると、当日を含む直近366日の未処理分も新しい条件で計算します。対象外になった未処理回は候補から消え、新たに該当する過去の日付も自動記録の対象になり得ます。過去の分を追加したくない場合は開始日を調整してください。記録済み・削除済み・スキップ済みの状態は元の日付に残り、同じ日が再び対象になっても二重に記録しません。
- **金額種別と記録方式**：固定額/変動額と、自動記録/確認して記録を独立して選べます。固定額＋自動記録はschedulerが予定日に記録し、固定額＋確認は候補を表示して「記録」した回だけPaymentを作ります。変動額は確認して記録のみ対応し、実額入力後に記録します。
- **スキップ**：確認方式の予定回は記録せずスキップできます。スキップ状態は端末・サーバーへ同期し、schedulerや再実行で勝手に記録されません。スキップは取り消して確認待ちへ戻せます。
- 日本時間（Asia/Tokyo）の暦日を使い、月末の存在しない日はその月の末日へ丸めます。サーバー再開時は当日を含む直近366日の未処理回を補完します。
- 同じ予定回は端末・サーバー共通の決定的なPayment IDとDB一意制約で識別し、編集・論理削除後は再自動記録しません。
- サーバー同期がない`local-only`では自動記録されません。ローカルのルールは保存でき、予定の手動記録・スキップは可能です。

更新時は**migration 0010 を適用してから新しいアプリと scheduler を起動**し、利用する全端末を更新してから新しい周期を設定してください。JSONバックアップは v6 で曜日・間隔・月末を含む定期ルール、予定回のスキップ状態、削除済み予定回の記録、支払いプリセットを保持します。v1〜v5 も読み込めます。復元時はschedulerを止めて取り込み・同期を済ませてから再開してください。詳細は[デプロイ手順](docs/deployment-lxc.md#定期支払い-schedulerissue-44)にあります。

## 支払いプリセット（Issue #65）

設定画面から「支払いプリセット」を開くと、通勤など毎回同じ複数明細を順序付きで保存できます。記録画面のプリセットからワンタップで一括登録でき、「確認」から登録日時（日本時間）・明細の一時除外・金額変更もできます。

ワンタップ登録では全明細に同じ実行日時を記録します。履歴は支払日時が新しい順、同じ場合は登録日時が新しい順に表示し、同じプリセット実行の明細は定義順に並べます。既存の午前0時の記録は変更しません。

- 実行時は各明細を独立したPaymentとして、単一IndexedDBトランザクションでまとめて保存します。
- 同じ確認操作の連打・再試行は決定的なPayment IDで二重生成しません。別の実行として同日に複数回登録することはできます。
- アーカイブ済みGroup/Categoryはグループなし・未分類へ安全に補正します。支払い方法が利用できない明細は実行前に選び直してください。
- 実行してもプリセット定義や記録済みPaymentは変更されません。プリセットは同期・JSONバックアップにも含まれます。

## 定期予定でプリセットを使う（Issue #68）

「定期支払い」ルールで「支払いプリセット（任意）」を選ぶと、その予定回は**確認して記録**で処理します。予定日に明細一覧を開き、金額変更・不要な明細の除外・日本時間の登録日時指定を行って記録できます。4明細をまとめて記録しても予定回は1件の処理済み状態となり、再度同じ日を登録できません。不要な日は「スキップ」で支出ゼロ件とし、プリセットの内容は更新されません。

木曜以外の臨時実行は記録画面のプリセットから行えます。こちらは定期予定回とは独立しており、同日に複数回実行可能です。プリセットをアーカイブした場合は既存履歴を残し、以後の定期予定からは実行不可にします。復旧にはプリセットを再表示するか定期ルールを編集してください。

- 予定回の複数Paymentと記録済みマーカーは、端末内で1つのIndexedDBトランザクションとして保存されます。複数端末の同時オフライン登録では、同期サーバーで最初に確定した予定回を採用し、競合で拒否された仮明細は実際に記録後削除された履歴とは区別して端末から除去し、先着スキップを解除しません。
- 旧式の単一支払い定期ルールとschedulerの固定額自動記録は維持し、明細プリセットを使うルールではschedulerによる自動生成はしません。
- アップグレード時に残っている旧Outboxや旧JSONの定期ルールは、プリセット参照が省略されている場合、既存の参照と確認方式を保持します。古い更新は同期を妨げず無視し、現行形式での明示的な参照解除は従来どおり適用します。確認画面を開いた後にプリセットが更新された場合は、登録前に開き直して明細を確認してください。
- **デプロイ時はアプリ更新前に migration `0012_recurring_preset` を適用**してください。古いクライアントは予定回の複数明細を想定していないため、端末は順次更新してください。同期する端末がすべて更新済みになるまで、新しい複数明細ルールの実運用は控えてください。
- JSONバックアップ（v6）は予定回とプリセット参照、記録済み明細IDを保持します。旧アプリがこの情報を無視して復元しないよう、従来のv5から形式を更新しています。旧v5や開発版で作成されたv5の新形式データも、完全性を検証した上で読み込めます。取り込み時は競合する記録を予定回単位で既存の確定状態を優先し、過去の単一支払い記録は変換しません。

## 環境変数

`.env.example`を`.env.local`へコピーして使用します。Local Firstの画面操作には認証用環境変数は必要ありません。

| 変数 | 用途 | 必須 |
| --- | --- | --- |
| `DATABASE_URL` | Drizzleのマイグレーション、認証、同期API | DBを使う場合 |
| `AUTH_MODE` | `auto`（従来互換）/ `google` / `local-only` / `trusted-proxy-single-user` | 省略時は`auto` |
| `SINGLE_USER_ID` | trusted modeの固定UUID | trusted mode |
| `TRUSTED_PROXY_TOKEN` | プロキシが付与する32バイト以上の秘密トークン（base64url） | trusted mode |
| `TRUSTED_PROXY_ORIGIN` | 端末が使う厳密なHTTPS Origin（末尾スラッシュなし） | trusted mode |
| `AUTH_SECRET` | Auth.jsのJWT署名 | Googleログイン / CIの同期E2E時 |
| `AUTH_GOOGLE_ID` | Google OAuth Client ID | Googleログイン時 |
| `AUTH_GOOGLE_SECRET` | Google OAuth Client Secret | Googleログイン時 |
| `E2E_AUTH_USER_ID` / `E2E_AUTH_SECRET` | CI専用の同期E2E用Credentials provider | CIのE2E時のみ |
| `SYNC_TEST_DATABASE_URL` | PostgreSQL統合テストの接続先 | 統合テスト時 |
| `BASE_URL` | Playwright E2Eの接続先 | 接続先を変更する場合 |

`AUTH_MODE=auto`（既定）の場合、`AUTH_SECRET`、`AUTH_GOOGLE_ID`、`AUTH_GOOGLE_SECRET`、`DATABASE_URL`がすべて揃ったときだけGoogleログインを有効にします。不足時はLocal Onlyです。`AUTH_MODE=google` または `trusted-proxy-single-user` の設定不備は**起動エラー**とし、匿名同期へ切り替わりません。

## 実装済みMVP

- 支払い登録（円整数、支払い方法、任意の名目）
- Current Groupによる自動グループ付与
- IndexedDBへのローカル保存とOutbox記録
- オフライン表示、Service Worker、インストール可能なPWAマニフェスト
- 履歴の日時表示・名目、金額、期間、グループ、支払い方法による複合検索
- 今月・前月・任意期間の支払い集計、グループ別・支払い方法別の内訳
- 履歴の表示中Paymentに対するグループ・支払い方法の一括変更、論理削除
- 設定画面からのCSV/JSONエクスポート（論理削除済みを除外）
- 設定画面からのJSONバックアップ取込（内容プレビュー、更新日時による競合解決、Outbox連携）
- 支払いの編集・論理削除
- グループ作成、Current Group設定、詳細・合計、削除時の支払いグループ解除
- 支払い方法の追加、名前変更、並び替え、アーカイブ・再表示
- 定期支払いルール（固定額のサーバー自動記録、変動額の確認後記録）

## 認証（Issue #1）

認証基盤はAuth.js + Google OAuthです。`AUTH_SECRET`、`AUTH_GOOGLE_ID`、`AUTH_GOOGLE_SECRET`、`DATABASE_URL`の4つがすべて設定されている場合だけログインを有効にします。いずれかが未設定、または認証用データベースが一時的に利用できない場合は、画面に `Local Only` を表示してローカル記録をそのまま利用できます。

Google Cloud側の承認済みリダイレクトURIには、開発時は次を登録してください。

```text
http://localhost:3000/api/auth/callback/google
```

`AUTH_SECRET`はNode.js 26で生成できます。

```bash
mise exec -- node -e "console.log(require('node:crypto').randomBytes(32).toString('base64url'))"
```

アプリ内の`users.id`はAuth.js/Drizzleが生成するUUIDとし、Googleのstable subjectは`accounts.provider = google`と`accounts.provider_account_id`の組み合わせで保持します。初回ログイン後も、確認ボタンを押すまで既存のIndexedDBデータをサーバーへ送信しません。確認後は既存Outboxをこのアカウントへ送信しますが、データの削除や統合は行いません。

## 同期について

`/api/sync/push` は、端末とアカウントの紐付けを確認した認証済みユーザーのOutboxをPostgreSQLへ一方向同期します。未ログイン、確認前、認証設定未完了、またはサーバー未設定の場合はエラーまたは送信停止となり、クライアントはOutboxを保持します。Pushでは `users` / `groups` / `payment_methods` / `payments` / `user_settings` をサーバー側の`user_id`でupsertします。古い更新をサーバー側で無視した場合は、現在のサーバーEntityをレスポンスにも含めてクライアントを収束させます。

`/api/sync/pull?cursor=...` は、同じ認証済みユーザーの変更をサーバー採番の `sync_version` 順で返します。cursorはopaqueなページング値で、論理削除も変更として含まれます。`updatedAt` はクライアント間のLWW判定用に保持し、cursorの進行には使用しません。クライアントはPush応答と全Pullページを収集し、予定回マーカーと明細の整合性を検証してIndexedDBで一括適用します。同期途中の通信失敗時はカーソル・Outbox・確定状態を保持して再試行します。remote applyでは新規Outboxを生成しません。ローカルより新しい変更を優先し、保留中のローカル変更がある場合は古いリモート変更を保持します。Push側でもサーバーの新しい状態を古い更新で上書きしません。

詳細な実装判断と未実装項目は [docs/implementation-status.md](docs/implementation-status.md) を参照してください。

## PostgreSQL / Drizzle

PostgreSQLのテーブル定義は `src/server/db/schema.ts`、初回マイグレーションは `drizzle/` にあります。接続先を `.env.local` の `DATABASE_URL` に設定して実行します。

```bash
cp .env.example .env.local
# .env.local の DATABASE_URL を接続先に変更
mise exec -- pnpm db:check
mise exec -- pnpm db:migrate
```

スキーマを変更した場合は、次のコマンドで新しいマイグレーションを生成します。

```bash
mise exec -- pnpm db:generate
```

## テストとリリース運用

Node.js 26のmise環境で、次の順にローカル検証できます。

```bash
mise exec -- pnpm typecheck
mise exec -- pnpm test
mise exec -- pnpm db:check
mise exec -- pnpm build
mise exec -- pnpm exec playwright install chromium
mise exec -- pnpm test:e2e
```

CIではPostgreSQLマイグレーション、型検査、Vitest（統合テストを含む）、本番ビルド、ChromiumのPlaywright E2Eをすべて実行します。さらにDocker Composeから独立したPostgreSQLとstandalone本番アプリを起動し、マイグレーション、HTTP/PWAアセット、DB永続化、バックアップ復元を検証します。Playwrightの同期E2EだけはCI専用Credentials providerでテストユーザーを発行し、認証済みのPush/Pullを実際のPostgreSQLに対して検証します。開発の基準ブランチは `main` とし、機能ブランチのPRは原則 `main` をbaseにします。依存する変更をstackする場合は下位PRから順番にマージします。

現在のアプリバージョンは `0.1.0` です。v0.1.0ではLocal First、Google OAuthを設定した同期、JSONバックアップ、主要画面のブラウザE2Eをリリース確認範囲とします。コンテナ構成と運用手順は実装しましたが、Proxmox上での実配備と実Googleアカウントでの運用検証は別作業です。
