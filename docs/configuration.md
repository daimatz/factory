# 接続・設定リファレンス

設定は setup で生成します。スキーマは `src/config.ts` です。対象 repo の作業 PR 内の設定を Factory のポリシーとして採用しません。AI・基準ブランチなどのプロジェクト設定を手動編集や CLI で変更した場合は、サーバーを再起動し、既存 Task を再開して条件を再評価します。Discord の `/factory model` によるモデル変更は起動中のサーバーへ直接反映します。

## 保存先

```text
factory-data/
  config/
    factory.yaml
    repositories/web.yaml
    environment.yaml
    bootstrap/10-tools.sh
    secrets.env.example
  secrets.env                 # GitHub / Discord などの環境変数
  secrets/github.json         # GitHub App の接続情報（任意）
  secrets/github-app.pem      # GitHub App 秘密鍵（任意）
  secrets/github-app-12345.pem # 自動セットアップで保存する秘密鍵
  data/factory.sqlite         # Task、履歴、操作記録
  data/logs/
  repositories/web/           # 登録 repo の取得用 clone
  workspaces/F-.../           # Task・工程別の独立した clone
```

配置先は `--root` で変更します。現在はこの固定レイアウトです。`config/` のみ別の Git repo で管理しても構いません。秘密情報は `secrets.env` / `secrets/` に保存します。

## GitHub

対象 repo は GitHub.com を想定します。GitHub Issues を有効にしてください。

### 専用 GitHub App の自動セットアップ

```sh
factory setup --project example --repo OWNER/REPO --github-app
```

