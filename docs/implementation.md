# 実装と検証の範囲

システム全体の責務と機能ごとの分担は [システム構成・責務設計](architecture.md) を参照してください。本書は実装と検証の範囲を説明します。

## 構成

| モジュール | 責務 |
| --- | --- |
| `src/cli.ts` / `setup.ts` | setup、repo 管理、診断、起動、停止・再開 |
| `src/github-setup.ts` | 専用 GitHub App の Manifest 登録、秘密情報の保存、インストール確認と中断後の再開 |
| `src/discord-setup*.ts` | Discord の接続画面、Bot の照合、招待 URL、参加サーバー・チャンネルの権限確認、接続情報の保存 |
| `src/configure.ts` | 基準ブランチからの検出資料の収集、LLM による実行コマンドの提案、既存設定の照合と反映 |
| `src/ai-cli.ts` | Codex / Claude Code / OpenCode の選択・起動、用途別のツール権限、構造化出力の正規化 |
| `src/config.ts` | YAML のスキーマ検証、Task に採用する設定の識別 |
| `src/store.ts` | SQLite / WAL、Task、履歴、実行・外部操作記録 |
| `src/service.ts` | Issue と Task の対応、要件同期、承認・停止、受付の再送 |
| `src/engine.ts` | 設計 → 承認 → 実装 → 検証 → レビュー → マージの実行 |
| `src/git.ts` / `github.ts` | clone、commit、push、PR、レビュー・保護条件の確認 |
| `src/agent.ts` | 作成・レビューの指示と構造化結果の検証 |
| `src/policy.ts` | 対象版に結び付いたレビュー・承認、自動マージ条件 |
| `src/environment.ts` / `backup.ts` | 環境の記録・適用・検証、バックアップと復元 |
| `src/process.ts` | コマンド実行、タイムアウト、キャンセル、残存プロセスの照合 |
| `src/discord.ts` | Gateway、コマンド、メンション、Task スレッド、承認ボタン |
| `src/web.ts` / `public/` | Web API、チケット・詳細・設定・環境の UI |

外部メッセージキューは使わず、永続 Task 状態と操作記録から次の処理を決めます。単一ワーカーとプロセスロックを使い、停止・要件変更には世代番号を進めます。実行結果から push・マージへ進む前に、世代、Issue、設定、PR の SHA を照合します。

Issue 登録・ユーザー補足・Webhook・PR の差し替え・マージを永続記録し、識別マーカー、Issue ID、ブランチで照合します。承認・レビュー・検証・採用した入力・設定は履歴へ追記します。AI 実行中のクラッシュでは勝手に成功扱いにせず、残存プロセスを停止して blocked にします。

## 自動テスト

`npm test` はネットワークの接続情報を必要としません。GitHub の代替実装とローカル bare repo を組み合わせ、Git 操作は実際に実行します。`npm run test:ui` は Chromium を起動して Web UI を操作します。

CI 定義は `.github/workflows/ci.yml` にあります。利用する Actions の指定は [checkout](https://github.com/actions/checkout)、[setup-node](https://github.com/actions/setup-node)、[upload-artifact](https://github.com/actions/upload-artifact) の公式 `v7` タグを確認し、それぞれのコミット SHA に固定しています。リモートでの CI 実行は push 後に確認してください。

主な確認範囲:

- 設計承認前の実装禁止、設計・実装の PR 作成、手動承認・条件付き自動マージ
- 古い SHA / 古い要件への承認拒否、要件変更、改訂設計と再承認
- AI 指摘・検証失敗からの修正、GitHub の修正要求、根拠付きの指摘受容
- Issue 作成の応答喪失、補足の重複排除、Issue の close / reopen、マージ結果の再照合
- 必須チェックの欠落・失敗・App 不一致、GitHub の必須レビュー、strict 最新化
- 危険パス、リネーム元、シンボリックリンクの自動マージ拒否
- 取消中の古い実行結果の排除、実行時間・予算、再起動・残存プロセスの停止
- Web API の設定用トークンとコマンド書き換えの拒否、Webhook 同期方式・署名・配信の重複排除、Discord の承認・通知更新・Task 単位の例外隔離
- GitHub レート制限 403 の待機と再試行、進捗コメント ID、終端 Task の同期省略と reopen
- 専用 GitHub App の作成・インストール・認証情報保存、複数 repo の選択確認、途中再開、既存認証の保護、state・Cookie・Origin・Host の照合
- Discord セットアップの Bot 照合・招待・コマンド登録、チャンネル上書き権限の評価と保存時の再確認、既存秘密情報・別コマンドの保持、トークン非表示、Cookie・Origin・Host の照合
- LLM への README・CI・複数言語の設定資料、Python のテスト設定、新規検出・再検出、根拠・cwd・未確定項目の検証、提案後のコード・設定変更による上書き拒否
- Codex / Claude Code / OpenCode の CLI 引数、JSON・分割 JSON イベントの正規化、秘密値の除外、失敗・中断時の古い出力の排除（CLI は代替実装）
- 差分のサイズ上限、設定キャッシュの無効化・読み取り失敗、base 更新競合、操作記録の TTL
- 作業ファイル・未 push commit の復元、秘密ファイル除外、不正な復元パスの拒否
- VM 環境変更・検証コマンド変更後に古い検証結果を使用しないこと
- ブラウザーでの承認から完了、ログ閲覧、設定保存、モバイル表示
- ブラウザーでの App 作成からインストール画面への遷移と接続完了の自動確認（GitHub 側の画面・API は代替実装）
- ブラウザーでの Discord トークン入力、招待後の自動検出、名前での接続先選択、権限不足からの再試行、設定保存とモバイル表示（Discord 側の画面・API は代替実装）

## 運用前に確認すること

実際の GitHub / Discord / AI の認証を使う試験と、空の別 VM への OS パッケージ再構築は、このリポジトリのローカルテストとは別です。`doctor` は読み取り・設定・ツールを確認し、未検証の書き込み操作を表示します。初回は専用の試験 Issue で PR・承認・マージまで確認してください。

現時点の制約:

- Linux / GitHub.com、1 プロジェクト専用 VM、同時実行 1 を対象とします。
- 自動マージは許可済みの説明文ファイルに限定します。merge queue や評価できない ruleset は停止します。
- AI の費用はプロファイル単価による予約額です。実費の取得・請求額の上限制御はしません。
- OS の全変更を自動追跡しません。固定版と再実行可能な構築手順、外部データ・配布元の保存が必要です。
- 一つの Task の変更先は一つの repo です。他の登録 repo は参照 clone として読み、横断変更は Issue を分けます。
- AI コマンド自体の異常終了や構造化結果の不正は blocked とし、人間がログを確認して再開します。GitHub 通信障害とレビュー・検証の修正には上限付きの再試行があります。
- GitHub API で成否を確定できない Issue 作成は再送せず、識別マーカーの照合を継続します。
- ログイン・利用者別権限・複数 VM の分散実行は今回の範囲外です。

全体の受け入れ基準は [機能設計](functional-design.md) にあります。外部サービス・実 VM の検証まで完了したことを、このローカルテストの成功だけで表すものではありません。
