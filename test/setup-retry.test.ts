import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile, rm, access } from 'node:fs/promises';
import path from 'node:path';
import { fixture } from './helpers.js';
import { recoverSetup } from '../src/setup-recovery.js';
import { saveDependencyPlan, reviewDependencies } from '../src/dependencies.js';
import { applyConfiguration, detectionSchema } from '../src/configure.js';

const node = (code: string) => [process.execPath, '-e', code];
const retry = () => ({
  summary: '外部プロセスによる一時的な占有を待つ',
  languages: [],
  dependencies: [],
  commands: [],
  required_commands: [],
  notes: [],
  questions: [],
  retry: { reason: '実行ログに別プロセスによる資源の占有が記録されている', after_seconds: 1 },
});
const answer = () => ({ value: retry(), milliseconds: 1, log: 'fake-model.log' });
async function scenario(f: Awaited<ReturnType<typeof fixture>>) {
  const repo = f.config.repository('web');
  const held = path.join(f.root, 'external-lock'),
    ready = path.join(f.root, 'ready'),
    attempts = path.join(f.root, 'attempts');
  await writeFile(held, 'owned by another process');
  const dependency = {
    name: 'runtime',
    reason: 'required runtime',
    check_argv: node(`process.exit(require('node:fs').existsSync(${JSON.stringify(ready)})?0:1)`),
    install_argv: node(
      `const fs=require('node:fs'); fs.appendFileSync(${JSON.stringify(attempts)},'x'); if(fs.existsSync(${JSON.stringify(held)})){console.error('resource is held by another process');process.exit(75)} fs.writeFileSync(${JSON.stringify(ready)},'ready');`,
    ),
    timeout_seconds: 5,
    requires_sudo: false,
  };
  const rc = await f.config.repoConfig(repo),
    sha = await f.git.head(f.config.repoDir(repo));
  await saveDependencyPlan(f.config, repo, sha, rc, [dependency]);
  return { repo, held, ready, attempts, dependency, rc, sha };
}

test('一時的な外部要因を AI が判定し、設定を変えず承認済みの手順だけを待機後に再実行する', async (t) => {
  const f = await fixture();
  t.after(f.close);
  const s = await scenario(f);
  const file = path.join(f.root, 'config', s.repo.config),
    before = await readFile(file, 'utf8');
  let confirmations = 0,
    calls = 0;
  await recoverSetup(f.config, s.repo, {
    git: f.git,
    confirm: async (request) => {
      confirmations++;
      assert.equal(request.kind, 'installation');
      return true;
    },
    runner: async (_profile, input) => {
      calls++;
      assert.ok(input.prompt.includes('resource is held by another process'));
      // The competing actor finishes independently while Factory waits.
      const timer = setTimeout(() => {
        void rm(s.held, { force: true });
      }, 100);
      t.after(() => clearTimeout(timer));
      return answer();
    },
  });
  assert.equal(confirmations, 1);
  assert.equal(calls, 1);
  assert.equal(await readFile(file, 'utf8'), before);
  assert.equal(await readFile(s.attempts, 'utf8'), 'xx');
  await access(s.ready);
  assert.equal(f.store.get<any>('setup.recovery:web', null).state, 'completed');
  await assert.rejects(
    applyConfiguration(f.config, s.repo, f.git),
    /待機・再試行は設定変更ではありません/,
  );
});