利用者が所有する非公開の GitHub App を [GitHub App Manifest](https://docs.github.com/en/apps/sharing-github-apps/registering-a-github-app-from-a-manifest) で登録します。対象 repo の所有者を調べ、個人アカウントと Organization の作成画面を切り替えます。自動設定する全 repo は同じ所有者にそろえてください。個人 repo ならその所有者、Organization なら App を作成・インストールできる利用者として GitHub にログインします。

1. setup が表示する URL をブラウザーで開き、「GitHub で専用 App を作成する」を押します。
2. GitHub で App の作成を確定します。必要権限は以下の表どおりに指定済みです。
3. 自動で開くインストール画面で対象 repo をすべて選び、インストールします。
4. Factory の画面に戻り、接続が自動確認されます。VPS の setup が続行します。

App ID、秘密鍵、Installation ID を手でコピーする操作はありません。Installation ID はブラウザーから渡された値を採用せず、App の鍵で GitHub に問い合わせて全対象 repo へのアクセスと権限を確認します。App の情報は `secrets/github.json` と `secrets/github-app-<App ID>.pem` に保存します。保存ファイルは所有者のみ読み書き可能、秘密情報のディレクトリは所有者のみアクセス可能にします。同期は `polling` に設定します。

セットアップ画面は一時的に `127.0.0.1:8787` だけで待ち受けます。VPS では手元の端末で `ssh -L 8787:127.0.0.1:8787 USER@VPS` を実行してから setup を実行します。すでに SSH 接続中なら、別の手元の端末で `ssh -N -L 8787:127.0.0.1:8787 USER@VPS` を開けます。ブラウザーではターミナルが表示する `127.0.0.1` の URL をそのまま使ってください。`--github-port 8788` で変更する場合は SSH の両方のポートもそろえます。

この構成では Manifest の `hook_attributes` を省略し、イベントも購読しません。ループバック URL はブラウザーの戻り先にだけ使います。旧版で `Hook url is not supported ... (127.0.0.1)` と表示された場合は、待機中の setup を Ctrl+C で終了し、修正版をビルド・インストールしてから同じ setup コマンドを再実行してください。古い GitHub のエラー画面から再送せず、新しく表示されたセットアップ URL を開きます。

既存の GitHub App 接続設定があれば再利用し、上書きしません。`GITHUB_TOKEN` など `github.token_env` に指定した環境変数が設定済みなら、その値が優先されるため自動セットアップは停止します。App を使う場合はプロセス環境と `secrets.env` から外します。既存トークンを使う場合は `--github-app` を省略してください。`--no-connect` との同時指定はできません。

待機は30分で終了し、Ctrl+C でも中断できます。作成済み App の情報は `secrets/github.json.pending` に秘密鍵と一緒に保存され、同じコマンドを再実行するとインストール確認から再開します。完了するとこの途中ファイルは削除します。GitHub の登録コード交換そのものが通信障害などで失敗した場合は、作成された App と鍵の取得結果を確定できないことがあります。その場合は GitHub 側の App 設定を確認し、必要なら以下の手動設定で接続してください。

### 既存 App・PAT の手動設定

```dotenv
# secrets.env
GITHUB_TOKEN=your-token
DISCORD_BOT_TOKEN=your-bot-token
GITHUB_WEBHOOK_SECRET=your-random-secret
```

`KEY=value`、`KEY = value`、`export KEY=value`、または引用符で囲んだ値を使います。シェルとしては実行しません。既存のプロセス環境変数を優先します。`chmod 600 secrets.env` を設定してください。

GitHub App を使う場合は `GITHUB_TOKEN` を設定せず、`secrets/github.json` を作ります。installation token は必要に応じて更新します。

```json
{
  "app_id": "12345",
  "installation_id": "67890",
  "private_key_file": "github-app.pem"
}
```

| Repository permission | 用途 |
| --- | --- |
| Metadata: read | repo 情報 |
| Contents: read/write | clone、push、マージ |
| Issues: read/write | Issue、コメント、ラベル |
| Pull requests: read/write | PR、レビュー取得、Draft 解除 |
| Commit statuses: read/write | Factory の判定を公開 |
| Checks: read | GitHub CI の結果 |
| Administration: read | branch protection の確認 |

Workflow ファイルの変更などには GitHub 側で追加権限が必要な場合があります。ruleset も読み取れる必要があります。読み取り拒否時はマージを進めません。GitHub App を保護ルールの bypass 対象にしない運用を推奨します。

GitHub の必須レビューには GitHub 上のレビューが必要です。Discord / Web UI の承認は Factory の承認として記録します。

公開する commit status は `factory/ai-review`、`factory/verification`、`factory/design-approval`、`factory/implementation-approval`、`factory/policy` です。承認 status は対応する設計 / 実装フェーズだけで発行します。両方の PR に同じ承認 status を必須指定しないでください。policy は Factory 内部の条件で、GitHub の CI・レビュー条件も別に確認します。

既定の `sync_mode: polling` は `poll_interval_seconds`（既定 60 秒）で同期し、Webhook 受付は無効です。Webhook を使う場合は `github.sync_mode: webhook`、署名用秘密値を設定し、`POST /webhooks/github` へ配信します。Issue / comment / PR / review / check / status のイベントを購読できます。署名・配信 ID を確認し、受信すると次の同期タイミング（通常 2 秒以内）に反映します。取りこぼしは `reconcile_interval_seconds`（既定 900 秒）で照合します。起動時は両方式とも同期します。実行中 Task の承認・副作用直前の照合は同期間隔とは別に実行します。受信には VM 側の HTTPS 経路が必要です。

## Discord

既存の Factory では、サービスと同じユーザー・`FACTORY_ROOT` で `factory discord-setup` を実行します。初回 setup に含める場合は `factory setup --project example --repo owner/repo --github-app --discord-bot` を使います。

```sh
# 手元の端末から VPS に接続
ssh -L 8787:127.0.0.1:8787 USER@VPS
# VPS 上で実行（既存の保存先を指定）
export FACTORY_ROOT="$HOME/factory-data"
factory discord-setup
```

1. コマンドが表示する URL を手元のブラウザーで開きます。
2. 画面のリンクから [Discord Developer Portal](https://discord.com/developers/applications) を開き、**New Application** で専用 Application を作成します。**Bot → Reset Token** でトークンを発行し、Factory の画面に貼って「Bot を確認」を押します。既存 Bot のトークンも利用でき、保存済みなら空欄で再利用できます。
3. 「Discord に招待する」を押し、Discord の画面で対象サーバーを選んで認証します。Bot を追加できる権限が必要です。Bot が参加済みの場合は省略できます。
4. Factory の画面でサーバーと通常のテキストチャンネルを名前で選び、「設定を保存する」を押します。参加済みサーバーの検出、チャンネル権限の照合、ID とトークンの保存、`/factory` コマンドの登録を行います。
5. `factory serve` を起動します。起動済みの場合はサービスを再起動してください。

Application の作成とトークン発行は [Discord の公式手順](https://docs.discord.com/developers/quick-start/getting-started) に従って Portal で行います。それ以降は ID のコピーや OAuth2 URL Generator、設定ファイルの手編集を必要としません。[Bot の招待フロー](https://docs.discord.com/developers/topics/oauth2#bot-authorization-flow) を使うため、Discord 側のリダイレクト URL、公開ドメイン、受信用 Webhook の設定も不要です。

セットアップ画面は一時的に `127.0.0.1:8787` で待ち受けます。ポートを変える場合は `factory discord-setup --port 8788`、初回 setup では `--discord-port 8788` とし、SSH トンネルも同じ番号にします。`--discord-bot` と `--no-connect` / `--no-discord` / 手動 ID 指定は併用できません。

招待には `bot` / `applications.commands` と、View Channel / Send Messages / Read Message History / Create Public Threads / Send Messages in Threads / Manage Threads を指定します。Manage Threads はロック・アーカイブされた Task スレッドの復帰にも使います。チャンネルごとの上書き設定も含めて権限を確認し、不足したチャンネルは選択できません。Discord で権限を修正して「一覧と権限を更新」を押してください。

保存先は `config/factory.yaml` の `discord` と、`secrets.env` の `discord.bot_token_env`（既定 `DISCORD_BOT_TOKEN`）です。`secrets.env` は所有者だけが読み書きできるモードで保存し、他の秘密値は残します。設定完了前に中断した場合はトークンを保存していないため、再実行時に同じトークンを貼り直します。発行済みトークンを控えていれば、Application の作り直しは不要です。サービスの環境変数に直接トークンを指定している場合は、それがファイルより優先されるので、その指定も更新してください。

既存 Bot の **Requires OAuth2 Code Grant** が有効、または **Interactions Endpoint URL** が設定されている場合は、画面に修正方法を表示します。Factory 専用 Bot では前者をオフ、後者を空欄にします。利用者本人だけが Bot を招待できるようにする場合は Portal の **Public Bot** をオフにできます。

手動で設定する場合は、Bot を招待し、`secrets.env` に `DISCORD_BOT_TOKEN=...` を保存します。Application / Server / Channel ID を `factory setup --application ... --guild ... --channel ...` または次の設定へ入力します。

```yaml
discord:
  enabled: true
  mode: gateway
  application_id: "123456789"
  bot_token_env: DISCORD_BOT_TOKEN
  guild_id: "234567890"
  channel_id: "345678901"
```

Guilds / GuildMessages intent を使います。本文の受付は Bot へのメンションに限定し、Message Content privileged intent は要求しません。スラッシュコマンドとボタンは先に受付応答し、長時間の進捗は通常の Bot 投稿で Task スレッドを更新します。

`factory discord-register` でコマンドを再登録できます。setup / serve でも接続情報がそろっていれば登録します。設定済みチャンネルと配下のスレッドで操作し、利用者別のロールは設けません。

| 操作 | コマンド |
| --- | --- |
| 依頼 | `/factory new repo:web request:依頼内容` |
| 既存 Issue | `/factory start issue:web#42` |
| 進捗・一覧 | `/factory status task:F-...`、`/factory list` |
| 回答・補足 | `/factory reply task:F-... message:回答` |
| 修正要求 | `/factory changes task:F-... message:修正内容` |
| 停止・再開・取消 | `/factory pause`、`/factory resume`、`/factory cancel` |
| 現在の AI モデル | `/factory model`、`/factory model profile:reviewer` |
| AI モデルの変更 | `/factory model model:opencode-go/minimax-m3.1-flash` |
| レビュー用だけ変更 | `/factory model profile:reviewer model:opencode-go/minimax-m3.1-flash` |

Task スレッド内では `task` を省略できます。承認は最新の進捗メッセージのボタンを使います。

モデル変更の対象は **この Factory のプロジェクト全体** です。Task スレッドから操作しても対象は変わりません。`profile` を省略すると標準の `author` と `reviewer`、指定するとその既存プロファイルだけを変更します。標準設定では `author` が設計・実装、`reviewer` が独立レビューを担当します。独自のプロファイル名も指定でき、repo ごとの割当は変えません。作成用とレビュー用の CLI が異なる場合は、モデル ID の取り違えを防ぐため `profile` が必須です。

モデルだけを `config/factory.yaml` に保存し、起動中の Factory に反映します。CLI の種類・認証・予算設定は保持します。Codex / Claude Code / OpenCode に対応し、`command` アダプターでは外部コマンド側でモデルを設定してください。モデル ID の形式と CLI の起動を確認しますが、利用権限や残り利用枠は次の AI 呼び出しで確認します。

新規 Task は変更後のモデルを使います。**未完了の既存 Task はすべて停止し、`/factory resume task:F-...` で再開すると設計から再評価します。** 既存のレビュー・検証・承認を使って続行することはありません。古いローカル成果物と判断履歴は残り、未マージの旧 PR は再開後に終了します。完了・取消・却下済み Task と Factory 全体の停止状態は変更しません。同じモデルの再指定や同じ操作の再配信では、追加の停止や設定の巻き戻しを行いません。変更者・変更前後のモデルと、各 AI 実行で指定したプロファイル・モデルを記録します。

この機能を含む Factory に更新した後、サービスを一度再起動するとコマンドが登録されます。その後のモデル変更では再起動不要です。コマンドの再登録だけを行う場合は `factory discord-register` を使えます。

## AI

Factory を動かすユーザーで AI CLI をインストール・認証してから setup を実行します。CLI の通常起動で利用できる状態にし、サービスの PATH からも見えるようにしてください。作成用と独立レビュー用には別の実行を起動します。

| `--ai` / `adapter` | 実行ファイル | 事前準備 |
| --- | --- | --- |
| `codex` | `codex` | [Codex CLI](https://learn.chatgpt.com/docs/codex/cli) のインストールと認証 |
| `claude` | `claude` | [Claude Code](https://code.claude.com/docs/en/cli-reference) のインストールと認証 |
| `opencode` | `opencode` | [OpenCode v2](https://opencode.ai/docs/cli/commands) のインストール、プロバイダー認証、モデル設定 |

初回の `setup --ai claude` などで選択すると、`author` と `reviewer` に保存します。省略時はインストール済み CLI が一つなら自動選択し、複数なら対話端末で選択します。非対話実行では `--ai` を明示します。既存設定は選択を引き継ぎます。CLI 不在は GitHub App の作成などに進む前に案内します。

`--ai-model` を省略すると選んだ CLI の既定のモデル設定を使います。**OpenCode の対話画面で選んだモデルは、そのセッションだけの選択であり Factory には引き継がれません。** [OpenCode のモデル選択仕様](https://opencode.ai/docs/models/) に従い、`--ai-model provider/model` で固定するか、ユーザー共通の `opencode.json(c)` の `model` に保存してください。Factory は新しいセッションを使い、既存の会話を継続しません。

例えば OpenCode Go の MiniMax M3.1 Flash は次のように指定します。プロバイダーを含む ID は `opencode models` で確認できます。

```sh
# 同じユーザーで、Factory と同じ起動方式・モデルを確認する
opencode run --standalone --model opencode-go/minimax-m3.1-flash hello

factory setup --project auto-tsume --repo daimatz/auto-tsume \
  --ai opencode --ai-model opencode-go/minimax-m3.1-flash
```

OpenCode では一時的な作業ディレクトリからも利用できるよう、ユーザー共通のプロバイダー設定・認証を用意してください。プロジェクト内だけで指定していた設定や、共有サーバーだけに渡した環境変数は引き継がれません。CLI の起動確認と認証確認は別で、認証・モデルの利用可否は設定検出の実際の AI 呼び出しで確認します。

`provider.free-limit` / HTTP 429 は OpenCode 側の無料枠制限です。Factory はエラー種別・HTTP ステータス・再試行目安・指定モデルを表示します。同じモデルを明示した上の `hello` でも失敗する場合は、利用プロバイダーの認証と利用枠を確認してください。モデルを明示してもプロバイダー側の制限が解除されるわけではありません。

```yaml
ai:
  profiles:
    author:
      adapter: codex
      timeout_seconds: 1800
      max_cost_usd: 2
    reviewer:
      adapter: codex
      timeout_seconds: 1800
      max_cost_usd: 2
```

`adapter` は `codex` / `claude` / `opencode` を指定できます。`model` はその CLI に渡します。Codex は作成時 workspace-write、レビュー時 read-only です。Claude Code と OpenCode は作成時に読み書き・コマンド実行、レビュー時に読み取り用ツールを許可します。両者のツール権限制御は OS のサンドボックスとは異なります。最終 JSON は全方式でスキーマ検証します。

CLI に保存した認証を使用します。環境変数で API キーを渡す場合は `credential_env` を明示してください。Factory の GitHub / Discord トークンなどは子プロセスに渡しません。CLI の請求額は取得できないため、`max_cost_usd` は **Task 実行時の1回あたりの予算予約額**です。実費の上限保証ではありません。設定検出は Task の費用集計とは別の AI 呼び出しで、1 repo あたり最大600秒（プロファイル上限が短い場合はその値）です。

外部 AI には command アダプターを使えます。

```yaml
ai:
  profiles:
    author:
      adapter: command
      argv: ["/opt/factory-agents/author"]
      credential_env: MY_AI_API_KEY
      timeout_seconds: 1800
      max_cost_usd: 2
    reviewer:
      adapter: command
      argv: ["/opt/factory-agents/reviewer"]
      credential_env: MY_AI_API_KEY
      timeout_seconds: 900
      max_cost_usd: 1
```

stdin に依頼・設計・差分・検証結果を渡し、cwd は作業 clone です。`FACTORY_PHASE`、`FACTORY_REVIEW`、`FACTORY_SCHEMA_FILE`、`FACTORY_RESULT_FILE` を渡します。最終結果を `FACTORY_RESULT_FILE` へ書くか、stdout に JSON だけを返してください。終了コード 0 以外は失敗です。秘密値を含む環境変数は取り除き、指定した `credential_env` の値だけ明示的に渡します。

設定検出でも command アダプターを使う場合は、`FACTORY_PHASE=configure` に対応してください。この場合は cwd が一時ディレクトリになり、stdin の検出資料と `FACTORY_SCHEMA_FILE` に沿ってコマンド・根拠・不明点を返します。以下の開発作業用 JSON とは別の形式です。

```json
{
  "summary": "実施・レビューの要約",
  "questions": [],
  "findings": [],
  "risk": "low",
  "design_changed": false,
  "acceptance": [
    {"criterion": "受け入れ条件", "evidence": "確認した根拠", "passed": true}
  ]
}
```

指摘は `{severity, file, line, message}` 形式で、severity は critical / high / medium / low / informational、risk は low / medium / high / unknown です。AI に GitHub 操作をさせず、Factory が push・PR・merge を実行します。

## repo のコマンドとマージ条件

setup は選択した LLM に、README / CONTRIBUTING / AGENTS、言語・パッケージ設定、ロックファイル、GitHub Actions、実行スクリプトの情報を渡します。Python / Node.js / Go / Rust などを固定の分岐で決めず、その repo の手順を根拠に `commands` と `verification.required_commands` を検出します。複数言語の repo ではコマンドごとの `cwd` を使います。

コマンドの特定とプロジェクト固有の手順の判断は LLM が担当します。Factory は設定形式、repo 内の実行場所、必須検証の参照関係を検査します。LLM が返す根拠は人間が確認する説明として表示・保存し、根拠のファイル名が渡した資料の一覧と一致しないことを理由に設定保存を拒否しません。動作確認は保存後の `factory doctor --verify` で `install` と必須検証を実行して行います。

検出は登録済み基準ブランチの Git 上のファイルを対象とし、未 commit の変更は含みません。代表的な秘密ファイルとシンボリックリンクを除外し、最大60ファイル・1ファイル32 KiB・合計256 KiBに制限します。読み込めなかった設定や不明点は補足して再検出してください。検出中は依存導入・テスト・リポジトリ編集を行いません。CLI は分離した一時ディレクトリで動かし、Claude Code / OpenCode では検出用のツール操作を無効にします。

```sh
# 既存 repo の設定を検出し、現在の設定・設定案・根拠を確認する
factory configure auto-tsume --ai codex --hint 'テストは python -m pytest -v tests'

# 非対話実行、または確認時に反映を保留した設定案を適用する
factory configure auto-tsume --apply

# 検出したコマンド更新を事前に許可する場合
factory configure auto-tsume --yes

# すべての登録 repo を再検出する場合
factory setup --redetect
```

新規 repo の設定は、必須検証が確定できた場合に保存します。既存設定への変更は、対話確認・`--apply`・`--yes` のいずれかで反映します。setup の再実行時も、必須検証が空なら再検出の対象になります。質問が残る場合や必須検証が決まらない場合は成功扱いにせず、`--hint` に補足して再検出します。

設定案は `data/configure/<alias>.json` に保存し、反映前に元の設定と GitHub の最新の基準ブランチを照合します。検出後に変わっていれば再検出が必要です。同名コマンドの既存 `env` は保持し、確認画面では値を伏せます。`configure --ai` / `--ai-model` は反映時に `author` / `reviewer` も更新します。手動で追加した AI プロファイルや repo の割当は保持します。設計・承認・自動マージ・GitHub 必須チェックは検出対象に含めません。既存の bootstrap・inventory・環境プロファイルを保持し、承認された VM 依存セットアップを別の項目として記録します。

以前の版では `setup --ai-model` による設定の項目順の違いを、内容の変更と誤判定する不具合がありました。「検出時からプロジェクト設定が変更されています」で止まった場合、修正版に更新後、同じ `FACTORY_ROOT` で `factory configure <repo> --apply` を実行すると保存済みの案を利用できます。実際に設定や基準ブランチが変わった場合は引き続き再検出を求めます。

保存後は `factory doctor --verify` で別の作業 clone にて実際のコマンドを実行します。Python の仮想環境・依存パッケージもそこで使用できるよう、`install` と `test` の実行環境を合わせます。VM の依存性は以下の確認付きセットアップで導入できます。手動管理するランタイムは従来どおり `environment.yaml` / bootstrap に記録できます。失敗した doctor は停止状態を維持するため、修正して成功したら `factory resume` します。起動済みのサービスは AI 設定変更後に再起動してください。

手動での設定もできます。

```yaml
version: 1
design:
  directory: docs/designs
  approval_required: true
commands:
  install:
    argv: [npm, ci]
    timeout_seconds: 900
  build:
    argv: [npm, run, build]
  test:
    argv: [npm, test]
verification:
  required_commands: [build, test]
  required_github_checks:
    - name: ci # 実際のチェック名に合わせる。app_id も任意で指定可能
merge:
  method: squash
  auto:
    enabled: false
    allowed_paths: [README.md, "docs/**"]
    allowed_risks: [low]
    max_changed_files: 10
    max_changed_lines: 200
limits:
  concurrent_tasks: 1
  max_active_minutes_per_task: 60
  max_ai_cost_usd_per_task: 10
```

argv はシェルを通しません。必要なら repo 内のスクリプトを呼び出します。`cwd` は作業 clone 内、`env` はコマンド固有の環境変数です。`commands.install` は必須検証の前に実行します。コマンドが追跡対象ファイルや未除外の成果物を変更したままの場合、検証は停止します。

`review.max_fix_iterations` は既定 3、`review.blocking_severities` は critical / high / medium です。設計・実装ごとに修正回数を数え、上限で blocked にします。

`verification.github_timeout_seconds` は GitHub のマージ条件を待つ時間で、既定 3600 秒です。超過すると理由を表示して blocked にします。条件を解消して再開すると待機時間をリセットします。

ブロッキング指摘を誤検出と判断した場合は、blocked の詳細画面で「指摘を例外として受容」を選び、根拠を入力できます。対象 SHA・レビュー内容・操作者を履歴に残し、別途人間の承認を要求します。その実装版は自動マージしません。未回答の質問・設計変更・受け入れ条件の未達は例外扱いにできません。

## 依存性の検出と導入

`setup` / `configure` は repo の資料に加え、VM の OS・CPU・PATH 上のコマンド名を LLM に渡します。言語・パッケージごとの導入方法を Factory の条件分岐で決めず、LLM が次を提案します。

- VM の依存性: 名前・必要な理由、読み取り専用の確認コマンド、未導入時の導入コマンド、タイムアウト、管理者権限の要否。
- repo の依存性: 仮想環境・ライブラリ・プロジェクト内の取得物などをまとめた `commands.install`。

Python の有無や ffmpeg・フォントの有無など、コマンドで確認・導入できることは確認手順として返すよう依頼します。利用できる配布元が不明、認証が必要など、導入方法自体が未確定なら引き続き質問します。LLM の提案が実機で動くことは実行前には保証せず、導入後の確認と `doctor --verify` で確かめます。

設定の反映後に、導入コマンド・実行場所・必要な権限を表示して実行を確認します。承認するまでは、提案された確認コマンドも実行しません。確認を断った場合と非対話実行では保存だけ行い、後から再開できます。

```sh
# 設定済みの repo でも、新しい依存検出を利用するには一度再検出する
factory configure auto-tsume --ai opencode --ai-model opencode-go/minimax-m3.1-flash

# 保存済みの手順を表示して確認し、導入を実行・再試行する
factory deps auto-tsume

# 要件を追加して設定案を作り直す場合（失敗ログも自動で渡す）
factory configure auto-tsume

# 非対話で設定の更新と導入を両方許可する
factory configure auto-tsume --yes --install-deps

# 保存済みの導入案だけを非対話で実行する
factory deps auto-tsume --yes

# 実際のビルド・テストを確認して再開する
factory doctor --verify && factory resume
```

`setup` にも `--install-deps` を指定できます。`setup` / `configure` の `--yes` は設定保存だけの許可です。未反映の設定案には `configure <repo> --apply` を使い、その後に導入を確認します。既に設定があり未実行の導入案が残っていれば、`setup` の再実行でも導入を確認します。

`configure` と `setup --redetect` は、対象 repo の直近6件の VM 導入・repo install の実行記録、ログ末尾（各最大8 KiB）、前回の案を検出資料に含めます。既存バージョンが保存した失敗記録も利用します。ログが消えていても記録内のエラーは渡し、既知の秘密値を伏せ、別 repo の実行記録は渡しません。これは判断材料であり、新しい導入案への承認には使いません。

例えば CI の `setup-python` が Python 3.12 を指定していても、VM の apt 配布元に `python3.12` が存在するとは限りません。LLM には失敗した配布方法の原因を見直し、必要なランタイムの版を勝手に下げず、VM と新しい作業 clone で使える導入方法を提案するよう指示します。追加の条件は `--hint` で渡せます。`setup --redetect` は古い VM 導入手順を再実行する前に案を見直し、修正案の反映・実行を保留した場合は古い手順も実行しません。

`setup` / `configure` / `deps` は共通の復旧処理を使います。導入や導入後の確認に失敗したら、同じ操作内で AI に原因調査・修正を依頼します。`investigation` として実機のコマンド調査が提案された場合は、理由・argv・実行場所を表示し、承認後に Factory ユーザーで実行して実測結果をモデルへ返します。LLM 自体には検出時のコマンド実行権限を与えません。検出器の JSON・スキーマ不正も修復対象にします。

変更後の設定・導入コマンドには新しい承認が必要です。最初の `--yes` / `--install-deps` を、失敗後に生成された案へ流用しません。非対話では案と再開位置を保存して終了し、`factory deps <repo>` で確認から再開します。保存済み設定案だけを明示的に適用する `configure --apply` も利用できます。質問には `configure --hint "回答"` で答えます。旧版の導入失敗が保存されている場合も、同じ失敗案を実行する前に修復へ入れます。

待機・再試行と手順修正を合わせた復旧は最大3回、調査を含む AI 呼び出しは最大8回です。一時要因を待つ明示的な再試行判断を除き、失敗した案を新しい調査結果なしに再実行せず、同じ案を繰り返す回答も上限に数えます。試行数、失敗、調査結果、承認待ち・回答待ち・取消・完了の状態を保持します。上限到達後の再開は履歴を確認して `factory deps <repo> --reset-recovery` を指定します。この指定は導入への承認にはなりません。1回の AI 実行は従来どおり最大600秒、調査は1コマンド最大60秒・1案6件、モデルへ渡す調査結果は合計64 KiBまでです。

一時的な資源の占有やサービス障害なら、AI は `retry` として理由と待機時間（1〜300秒）を返せます。設定や検証コマンドを変更せず、承認済みの同じ計画だけを待機後に実行します。承認記録がない計画は改めて確認します。待機時刻と試行数を保存し、中断・再開でも待機をやり直したり上限をリセットしたりしません。待機中に計画が変わった場合は停止します。`retry` と設定変更を同じ回答へ混在させることはできません。

保存先は `config/dependencies/<alias>.yaml` です。確認中に案が変わった場合や、検出後に repo 設定・基準ブランチが変わった場合は実行を止めます。再実行時に各確認コマンドが成功する依存性は導入をスキップし、新しい案を承認した場合はその手順へ切り替えます。VM の手順は Factory のルートで実行し、`requires_sudo: true` の `install_argv` 全体を sudo で昇格します。root で実行中なら sudo は挟みません。対話実行のパスワード入力は sudo が直接処理し、非対話実行は sudo の認証が必要なら失敗します。確認コマンドと repo の `install` は Factory を操作しているユーザーで実行します。

実行時は開発処理を一時停止します。既存 Run が動いていれば停止を待ってから `factory deps` を再実行してください。失敗や中断では停止状態を維持し、ログを `data/logs/dependency-*.log` / `dependency-install-*.log` に残します。成功後も、それ以前から停止中だった場合は `factory resume` が必要です。repo の `install` は新しい作業 clone で実行するため、Task や `doctor --verify` でもそれぞれの clone に依存を導入します。

承認した VM の手順は `config/environment.yaml` の `dependency_setups.<alias>` に保存します。`env apply` はこの承認済み手順を再実行し、未承認の `config/dependencies/` の案は実行しません。`env status` / `doctor` は承認済みの確認コマンドで利用可能性を確かめます。再構築には同じ OS とパッケージ配布元が必要です。配布元に依存する手順のため、将来の取得可能性や全パッケージの完全な版固定を保証するものではありません。

## 環境プロファイル

`environment.yaml` の `bootstrap` と `inventory.tools` に手順と版を指定します。setup は実機の Node / Git と OS 情報を記録します。

```yaml
version: 1
base:
  platform: linux/x64 # 実機に合わせる。arm64 の場合は linux/arm64
bootstrap:
  - bootstrap/10-tools.sh
inventory:
  tools:
    - name: node-web
      argv: [/opt/node-web/bin/node, --version]
      version: v24.20.0 # 導入した版に合わせる
profiles:
  web:
    path: [/opt/node-web/bin]
    env:
      CI: "true"
```

repo 設定の `environment.profile: web` で選びます。PATH / env は AI と検証コマンドに渡します。同じ VM 上のツールの選択であり、コンテナを作る設定ではありません。

## Web の設定変更

`PUT /api/repositories/:alias/config` は専用 Bearer トークンが必須です。`server.config_write_token_env` の既定値は `FACTORY_CONFIG_WRITE_TOKEN` で、値が未設定または 32 バイト未満なら Web からの保存を拒否します。変数名を変更する場合も `TOKEN` を含め、子プロセスへの引き継ぎとログ出力から除外します。VM 上での YAML 編集は従来どおり可能です。

`openssl rand -hex 32` で生成した値をルートの `secrets.env` に保存して再起動します。設定画面は保存時だけトークンを送信し、保存成功後に入力欄を消去します。ブラウザーの永続ストレージには保存しません。トークンは任意の検証コマンドを設定できる管理者用資格情報です。SSH トンネルまたは HTTPS 経由で使い、通常の依頼・承認の利用者には共有しないでください。

`serve --listen` で既定の待受先を具体的なホストへ変更した場合、既定の `public_url` も追従します。独自の `public_url` は維持します。全インターフェースの待受時は `--public-url` または設定ファイルで利用者向け URL を指定してください。

## レビュー差分の上限

repo 設定の `review.max_diff_bytes`（既定 262144）、`max_diff_lines`（6000）、`max_diff_files`（100）で AI に渡す差分を制限します。stat とパスごとの差分を合計し、超過時は一部だけをレビューせず blocked にします。PR を分割するか、運用者が上限を見直して再開してください。バイト上限の最大値は 8 MiB です。上限超過では AI を起動せず、費用も予約しません。

環境の OS 照合は `base.os.id` と `base.os.version_id` を使用します。以前の `/etc/os-release` 全文を保存した形式も読み取り、同じ項目だけを照合します。
