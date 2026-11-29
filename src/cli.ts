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
import { factoryStatus } from './status.js';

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
  .option('--project <name>', '初回に登録するプロジェクト名')
  .option(
    '--repo <owner/repo>',
    '対象 repo（複数回指定可能）',
    (v: string, p: string[]) => [...p, v],
    [],
  )
  .option('--no-connect', '外部接続せず設定のひな型だけ作成')
  .option('--ai <provider>', 'セットアップ済みの AI: codex / claude / opencode')
  .option('--ai-model <model>', '使用モデル（OpenCode は provider/model、省略時は CLI の既定）')
  .option('--restore', '復元済み状態から設定を再構築')
  .action(async ({ repo: repos, ...options }) => {
    const config = await setup(root(), { ...options, repos });
    if (options.connect !== false) {
      const d = config.value.discord;
      if (!d.application_id || !d.guild_id || !d.channel_id || !process.env[d.bot_token_env])
        print('Discord を使う場合は factory discord-setup で接続してください。');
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
  .action(async (ref, o) => {
    await configureRepository(await Config.load(root()), ref, o);
  });
program
  .command('deps')
  .description('保存済みの設定案・依存セットアップを確認して続行')
  .argument('<repo>', '登録済み repo の alias または owner/repo')
  .action(async (ref) => {
    const config = await Config.load(root());
    await recoverSetup(config, config.repository(ref), { required: true });
  });
program
  .command('status')
  .description('稼働状態・開発キュー・セットアップの状況を表示')
  .action(async () => print(await factoryStatus(await Config.load(root()))));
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
  .action(async () => {
    const config = await Config.load(root());
    const address = serverOptions(config);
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
  .description('設定・履歴・作業をバックアップ')
  .argument('<archive.tar.gz>', 'VM 外の保存先')
  .action(async (file) =>
    withStore(async (c, s) => {
      await backup(c, s, file);
      print(
        `バックアップ: ${file}\n処理は停止中です。再開には factory resume を実行してください。`,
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
  .action(async () => configureDiscord(await Config.load(root())));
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
