# 運用・復旧手順

## 常駐

Factory の CLI、AI の認証、PATH をサービスユーザーにそろえます。[systemd の例](../deploy/factory.service) のユーザー・保存先・実行ファイルを実際のパスに変更してください。

```sh
sudo cp deploy/factory.service /etc/systemd/system/factory.service
sudo systemctl daemon-reload
sudo systemctl enable --now factory
journalctl -u factory -f
```

GitHub は既定 60 秒間隔で同期します。Discord 未設定でも Web UI は起動します。`GET /health` はプロセスの応答確認用で、接続・環境は `factory doctor` と Web UI で確認します。

## 環境変更

1. `factory pause` を実行し、実行中の処理の停止を確認します。
2. `config/bootstrap/` に再実行可能な構築スクリプトを書きます。固定版、apt 配布元、ランタイムの取得元・チェックサム、必要な設定を残します。
3. `environment.yaml` の inventory を更新します。Debian 系の既存 VM は `factory env capture` でパッケージ一覧と固定版の導入手順を生成できます。
4. `factory env apply` を実行します。失敗すると停止状態を維持し、適用済み環境版を更新しません。手順を修正して再実行します。
5. `env status` と `doctor --verify` で確認し、`factory resume` します。

`env capture` は apt 以外のツール、任意の設定ファイル、外部 DB を保存しません。追加ランタイムと設定は bootstrap に明示します。固定版の配布元・必要なパッケージも保存し、空の VM で構築を定期的に試してください。Node / Git / Factory 自体の導入は VM の初期手順として用意します。

環境ハッシュは bootstrap の内容も含みます。宣言したツールの版と実機が異なれば検証・実装マージを停止します。capture した OS パッケージ集合には未記録パッケージの追加も検出します。VM 内の全ファイル変更を監視する機能ではありません。

## バックアップ・復元

`factory backup --output /mnt/backups/factory.tar.gz` は処理を停止し、SQLite の `VACUUM INTO` スナップショットと作業 clone を保存します。clone は単独で履歴を持つため、未 push commit、未 commit、未追跡ファイルも保存できます。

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
| clarifying | Issue コメント、Discord、Web UI で回答 |
| blocked / paused | 理由・ログを確認し、原因を解消して再開 |
| GitHub 接続失敗 | 認証・権限を修正。通信障害は最大 3 回再試行後に停止 |
| Issue 登録待ち | 作成済み Issue の識別マーカーを照合。成否不明なら別 Issue を自動作成しない |
| PR を手動 close | GitHub で reopen してから Task を再開 |
| Issue を手動 close | Task を取消し作業 PR を close。実装マージ済みなら完了 |
| Issue を reopen | 新しい設計・実装の版を用意して確認待ち。自動実行しない |
| 基準ブランチとの競合 | clone と PR の内容を確認し、競合を解消して再開 |
| 修正回数・予算超過 | ログを確認し、必要に応じて repo 設定を見直す |
| Discord 通知失敗 | Bot とチャンネル・スレッドの権限を修正。GitHub / Web UI でも確認可能 |
| crash | 再起動時に記録済み残存プロセスを停止し、実行中 Run を中断扱い。成果物を確認して再開 |
| マージ応答喪失 | PR の実際の merged 状態と照合し、再マージを避ける |

再開時は保存済みブランチから PR を照合します。ユーザー補足が GitHub に未反映の間は進めません。GitHub のマージ確定後に停止要求が届いた場合は、実際のマージ済み結果を記録します。

自動マージの待機理由は UI に表示します。merge queue や評価できない ruleset は通過せず、GitHub 側の操作を求めます。必須 CI の名前・App ID、設計書だけの PR でも必要な CI が起動するかを確認してください。
