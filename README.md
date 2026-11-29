# Factory

一つのプロジェクト専用 VM で動く Software Factory。Discord / Web UI から依頼を受け、GitHub Issues をチケットとして、設計 PR、人間の設計承認、実装 PR、検証、AI レビュー、条件付きマージまで進めます。同じプロジェクトの複数リポジトリを登録できます。

全体像は [システム構成・責務設計](docs/architecture.md) を参照してください。各システムの担当範囲と、機能ごとの責任分担をまとめています。

```mermaid
flowchart LR
  D[Discord / Web UI / GitHub] --> I[GitHub Issue]
  I --> P[設計 PR・AI レビュー]
  P --> H[人間の設計承認・マージ]
  H --> C[実装 PR・ビルド・テスト]
  C --> R[AI レビュー・修正]
  R --> A[人間の承認 / 自動マージ判定]
  A --> F[マージ・Issue 完了]
```

TypeScript / Node.js、SQLite、Fastify、discord.js で実装しています。AI は Codex CLI / Claude Code / OpenCode、または外部コマンドを利用します。Docker は必須ではありません。初期版のワーカー数は VM 全体で 1 です。承認待ちの間は別の Task を処理します。

## インストール

Linux VM に Node.js **24 以上**、npm、Git を用意してください。**Factory を動かすユーザーで、Codex CLI / Claude Code / OpenCode v2 のいずれかを先にインストール・認証**します。その CLI を使って `factory setup` がプロジェクトの設定を検出し、その後の設計・実装・レビューも実行します。[AI 設定](docs/configuration.md#ai) を参照してください。

```sh
git clone https://github.com/daimatz/factory.git
cd factory
npm ci
npm run build
npm install --global .
factory --help
```

## セットアップと起動

`factory setup` は GitHub 認証が未設定なら接続画面を開きます。利用者の個人アカウント、または対象 repo を所有する Organization に、専用の非公開 GitHub App を作成します。人間が GitHub の画面で行うのは、**App の作成確定と、対象 repo の選択・インストール**です。権限設定、秘密鍵の発行・保存、App ID / Installation ID の取得は Factory が行います。

Discord を使う場合は `factory discord-setup` を実行します。画面の案内に沿って **専用 Application の作成・Bot トークンの貼り付け、サーバーへの招待承認、使うチャンネルの選択**を行います。招待 URL、接続先 ID の取得、権限確認、トークンと設定の保存、`/factory` の登録は Factory が行います。

VPS の場合は、手元の端末からセットアップ画面への SSH トンネルを開きます。公開ドメインや Webhook の設定は不要です。

```sh
ssh -L 8787:127.0.0.1:8787 USER@VPS
```

以下は VPS 上で実行します。GitHub App を使う場合は `GITHUB_TOKEN` を設定しないでください。

```sh
export FACTORY_ROOT="$HOME/factory-data"
factory setup --project example --repo example/web --repo example/api

# Discord を使う場合
factory discord-setup

# 検出結果を実際に検証し、成功したら再開・起動する
factory doctor --verify && factory resume && factory serve
```

`--ai claude` / `--ai opencode` も指定できます。初回に `--ai` を省略すると、利用可能な CLI が一つなら自動選択し、複数なら端末で選びます。LLM が README・言語設定・依存関係・CI を読み、根拠付きで install / build / test / lint と必須検証を提案します。新規 repo は確定できた設定を保存します。不明点がある場合は補足して再検出します。

LLM は VM の OS・CPU・利用可能なコマンド名も参考に、必要なランタイムやシステムパッケージの確認・導入手順を提案します。**表示した手順の実行を承認すると**、不足する VM の依存性を導入し、専用の作業 clone で repo の `install` を実行します。管理者権限が必要な手順は明示し、必要に応じて sudo がパスワードを求めます。導入後の確認に失敗したら後続の導入を止め、原因調査と修正へ戻ります。

保留した導入や失敗後の復旧は `factory deps <repo>` で再開できます。保存した案を引き継ぎ、設定の反映や依存導入に必要な確認を表示します。承認済みの VM 導入手順は環境定義に保存し、再構築時の `factory env apply` で使います。

導入に失敗すると、その操作内でログを LLM に渡して原因を調査し、修正案を提示します。実機の help や版を確認する必要があれば調査コマンドを表示します。調査と変更後の導入コマンドは承認後に実行します。保留・中断後は `factory deps <repo>` で確認待ちから続行できます。一時的な外部要因なら、AI の判断で待機し、変更のない承認済み手順を再試行します。待機・再試行と手順修正を合わせた復旧は最大3回、調査を含む AI 呼び出しは最大8回です。上限に達したら、原因を確認したうえで対話端末から `factory deps <repo>` を再実行し、再試行の確認に答えます。

OpenCode の対話画面で選んだモデルは Factory に引き継がれません。OpenCode Go の MiniMax M3.1 Flash を使う場合は `--ai opencode --ai-model opencode-go/minimax-m3.1-flash` を指定します。別モデルの ID は `opencode models` で確認できます。[OpenCode のモデル設定とエラーの確認](docs/configuration.md#ai) を参照してください。

**既存 repo の設定をやり直す場合**も、YAML を手で書く必要はありません。同じ `FACTORY_ROOT` で実行します。

```sh
factory configure auto-tsume --ai codex \
  --hint 'テストは python -m pytest -v tests'
factory doctor --verify && factory resume
```

現在の設定と検出案・根拠を表示してから反映を確認します。非対話実行で生成した案は `factory deps auto-tsume` で確認します。`configure --ai` は反映時に作成用・レビュー用の標準 AI も変更します。起動済みの Factory は AI 設定変更後に再起動してください。

setup が表示する URL を手元のブラウザーで開きます。GitHub で App を作成すると、そのままインストール画面に進みます。対象 repo をすべて選んでインストールすると、Factory が接続を確認し、clone・ラベル作成・ビルドやテストの設定へ進みます。続いて `factory discord-setup` を実行すると Discord 用の URL が表示されます。

GitHub の App 情報が保存済みなら、途中で中断しても同じコマンドで再開できます。セットアップ画面は通常ポート 8787 を使います。使用中なら、コマンドが表示するポートで SSH トンネルを開きます。

保存後は `factory serve` を起動し、起動済みならサービスを再起動してください。詳しい画面操作や手動設定は [Discord 接続](docs/configuration.md#discord) を参照してください。

既存の GitHub App や PAT が設定済みなら、その認証情報を使います。[GitHub 接続の詳細と再開方法](docs/configuration.md#github) を参照してください。

`http://localhost:8080` に Web UI が起動し、Discord Bot が Gateway に接続します。リモート VM には `ssh -L 8080:127.0.0.1:8080 factory@your-vm` で接続できます。Web UI にログイン・利用者別の権限管理はありません。依頼・承認を行える人と対象 repo のコードは信頼できることを前提に、公開範囲を VM のネットワーク設定で管理してください。AI と検証コマンドはサービスユーザー権限で動きます。

Web からの repo 設定変更は既定で無効です。有効にする場合は `openssl rand -hex 32` で生成した値を `secrets.env` の `FACTORY_CONFIG_WRITE_TOKEN` に保存し、サーバーを再起動してください。設定画面で保存時にこのトークンを入力します。設定変更は VM 上の実行コマンドを変更できる権限なので、トークンは VM 管理者だけで管理し、SSH トンネルまたは HTTPS 経由で使用してください。

待受先と通知リンクは `config/factory.yaml` の `server.listen` と `server.public_url` で設定します。

接続情報なしで設定と UI を確認するには、`factory setup --project demo --no-connect` と `factory serve` を実行します。外部サービスを使う処理には接続情報が必要です。

setup は再実行できます。必須検証が設定済みの repo は保持し、未設定の repo は設定案を提示します。設定済みの repo は `factory configure <repo>` で再検出できます。更新するのは実行コマンドと必須検証で、マージ・承認方針は保持します。VM の環境定義には、別途実行を承認した依存セットアップだけを追加・更新します。`--root /path` または `FACTORY_ROOT` でデータ保存先を変更できます。

## 状態を確認する

`factory status` で、サーバーの起動状態、プロジェクト全体の一時停止、ワーカーが処理しているタスク、承認・回答待ち、セットアップの状況を確認できます。停止や待機の理由も表示します。保存された状態を読むため、サーバーが停止中でも実行できます。

```sh
factory status
factory task list  # 個々のタスクをすべて確認する
```

接続・環境の診断には `factory doctor` を使います。

## 依頼からマージまで

1. Web UI の「新しい依頼」、Discord の `/factory new repo:web request:利用手順を追加`、または `@Factory web 利用手順を追加` で依頼します。GitHub Issue を作成して Task を開始します。
2. 既存の Issue には `factory:requested` ラベルを付けるか、`/factory start issue:web#42`、Web UI の「既存 Issue から開始」を使います。同じ Issue は同じ Task に対応します。
3. Factory が設計を Draft PR にまとめ、AI がその版をレビューします。所見と判断が必要な事項を PR に記録し、人間のレビューに回します。
4. 人間が AI の所見を踏まえて設計を判断します。修正や追加要件は PR にコメントし、承認は GitHub の「Approve」で行います。コメントを反映した版も AI レビューを添えて人間に渡します。
5. 設計 PR がマージされたら実装を開始します。実装も Draft PR を作り、設定済みコマンドと AI レビューを通過した版をレビュー可能にします。AI レビューの指摘は解消を確認できる間は修正を続け、進展がない状態が続けば停止します。検証・CI の失敗は回数制限付きで修正し、設計変更が必要なら設計へ戻ります。
6. 実装 PR を承認するか、明示的に有効にした自動マージの条件を満たすとマージします。GitHub の必須レビュー・チェックも必要です。設計マージでは Issue を閉じず、実装完了時に閉じます。

Issue には依頼と PR への案内を残し、工程の進捗は Web UI と Discord で表示します。`factory:requested` は既存 Issue から開始するためのラベルです。

承認は Issue・設計 PR の入力内容と PR の SHA に結び付けます。要件、PR、基準ブランチ、環境の変更は対応する承認・レビュー・検証を再評価します。古い Discord ボタンは適用できません。

Discord から AI モデルを変えるには `/factory model model:opencode-go/minimax-m3.1-flash` を使います。`/factory model` で現在値を確認でき、`profile:reviewer` を付ければレビュー用だけを変更できます。変更はプロジェクト全体に保存され、再起動なしで反映します。未完了 Task は停止し、`/factory resume` で再開すると設計から再評価します。[モデル変更の対象と反映](docs/configuration.md#discord) を参照してください。

自動マージは既定で **無効** です。有効化しても、初期版は許可された Markdown / txt / rst の通常ファイルに限定します。差分量、リスク、受け入れ条件、最新の検証、GitHub 側の基準ブランチ最新化の必須設定を確認します。認証、CI、依存関係、設計書、実行ファイル、シンボリックリンクなどは自動承認しません。

## VM の変更・復元

構築手順は `config/bootstrap/`、ツールの版・環境プロファイルは `config/environment.yaml` に保存します。

```sh
factory pause
# 構築スクリプトと environment.yaml を編集する
factory env apply
factory env status
factory doctor --verify
factory resume

# Debian/Ubuntu の導入済みパッケージを固定版の手順に保存する場合
factory env capture
# 生成した手順、配布元、追加ランタイムの構築方法を確認する
factory env apply

# VM 外の保存先へバックアップする
factory backup /mnt/backups/factory.tar.gz
```

バックアップには設定、SQLite の整合したスナップショット、未 push commit と未 commit・未追跡の作業ファイルを含めます。認証情報や依存関係のキャッシュなどは除外します。バックアップ後は停止状態を維持します。運用を続ける場合は確認後に `factory resume` を実行してください。

新しい VM に Node.js / Git / Factory を用意し、旧 VM の Factory を停止してから復元します。

```sh
factory --root /srv/factory restore /mnt/backups/factory.tar.gz
# secrets.env、secrets/、AI の認証を別途復元する
factory --root /srv/factory setup --restore
factory --root /srv/factory env apply
factory --root /srv/factory doctor --verify
factory --root /srv/factory serve
# 確認後、プロジェクトと個別 Task をそれぞれ再開する
```

復元直後は自動実行せず、以前の VM の検証結果と実装承認を失効させます。固定版が取得できなければ構築は失敗します。任意の手変更を完全に自動再現する機能ではないため、追加設定・ランタイム・配布元も構築手順に残してください。[運用・復旧手順](docs/operations.md) を参照してください。

## 開発・検証

```sh
npm ci
npm run check
npm test
npm run build
npx playwright install chromium
npm run test:ui
```

テストではローカルの bare Git repo、GitHub の代替実装、決定的な AI コマンドを使い、実際の clone・commit・push・merge を検証します。実際の GitHub、Discord、AI 認証を使う試験は別途必要です。

- [システム構成・責務設計](docs/architecture.md)
- [機能設計](docs/functional-design.md)
- [接続・設定リファレンス](docs/configuration.md)
- [運用・復旧手順](docs/operations.md)
- [実装と検証の範囲](docs/implementation.md)
