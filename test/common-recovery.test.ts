import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { access, readFile, writeFile, rm } from 'node:fs/promises';
import { fixture, advance, approve } from './helpers.js';
import { recoverSetup } from '../src/setup-recovery.js';
import { saveDependencyPlan, reviewDependencies } from '../src/dependencies.js';
import { RecoveryFailure } from '../src/recovery.js';
import { Config } from '../src/config.js';
import { parse, stringify } from 'yaml';

const node = (source: string) => [process.execPath, '-e', source];
type Fixture = Awaited<ReturnType<typeof fixture>>;
async function scenario(f: Fixture, withInstall = false) {
  const repo = f.config.repository('web'),
    marker = path.join(f.root, 'ready'),
    attempts = path.join(f.root, 'attempts');
  const tool = path.join(f.root, 'versioned-cli.cjs');
  await writeFile(
    tool,
    `const fs=require('node:fs');const a=process.argv[2];if(a==='--help'){console.log('tool 1.0 supports --working-option');}else if(a==='--working-option'){fs.writeFileSync(${JSON.stringify(marker)},'ready')}else{fs.appendFileSync(${JSON.stringify(attempts)},'x');console.error("unexpected argument '--bin-dir' found");process.exit(2)}`,
  );
  const base = {
    name: 'versioned tool',
    reason: 'project prerequisite',
    check_argv: node(`process.exit(require('node:fs').existsSync(${JSON.stringify(marker)})?0:1)`),
    timeout_seconds: 5,
    requires_sudo: false,
  };
  const bad = { ...base, install_argv: [process.execPath, tool, '--bin-dir'] };
  const good = { ...base, install_argv: [process.execPath, tool, '--working-option'] };
  const rc = await f.config.repoConfig(repo);
  if (withInstall)
    rc.commands.install = {
      argv: node("require('node:fs').writeFileSync('installed-in-clone','ok')"),
      cwd: '.',
      timeout_seconds: 5,
      env: {},
    };
  await f.config.saveRepo(repo, rc);
  await saveDependencyPlan(f.config, repo, await f.git.head(f.config.repoDir(repo)), rc, [bad]);
  const proposal = (dependencies = [good]) => ({
    summary: '実機の help に従ってオプションを修正',
    languages: ['Example'],
    dependencies,
    investigation: [],
    questions: [],
    notes: [],
    required_commands: ['test'],
    commands: Object.entries(rc.commands).map(([name, command]) => ({
      name,
      argv: command.argv,
      cwd: command.cwd,
      timeout_seconds: command.timeout_seconds,
      evidence: [{ path: 'README.md', reason: '既存の手順' }],
    })),
  });
  return { repo, marker, attempts, tool, bad, good, proposal };
}
const answer = (value: unknown) => ({ value, milliseconds: 1, log: 'fake-model.log' });

test('未対応オプションの失敗 → 実機 help 調査 → 修正案 → 再承認 → VM と repo install の成功を同じ操作内で完了する', async (t) => {
  const f = await fixture();
  t.after(f.close);
  const s = await scenario(f, true),
    approvals: string[] = [];
  let calls = 0;
  const completed = await recoverSetup(f.config, s.repo, {
    git: f.git,
    installYes: true,
    runner: async (_profile, input) => {
      calls++;
      assert.ok(input.prompt.includes("unexpected argument '--bin-dir'"));
      if (calls === 1)
        return answer({
          ...s.proposal([]),
          commands: [],
          required_commands: [],
          investigation: [
            {
              reason: '実機の版で利用可能な引数を確認',
              argv: [process.execPath, s.tool, '--help'],
              cwd: 'host',
              timeout_seconds: 5,
            },
          ],
        });
      assert.ok(input.prompt.includes('tool 1.0 supports --working-option'));
      return answer(s.proposal());
    },
    confirm: async (request) => {
      approvals.push(request.kind);
      assert.equal(request.repair, true);
      await assert.rejects(access(s.marker));
      return true;
    },
  });
  assert.equal(completed, true);
  assert.deepEqual(approvals, ['investigation', 'configuration', 'installation']);
  assert.equal(calls, 2);
  assert.equal(await readFile(s.attempts, 'utf8'), 'x');
  const installed = f.store.get<any>('dependency.setup:web', null);
  assert.equal(await readFile(path.join(installed.workspace, 'installed-in-clone'), 'utf8'), 'ok');
  const session = f.store.get<any>('setup.recovery:web', null);
  assert.equal(session.state, 'completed');
  assert.equal(session.repairs, 1);
  assert.equal(f.store.get('paused', false), true);
});

