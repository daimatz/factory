#!/usr/bin/env node
import { Command } from 'commander';
import path from 'node:path';
import { Config } from './config.js';
import { setup, doctor } from './setup.js';
import { Store } from './store.js';
import { GitHub } from './github.js';
import { Service } from './service.js';
import { Engine } from './engine.js';
import { createWeb } from './web.js';
import { DiscordBot, registerCommands } from './discord.js';
import { applyEnvironment, environmentStatus, captureEnvironment } from './environment.js';
import { backup, restore } from './backup.js';
import { lock } from './process.js';
import { errorMessage } from './util.js';
import { serverOptions } from './server-options.js';
import { configureDiscord } from './discord-setup.js';
import { configureRepository } from './configure.js';
import { recoverSetup } from './setup-recovery.js';

const program = new Command()
  .name('factory')
  .description('1 プロジェクト専用 VM の Software Factory')
  .version('0.1.0')
  .option('--root <directory>', 'Factory の設定・データの保存先');
const root = () => Config.root(program.opts().root);
async function withStore<T>(fn: (config: Config, store: Store) => Promise<T>) {
  const config = await Config.load(root()),
    store = new Store(path.join(config.dataDir, 'factory.sqlite'));
  try {
    return await fn(config, store);
  } finally {
    store.close();
  }
}
function print(value: unknown) {
  process.stdout.write(
    typeof value === 'string' ? value + '\n' : JSON.stringify(value, null, 2) + '\n',
  );
}
program
  .command('setup')
  .description('repo と接続・実行環境を設定')
  .option('--project <name>')
  .option('--repo <owner/repo>', '複数回指定可能', (v: string, p: string[]) => [...p, v], [])
  .option('--no-connect', '外部接続せず設定のひな型だけ作成')
  .option('--no-discord')
  .option('--ai <provider>', 'セットアップ済みの AI: codex / claude / opencode')
  .option('--ai-model <model>', '使用モデル（OpenCode は provider/model、省略時は CLI の既定）')
  .option('--redetect', '設定済み repo の実行コマンドも LLM で再検出')
  .option('--hint <text>', '設定検出への補足（テスト手順など）')
  .option('--yes', '検出した既存 repo の設定更新も反映')
  .option('--install-deps', '表示した VM 依存の導入・repo の install の実行も許可')
  .option('--reset-recovery', '保存済みの復旧上限を確認のうえリセット')
  .option('--github-app', 'ブラウザーで専用 GitHub App を作成し、接続を自動設定')
  .option('--github-port <port>', 'GitHub セットアップ画面のローカルポート', Number, 8787)
  .option('--discord-bot', 'ブラウザーで Discord Bot の招待・接続を設定')
  .option('--discord-port <port>', 'Discord セットアップ画面のローカルポート', Number, 8787)
  .option('--application <id>')
  .option('--guild <id>')
  .option('--channel <id>')
  .option('--restore', '復元済み状態から設定を再構築')
  .action(async (o) => {
    const config = await setup(root(), { ...o, repos: o.repo });
    if (o.connect !== false && !o.discordBot && config.value.discord.enabled) {
      const d = config.value.discord;
      if (d.application_id && d.guild_id && d.channel_id && process.env[d.bot_token_env])
        await registerCommands(config);
      else print('Discord は未設定です。factory discord-setup で接続情報を設定してください。');
    }
    print(
      `設定しました: ${config.root}\nfactory doctor で設定を確認し、factory serve で起動してください。`,
    );
  });
program
  .command('configure')
  .description('LLM で repo の依存導入・ビルド・テスト設定を検出・更新')
  .argument('<repo>', '登録済み repo の alias または owner/repo')
  .option('--ai <provider>', '使用する AI: codex / claude / opencode')
  .option('--ai-model <model>', '使用モデル（OpenCode は provider/model、省略時は CLI の既定）')
  .option('--hint <text>', 'README・CI にない手順や、検出への補足')
  .option('--apply', '保存済みの設定案を確認して反映')
  .option('--yes', '今回検出した設定を反映')
  .option('--install-deps', '表示した VM 依存の導入・repo の install の実行も許可')
  .option('--reset-recovery', '保存済みの復旧上限を確認のうえリセット')
  .action(async (ref, o) => {
    await configureRepository(await Config.load(root()), ref, o);
  });
program
  .command('deps')
  .description('保存済みの依存セットアップ案を確認して実行・再試行')
  .argument('<repo>', '登録済み repo の alias または owner/repo')
  .option('--yes', '保存済みの依存セットアップ案の実行を許可')
  .option('--reset-recovery', '保存済みの復旧上限を確認のうえリセット')
  .action(async (ref, o) => {
    const config = await Config.load(root());
    await recoverSetup(config, config.repository(ref), {
      required: true,
      installYes: o.yes,
      resetRecovery: o.resetRecovery,
    });
  });
program
  .command('doctor')
  .description('接続・実行環境を診断')
  .option('--verify', '登録済み install / build / test 等を実行')
  .action(async (o) =>
    withStore(async (c, s) => {
      const checks = await doctor(c, s, o.verify);
      for (const check of checks)
        print(`${check.ok ? 'OK' : 'NG'} ${check.name}: ${check.message}`);
      if (checks.some((c) => !c.ok)) process.exitCode = 1;
    }),
  );
