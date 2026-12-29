# 実装状況

企画書 `payment-management-webapp-plan.md` のMVPを、まずサーバー接続なしで価値が成立するLocal First版として実装した。

## 企画書との対応

| 領域 | 状況 | 実装 |
| --- | --- | --- |
| Payment登録 | 実装済み | 金額（0以上の安全整数、空欄は不可。Issue #80）、支払い方法、任意の名目、現在時刻、Current Group、任意のカテゴリ1件、シークレット指定（初期OFF） |
| Payment履歴 | 実装済み | 日付ごとの時系列表示と表示中の明細の日別合計（Issue #64）、名目・金額・期間・グループ・カテゴリ・支払い方法の複合フィルタ、今月・前月・任意期間の全件集計（カテゴリ別含む）、表示中Paymentの一括更新・論理削除、シークレットの一時的な表示切替 |
| Payment編集/削除 | 実装済み | 論理削除、金額・方法・名目・グループ・カテゴリ・日時・シークレット指定の編集 |
| Group | 実装済み | 作成、詳細、合計、件数、Current Group、アーカイブ・再表示（Issue #63）、削除時の紐付け解除 |
| Category（Issue #45） | 実装済み | Groupから独立したユーザー定義のカテゴリ。作成・改名・アーカイブ・再表示。Paymentごとに任意1件、未分類可。アーカイブ後も過去の支払いには名前を残し、カテゴリ別履歴・一括変更・期間集計を提供 |
| 定期支払い（Issue #44, #66, #67） | 実装済み | 日・週・月・年ごとの間隔指定、複数曜日、指定日と月末、次回予定の表示。金額種別（固定額/変動額）と記録方式（自動記録/確認して記録）を独立設定。固定額自動は独立schedulerがJSTの予定日にサーバーPaymentへ自動記録（停止中直近366日補完）、確認方式は予定回ごとに記録/スキップ。変動額の自動記録は禁止。ユーザー/ルール/予定回の一意制約と論理削除の履歴保持 |
| 支払いプリセット（Issue #65） | 実装済み | 1件以上の明細（名称・金額・支払い方法・任意のGroup/Category・シークレット）を順序付きで保存。記録画面からワンタップ実行、確認画面で日付・明細の一時除外・金額変更。実行時は各明細を独立Paymentとして単一トランザクションで登録 |
| Payment Method | 実装済み | 追加、名称変更、並び替え、アーカイブ、再表示 |
| データExport/Import | 実装済み | 設定画面からUTF-8 CSV / schemaVersion付きJSONをダウンロードし、JSONは内容確認後に取り込める。JSON v6でCategory・定期ルール/予定回・予定回スキップ状態・支払いプリセット・定期プリセットの記録済み明細IDを保持、v1〜v5も読み込める。JSONはシークレットと削除済み定期Paymentの処理済み証跡を含み、CSVは初期状態でシークレット除外（独立チェックで含められる）。Group・Payment Method・Settingsも含める |
| Local First | 実装済み | IndexedDB v5の `payments` / `groups` / `categories` / `recurringPayments` / `recurringOccurrenceSkips` / `paymentPresets` / `paymentMethods` / `settings` / `outbox` / `syncState` |
| オフライン利用 | 実装済み | Service Worker、通信状態表示、ローカル登録 |
| Sync API | Push/Pull実装済み | 端末・アカウント確認済みの`POST /api/sync/push`でOutboxをPostgreSQLへupsertし、`GET /api/sync/pull?cursor=...`でユーザー所有の変更をサーバー採番の`sync_version`順で返す。Pull結果はOutboxを生成せずIndexedDBへ適用し、未認証・確認前・未設定時はOutboxを保持する |
| 認証 | Issue #1の基盤を実装済み | Auth.js + Google OAuth、Auth.js生成のUUIDユーザーID、未設定時のLocal Only表示、OAuth `accounts`テーブル |
| PostgreSQL/Drizzle | 実装済み | `src/server/db/schema.ts` と `drizzle/` にAuth.jsのユーザー/アカウント、および所有ユーザー、グループ、カテゴリ、支払い方法、支払い、ユーザー設定の定義を追加 |
| 自動テスト/CI | 実装済み | IndexedDBの主要フローとLWWのdelete/update競合をVitestで検証し、Playwrightで主要画面のCRUD、検索/集計、Export/Import、オフライン/PWA、Group・Payment Method履歴、認証済みoffline→online同期を検証。GitHub Actionsでmise経由のinstall / typecheck / test / build / Chromium E2Eを実行。PostgreSQL統合テストでは2デバイスのcursor同期も確認 |
| Docker Composeデプロイ（Issue #36） | 構成・CI実装済み（LXC現地検証待ち） | Node 26/pnpm 11のstandalone runner、PostgreSQL 17永続Volume、明示的なmigrate、バックアップ/復元手順、DockerスモークCI、非特権LXC手順（`docs/deployment-lxc.md`）。実際のProxmox構築やOAuth/HTTPS公開は別作業 |
| Tailscale限定の単一ユーザー同期（Issue #38） | 実装済み（実Tailnet現地検証待ち） | 明示的な`AUTH_MODE=trusted-proxy-single-user`、固定UUIDとbootstrap、秘密ヘッダー＋Origin/Fetch Metadata検証、Push/Pull共通principal、端末側identity取得、同期所有者照合、初回確認、Compose環境変数、Nginx/DNS-01/Split DNS手順 |
| デスクトップ画面幅の安定化（Issue #43） | 実装済み | `scrollbar-gutter: stable`で縦スクロールバーの出現差による横ずれを抑制。ナビゲーションをヘッダー内のFlexレイアウトに統合し、中間幅では独立した段に配置。カード・一覧・設定の長文による横方向のはみ出しを抑止。390/768/1024/1280/1440pxでタブ切替をE2E検証 |
| 支払い方法編集・並び替えの整合性（Issue #48） | 実装済み | 名前の明示的な保存/取消・Enter/Escape操作、未保存/処理中/失敗の表示、操作直列化、古い一覧取得の無視。名前変更・アーカイブ・並び替えは保存時にIndexedDBの最新値を参照し、並び替えは複数方法とOutboxを単一transactionで確定。順序同値の決定的な並べ替え・高速連続更新時の単調な更新時刻を採用 |
| 支払い方法の画面一括保存（Issue #50） | 実装済み | 名前・順序・追加・アーカイブ/再表示を全画面draftで編集し、共通の「変更を保存」「変更を破棄」で確定/取消。仮追加の個別取消、追加欄入力中の離脱警告、下部固定アクション、sessionStorage復元、保存中の操作抑止、一括IndexedDB/Outbox原子コミットと競合検出 |
| シークレット支払い（Issue #53） | 実装済み | 登録・詳細編集で指定でき、履歴・検索・ホーム最近の支払い・Group詳細の支払い一覧から通常は除外。履歴でだけ一時表示可能（再訪・戻る/進む・再読込でOFF）。集計とGroup合計は全件を対象とし注意表示。一括操作は表示中だけ。JSON全件・CSV初期除外/明示opt-in。旧IndexedDB/JSON/同期ペイロードの既定falseと、旧クライアントによるtrueの誤上書き防止を実装 |
| フォームと履歴の軽微なUI改善（Issues #52, #55） | 実装済み | 履歴の日付別先頭行の余白を後続行と統一し、ホーム・詳細編集で金額を3桁区切り・右寄せ表示し、ホームの大きな金額欄は桁数・表示幅に応じて文字サイズを縮小し、右寄せした末尾の桁が欠けないよう負の字間指定を避けて右端の余白を確保する。入力状態・保存値は従来どおり数字のみ。途中位置の編集とカーソル位置を考慮し、シークレット欄の余白と説明文を簡潔に統一 |

