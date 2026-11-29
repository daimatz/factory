import test from 'node:test';
import assert from 'node:assert/strict';
import { access, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { parse } from 'yaml';
import { fixture } from './helpers.js';
import { fakeCLIs } from './ai-cli-helper.js';
import { proposeConfiguration, reviewConfiguration } from '../src/configure.js';
import { dependencyPlanFile, reviewDependencies, saveDependencyPlan } from '../src/dependencies.js';
import { applyEnvironment, environmentStatus } from '../src/environment.js';
import { type Dependency } from '../src/provision.js';
import { run } from '../src/process.js';

const node = (script: string) => [process.execPath, '-e', script];
const write = (file: string, value = 'ok') =>
  `require('node:fs').writeFileSync(${JSON.stringify(file)}, ${JSON.stringify(value)});`;
function dependency(root: string, name = 'runtime'): Dependency {
  return {
    name,
    reason: 'CI が必要とする実行環境',
    check_argv: node(
      `process.exit(require('node:fs').existsSync(${JSON.stringify(path.join(root, name))}) ? 0 : 1)`,
    ),
    install_argv: node(write(path.join(root, name))),
    timeout_seconds: 5,
    requires_sudo: false,
  };
}
async function plan(
  f: Awaited<ReturnType<typeof fixture>>,
  dependencies: Dependency[],
  install = true,
) {
  const repo = f.config.repository('web');
  const rc = await f.config.repoConfig(repo);
  if (install)
    rc.commands.install = {
      argv: node(
        `require('node:fs').writeFileSync('local-dependency', process.cwd()); console.log('installed')`,
      ),
      cwd: '.',
      timeout_seconds: 5,
      env: {},
    };
  await f.config.saveRepo(repo, rc);
  await saveDependencyPlan(
    f.config,
    repo,
    await f.git.head(f.config.repoDir(repo)),
    rc,
    dependencies,
  );
  return repo;
}

test('LLM の依存案を保存しても実行せず、別の確認後に VM と専用 clone をセットアップする', async (t) => {
  const f = await fixture(),
    cli = await fakeCLIs();
  t.after(f.close);
  t.after(cli.close);
  const repo = f.config.repository('web'),
    dep = dependency(f.root);
  const checked = path.join(f.root, 'checked');
  dep.check_argv[2] = write(checked) + dep.check_argv[2];
  const rc = await f.config.repoConfig(repo);
  await cli.response({
    summary: '依存を導入してテスト',
    languages: ['Example'],
    dependencies: [dep],
    commands: [
      {
        name: 'install',
        argv: node(
          `require('node:fs').writeFileSync('local-dependency', process.cwd());console.log('installed')`,
        ),
        cwd: '.',
        timeout_seconds: 5,
        evidence: [{ path: 'README.md', reason: '導入手順' }],
      },
      {
        name: 'test',
        ...rc.commands.test,
        env: undefined,
        evidence: [{ path: 'README.md', reason: 'テスト手順' }],
      },
    ],
    required_commands: ['test'],
    notes: [],
    questions: [],
  });
  const proposal = await proposeConfiguration(f.config, repo, {
    profile: f.config.value.ai.profiles.author!,
    git: f.git,
  });
  const prompt = (await cli.request()).prompt;
  assert.ok(prompt.includes('os_release') && prompt.includes('path_names'));
  assert.ok(prompt.includes('Do not ask whether these are installed'));
  const envFile = path.join(f.root, 'config/environment.yaml');
  const originalEnvironment = await readFile(envFile, 'utf8');
  await reviewConfiguration(f.config, repo, proposal, true, f.git); // --yes only approves config.
  await access(dependencyPlanFile(f.config, repo));
  assert.equal(
    await reviewDependencies(f.config, repo, { git: f.git, confirm: async () => false }),
    false,
  );
  await assert.rejects(access(checked));
  await assert.rejects(access(path.join(f.root, dep.name)));
  assert.equal(await readFile(envFile, 'utf8'), originalEnvironment);
  assert.equal(f.store.get('paused', false), false);
  assert.equal(
    await reviewDependencies(f.config, repo, { git: f.git, confirm: async () => true }),
    true,
  );
  const saved = parse(await readFile(envFile, 'utf8'));
  assert.deepEqual(saved.dependency_setups.web, [dep]);
  assert.deepEqual(saved.inventory, parse(originalEnvironment).inventory);
  assert.deepEqual(saved.bootstrap, parse(originalEnvironment).bootstrap);
  assert.equal((await environmentStatus(f.config, f.store)).valid, true);
  assert.equal(f.store.get('paused', true), false);
  const installed = f.store.get<{ workspace: string }>('dependency.setup:web', { workspace: '' });
  assert.ok(installed.workspace.startsWith(f.config.workspacesDir + path.sep));
  assert.equal(
    await readFile(path.join(installed.workspace, 'local-dependency'), 'utf8'),
    installed.workspace,
  );
  await assert.rejects(access(path.join(f.config.repoDir(repo), 'local-dependency')));
  await reviewDependencies(f.config, repo, {
    git: f.git,
    skipCompleted: true,
    confirm: async () => {
      throw new Error('already completed');
    },
  });
  // Rebuilding reuses only the approved host plan, even if pending detection is edited.
  await rm(path.join(f.root, dep.name));
  const pending = dependency(f.root, 'unapproved');
  await saveDependencyPlan(f.config, repo, proposal.sha, await f.config.repoConfig(repo), [
    pending,
  ]);
  await applyEnvironment(f.config, f.store);
  await access(path.join(f.root, dep.name));
  await assert.rejects(access(path.join(f.root, pending.name)));
});

test('依存導入の途中失敗は後続を実行せず停止し、保存済み計画を導入済み分をスキップして再試行できる', async (t) => {
  const f = await fixture();
  t.after(f.close);
  const first = dependency(f.root, 'first'),
    second = dependency(f.root, 'second');
  const flag = path.join(f.root, 'fail'),
    count = path.join(f.root, 'count');
  await writeFile(flag, 'fail');
  first.install_argv = node(
    write(path.join(f.root, 'first')) +
      `require('node:fs').appendFileSync(${JSON.stringify(count)}, 'x');`,
  );
  second.install_argv = node(
    `if(require('node:fs').existsSync(${JSON.stringify(flag)})){console.error('install failed');process.exit(42)};` +
      write(path.join(f.root, 'second')),
  );
  const repo = await plan(f, [first, second]);
  await assert.rejects(
    reviewDependencies(f.config, repo, { git: f.git, yes: true }),
    /second \(42\)/,
  );
  assert.equal(f.store.get('paused', false), true);
  assert.equal(
    f.store.db.prepare("SELECT count(*) AS n FROM runs WHERE kind='dependency-install'").get()!.n,
    0,
  );
  const failed = f.store.db
    .prepare("SELECT body FROM runs WHERE kind='dependency' AND status='failed'")
    .get();
  assert.ok(failed);
  assert.match(await readFile(JSON.parse(String(failed.body)).log, 'utf8'), /install failed/);
  await rm(flag);
  await reviewDependencies(f.config, repo, { git: f.git, yes: true });
  assert.equal(await readFile(count, 'utf8'), 'x');
  await access(path.join(f.root, 'second'));
  assert.equal(f.store.get('paused', false), true); // Explicit resume remains necessary after a failure.
});

test('導入コマンドが成功しても事後チェックに失敗したら完了にしない', async (t) => {
  const f = await fixture();
  t.after(f.close);
  const dep = dependency(f.root);
  dep.install_argv = node('process.exit(0)');
  const repo = await plan(f, [dep], false);
  await assert.rejects(
    reviewDependencies(f.config, repo, { git: f.git, yes: true }),
    /導入後の確認/,
  );
  assert.equal(f.store.get('dependency.setup:web', null), null);
  assert.equal(f.store.get('paused', false), true);
});

test('repo の install 失敗をログに残し、成功済みの VM 導入をやり直さず再試行する', async (t) => {
  const f = await fixture();
  t.after(f.close);
  const repo = f.config.repository('web'),
    flag = path.join(f.root, 'fail-install');
  await writeFile(flag, 'fail');
  const rc = await f.config.repoConfig(repo);
  rc.commands.install = {
    argv: node(
      `if(require('node:fs').existsSync(${JSON.stringify(flag)})){console.error('pip failed');process.exit(1)}; console.log('install succeeded')`,
    ),
    cwd: '.',
    timeout_seconds: 5,
    env: {},
  };
  await f.config.saveRepo(repo, rc);
  const dep = dependency(f.root);
  await saveDependencyPlan(f.config, repo, await f.git.head(f.config.repoDir(repo)), rc, [dep]);
  await assert.rejects(
    reviewDependencies(f.config, repo, { git: f.git, yes: true }),
    /install に失敗/,
  );
  assert.equal(f.store.get('paused', false), true);
  assert.equal(f.store.get('dependency.setup:web', null), null);
  const failed = f.store.db
    .prepare("SELECT body FROM runs WHERE kind='dependency-install' AND status='failed'")
    .get()!;
  assert.match(await readFile(JSON.parse(String(failed.body)).log, 'utf8'), /pip failed/);
  await rm(flag);
  await reviewDependencies(f.config, repo, { git: f.git, yes: true });
  assert.equal(
    f.store.db
      .prepare("SELECT count(*) AS n FROM runs WHERE kind='dependency' AND status='completed'")
      .get()!.n,
    1,
  );
  assert.ok(f.store.get('dependency.setup:web', null));
});

test('確認中に書き換えられた計画と、変更後の repo 設定では依存コマンドを実行しない', async (t) => {
  const f = await fixture();
  t.after(f.close);
  const repo = await plan(f, [dependency(f.root)]);
  await assert.rejects(
    reviewDependencies(f.config, repo, {
      git: f.git,
      confirm: async () => {
        await plan(f, [dependency(f.root, 'changed')]);
        return true;
      },
    }),
    /確認中/,
  );
  await assert.rejects(access(path.join(f.root, 'changed')));
  const rc = await f.config.repoConfig(repo);
  rc.commands.test!.timeout_seconds++;
  await f.config.saveRepo(repo, rc);
  await assert.rejects(reviewDependencies(f.config, repo, { git: f.git, yes: true }), /repo 設定/);
  assert.equal(f.store.get('paused', false), false);
});

test('基準ブランチが進んだ場合は VM を変更せず再検出を求める', async (t) => {
  const f = await fixture();
  t.after(f.close);
  const repo = await plan(f, [dependency(f.root)]);
  const initial = path.join(f.dir, 'initial');
  await writeFile(path.join(initial, 'README.md'), 'new setup');
  await f.git.command(initial, ['add', '.']);
  await f.git.command(initial, ['commit', '-m', 'new setup']);
  await f.git.command(initial, ['push', 'origin', 'main']);
  const environment = await f.config.environmentHash();
  await assert.rejects(
    reviewDependencies(f.config, repo, { git: f.git, yes: true }),
    /基準ブランチ/,
  );
  await assert.rejects(access(path.join(f.root, 'runtime')));
  assert.equal(await f.config.environmentHash(), environment);
});

test('不足した確認コマンドは導入対象とし、sudo 指定は導入コマンドだけを昇格する', async (t) => {
  const f = await fixture();
  t.after(f.close);
  const bin = path.join(f.dir, 'bin');
  await mkdir(bin);
  const previousPath = process.env.PATH;
  process.env.PATH = bin + path.delimiter + previousPath;
  t.after(() => {
    process.env.PATH = previousPath;
  });
  t.mock.method(process, 'getuid', () => 1000);
  const args = path.join(f.dir, 'sudo-args');
  await writeFile(
    path.join(bin, 'sudo'),
    '#!/bin/sh\nprintf "%s\\n" "$@" > "$FACTORY_TEST_SUDO_ARGS"\nif [ "$1" = "-n" ]; then shift; fi\nshift\nexec "$@"\n',
    { mode: 0o700 },
  );
  const previousArgs = process.env.FACTORY_TEST_SUDO_ARGS;
  process.env.FACTORY_TEST_SUDO_ARGS = args;
  t.after(() => {
    if (previousArgs === undefined) delete process.env.FACTORY_TEST_SUDO_ARGS;
    else process.env.FACTORY_TEST_SUDO_ARGS = previousArgs;
  });
  const check = path.join(bin, 'example-version');
  const dep = dependency(f.root);
  dep.check_argv = [check];
  dep.requires_sudo = true;
  dep.install_argv = node(
    write(check, '#!/bin/sh\nexit 0\n') +
      `require('node:fs').chmodSync(${JSON.stringify(check)}, 0o700)`,
  );
  const repo = await plan(f, [dep], false);
  await reviewDependencies(f.config, repo, { git: f.git, yes: true });
  assert.ok((await readFile(args, 'utf8')).includes(`--\n${process.execPath}\n-e\n`));
  assert.equal((await environmentStatus(f.config, f.store)).valid, true);
});

test('導入のキャンセルはプロセスを停止し、停止状態と再試行可能な計画を残す', async (t) => {
  const f = await fixture();
  t.after(f.close);
  const started = path.join(f.root, 'started');
  const dep = dependency(f.root);
  dep.install_argv = node(write(started) + 'setInterval(()=>{},1000)');
  const repo = await plan(f, [dep], false);
  const controller = new AbortController();
  const timer = setInterval(async () => {
    try {
      await access(started);
      controller.abort();
    } catch {}
  }, 20);
  t.after(() => clearInterval(timer));
  await assert.rejects(
    reviewDependencies(f.config, repo, { git: f.git, yes: true, signal: controller.signal }),
  );
  assert.equal(f.store.get('paused', false), true);
  await access(dependencyPlanFile(f.config, repo));
  await assert.rejects(access(path.join(f.root, dep.name)));
});

test('端末を維持するプロセスもログ収集とタイムアウトに対応する', async () => {
  const result = await run(node("console.log('ready'); setInterval(()=>{},1000)"), {
    terminal: true,
    timeout: 0.2,
  });
  assert.match(result.stdout, /ready/);
  assert.notEqual(result.code, 0);
});