test('修正案を保留し、setup の再実行でも再検出せず確認から続行する', async (t) => {
  const f = await fixture();
  t.after(f.close);
  const s = await scenario(f);
  let calls = 0;
  assert.equal(
    await recoverSetup(f.config, s.repo, {
      git: f.git,
      installYes: true,
      configYes: true,
      runner: async () => {
        calls++;
        return answer(s.proposal());
      },
      confirm: async (r) => {
        assert.equal(r.kind, 'configuration');
        return false;
      },
    }),
    false,
  );
  await assert.rejects(access(s.marker));
  const pending = f.store.get<any>('setup.recovery:web', null);
  assert.equal(pending.state, 'awaiting_approval');
  assert.equal(pending.repairs, 1);
  assert.equal(
    await recoverSetup(f.config, s.repo, {
      detect: 'if-needed',
      git: f.git,
      runner: async () => {
        throw new Error('must not regenerate');
      },
      confirm: async () => true,
    }),
    true,
  );
  assert.equal(calls, 1);
  await access(s.marker);
});

test('同一の失敗案を新しい証拠なしに再実行せず、上限と履歴を CLI 再開後も保持する', async (t) => {
  const f = await fixture();
  t.after(f.close);
  const s = await scenario(f);
  let calls = 0;
  const runner = async () => {
    calls++;
    return answer(s.proposal([s.bad]));
  };
  await assert.rejects(
    recoverSetup(f.config, s.repo, {
      git: f.git,
      installYes: true,
      runner,
      confirm: async () => true,
    }),
    /復旧上限/,
  );
  assert.equal(await readFile(s.attempts, 'utf8'), 'x');
  assert.equal(calls, 3);
  assert.equal(f.store.get<any>('setup.recovery:web', null).state, 'exhausted');
  await assert.rejects(
    recoverSetup(f.config, s.repo, { git: f.git, installYes: true, runner }),
    /復旧上限/,
  );
  assert.equal(calls, 3);
  const approvals: string[] = [];
  assert.equal(
    await recoverSetup(f.config, s.repo, {
      git: f.git,
      runner: async () => answer(s.proposal()),
      confirm: async ({ kind }) => {
        approvals.push(kind);
        return true;
      },
    }),
    true,
  );
  assert.deepEqual(approvals, ['restart', 'configuration', 'installation']);
  assert.equal(await readFile(s.attempts, 'utf8'), 'x');
});

test('旧版に保存された同じ依存案の失敗から、失敗コマンドを再実行せず修復を開始する', async (t) => {
  const f = await fixture();
  t.after(f.close);
  const s = await scenario(f);
  await assert.rejects(
    reviewDependencies(f.config, s.repo, { git: f.git, yes: true }),
    /--bin-dir/,
  );
  let calls = 0;
  await recoverSetup(f.config, s.repo, {
    git: f.git,
    runner: async (_profile, input) => {
      calls++;
      assert.ok(input.prompt.includes("unexpected argument '--bin-dir'"));
      if (calls === 1) return answer(s.proposal([s.bad]));
      return answer(s.proposal());
    },
    confirm: async () => true,
  });
  assert.equal(calls, 2);
  assert.equal(await readFile(s.attempts, 'utf8'), 'x');
  await access(s.marker);
});

