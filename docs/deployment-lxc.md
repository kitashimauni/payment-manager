# Proxmox LXC + Docker Compose デプロイ手順

Issue #36 の再現可能なデプロイ構成。`compose.yaml` は Next.js アプリ、PostgreSQL 17、単発の Drizzle マイグレーション、Issue #44 の定期支払いschedulerを分離する。これは **既存の Proxmox ホストへ実際に配備する前の手順**であり、公開 DNS、TLS 証明書、Google OAuth Client の設定は別途行う。

## 1. LXC と Docker の準備

- 原則 **非特権 LXC**、Debian 系ゲストを使用。初期割当の目安は 2 vCPU / 4 GiB RAM（ビルドに余裕を持たせる場合 6–8 GiB）/ 20–32 GiB 以上のディスク。DB・バックアップの増加に合わせて増量する。
- Proxmox 側で LXC を停止し、現在の feature 設定を確認してから `nesting=1`、必要な場合は `keyctl=1` を有効化する。例：`pct config <CTID>`、`pct set <CTID> -features nesting=1,keyctl=1`。既存 feature の上書きに注意する。
- ゲスト内に [Docker Engine と Compose plugin の公式手順](https://docs.docker.com/engine/install/debian/) で導入する。Docker の **rootless mode が必須という意味ではない**（非特権なのは LXC 自身）。
- Proxmox ホストに Docker を直接インストールしない。LXC を特権化したり AppArmor を無効化して問題を回避しない。

動作の事前確認（LXC 内）：

```bash
docker version
docker compose version
docker info --format 'driver={{.Driver}} root={{.DockerRootDir}}'
findmnt -no FSTYPE /
docker run --rm hello-world
```

特に Proxmox が ZFS の場合、LXC 内の backing filesystem と Docker のストレージドライバを確認する。OverlayFS / fuse-overlayfs や cgroup / AppArmor に互換性問題がある場合は、ログを確認して Proxmox の正規の設定範囲で解決する。解決できなければ **同じ Compose 設定を Debian VM に移す**。また、LXC のバックアップ対象・bind mount の扱いはホスト側のストレージ構成で異なる。

## 2. 設定とネットワーク

```bash
git clone https://github.com/kitashimauni/payment-manager.git
cd payment-manager
cp .env.docker.example .env.docker
chmod 600 .env.docker
```

`.env.docker` を編集し、少なくとも以下を設定する。

- `POSTGRES_USER`、`POSTGRES_PASSWORD`、`POSTGRES_DB` を本番用に変更する。
- `DATABASE_URL` は上記と一致させ、**接続先ホストを `db`** とする（LXC内 `localhost` ではない）。パスワードに URL の予約文字を使う場合は URL 側でパーセントエンコードする。
- `APP_IMAGE_TAG` は `git rev-parse --short HEAD` の結果など、**デプロイするコミット固有の値**に変更する。サンプルの `local` は CI / 試用向けで、更新後のロールバック用には適さない。
- `APP_BIND_ADDRESS=127.0.0.1` は同じ LXC 内にリバースプロキシがある場合の初期値。別 LXC の既存プロキシから接続する場合に限り、この LXC の**特定の内部 IP アドレス**へ変更し、Proxmox / ゲストのファイアウォールで接続元をプロキシに限定する。`0.0.0.0` への無条件公開は避ける。
- `AUTH_SECRET`・`AUTH_GOOGLE_ID`・`AUTH_GOOGLE_SECRET` は未設定なら Local Only のまま動作する。Google OAuth を有効化する場合はこれらと正常な `DATABASE_URL` が必要。`AUTH_URL` は公開 HTTPS の URL、Google Cloud の callback は `https://<公開ドメイン>/api/auth/callback/google` に合わせる。
- `AUTH_MODE` は既定で `auto`。明示的な `google` は認証設定不足で起動を拒否し、`local-only` はOAuth変数があってもサーバー同期を無効にする。Issue #38の `trusted-proxy-single-user` は下記の専用節を参照する。
- リバースプロキシが `Host`、`X-Forwarded-Host`、`X-Forwarded-Proto` を信頼できる値に**設定し直す**ことを確認した場合のみ `AUTH_TRUST_HOST=true` にする（Auth.js は転送ヘッダーを信頼する）。クライアントが任意の値を送り込める設定で有効化しない。

PostgreSQL の `5432` はホストへ公開しない。`db` は Docker の `internal` ネットワークにのみ所属し、`app` は内部DBネットワークとWeb用ネットワークに所属する。本番の TLS 終端は既存リバースプロキシで行う。

**重要：** `http://LXCのIP:3000` は別端末のブラウザでは通常 secure context にならないため、Service Worker とオフライン PWA を正常に使うには HTTPS が必要。`localhost` での動作確認は例外。URL / Origin を変更すると以前の IndexedDB と Outbox は自動で移動されないため、移行前に設定画面の JSON エクスポート、移行後にインポートを検討する（未同期データを特に確認する）。

## Tailscale限定の単一ユーザー同期（Issue #38）

この節はGoogle OAuthを使わない、**個人管理のTailnet専用**の構成。ログイン画面をなくす代わりに、Tailnetへの参加許可そのものがアプリのアクセス権となる。複数人で同じTailnetを使う場合は、ACL/grantsで指定端末・ユーザーだけに許可する。**インターネット向け443公開、サーバーの `0.0.0.0:3000` 公開、外部プロキシとの平文区間は避ける。** Tailscaleの制御プレーンや参加端末が侵害されると単一ユーザーの全記録を操作できるため、運用者がそのリスクを受容する構成である。

### 1. LXC内のTailscale・DNS・TLS

1. 非特権LXC内へTailscaleをインストールし、管理するTailnetへ参加させる。必要な `/dev/net/tun` の受け渡しはProxmox側の正規の方法で設定し、**特権LXC化やAppArmor無効化はしない**。`tailscale status` と `tailscale ip -4` でLXCのTailnet IPv4を確認する。
2. Tailnet ACL/grantsで、対象LXCの **TCP/443** を管理者の端末にのみ許可する。ゲストのファイアウォールでも443の入力は `tailscale0` に限定し、LAN/WAN側には公開しない。Dockerの公開ポートは引き続き `APP_BIND_ADDRESS=127.0.0.1`、`APP_PORT=3000` を厳守する。
3. 管理するドメイン（例 `payments.example.com`）をSplit DNSでTailnet IPv4へ解決する。各利用端末がTailscale DNSを使って同じFQDNへ到達できることを確認する。**HTTPとHTTPSでOriginは異なる**ため、初回からHTTPSのURLだけを使う。
4. DNSサービスのAPIを使う **ACME DNS-01** でそのFQDN用の公開信頼チェーンを持つ証明書を取得する。DNS-01は443や80の公開を必要としない。DNS API tokenは最小権限・rootのみ読取で保管し、更新後のNginx reloadまで定期実行・監視する。DNS provider用のACME plugin/APIのコマンドは契約DNSによって異なるため、各providerの正式手順に合わせる。

### 2. 固定IDと秘密トークンの準備

`.env.docker` に以下のように設定する（値は実際に生成し、**同じ秘密トークンはプロキシ設定にも登録**する）。UUIDと秘密は初回起動後に不用意に変更しない。

```dotenv
AUTH_MODE=trusted-proxy-single-user
SINGLE_USER_ID=<uuidgenで生成したUUID>
TRUSTED_PROXY_TOKEN=<32バイト以上の乱数をbase64urlで表現した値>
TRUSTED_PROXY_ORIGIN=https://payments.example.com
APP_BIND_ADDRESS=127.0.0.1
AUTH_SECRET=
AUTH_GOOGLE_ID=
AUTH_GOOGLE_SECRET=
```

生成例：`uuidgen` と `openssl rand -base64 48 | tr '+/' '-_' | tr -d '=\n'`。パスワードやトークンをシェル履歴・ログ・Gitに残さない。`AUTH_URL`、`AUTH_TRUST_HOST` はtrusted modeでは認証に使わず、認証は必ずサーバーが検証する秘密ヘッダーと正しいOriginに依存する。

**DB migration後、アプリを公開する前**に固定ユーザー行を作成する：

```bash
docker compose --env-file .env.docker up -d --wait db
docker compose --env-file .env.docker run --rm migrate
docker compose --env-file .env.docker run --rm migrate node scripts/bootstrap-single-user.mjs
docker compose --env-file .env.docker up -d --no-build --wait app scheduler
```

Bootstrapは同じUUIDなら再実行可能だが、既存OAuthユーザーの支払いデータを統合・転用しない。`SINGLE_USER_ID` を変更しても旧ユーザーの記録は自動移行されず、既存端末も所有者不一致でPushを停止する。変更する際はまずDB/端末のJSONバックアップを取り、手動移行の要否を判断する。

### 3. 同一LXC内Nginxの例

この例はNginxを **Docker外の同じLXC** で実行し、証明書をDNS-01で取得済みとする。`100.101.102.103` は手元の `tailscale ip -4` の結果へ、ドメイン・証明書パスは実際の値へ置き換える。秘密トークンを公開設定へ直書きせず、`/etc/nginx/private/payment-manager-token.conf` に管理者権限で設置し、`root:root 0600`（親ディレクトリは `0700`）にする。Nginx masterが設定読込できることを確認する。

```nginx
# /etc/nginx/private/payment-manager-token.conf （秘密ファイル）
proxy_set_header X-Payment-Manager-Proxy-Token "<TRUSTED_PROXY_TOKENと同じ値>";
```

```nginx
# /etc/nginx/sites-available/payment-manager.conf
server {
    listen 100.101.102.103:443 ssl;
    server_name payments.example.com;
    ssl_certificate     /etc/letsencrypt/live/payments.example.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/payments.example.com/privkey.pem;

    # 未知のHostやHostヘッダー偽装をアプリへ流さない。
    if ($host != payments.example.com) { return 421; }
    location / {
        proxy_pass http://127.0.0.1:3000;
        proxy_http_version 1.1;
        proxy_set_header Host payments.example.com;
        proxy_set_header X-Forwarded-Host payments.example.com;
        proxy_set_header X-Forwarded-Proto https;
        proxy_set_header X-Forwarded-For $remote_addr;
        proxy_set_header X-Real-IP $remote_addr;
        # クライアント指定値は転送しない。常に秘密の固定値へ上書きする。
        include /etc/nginx/private/payment-manager-token.conf;
    }
}
```

**クライアントが送った `X-Payment-Manager-Proxy-Token` はNginxの `proxy_set_header` で必ず上書き**する。認証には `Host`、`X-Forwarded-*`、`Tailscale-User-Login` 等を使用しない。`Origin` / `Sec-Fetch-Site` はブラウザ送信値を保持してアプリ側で検証する。POSTは正確な `TRUSTED_PROXY_ORIGIN` の `Origin` が必須、GETも異なるOriginとcross-site/same-site Fetch metadataを拒否する。`X-Payment-Manager-Expected-User` は所有者不一致を検出するためのクライアント申告値で、認証情報ではない。

Nginxで `nginx -t` → reloadした後、`ss -ltn` で443がTailnet IPだけ、3000がloopbackだけでlistenしているか確認する。別のdefault serverやProxmox NATにより443がLAN/WANでも到達可能になっていないか、**Tailnet外の端末からの接続不能を実測**する。

### 4. セキュリティと同期の受入試験

- LXC内から `curl -i -X POST -H 'Origin: https://payments.example.com' http://127.0.0.1:3000/api/sync/push` を試し、**403** になること（秘密ヘッダーなし）。外部から秘密ヘッダーを偽装しても、プロキシで上書きされることをNginx設定と実測で確認する。
- Tailnet参加端末のブラウザで `https://payments.example.com` を開き、`/api/sync/identity` が認証済み・固定IDで返ること。Tailnet非参加端末から443が到達不能であること。
- 最初の端末で同期開始確認ボタンを押す**前**にはPushされないこと。支払いを作成してから確認し、2台目でも同じURLを開いて確認後、Pullで支払いが届くこと。
- オフライン中もIndexedDBへ記録が残り、オンライン復帰時にOutboxから同期できること。異なる同期ユーザーで利用済みのブラウザでは、警告が表示されPushを拒否すること。
- 不正Originやcross-site metadata、欠落・不正な秘密トークン、未bootstrapのDBユーザーではPush/Pull/identityが失敗すること。アプリをpublicインターネットに公開しないこと。

障害時はローカル記録を維持し、まず `tailscale status`、Split DNS、TLS証明書期限、Nginxのsecret include、Dockerログ、`users`行を確認する。DBを復元する場合も同じ `SINGLE_USER_ID` を維持する。`AUTH_MODE=local-only` へ一時切替するとサーバー同期を停止できる（端末ローカルデータは削除しない）。**同期を別ユーザーに再結合する機能ではない**。秘密トークン漏洩時はアプリとプロキシ双方を同時にローテーションし、Tailnetのアクセス権を再点検する。

## 3. 初回起動

以下のコマンドはリポジトリ直下で実行する。`.env.docker` は Git 管理・Docker build context から除外され、Google OAuth や DB の秘密情報はビルド時に渡さない。

```bash
docker compose --env-file .env.docker config -q
docker compose --env-file .env.docker build app migrate scheduler
docker compose --env-file .env.docker up -d --wait db
docker compose --env-file .env.docker run --rm migrate
docker compose --env-file .env.docker up -d --no-build --wait app scheduler
```

`migrate` は `tools` profile に置いた明示的な一回限りのサービスで、通常の `up` では走らない。`app` は DB の healthcheck を待つが、**マイグレーション完了を自動保証するわけではない**ので、必ず上記の順番に実行する。失敗した場合は新アプリを開始しない。

```bash
docker compose --env-file .env.docker ps
docker compose --env-file .env.docker logs --tail=100 app scheduler db
curl -fsS http://127.0.0.1:3000/ -o /dev/null
curl -fsS http://127.0.0.1:3000/manifest.webmanifest -o /dev/null
curl -fsS http://127.0.0.1:3000/sw.js -o /dev/null
curl -fsS http://127.0.0.1:3000/icons/icon-192.png -o /dev/null
```

`APP_BIND_ADDRESS` を変更した場合は curl のアドレスも合わせる。さらに HTTPS で実際のスマートフォンから支払い登録、再読込、オフライン登録、オンライン復帰後の同期、Google OAuth（設定した場合）を確認する。PWA のブラウザ E2E は既存 Playwright テストも参照する。

### 定期支払い scheduler（Issue #44）

- `scheduler` はアプリとは独立したNodeプロセス。`DATABASE_URL` でPostgreSQLに直接接続し、ブラウザ/PWAの起動、HTTPアクセス、ログイン状態に依存しない。**DBマイグレーション完了後**に起動する。
- 認証モードと同期機能の有効性に従う。`local-only` とOAuth未設定の `auto` は何も生成しない。`trusted-proxy-single-user` は固定 `SINGLE_USER_ID` のユーザー分だけ処理し、Google OAuthモードでは同期対象ユーザーのルールを処理する。OAuthの秘密値そのものはworkerに渡さず、Composeから設定有無のフラグのみを渡す。
- 起動直後と以後約1時間ごとに**日本時間（Asia/Tokyo）**の日付を確認する。固定額かつ記録方式が自動の有効なルールだけを対象とし、当日以前の未処理回を通常のPaymentへ記録する。確認方式のルール、変動額ルール、スキップ済みの予定回は自動記録しない。実際の請求・決済成功を確認する機能ではない。
- `scheduler` を停止した状態でもルールは保持され、再起動時に未処理回を補完する。ただし検索対象は**当日を含む直近366暦日**に制限する（古い未記録回を無制限に自動計上しない）。超過した停止・障害期間の支払いは、利用者が明細を確認して手動で調整する。
- 支払日はJSTの暦日で計算し、Paymentの `paidAt` はその日の **00:00 JST** とする。毎月の29〜31日や毎年2/29は、存在しない日を**その月の末日へ丸める**。月末指定は毎回その月の最終日を使う。週は月曜始まりで複数曜日を選択でき、省略すると開始日の曜日を維持する。日・週・月・年の間隔は開始日を含む期間を起点に数え、開始日・終了日は含む。既存ルールは migration 0010 適用後も開始日基準のまま動作する。時刻変更やDSTの影響を受けない。
- 支払いIDは`recurring:<ルールID>:<YYYY-MM-DD>`で決定的に生成する。DBの `(user_id, recurring_payment_id, recurring_occurrence_date)` 一意制約とユーザー単位のトランザクションロックで多重起動・再試行時の二重計上を防ぐ。Paymentの変更・論理削除後も同じ予定回は**再生成しない**。
- 確認方式の固定額・変動額ルールはschedulerによるPayment作成の対象外。アプリの確認待ちから記録するかスキップする。変動額は実際の金額を入力して記録する。スキップ済みの予定回はscheduler再実行でも記録しない。`local-only`の端末ではルールはローカルに保存できてもサーバー自動記録は利用できない。
- アーカイブ済み支払い方法とCategoryの参照は保持する。アーカイブ済み・削除済みGroupを参照するルールから生成するときはGroup紐付けを外す。削除済み支払い方法の参照を検出したルールは安全のためスキップする。

```bash
# workerの状態・失敗回を確認
docker compose --env-file .env.docker ps scheduler
docker compose --env-file .env.docker logs --tail=100 scheduler
# 一時停止（固定額の自動記録のみ停止。復旧時に対象期間を補完）
docker compose --env-file .env.docker stop scheduler
docker compose --env-file .env.docker up -d --no-build scheduler
# 結果を一度だけ検査する単発実行（同じ予定回の再記録なし）
docker compose --env-file .env.docker run --rm scheduler node scripts/run-recurring-scheduler.mjs --once
```

正常なログは `recurring-scheduler-tick`（`created` は新規明細数、`scanned` は処理対象回数）。サーバー同期が有効でないモードでは `recurring-scheduler-disabled` を出力する。接続障害などは `recurring-scheduler-error` として記録し次回に再試行する。`recurring-rule-skipped` はルールの参照先または固定額に問題があることを示す。常時稼働の確認にはDockerの再起動設定とログ監視を併用する。

## 4. 論理バックアップと復元テスト

PostgreSQL の名前付き Volume `postgres_data` は、コンテナ再作成や通常の `docker compose down` で消えない。ただし **Volume 自体はバックアップではない**。`docker compose down -v` や `docker volume rm` はDBデータを削除するので通常運用で実行しない。

バックアップは `pg_dump` の custom 形式で、カレントディレクトリの `backups/` に権限を制限して保存する。

```bash
bash scripts/backup-postgres.sh .env.docker
ls -lh backups/
```

スクリプトは dump 作成後に `pg_restore --list` で形式を検査し、成功したファイルだけを確定させる。`backups/` は Git と Docker build の対象外。機密性の高い支払い記録を含むので安全な場所に保管し、例えば日次取得・14〜30日分の世代保管を設定する。可能なら暗号化して **LXC の外部**（PBS/別サーバー/安全な保管先）にも複製する。定期ジョブには実行失敗の通知も設定する。Proxmox 側のLXCバックアップも併用し、bind mount が対象に含まれるか確認する。

**復元検証**は、運用DBを直接壊さず、同一PostgreSQL内の空テストDBか別環境で実施する。以下は例（必要容量とバックアップファイルを確認する）：

```bash
docker compose --env-file .env.docker exec -T db \
  sh -c 'createdb -U "$POSTGRES_USER" payment_manager_restore_check'
docker compose --env-file .env.docker exec -T db \
  sh -c 'pg_restore --no-owner --no-acl -U "$POSTGRES_USER" -d payment_manager_restore_check' \
  < backups/＜検証するファイル名＞.dump
docker compose --env-file .env.docker exec -T db \
  sh -c 'psql -U "$POSTGRES_USER" -d payment_manager_restore_check -c "\\dt"'
```

実DBへ復元する場合は **DB全消去を伴う作業**なので、バックアップとLXCスナップショットを検証し、アプリを停止してから行う。以下は操作者が対象名とファイルを再確認した上で実行する例。

```bash
docker compose --env-file .env.docker stop app scheduler
# 復元先DBの既存内容は削除される。続行前に対象DBとバックアップを再確認。
docker compose --env-file .env.docker exec -T db \
  sh -ec 'dropdb --if-exists --force -U "$POSTGRES_USER" "$POSTGRES_DB"; createdb -U "$POSTGRES_USER" "$POSTGRES_DB"'
docker compose --env-file .env.docker exec -T db \
  sh -c 'pg_restore --no-owner --no-acl -U "$POSTGRES_USER" -d "$POSTGRES_DB"' \
  < backups/＜復元するファイル名＞.dump
docker compose --env-file .env.docker up -d --no-build --wait app scheduler
```

復元後はログ、画面、レコード、認証、同期を確認する。復元は同じアプリとDBスキーマの組み合わせで行うのが安全。実DB復元の緊急時は問題発生前のアプリイメージも合わせて使用する。

## 5. 更新とロールバック

デプロイ前の `APP_IMAGE_TAG` を記録し、旧アプリイメージを削除しない。更新対象コミットは必要なレビュー・CIが通っていることを確認する。

### 0円対応の更新時の注意（Issue #80）

migration `0013_nonnegative_amounts` は支払い・定期ルールの金額列を既存行を保持したままintegerからbigintへ拡張し、非負の安全整数だけを許すCHECKへ変更する。ALTER TYPEはテーブル書き換え・排他ロックを伴う場合があるため、バックアップ済みで十分な作業時間を確保し、以下の通常手順（旧app/scheduler停止→migration→新app/scheduler起動）を用いる。すべての同期端末を更新するまで0円記録やその定期ルールを作成しない。旧クライアントは0円を含む同期応答を拒否する可能性がある。0円または従来のinteger範囲を超える金額が存在するDBを旧版へ戻すと互換性が失われるため、安易な旧版起動は避け、データ保持・バックアップ復元の影響を確認する。

### 推奨：ワンコマンド更新

既存のLXCに `.env.docker` と稼働中のPostgreSQLがある場合、**`main` ブランチの変更をコミット済みで、Git作業ツリーがクリーンであること**を確認し、次を実行する。

```bash
cd ~/payment-manager
./deploy.sh --dry-run
./deploy.sh
```

`deploy.sh` は `git pull --ff-only`、現コミットSHAによるDockerイメージタグ、Composeの設定検証、`app` / `migrate` / `scheduler` のビルド、DB起動待ち、`scripts/backup-postgres.sh` による**検証済みバックアップ**、`app` / `scheduler` の停止、マイグレーション、`--wait` 付き再起動、**schedulerの `--once` 単発実行**の順に実行する。常駐schedulerはDB処理に失敗してもログを出して再試行するため、コンテナ起動だけでは処理の成功を保証できない。単発実行が正常終了した場合だけ `.env.docker` の `APP_IMAGE_TAG` を自動更新するため、毎回手入力する必要はない。`--no-pull` を指定すると既に取得済みのローカル `main` コミットをデプロイできる。

単発実行は期限到来済みの固定額支払いを実際に記録する（通常のschedulerと同じ動作）。DBのユーザー単位ロックと一意制約により二重登録は防止される。単発実行の失敗時はタグを更新しないが、既に新コンテナが起動した可能性があるため、ログとDBの状態を確認して復旧すること。`AUTH_MODE=local-only` など意図的にschedulerが無効な構成では、無効を示すログを出して正常終了する。

ビルド・バックアップ・DB起動確認の段階で失敗した場合、旧アプリはそのまま動作する。**サービス停止後に失敗した場合は、旧アプリを自動起動しない**。マイグレーションがどこまで適用されたかを確認し、バックアップとアプリ/DBスキーマの互換性を判断してから復旧すること。`APP_IMAGE_TAG` は成功まで元の値を維持するが、失敗したデプロイが既に新コンテナを起動した可能性もあるため、実際のコンテナ状態も確認する。

`--dry-run` は現在のコミットと実行計画を表示し、Git pull・Docker操作・ファイル変更・バックアップを行わない。**初回セットアップ、DBの初期化、trusted-proxy単一ユーザーのbootstrapは自動化の対象外**であり、既存環境を更新するためのスクリプトである。

### scheduler の権限エラーからの復旧（Issue #72）

`deploy.sh` の `umask 077` は設定・バックアップ等の秘密ファイル保護のために維持する。スクリプト内の `git pull` で新規作成されるソースも `0600`、ディレクトリも `0700` になることがある。scheduler イメージではコピーしたソースと親ディレクトリの所有者・権限をビルド時に正規化し、非rootの `node` ユーザーで実行する。ホスト側の一括chmodやroot実行への変更は不要。

`scheduler one-shot verification` で `EACCES` が出て停止した場合、DB migration は既に適用済みの可能性がある。また、永続設定の `APP_IMAGE_TAG` が旧値でも、起動中の app/scheduler は新しいタグを使用している可能性がある。まず実際の状態とバックアップを確認する。

```bash
cd ~/payment-manager
docker compose --env-file .env.docker ps -a
docker compose --env-file .env.docker logs --tail=100 scheduler
grep '^APP_IMAGE_TAG=' .env.docker
ls -lt backups/payment-manager-*.dump
# 停止したデプロイの検証済みバックアップを選ぶ（実際のファイル名に置換）
backup=backups/payment-manager-YYYYMMDDTHHMMSSZ.dump
test -s "$backup" && docker compose --env-file .env.docker exec -T db pg_restore --list < "$backup" > /dev/null
```

バックアップの存在・検査結果と必要なDBスキーマの互換性を確認し、外部にも退避する。修正が `main` に反映され、作業ツリーがクリーンであることを確認してから再展開する。

```bash
git pull --ff-only
./deploy.sh --no-pull --dry-run
./deploy.sh --no-pull
docker compose --env-file .env.docker ps -a
docker compose --env-file .env.docker logs --tail=100 scheduler
docker compose --env-file .env.docker run --rm scheduler node scripts/run-recurring-scheduler.mjs --once
```

単発実行で `recurring-scheduler-tick`（有効時）または `recurring-scheduler-disabled`（無効時）が出て正常終了し、常駐schedulerが再起動ループになっていないことを確認する。復旧時も既存のDB Volumeを削除したり、マイグレーションを無条件で巻き戻したりしない。再展開が失敗した場合はそのフェーズのログを確認し、バックアップとDBの状態から次の操作を判断する。

### 手動更新（問題切り分け用）

1. `git pull --ff-only` で更新対象コードを取得し、`.env.docker` の `APP_IMAGE_TAG` をそのコミットの短縮SHAなどに変更する（旧タグを控える）。
2. `docker compose --env-file .env.docker build app migrate scheduler` で新しいタグのイメージを用意する。この時点では旧アプリ・schedulerを切り替えない。
3. `bash scripts/backup-postgres.sh .env.docker` でDBをバックアップし、ファイルの存在・検査結果・外部への退避を確認する。
4. `docker compose --env-file .env.docker stop scheduler` で旧workerを停止してから、`docker compose --env-file .env.docker run --rm migrate` を実行する。**失敗したらここで止める**。旧アプリとの後方互換性がないマイグレーションでは、先に `docker compose --env-file .env.docker stop app` して停止時間を取る。
5. 成功したら `docker compose --env-file .env.docker up -d --no-build --wait app scheduler` で切り替え、HTTP・PWA・支払い登録/同期・schedulerログをスモークテストする。

アプリの切り戻しが必要なら `.env.docker` の `APP_IMAGE_TAG` を控えた旧タグに戻し、`docker compose --env-file .env.docker up -d --no-build --wait app scheduler` を実行する。Compose は保存済みの旧イメージを使用するため、この手順で **再ビルドしない**。ただし **DBスキーマは自動でダウングレードしない**。互換性がない変更ならアプリとschedulerを停止し、上記のDBバックアップからスキーマ・データを復元して整合性を戻す。復元後の時点以降の更新は失われ得るため、実施前に状況を確認する。

## 6. 日常運用・問題切り分け

```bash
docker compose --env-file .env.docker ps
docker compose --env-file .env.docker logs -f --tail=100 app scheduler
docker compose --env-file .env.docker stop app scheduler
docker compose --env-file .env.docker up -d --no-build app scheduler
# 全サービスを停止する場合（Volumeは維持）
docker compose --env-file .env.docker down
```

- **`db` が unhealthy：** `docker compose ... logs db` で権限・ディスク容量・初期パスワードと既存Volumeの不整合を確認する。初期化後に `.env.docker` のDBパスワードだけ変更しても既存DBのパスワードは更新されない。
- **`migrate` が失敗：** マイグレーションを繰り返し実行せず、`DATABASE_URL`、DB起動状態、マイグレーション履歴、互換性を確認する。
- **`app` が unhealthy：** `logs app`、ポート競合、DB接続、メモリ不足を確認。`/` はLocal Onlyでも200応答する設計。
- **`scheduler` が停止または失敗：** `logs scheduler` とDB接続・ルール参照を確認。修復後に `up -d scheduler` すると直近366日分を冪等に補完する。同期失敗やDB復元後の重複作成を避けるため、支払いを物理削除しない。
- **Google OAuth の UntrustedHost / callback エラー：** HTTPSの公開URL、`AUTH_URL`、許可済みcallback、proxy側で固定したHost/Forwardedヘッダー、`AUTH_TRUST_HOST` を確認。外部から直接 app:3000 を公開しない。
- **PWA がオフライン動作しない：** HTTPSのsecure context、`/sw.js`、`/manifest.webmanifest`、`/_next/static/` の配信を確認する。サイト URL を変えた場合のIndexedDBは別Originとなる。
- **LXC内で Docker が起動しない：** nesting/keyctl、backing filesystem、cgroup、ストレージドライバを再確認し、必要なら VM 方式へ移行する。

アプリは `unless-stopped` で自動再起動する。DB データは `postgres_data`、ブラウザローカルデータは各端末のIndexedDBにあり、再起動で消える設計ではない。ただし端末のブラウザデータ削除やOrigin変更には別途注意する。