## 重要な実装判断

- **CategoryとGroupは独立した分類軸**とする。Groupは旅行・プロジェクトなどのまとまり、Categoryは食費・交通費などの支出種類。1 Paymentに各1つずつ任意で設定でき、どちらの変更ももう一方を変更しない。Categoryは空のカタログから自由に作成する（固定カテゴリは配布しない）。複数カテゴリへの配賦や階層化、自動分類は対象外。
- Categoryは`isActive`と`deletedAt`を持ち、新規選択肢には未削除のactiveだけを出す。通常の管理UIではアーカイブ/復元を提供する。アーカイブ・論理削除をしてもPayment.categoryIdを解除せず、既存の参照と歴史的な名称を保持する。履歴・検索・集計ではアーカイブ済みを明示し、未分類の項目も独立して集計する。
- IndexedDBはバージョン2で`categories`ストアを追加し、旧Paymentの未存在`categoryId`は`null`で正規化する。Categoryと支払いの更新はOutboxへ原子的に記録し、同期では`CATEGORY_UPSERT`/`CATEGORY_DELETE`をPaymentより先にPushする。PostgreSQLは所有ユーザーを含む複合外部キー/索引でCategory参照を保護する。同期のLWWは従来どおりEntityごとの`updatedAt`判定とし、旧Push/Pullで`categoryId`を省略されたときに新しい端末が設定したカテゴリを誤って解除しない。
- Issue #80: 金額の妥当性はクライアント・サーバーで0以上の安全整数に統一。0円のPaymentは件数・履歴・金額検索の対象とし、合計は0円加算。 日別・期間・内訳・グループ・プリセットの合計はbigintで計算し、表示までnumberへの変換を行わない。個別金額の保存・同期・JSONはnumberのまま。プリセット明細/overrideと定期ルール（固定額・任意の見込み額・確認額・scheduler）も0を許可し、空欄の入力を0へ暗黙変換しない。定期予定回での0円記録はPaymentを生成して処理済みとなり、明示スキップとは独立。migration `0013_nonnegative_amounts` は既存の金額列をbigintへ拡張し、CHECKで0〜MAX_SAFE_INTEGERを保証する。旧版は0円を含む同期応答・JSONを拒否し得るので、全端末を更新してから0円記録を使う。JSON v6と同期の型/プロトコルは維持。