test('設定反映の承認中に差し替えられた修正案も拒否し、導入を開始しない', async (t) => {
  const f = await fixture();
  t.after(f.close);
  const s = await scenario(f);
  await assert.rejects(
    recoverSetup(f.config, s.repo, {
      git: f.git,
      detect: true,
      runner: async () => answer(s.proposal()),
      confirm: async (r) => {
        assert.equal(r.kind, 'configuration');
        const file = path.join(f.config.dataDir, 'configure/web.json');
        const proposal = JSON.parse(await readFile(file, 'utf8'));
        proposal.detection.dependencies[0].install_argv = node('process.exit(0)');
        await writeFile(file, JSON.stringify(proposal));
        return true;
      },
    }),
    /確認中に設定案/,
  );
  await assert.rejects(access(s.marker));
  await assert.rejects(access(s.attempts));
});

test('旧版の repo install 失敗後に install が削除された設定でも正常に再開できる', async (t) => {
  const f = await fixture();
  t.after(f.close);
  const s = await scenario(f);
  const rc = await f.config.repoConfig(s.repo),
    sha = await f.git.head(f.config.repoDir(s.repo));
  rc.commands.install = { argv: node('process.exit(1)'), cwd: '.', timeout_seconds: 5, env: {} };
  await f.config.saveRepo(s.repo, rc);
  await saveDependencyPlan(f.config, s.repo, sha, rc, [s.good]);
  await assert.rejects(reviewDependencies(f.config, s.repo, { git: f.git, yes: true }), /install/);
  delete rc.commands.install;
  await f.config.saveRepo(s.repo, rc);
  await saveDependencyPlan(f.config, s.repo, sha, rc, [s.good]);
  assert.equal(
    await recoverSetup(f.config, s.repo, {
      git: f.git,
      installYes: true,
      runner: async () => {
        throw new Error('現在の案には失敗した install がない');
      },
    }),
    true,
  );
});

test('保留した調査を別の CLI から再開しても検出用モデルと補足を引き継ぐ', async (t) => {
  const f = await fixture();
  t.after(f.close);
  const s = await scenario(f);
  const aiHash = f.config.aiHash();
  f.config.value.ai.profiles.author!.model = 'chosen/setup-model';
  await recoverSetup(f.config, s.repo, {
    git: f.git,
    detect: true,
    aiHash,
    hint: '追加のランタイム条件',
    runner: async () =>
      answer({
        ...s.proposal([]),
        commands: [],
        required_commands: [],
        investigation: [
          {
            reason: 'help',
            argv: [process.execPath, s.tool, '--help'],
            cwd: 'host',
            timeout_seconds: 5,
          },
        ],
      }),
    confirm: async () => false,
  });
  const reloaded = await Config.load(f.root);
  assert.notEqual(reloaded.value.ai.profiles.author!.model, 'chosen/setup-model');
  assert.equal(
    await recoverSetup(reloaded, s.repo, {
      git: f.git,
      runner: async (profile, input) => {
        assert.equal(profile.model, 'chosen/setup-model');
        assert.ok(input.prompt.includes('追加のランタイム条件'));
        assert.ok(input.prompt.includes('supports --working-option'));
        return answer(s.proposal());
      },
      confirm: async () => true,
    }),
    true,
  );
  assert.equal((await Config.load(f.root)).value.ai.profiles.author!.model, 'chosen/setup-model');
});

test('承認中に削除された調査案は設定変更として停止し、コマンドを実行しない', async (t) => {
  const f = await fixture();
  t.after(f.close);
  const s = await scenario(f);
  await assert.rejects(
    recoverSetup(f.config, s.repo, {
      git: f.git,
      detect: true,
      runner: async () =>
        answer({
          ...s.proposal([]),
          commands: [],
          required_commands: [],
          investigation: [
            {
              reason: 'help',
              argv: [process.execPath, s.tool, '--help'],
              cwd: 'host',
              timeout_seconds: 5,
            },
          ],
        }),
      confirm: async () => {
        await rm(path.join(f.config.dataDir, 'configure/web.json'));
        return true;
      },
    }),
    /確認中に設定・基準ブランチ・調査案が変わりました/,
  );
  assert.equal(f.store.get<any>('setup.recovery:web', null).state, 'waiting_input');
});

