# 運用・復旧手順

## 常駐

Factory の CLI、AI の認証、PATH をサービスユーザーにそろえます。[systemd の例](../deploy/factory.service) のユーザー・保存先・実行ファイルを実際のパスに変更してください。

```sh
sudo cp deploy/factory.service /etc/systemd/system/factory.service
sudo systemctl daemon-reload
sudo systemctl enable --now factory
journalctl -u factory -f
```

GitHub は polling モードでは既定 60 秒間隔、webhook モードではイベント受信時と既定 900 秒の取りこぼし照合で同期します。Discord 未設定でも Web UI は起動します。`GET /health` はプロセスの応答確認用で、接続・環境は `factory doctor` と Web UI で確認します。

## 環境変更

プロジェクトから必要な依存性を検出する場合は `factory configure <repo>` を使います。LLM が提案した確認・導入コマンドを承認すると、不足分を導入して結果を確認します。保留・失敗した導入は `factory deps <repo>` で保存された復旧状態から再開できます。実行中の Run がある場合は停止後に再実行してください。失敗後は停止状態を保つため、導入と `doctor --verify` の成功後に `factory resume` します。

セットアップ中のコマンド失敗はその場で調査・修正へ戻ります。必要な調査と修正案を確認して承認すると継続します。保留・中断した場合は `factory deps <repo>` で再開します。待機・再試行を含む復旧3回または AI 呼び出し8回の上限に達した場合、履歴と原因を確認し、対話端末で `factory deps <repo>` を再実行して回数のリセットを確認します。資格情報や仕様の回答が必要な場合は、その条件を解消して再開します。入力や基準ブランチが変わった場合は `factory configure <repo>` で案を作り直します。