- JSONバックアップは`schemaVersion: 6`でカテゴリ・定期ルール・定期予定回のスキップ状態・支払いプリセット・Payment予定回ID/日付を保持する。v6はルールのプリセット参照と記録済み明細IDを旧アプリが無視して復元することを防ぐ。v1〜v5を読み込み、v1〜v4の不足するカタログは空配列で補う。v5以降はスキップ配列を必須とし、有効な定期プリセット情報を含む開発版v5も検証の上で受け付ける。CSVにはカテゴリID/名称と定期ルールID/予定日を末尾に追加し、シークレット除外の既定動作は変更しない。定期Paymentが論理削除されても処理済みの証跡をJSONへ含め、scheduler再実行時の二重計上を防ぐ。

- 定期ルールは通常のPaymentと別Entityで、IndexedDB v5/Outboxとユーザー所有のPostgreSQLテーブルへ同期する。金額種別（固定額/変動額）と記録方式（自動記録/確認して記録）を独立して保持する。既存の固定額ルールは自動記録、既存の変動額ルールは確認して記録として移行し、勝手に挙動を変えない。自動記録は固定額だけを許可し、Docker Compose独立`scheduler`がアプリ/PWA不在でもJSTで1時間ごとに当日以前の回を直接DB登録する。確認方式は予定回を候補として表示し、記録またはスキップするまでPaymentを作らない。再開時の補完は当日を含む直近366日。新規自動Paymentの`syncVersion`でPullへ反映し、端末由来のOutboxを必要としない。
- 定期ルールの `schedule` は `interval`（1〜9999の整数）、週単位の `weekdays`（日曜0〜土曜6の重複しない配列）、月単位の `monthDay`（1〜31または `"last"`）を保持する。IndexedDB は既存のオブジェクトストアを使用し、PostgreSQL は migration 0010 で `daily` と nullable な JSONB 列を加える。既存レコードは書き換えず、未指定なら間隔1で開始日の曜日・日付を使用する。
- 画面と scheduler は同じ日付計算を使用する。JST の開始・終了日を含み、開始日の属する期間を第0期として間隔を数える。週は月曜始まりで、選択曜日を時系列に列挙する。開始日より前は除外する。存在しない日だけ当月の末日を採用し、次の期間は元の指定日で計算する。年単位では開始月を維持する。
- 予定回のキーに順番や設定の版を含めない。設定変更時は直近366日の未処理候補を新条件で再計算し、外れた回は表示・生成せず、新たな対象日は補完する。記録・論理削除・スキップは元の日付に残す。スキップ取消後は現在の条件に合う場合だけ再び対象になる。
- 旧端末の Push や旧バックアップで `schedule` が欠けても、同じ周期単位なら現在の値を保持する。明示的な開始日基準へのリセットは `{ interval: 1 }` を送る。現行サーバーは旧行の Pull でもこの既定値を返し、競合で失効した端末側の設定が残らないようにする。
- 定期Payment IDを`recurring:<ruleId>:<YYYY-MM-DD>`で決定的に生成し、DBでは`(user_id, recurring_payment_id, recurring_occurrence_date)`を一意にする。ユーザー単位のadvisory lockと`ON CONFLICT DO NOTHING`により多重worker/同時Pushが重複しない。既存Paymentは金額・名目の編集や論理削除後もschedulerが上書き・再生成しない。特に、端末がオフラインで先に削除し、後からschedulerがサーバーに同じ予定回を生成した場合でも、Pushされた定期Paymentのtombstoneを通常の更新時刻比較より優先して確定する。サーバーの予定回ID・記録内容を維持しつつ削除済み状態の`syncVersion`を進め、他端末へPullで反映する。通常PaymentのLWW規則は変更しない。ルール停止・変更も作成済みの履歴へ遡及しない。Group削除時は新しいルールとプリセット明細のGroup紐付けを解除し、Payment Method/Categoryアーカイブ時は参照を保持する。明示的`local-only`では自動記録しない（手動記録は可能）。
- 確認方式の予定回状態は、Pending（Paymentなし・スキップなし）、Recorded（決定的IDのPaymentあり）、Skipped（`recurringOccurrenceSkips`の`isSkipped=true`）で表す。スキップ状態は`RECURRING_SKIP_UPSERT`として同期し、schedulerはスキップ済みの回を自動記録しない。スキップの取り消しは`isSkipped=false`へのLWW更新で行う。Paymentが存在する予定回ではスキップを無効化し、記録済みPaymentを優先する。同一予定回のIDは`recurring-skip:<ruleId>:<YYYY-MM-DD>`で決定的に生成する。ルール編集や削除で現在のスケジュールに存在しなくなったスキップも受理し、schedulerは現行スケジュールだけを走査するため無害化する。これによりスキップを含むOutboxが同期拒否で恒久的に詰まらない。