test('repo install の失敗と導入後の確認失敗にも同じ修復・再承認の経路を使う', async (t) => {
  for (const stage of ['install', 'check'])
    await t.test(stage, async (t) => {
      const f = await fixture();
      t.after(f.close);
      const s = await scenario(f);
      const rc = await f.config.repoConfig(s.repo);
      if (stage === 'install')
        rc.commands.install = {
          argv: node("console.error('dependency resolver failed');process.exit(1)"),
          cwd: '.',
          timeout_seconds: 5,
          env: {},
        };
      await f.config.saveRepo(s.repo, rc);
      const dependencies =
        stage === 'check' ? [{ ...s.bad, install_argv: node('process.exit(0)') }] : [s.good];
      await saveDependencyPlan(
        f.config,
        s.repo,
        await f.git.head(f.config.repoDir(s.repo)),
        rc,
        dependencies,
      );
      let calls = 0;
      await recoverSetup(f.config, s.repo, {
        git: f.git,
        installYes: true,
        runner: async (_profile, input) => {
          calls++;
          assert.ok(
            input.prompt.includes(
              stage === 'install' ? 'dependency resolver failed' : '導入後の確認',
            ),
          );
          const repaired = s.proposal();
          if (stage === 'install')
            repaired.commands.push({
              name: 'install',
              argv: node("console.log('dependencies installed')"),
              cwd: '.',
              timeout_seconds: 5,
              evidence: [{ path: 'README.md', reason: '依存解決を修正' }],
            });
          return answer(repaired);
        },
        confirm: async () => true,
      });
      assert.equal(calls, 1);
      assert.equal(f.store.get<any>('setup.recovery:web', null).state, 'completed');
    });
});

test('不正な AI 設定案も失敗の証拠を渡して修復し、初回の --yes を変更後の案に流用しない', async (t) => {
  const f = await fixture();
  t.after(f.close);
  const s = await scenario(f);
  let calls = 0;
  const approvals: string[] = [];
  await recoverSetup(f.config, s.repo, {
    git: f.git,
    detect: true,
    configYes: true,
    installYes: true,
    runner: async (_profile, input) => {
      calls++;
      if (calls === 1) return answer({ broken: true });
      assert.ok(input.prompt.includes('形式・参照が不正'));
      return answer(s.proposal());
    },
    confirm: async (r) => {
      approvals.push(r.kind);
      return true;
    },
  });
  assert.equal(calls, 2);
  assert.deepEqual(approvals, ['configuration', 'installation']);
  await access(s.marker);
  await assert.rejects(access(s.attempts));
});

test('調査を保留・再開でき、承認中に差し替えられた argv は実行しない', async (t) => {
  const f = await fixture();
  t.after(f.close);
  const s = await scenario(f),
    probeMarker = path.join(f.root, 'probe-ran');
  const runner = async () =>
    answer({
      ...s.proposal([]),
      commands: [],
      required_commands: [],
      investigation: [
        {
          reason: 'help',
          argv: node(`require('node:fs').writeFileSync(${JSON.stringify(probeMarker)},'ran')`),
          cwd: 'host',
          timeout_seconds: 5,
        },
      ],
    });
  assert.equal(
    await recoverSetup(f.config, s.repo, {
      git: f.git,
      detect: true,
      runner,
      confirm: async () => false,
    }),
    false,
  );
  await assert.rejects(access(probeMarker));
  await assert.rejects(
    recoverSetup(f.config, s.repo, {
      git: f.git,
      runner,
      confirm: async () => {
        const file = path.join(f.config.dataDir, 'configure/web.json');
        const proposal = JSON.parse(await readFile(file, 'utf8'));
        proposal.detection.investigation[0].argv = node('process.exit(0)');
        await writeFile(file, JSON.stringify(proposal));
        return true;
      },
    }),
    /確認中に/,
  );
  await assert.rejects(access(probeMarker));
});