外部プロセスの資源占有など一時的な原因なら、AI の判断を受けて待機し、変更のない承認済みの計画を再試行します。待機予定と理由を表示し、中断しても同じ再試行時刻を保持します。例えば自動更新によるパッケージ管理のロック競合では、更新の終了を待ちます。ロックファイルの削除や自動更新の無効化で回避しません。[dpkg のロックに関する説明](https://wiki.debian.org/Teams/Dpkg/FAQ)も参照してください。

承認した VM の手順は `environment.yaml` の `dependency_setups` に記録し、再構築時の `env apply` でも使います。repo の `install` は作業 clone ごとに実行します。既存の inventory を自動で書き換えないため、`env capture` で記録した厳密なパッケージ集合や固定版と新しい導入が矛盾する場合は停止します。変更内容を確認して inventory と再構築手順を更新してください。

依存導入・repo の install・AI による設定検出は、約10秒ごとに PID、経過時間、実行上限、最新出力を表示します。Linux では子孫プロセスを含めてシグナルによる停止状態も表示します。CPU 使用率が低いことだけでは、通信・ロック・入力の待機と停止を区別できません。

実行ログは開始時に作成し、出力があれば約1秒ごとに秘密値を伏せて更新します。終了まで待たずに `tail -n 60 <表示されたログパス>` で確認できます。ログはファイルを置き換えるスナップショット方式のため、継続監視には `watch -n 2 'tail -n 30 <ログパス>'` を使います。導入コマンドの標準入力には EOF を渡します。sudo のパスワード入力は制御端末から行い、Factory のログには取り込みません。

`ps -eo pid,ppid,pgid,tpgid,stat,comm` の `STAT` が `T` ならシグナルによる停止です。ログと同名の `.process.json` に記録された PID から子孫を確認します。停止の理由を確認したうえで続行する場合は、対象 PID に `kill -CONT <PID>`（root のプロセスなら `sudo kill -CONT <PID>`）を送ります。Factory は停止シグナルを自動解除しません。ログ末尾の「実行時間の上限に達しました」はコマンド全体が時間内に終了しなかったことを表し、パッケージの一部が導入済みでも成功扱いにはしません。復旧時は確認コマンドで導入済みの依存性を判定します。

手動で環境を管理する場合は以下の手順です。

1. `factory pause` を実行し、実行中の処理の停止を確認します。
2. `config/bootstrap/` に再実行可能な構築スクリプトを書きます。固定版、apt 配布元、ランタイムの取得元・チェックサム、必要な設定を残します。
3. `environment.yaml` の inventory を更新します。Debian 系の既存 VM は `factory env capture` でパッケージ一覧と固定版の導入手順を生成できます。
4. `factory env apply` を実行します。失敗すると停止状態を維持し、適用済み環境版を更新しません。手順を修正して再実行します。
5. `env status` と `doctor --verify` で確認し、`factory resume` します。

`env capture` はローカルの apt 索引で固定版の取得可否を確認し、取得元を確認できないものを `inventory.unavailable_packages` に記録します。未確認パッケージがある場合、生成した bootstrap は理由を表示して停止します。必要な配布元・アーカイブを準備し、`apt-get update` 後に capture をやり直してください。索引に存在することは将来も配布される保証ではありません。

`env capture` は apt 以外のツール、任意の設定ファイル、外部 DB を保存しません。追加ランタイムと設定は bootstrap に明示します。固定版の配布元・必要なパッケージも保存し、空の VM で構築を定期的に試してください。Node / Git / Factory 自体の導入は VM の初期手順として用意します。

環境ハッシュは bootstrap の内容も含みます。宣言したツールの版と実機が異なれば検証・実装マージを停止します。capture した OS パッケージ集合には未記録パッケージの追加も検出します。VM 内の全ファイル変更を監視する機能ではありません。

## バックアップ・復元

`factory backup /mnt/backups/factory.tar.gz` は処理を停止し、SQLite の `VACUUM INTO` スナップショットと作業 clone を保存します。clone は単独で履歴を持つため、未 push commit、未 commit、未追跡ファイルも保存できます。

除外対象は `secrets/`、`secrets.env`、`.env*`（`.example` を除く）、`.pem` / `.key`、元の SQLite / WAL / SHM、ロック・一時ファイル、`node_modules` / `.venv` / キャッシュ、再取得可能な `repositories/` です。秘密情報は別の方法で保管します。任意のファイル名や過去の Git commit にある秘密情報まで自動除去する機能はありません。

バックアップ先は Factory ルート外で、VM 消失に備えて VM 外の保存先を使います。完了後も停止したままなので、運用を続けるなら `factory resume` します。

1. 旧 VM の Factory を停止します。
2. 新しい VM に同じ OS、Node / Git / Factory を用意し、空の保存先へ `factory --root /srv/factory restore archive.tar.gz` します。
3. `secrets.env` / `secrets/`、AI 認証、外部データ・配布元を戻します。
4. `setup --restore` で登録 repo を再取得します。
5. `env apply` と `doctor --verify` を実行します。
6. `serve` で起動し、GitHub の Issue / PR と照合した内容を確認します。
7. プロジェクト全体と個別 Task をそれぞれ再開します。

restore は検証結果と実装承認を削除し、Task を停止します。設計承認は保存した SHA・入力内容との一致を検証します。バックアップ後に更新された PR・Issue は再評価します。

設定だけから構築する場合は `config/` を戻して `setup --restore` / `env apply` を使えます。DB がなければ過去の承認・実行履歴は復元できません。過去の Factory ラベル・コメントがある Issue は blocked とし、ラベルから承認済みとは判断しません。

## 停止・失敗時

| 状況 | 対処 |
| --- | --- |
| clarifying | 設計 PR があれば PR にコメントし、作成前の質問は Issue で回答 |
| blocked / paused | 理由・ログを確認し、原因を解消して再開 |
| GitHub 接続失敗 | 認証・権限を修正。通信障害は最大 3 回再試行後に停止 |
| Issue 登録待ち | 作成済み Issue の識別マーカーを照合。成否不明なら別 Issue を自動作成しない |
| PR を手動 close | GitHub で reopen してから Task を再開 |
| Issue を手動 close | Task を取消し作業 PR を close。実装マージ済みなら完了 |
| Issue を reopen | 新しい設計・実装の版を用意して確認待ち。自動実行しない |
| 基準ブランチとの競合 | clone と PR の内容を確認し、競合を解消して再開 |
| 旧版で設計レビューの修正上限や AI からの質問で停止 | Task を再開し、設計 PR で所見を確認して修正を依頼するか承認 |
| 実装の AI レビューが進展なしで停止 | PR の最新レビューを確認し、必要な方針をコメントするか、Task を再開して同じ PR で再評価 |
| 修正回数・実行時間の上限 | ログを確認し、必要に応じて repo 設定を見直す |
| Discord 通知失敗 | Bot とチャンネル・スレッドの権限を修正。GitHub / Web UI でも確認可能 |
| crash | 再起動時に記録済み残存プロセスを停止し、実行中 Run を中断扱い。成果物を確認して再開 |
| マージ応答喪失 | PR の実際の merged 状態と照合し、再マージを避ける |

再開時は保存済みブランチから PR を照合します。ユーザー補足が GitHub に未反映の間は進めません。GitHub のマージ確定後に停止要求が届いた場合は、実際のマージ済み結果を記録します。

自動マージの待機理由は UI に表示します。merge queue や評価できない ruleset は通過せず、GitHub 側の操作を求めます。必須 CI の名前・App ID、設計書だけの PR でも必要な CI が起動するかを確認してください。

## 再試行・保存量

設定スキーマの既定値が追加されたため、更新前から存在する Task は設定差分を検出して停止する場合があります。新しい repo 設定を確認し、Task を再開して検証・レビュー・承認を再評価してください。

GitHub の 429、5xx、レート制限を示すヘッダー付きの 403 は最大 3 回まで再試行します。`Retry-After` と、残量 0 の場合の `X-RateLimit-Reset` より前には HTTP を再送しません。制限ヘッダーのない 403 は権限エラーとして停止します。設定読み取りの一時的な I/O エラーも上限付きで再試行し、古いキャッシュで push・マージを継続しません。

Issue 一覧は前回以降の更新を取得し、変更のない完了 Task の個別同期は省略します。完了後の編集や reopen は一覧の更新から検出します。進捗コメントは保存した ID で更新し、削除された場合だけ再検索します。

配信完了・失敗した Webhook、返信、PR close、Discord 操作・メッセージの記録は 30 日経過後の同期で削除します。未配信の操作と、受付・マージの復旧記録は保持します。未使用の Discord ボタンは対象 Task が終端状態になってから削除対象にします。Task・承認・入力・実行の監査履歴は自動削除しません。履歴 API の 200 件は表示上限で、保存件数の上限ではありません。DB とログの容量を監視してバックアップを保管してください。

systemd 例は権限昇格を禁止し、システム領域を読み取り専用にします。書き込み先は `/srv/factory`、サービスユーザーの Codex 設定とキャッシュ、一時領域です。保存先や AI ツールを変更した場合は `ReadWritePaths` も合わせます。OS パッケージ導入を伴う `env apply` はサービス内ではなく、停止後に管理用 CLI から実行してください。