- **シークレット支払いは表示上のプライバシー機能であり、暗号化・認可・アクセス制御ではない。** 同じ端末のIndexedDB、同期先PostgreSQL、Outbox、JSONバックアップにデータは保存され、ブラウザやデータベースへアクセスできる者から隠すことはできない。CSVでは初期状態で除外し、明示的なオプションを選んだときだけ含める。履歴の「シークレットを表示」はその画面内の一時状態であり、ページを開き直したり戻る/進む/再読込したりするとOFFに戻す。
- 履歴・検索・ホーム最近の支払い・Group詳細の一覧は未削除かつシークレットではないPaymentを通常表示する。一方、履歴の月次合計・件数・グループ別・カテゴリ別・支払い方法別内訳とGroup詳細の合計・件数は未削除の**シークレットを含む全件**を使い、表示件数との違いや集計値からシークレットの存在を推測できることを画面上に明示する。履歴一括選択・編集対象は実際に表示中のPayment IDだけに限定する。
- `Payment.isSecret`は新規作成時に`false`、既存のIndexedDBレコード・旧schemaVersion 1 JSONバックアップ・旧同期Pushで項目が欠落するときも`false`として解釈する。ただし同期で**既存のtrueを旧クライアントの欠落値でfalseへ戻さない**。PushのDB更新では項目欠落時に現値を維持し、Pullの旧ペイロードは欠落を判別してローカル現値を保つ。明示的な`false`は通常の`updatedAt`基準LWW更新で反映する。PostgreSQLには`is_secret BOOLEAN NOT NULL DEFAULT FALSE`を追加する。