test('複数 repo の復旧で別 repo の失敗した旧導入手順を実行しない', async (t) => {
  const f = await fixture();
  t.after(f.close);
  const s = await scenario(f);
  const envFile = path.join(f.root, 'config/environment.yaml'),
    env = parse(await readFile(envFile, 'utf8'));
  const forbidden = path.join(f.root, 'other-repo-install');
  env.dependency_setups = {
    other: [
      {
        ...s.bad,
        name: 'other',
        check_argv: node('process.exit(1)'),
        install_argv: node(`require('node:fs').writeFileSync(${JSON.stringify(forbidden)},'bad')`),
      },
    ],
  };
  await writeFile(envFile, stringify(env));
  await recoverSetup(f.config, s.repo, {
    git: f.git,
    installYes: true,
    runner: async () => answer(s.proposal()),
    confirm: async () => true,
  });
  await access(s.marker);
  await assert.rejects(access(forbidden));
  assert.equal(f.store.get('paused', false), true);
});

test('調査中の取消は子プロセスを止め、修正案の生成やインストールへ進まず取消状態を保存する', async (t) => {
  const f = await fixture();
  t.after(f.close);
  const s = await scenario(f),
    started = path.join(f.root, 'investigation-started'),
    controller = new AbortController();
  const timer = setInterval(async () => {
    try {
      await access(started);
      controller.abort();
    } catch {}
  }, 20);
  t.after(() => clearInterval(timer));
  let calls = 0;
  await assert.rejects(
    recoverSetup(f.config, s.repo, {
      git: f.git,
      detect: true,
      signal: controller.signal,
      runner: async () => {
        calls++;
        return answer({
          ...s.proposal([]),
          commands: [],
          required_commands: [],
          investigation: [
            {
              reason: 'slow probe',
              argv: node(
                `require('node:fs').writeFileSync(${JSON.stringify(started)},'started');setInterval(()=>{},1000)`,
              ),
              cwd: 'host',
              timeout_seconds: 20,
            },
          ],
        });
      },
      confirm: async () => true,
    }),
  );
  assert.equal(f.store.get<any>('setup.recovery:web', null).state, 'cancelled');
  assert.equal(calls, 1);
  await assert.rejects(access(s.marker));
});

test('開発工程の不正な AI 回答も共通の上限判断で修復し、元の作業を完了する', async (t) => {
  const f = await fixture();
  t.after(f.close);
  let failed = false;
  f.agent.hook = async (input) => {
    if (!failed) {
      failed = true;
      throw new RecoveryFailure('AI の結果形式が不正: findings が不足', 'repair');
    }
    assert.ok(input.phase !== 'design' || input.review || input.feedback?.includes('findings'));
    return undefined;
  };
  const task = await f.service.start('web#1');
  await advance(f, task.id, 'designing');
  await f.engine.tick();
  assert.equal(f.store.task(task.id).state, 'designing');
  assert.equal(f.store.task(task.id).design.iterations, 1);
  await f.engine.tick();
  await approve(f, await advance(f, task.id, 'awaiting_design_approval'));
  await approve(f, await advance(f, task.id, 'awaiting_implementation_approval'));
  await advance(f, task.id, 'completed');
});

test('検証の ENOENT もログ付きの修復へ入り、AI が不足する repo コマンドを実装して再検証する', async (t) => {
  const f = await fixture();
  t.after(f.close);
  const repo = f.config.repository('web'),
    rc = await f.config.repoConfig(repo);
  rc.commands.test!.argv = ['./verify-project'];
  await f.config.saveRepo(repo, rc);
  f.agent.hook = async (input) => {
    if (input.phase === 'implementation' && !input.review && input.feedback?.includes('127'))
      await writeFile(path.join(input.workspace, 'verify-project'), '#!/bin/sh\nexit 0\n', {
        mode: 0o755,
      });
    return undefined;
  };
  const task = await f.service.start('web#1');
  await approve(f, await advance(f, task.id, 'awaiting_design_approval'));
  const current = await advance(f, task.id, 'awaiting_implementation_approval');
  assert.equal(current.implementation.iterations, 1);
  assert.ok(current.verification?.passed);
  await approve(f, current);
  await advance(f, task.id, 'completed');
});