test('待機の取消・再開で再試行時刻と回数を保持し、変更された計画へ承認を流用しない', async (t) => {
  for (const changed of [false, true])
    await t.test(changed ? 'changed' : 'unchanged', async (t) => {
      const f = await fixture();
      t.after(f.close);
      const s = await scenario(f),
        controller = new AbortController();
      const timer = setInterval(() => {
        if (f.store.get<any>('setup.recovery:web', null)?.state === 'waiting_retry')
          controller.abort();
      }, 10);
      t.after(() => clearInterval(timer));
      await assert.rejects(
        recoverSetup(f.config, s.repo, {
          git: f.git,
          signal: controller.signal,
          installYes: true,
          runner: async () => answer(),
        }),
      );
      clearInterval(timer);
      const saved = f.store.get<any>('setup.recovery:web', null);
      assert.equal(saved.state, 'cancelled');
      assert.equal(saved.repairs, 1);
      const due = saved.retry.due;
      await rm(s.held);
      if (changed)
        await saveDependencyPlan(f.config, s.repo, s.sha, s.rc, [
          { ...s.dependency, install_argv: node("throw new Error('unapproved')") },
        ]);
      const resumed = recoverSetup(f.config, s.repo, {
        git: f.git,
        runner: async () => {
          throw new Error('must not regenerate');
        },
        confirm: async () => {
          throw new Error('unchanged approval is already recorded');
        },
      });
      if (changed) {
        await assert.rejects(resumed, /待機中に依存セットアップ案が変わりました/);
        assert.equal(await readFile(s.attempts, 'utf8'), 'x');
        await assert.rejects(access(s.ready));
        assert.equal(f.store.get<any>('setup.recovery:web', null).retry.due, due);
      } else {
        assert.equal(await resumed, true);
        assert.equal(f.store.get<any>('setup.recovery:web', null).repairs, 1);
        assert.equal(await readFile(s.attempts, 'utf8'), 'xx');
      }
    });
});

test('外部条件が解消しない場合も復旧上限を超えて再試行せず、CLI 再開で上限を失わない', async (t) => {
  const f = await fixture();
  t.after(f.close);
  const s = await scenario(f);
  let calls = 0;
  const runner = async () => {
    calls++;
    return answer();
  };
  await assert.rejects(
    recoverSetup(f.config, s.repo, { git: f.git, installYes: true, runner }),
    /復旧上限/,
  );
  assert.equal(calls, 3);
  assert.equal(await readFile(s.attempts, 'utf8'), 'xxxx');
  assert.equal(f.store.get<any>('setup.recovery:web', null).state, 'exhausted');
  await assert.rejects(
    recoverSetup(f.config, s.repo, { git: f.git, installYes: true, runner }),
    /復旧上限/,
  );
  assert.equal(calls, 3);
});

test('旧版の失敗記録だけでは再試行を承認済みにせず、確認を保留・再開できる', async (t) => {
  const f = await fixture();
  t.after(f.close);
  const s = await scenario(f);
  await assert.rejects(
    reviewDependencies(f.config, s.repo, { git: f.git, yes: true }),
    /resource is held/,
  );
  let confirms = 0;
  assert.equal(
    await recoverSetup(f.config, s.repo, {
      git: f.git,
      runner: async () => answer(),
      confirm: async (r) => {
        confirms++;
        assert.equal(r.kind, 'installation');
        return false;
      },
    }),
    false,
  );
  assert.equal(confirms, 1);
  assert.equal(await readFile(s.attempts, 'utf8'), 'x');
  assert.equal(f.store.get<any>('setup.recovery:web', null).authorizedPlan, undefined);
  await rm(s.held);
  assert.equal(
    await recoverSetup(f.config, s.repo, {
      git: f.git,
      runner: async () => {
        throw new Error('must not regenerate');
      },
      confirm: async () => {
        confirms++;
        return true;
      },
    }),
    true,
  );
  assert.equal(confirms, 2);
  assert.equal(await readFile(s.attempts, 'utf8'), 'xx');
});

test('待機の判断と新しいコマンドの混在・無制限の待機時間は受け付けない', () => {
  assert.equal(detectionSchema.safeParse(retry()).success, true);
  assert.equal(
    detectionSchema.safeParse({ ...retry(), questions: ['permission?'] }).success,
    false,
  );
  assert.equal(
    detectionSchema.safeParse({ ...retry(), retry: { reason: 'wait', after_seconds: 301 } })
      .success,
    false,
  );
});