- IndexedDBを唯一の入力待ちではなく一次保存先にし、登録時に通信を待たない。
- デスクトップではヘッダーとメインを同じドキュメント幅で配置し、スクロールバーの有無に関わらず左右の基準位置を保つ。PC用のナビゲーションは固定配置でアカウント表示と重ならないようヘッダー内に置き、761–960pxでは折り返して独立した段とする。カードのグリッドは`minmax(0, 1fr)`を使い、長い名目などを折り返す。横方向のはみ出しを`overflow-x: hidden`で隠すことはしない。
- 変更はOutboxへ記録し、オンライン時に同期APIへ送信する。サーバー未設定でも登録データは失われない。
- Outboxの追加・削除・同期完了は同一ウィンドウの変更イベントで通知し、NetworkStatusがオンライン状態と同期待ち件数を再取得する。認証済みでオンラインのOutbox追加時は同イベントから同期も開始し、同期中に追加されたローカル変更はsingle-flight完了後に再送する。オンライン復帰直後の一時的な通信失敗は短い遅延で再試行する。
- Groupのアーカイブは過去の所属・合計・定期ルールの参照を残す。利用中のグループだけを新規登録・一括変更・Current Groupの候補にし、固定額・変動額ともにアーカイブ中の新しい定期支払いはグループなしで記録する。再表示後はルールの参照が再び有効になる。履歴・集計・既存の所属の編集・JSONバックアップにはアーカイブ済みも含める。
- Current GroupをアーカイブするとGroup更新と設定解除をOutboxと同じIndexedDBトランザクションで保存する。Push・Pull・JSON取込でもマージ後のグループ状態を確認し、アーカイブ済みの選択を解除する。再表示してもCurrent Groupには自動設定しない。
- Groupの状態遷移は名称更新と独立した`statusUpdatedAt`でLWWする。名称だけの更新は`updatedAt`のみ進め、オフライン端末の古い状態を含む名称変更でアーカイブや削除が意図せず戻らないようにする。`statusUpdatedAt`を送らない旧クライアントの`GROUP_UPSERT`は名称更新として扱い、アーカイブへの変更と`GROUP_DELETE`は状態変更として補完する。PullとJSONバックアップは`statusUpdatedAt`を含み、旧JSONは`updatedAt`で補完する。
- アーカイブ済み・削除済みGroupへの新規紐付けはサーバーでも受け付けない。新規Payment/Recurringが古い端末から届いた場合は`groupId`を`null`に補正し、補正後のEntityをPush応答で返して端末を収束させる。既存Entityが持つ過去の所属は履歴として維持する。
- Groupは必須にせず、削除時はPaymentを削除せず `groupId = null` とする。
- Issue #68: 確認方式の定期ルールはプリセットを参照でき、現行Push/Pullは参照解除を明示的なnullで表す。 定期ルールの旧Outboxは更新日時が古ければ参照検証より先にackし、勝つ更新や旧JSON/Pullでプリセット参照が省略されていれば既存参照とconfirmを保持する。確認画面は開始時のルールとプリセットを固定し、登録時に最新の内容・状態・明細順と照合して変更があれば再確認を要求する。記録済みマーカーと全明細を一体として確定し、先着スキップや既存記録は競合する実行によって上書きしない。拒否した仮明細はPaymentとして保存せずPush応答で通知して端末から除去し、実際に記録・削除された明細のtombstoneは維持する。JSON取込でも予定回と明細の完全性を検証し、異なる実行の明細を混ぜない。
- 支払いプリセットは1件以上の順序付き明細（名称・金額・支払い方法・任意のGroup/Category・シークレット）を持つ独立Entityで、実行しても記録済みPaymentやプリセット定義を遡及変更しない。記録画面のクイック実行と確認画面の両方を提供し、確認画面では登録日時（日本時間）・明細の一時除外・金額変更ができる。
- プリセット実行時の明細順を Payment.presetItemOrder に保存し、同期と JSON バックアップ（v5以降の任意項目）で保持する。デプロイ時はアプリ更新前に 0011_preset_item_order を適用する。
- プリセット実行は選択した全明細を単一IndexedDB `readwrite` transactionでPaymentとOutboxへ原子的に登録する。実行トークンから決定的なPayment IDを作り、同じ確認操作の連打・再試行では既存明細を返して二重生成しない。別の実行トークンによる同日の複数回実行は許可する。
- プリセットの実行時、アーカイブ済み・削除済みGroup/Categoryはそれぞれ「グループなし」「未分類」へ安全に補正して警告する。支払い方法がアーカイブ済み・不明な明細はエラーとして登録を止め、プリセット編集で選び直すよう促す。
- プリセットも`PRESET_UPSERT`/`PRESET_DELETE`としてPush/Pullし、アーカイブ済みは記録画面の候補から外す。アーカイブ状態は内容更新と独立した`statusUpdatedAt`でマージし、別端末の古い編集でアーカイブや削除が復活しないようにする。端末内の内容保存も同一トランザクションで最新行を再読込し、名称・明細だけを更新して最新のアーカイブ状態を保持する。Group削除時はサーバー・端末の双方でプリセット明細のGroup紐付けを解除し、補正をPush/Pullで収束させる。JSONバックアップは全プリセットを保持し、明細のGroup/Category/Payment Method参照を検証する。参照先が後からアーカイブされてもプリセット定義は保持する。
- 参照中のPayment Methodは物理削除せず、アーカイブして履歴表示を壊さない。
- Payment Methodは新規入力候補にはactiveのみを使い、ホームと履歴の支払い表示にはアーカイブ済みを含む一覧を使う。
- Payment Methodの編集画面ではpersisted snapshotと全画面draftを分離し、名前・順序・追加・アーカイブ/再表示はDB/Outboxへ即時書き込まない。画面下部の固定アクションから変更全体を明示保存/破棄し、Enterによる行単位確定はしない。仮追加行は個別に取り消せる。追加欄に未確定の名前を入力した場合も離脱警告・sessionStorage復元の対象とし、その名前を「＋追加」するまでは一括保存を無効にする。下書きと基準snapshotはsessionStorageで保持し、戻る/進む・再訪・保存失敗時にも復元する。リンク遷移時にはNext.js `Link.onNavigate`と共通NavigationBlockerで変更全体の破棄を確認する（キャンセルは編集継続）。**DB保存が進行中は破棄確認を出さず、入力・二重保存・リンク遷移を抑止する**。通常のページ離脱には`beforeunload`警告も使う。古い一覧取得は世代番号で破棄し、編集中の外部変更ではdraftを上書きしない。
- 一括保存は最新のPayment Methodを単一IndexedDB `readwrite` transaction内で読み込み、基準snapshotから編集されたEntityの`updatedAt`を比較して競合を検出する。競合時は全体を中止し、draftを残して再読み込み/再編集を促す。無関係な外部変更は可能な限り保持し、正式UUID/時刻は新規追加の保存時に採番する。実際に更新する各EntityだけをOutboxとともに原子的に記録し、transaction成功後のみ変更通知する。Outbox書き込み失敗時は全件ロールバックする。
- `deletedAt`が非nullのPayment Methodは通常のアーカイブと区別して削除済み（再表示不可）と示し、誤った復元ボタンを出さない。過去のPaymentの参照表示は保持する。
- 並び替えは現在の利用中の支払い方法を一括して並べ直し、アーカイブを含む全方法の`sortOrder`を連番に正規化する。更新対象とOutboxは単一IndexedDB transactionでコミットする。支払い方法ごとに`updatedAt`を既存値より単調増加させることで同一端末での高速操作が同時刻扱いになることを避ける。端末間同期は従来のEntity単位LWWであり、**複数端末が同時に異なる並べ替えをしたときは操作全体の原子性は保証しない**。重複順序の表示は`sortOrder`→`createdAt`→`id`で決定する。
- 記録画面の支払い方法は、ローカル更新・同期後の再取得でも選択中のIDが有効なら保持する。初回表示または選択中の方法がアーカイブ・削除された場合のみ、前回登録時の方法（有効な場合）→有効な一覧先頭→未選択の順に復元する。再取得が重なった場合は最新の要求の結果のみを反映し、未登録の選択は前回登録時の方法として保存しない。
- 履歴の検索はIndexedDBから取得したローカルデータをクライアント側の純粋な絞り込み関数で処理し、論理削除済みを除外する。名目の部分一致、金額範囲、支払日範囲、グループ、カテゴリ、支払い方法を組み合わせられ、グループなし・未分類とアーカイブ済みグループ/カテゴリ/支払い方法も選択できる。既存のローカル/リモート変更イベントで履歴を再取得するため、検索条件を保ったまま結果も更新される。
- 履歴の日付見出しでは、日本時間の暦日ごとに検索結果の表示中の明細を合計する。シークレット表示がOFFのときは非表示分を含めず、表示する明細のない日は見出しも出さない。編集・削除・同期による履歴の更新時に再計算する。
- 支払い集計は検索とは独立した期間（今月、前月、任意期間）でIndexedDBの現在状態から計算する。合計額、件数と、グループ別・カテゴリ別・支払い方法別の内訳を表示し、グループなし・未分類とアーカイブ済みグループ/カテゴリ/支払い方法を独立した行として保持する。履歴ページがローカル/リモート変更を購読しているため、同期後も集計を再計算する。
- Exportは設定画面でIndexedDBの現在状態からスナップショットを作り、通信せずにブラウザのダウンロードを開始する。CSVはUTF-8 BOM付きで全セルを引用し、カンマ・改行・ダブルクォートを含む名目を壊さない。JSONは`schemaVersion: 6`とID、日時、表示用のGroup・Category・Payment Method名、独立したCategory/RecurringPayment/RecurringOccurrenceSkip/PaymentPresetカタログを含む。定期Paymentは削除済みも証跡としてJSONに保持し、CSVは削除済み全件を除外する。Exportは読み取りだけで、EntityやOutboxを変更しない。
- JSON Importはファイル選択後にschemaVersion、必須フィールド、ID、金額、日時、Group・Category・Payment Method参照、プリセット明細の参照と順序、定期予定回スキップの予定回IDをランタイム検証し、件数プレビューと明示的な確認操作を要求する。同じIDは基本`updatedAt`が新しいデータだけを採用し、論理削除も通常更新と同じLWW対象にする。Groupは名称を`updatedAt`、状態と削除を`statusUpdatedAt`で、支払いプリセットは名称・明細を`updatedAt`、アーカイブ/削除を`statusUpdatedAt`で別々にマージし、古いバックアップの編集でローカルの状態遷移を巻き戻さない。採用したEntityとOutboxは同一IndexedDB readwrite transactionで保存し、途中失敗時に部分適用を残さない。取り込んだローカル変更は既存の同期イベント経由で認証済み同期の対象になる。旧`schemaVersion: 1`（Entity配列を持たない初期形式も含む）からv5までの旧形式を取り込み、旧形式でCategoryがない場合は未分類として正規化する。旧形式の表示名が不足・衝突するデータは参照切れを残さないため拒否する。
- 検索の金額条件は入力文字列をそのまま検証し、指数表記などの不正値を別の数値へ変換しない。任意期間が未入力または逆順の間は集計値を有効な値として表示せず、今月・前月の基準日はページ滞在中も定期的に更新する。CSVの自由入力文字列が`=`, `+`, `-`, `@`で始まる場合は、通常の引用処理を維持したままアポストロフィを付けて表計算ソフトの数式評価を防ぐ。
- 認証方式は既定`AUTH_MODE=auto`で従来のAuth.js + Google OAuth（または認証設定不足時のLocal Only）を維持する。明示`google`は設定不備時に起動を拒否し、`local-only`はサーバー同期を無効にする。Google OAuthの`users.id`はAuth.js/Drizzleが生成するUUIDで、Googleのstable subjectは`accounts.provider`と`accounts.provider_account_id`の組み合わせで保持する。
- Issue #38の`trusted-proxy-single-user`はTailnet限定HTTPSプロキシの秘密ヘッダー、固定Origin、Fetch metadata、DB内の事前bootstrap済みUUIDを必須とする。OAuth/E2E資格情報との併用を拒否し、設定不備を匿名同期へフォールバックしない。Push/Pullは共通のサーバー由来principalを使い、端末からの期待ユーザーIDは本人確認には使わず、所有者変更検出のためだけに照合する。Web画面は`/api/sync/identity`で現在のprincipalを取得し、初回確認・owner mismatch・オフライン時のOutbox保持を継続する。
- `users.email`は既存の同期用ユーザー行を壊さないようnullableで追加する。認証情報から正しくbackfillできる移行を定義できるまでは、推測値で埋めたり`NOT NULL`へ変更したりしない。
- セッションはJWT方式とし、Issue #1ではOAuthアカウントリンク用の`accounts`だけを追加する。Push/Pull、所有権チェック、Outboxの初回移行は認証済み同期の別段階で実装する。
- 初回ログインでは既存のIndexedDBデータを削除・統合せず、確認ボタンを押すまでPushもしない。確認後は既存Outboxを認証済みPushの送信対象とし、失敗時は端末に保持する。サーバーデータとの明示的な統合操作は後続段階で追加する。
- Pushはリレーションの順序を保つためGroup、Category、Payment Method、Payment、Settingsの順に処理し、既存のLocal First初期Payment Methodはサーバー側で必要時に作成する。
- Issue #76: 初期の支払い方法は、IndexedDBにのみ保持する初期化時刻付きの来歴情報で、利用者による編集・復元済みの方法と区別する。初期化は支払い方法・設定・同期状態の単一トランザクションで行い、並行する画面初期化・Pullによる上書きを防ぐ。未編集の初期値（来歴・初期内容・時刻が一致し、同IDの保留中Outboxがないもの）は、同期で同IDが到着すれば時刻にかかわらずサーバーの全項目に置換する。サーバーにない方法は保持する。実際の編集やインポート、サーバー値適用時には来歴を外し、以後は通常のLWWで比較する。来歴をOutbox・JSON・APIへ含めない。支払い等の参照によりサーバーで初めて暗黙生成される初期方法も、実編集を上書きしないよう固定の基準時刻（Unix epoch）を使い、同期順序には引き続きサーバーのsync_versionを用いる。
- 旧バージョンで作成済みの来歴なしの支払い方法は、未編集の初期値と明示保存・バックアップからの復元を確実には区別できないため、自動で初期値とみなしたり時計・カーソルを変更したりしない。既に初期値が勝った端末は、まず保留Outboxの状態を確認し、JSONバックアップを確保したうえで、別の新しいブラウザプロファイルで同じアカウントの同期を開始してサーバーの現在の方法・履歴を照合する。既存プロファイルは未同期データや差分を確認するまで保持する。旧バックアップ全体の再インポートは古い初期値を明示変更としてPushし得るため、無条件には行わない。
- 同期対象にはサーバー採番の`sync_version`を付与し、同一ユーザーのPush transactionではtransaction advisory lockを取得して採番順とcommit順を一致させる。Pullはrepeatable readのsnapshotから`sync_version`をopaque cursorとして安定した順序を作る。クライアント由来の`updatedAt`はLWW判定用に残し、cursorの進行には使わない。論理削除も変更として返す。Push応答と全Pullページを収集した後、予定回の明細参照を検証し、Entity・Outboxのack・カーソルを同一IndexedDB readwrite transactionで確定する。通信途中の失敗は確定状態を残さず、同じOutbox/cursorから再試行する。remote applyでは新規Outboxを生成しない。`updatedAt`の新しい変更を優先し、同値では保留中Outboxを持つローカル変更を優先する。Push側にも同じ時刻比較を置き、サーバーの新しい状態を古い更新で上書きしない。Pushで古い更新を無視した場合は現在のサーバーEntityをレスポンスへ返し、Pullと併せてクライアントを収束させる。
- Entityの更新と対応するOutbox追加は同じIndexedDB readwrite transactionで実行し、Group削除時の関連更新も一括でコミットする。
- 履歴の一括操作は現在の検索結果に含まれるPaymentだけを対象とし、選択状態を明示する。Group変更、Category変更（未分類への変更も可）、Payment Method変更、論理削除の各Payment更新とOutbox追加を一つのIndexedDB readwrite transactionで行い、更新日時は操作単位で揃える。
- ブラウザE2Eの主要フローは実OAuthログインに依存せずLocal Onlyモードで確認し、同期の復帰経路だけはCI専用Credentials providerとPostgreSQL上のテストユーザーで認証済みPush/Pullまで検証する。CIのブラウザサーバーは本番ビルドを`next start`で起動し、ローカルと同じmiseのNode.js 26環境を使う。
- サーバー側のIDはクライアント生成値をそのまま保持し、ユーザーごとの複合主キーで初期決済手段IDの衝突を防ぐ。
- Paymentの支払い方法・Group・Category参照はユーザーIDを含む複合外部キーにし、ユーザーをまたぐ参照をDBでも拒否する。
- PWAは192px/512pxのアイコンをマニフェストへ登録し、主要ナビゲーションとNext.jsの静的アセットをService Workerでキャッシュする。Payment/Groupの詳細リンクは表示領域の近くに入った時点で詳細HTMLと参照アセットを順次ウォームし、登録直後のウォームは入力完了を待たずにバックグラウンドで実行する。オフラインの詳細リンクはドキュメント遷移で開く。ナビゲーション、RSC、API、その他のアセットは用途別にオフライン応答を分離し、未キャッシュの動的URLへホームHTMLを誤返却しない。
- Payment登録・編集・論理削除、Group操作、Payment Method管理、Outbox同期の成功/失敗、Push payload検証、Pull結果のremote applyとLWW判定はVitestで継続的に検証する。Pushの認証ユーザー付与、所有権チェック、upsert、論理削除、transaction rollback、古い更新を保持するLWWはPostgreSQL統合テストでも確認し、GitHub ActionsではPostgreSQLサービスとリポジトリのmise設定を使ってNode 26の検証手順を実行する。

## 残りの実装単位

1. 非特権LXCでのDocker互換性とストレージドライバを現地確認し、Tailscale・HTTPSリバースプロキシ・Split DNS・DNS-01証明書・Tailnet ACLを実設定して端末からのアクセス制御を検証する。
2. PostgreSQL論理バックアップの定期実行・LXC外保存先・復元演習を構築し、実端末2台で初回確認、オフライン復帰、所有者不一致、同期結果を運用検証する。Google OAuth運用を選ぶ場合は実Googleアカウントでも検証する。