program
  .command('serve')
  .description('Web UI・Discord Bot・ワーカーを起動')
  .option('--listen <host:port>')
  .option('--public-url <url>', 'Issue・Discord のリンクに使う公開 URL')
  .action(async (o) => {
    const config = await Config.load(root());
    const address = serverOptions(config, o.listen, o.publicUrl);
    await config.initializeDirs();
    const store = new Store(path.join(config.dataDir, 'factory.sqlite'));
    let unlock: undefined | (() => Promise<void>);
    try {
      unlock = await lock(path.join(config.dataDir, 'server.lock'));
    } catch (e) {
      store.close();
      throw e;
    }
    const service = new Service(config, store, new GitHub(config)),
      engine = new Engine(service),
      bot = new DiscordBot(service),
      app = await createWeb(service);
    let shutting = false;
    const stop = async () => {
      if (shutting) return;
      shutting = true;
      print('Factory を停止しています…');
      await Promise.all([app.close(), bot.stop(), engine.stop()]);
      store.close();
      await unlock!();
    };
    try {
      await app.listen(address);
      await engine.start();
      void bot.start();
      print(
        `Factory: ${config.value.project.name}\nWeb UI: ${config.value.server.public_url}\n保存先: ${config.root}`,
      );
    } catch (e) {
      await stop();
      throw e;
    }
    process.once(
      'SIGINT',
      () =>
        void stop().catch((e) => {
          print(errorMessage(e));
          process.exitCode = 1;
        }),
    );
    process.once(
      'SIGTERM',
      () =>
        void stop().catch((e) => {
          print(errorMessage(e));
          process.exitCode = 1;
        }),
    );
  });
const repo = program.command('repo').description('同じプロジェクトの repo を管理');
repo
  .command('add')
  .argument('<owner/repo>')
  .action(async (name) => {
    await Config.load(root());
    const c = await setup(root(), { repos: [name] });
    print(c.value.repositories);
  });
repo.command('list').action(async () => print((await Config.load(root())).value.repositories));
for (const action of ['enable', 'disable'])
  repo
    .command(action)
    .argument('<alias>')
    .action(async (alias) => {
      const c = await Config.load(root());
      c.repository(alias).enabled = action === 'enable';
      await c.save();
      print(`${alias}: ${action}（サーバーの再起動で一覧・同期に反映）`);
    });
const env = program.command('env').description('VM の構築手順を適用・検証');
env.command('status').action(async () =>
  withStore(async (c, s) => {
    const status = await environmentStatus(c, s);
    print(status);
    if (!status.valid) process.exitCode = 1;
  }),
);
env
  .command('apply')
  .action(async () => withStore(async (c, s) => print(await applyEnvironment(c, s))));
env
  .command('capture')
  .description('導入済み Debian パッケージの固定版と再構築手順を保存')
  .action(async () =>
    withStore(async (c, s) => {
      await captureEnvironment(c, s);
      print(
        'OS パッケージを記録しました。追加ランタイムは environment.yaml の tools / bootstrap に記録し、env apply で確認してください。処理は停止中です。',
      );
    }),
  );
program
  .command('backup')
  .requiredOption('--output <archive.tar.gz>')
  .action(async (o) =>
    withStore(async (c, s) => {
      await backup(c, s, o.output);
      print(
        `バックアップ: ${o.output}\n処理は停止中です。再開には factory resume を実行してください。`,
      );
    }),
  );
program
  .command('restore')
  .argument('<archive.tar.gz>')
  .action(async (file) => {
    await restore(root(), file);
    print(
      `復元しました: ${root()}\n認証情報を戻し、setup --restore → env apply → doctor --verify で確認してください。処理は停止中です。`,
    );
  });
for (const action of ['pause', 'resume'])
  program
    .command(action)
    .description(action === 'pause' ? 'プロジェクト全体を停止' : 'プロジェクト全体を再開')
    .action(async () =>
      withStore(async (c, s) => {
        s.set('paused', action === 'pause');
        s.event(null, 'control', 'CLI: ' + action);
        print(
          action === 'pause'
            ? '新規処理を停止しました。実行中の処理は停止要求を受けて終了します。'
            : 'プロジェクトを再開しました。個別に停止中の Task は Web UI / Discord で再開してください。',
        );
      }),
    );
const task = program.command('task').description('Task の操作');
task
  .command('list')
  .action(async () =>
    withStore(async (c, s) =>
      print(
        s
          .tasks()
          .map((t) => ({ id: t.id, issue: t.issue.html_url, state: t.state, reason: t.reason })),
      ),
    ),
  );
task
  .command('start')
  .argument('<issue>')
  .action(async (ref) =>
    withStore(async (c, s) => print(await new Service(c, s, new GitHub(c)).start(ref, 'cli'))),
  );
program
  .command('discord-setup')
  .description('ブラウザーで Discord Bot を招待し、サーバー・チャンネルを選択')
  .option('--port <port>', 'セットアップ画面のローカルポート', Number, 8787)
  .action(async (o) => configureDiscord(await Config.load(root()), o.port));
program
  .command('discord-register')
  .description('Discord の /factory コマンドを登録')
  .action(async () => {
    await registerCommands(await Config.load(root()));
    print('Discord コマンドを登録しました');
  });
await program.parseAsync().catch((e) => {
  process.stderr.write(errorMessage(e) + '\n');
  process.exitCode = 1;
});
