import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFile, readFile, mkdir, access, symlink } from 'node:fs/promises';
import path from 'node:path';
import { Config } from '../src/config.js';
import { Git } from '../src/git.js';
import { GitHub } from '../src/github.js';
import { setup } from '../src/setup.js';
import { hash, readOptional } from '../src/util.js';
import { selectAI } from '../src/ai-cli.js';
import {
  repositorySnapshot,
  proposeConfiguration,
  configureRepository,
  applyConfiguration,
  reviewConfiguration,
  detectedConfig,
  detectionSchema,
} from '../src/configure.js';
import { fixture, LocalGit, FakeGitHub } from './helpers.js';
import { fakeCLIs } from './ai-cli-helper.js';
import { recoverSetup } from '../src/setup-recovery.js';

const pythonResult = () => ({
  summary: 'README と CI に従って pytest を実行します',
  languages: ['Python'],
  commands: [
    {
      name: 'test',
      argv: ['python', '-m', 'pytest', '-v', 'tests'],
      cwd: '.',
      timeout_seconds: 900,
      evidence: [{ path: 'README.md', reason: 'テスト手順が明記されている' }],
    },
  ],
  required_commands: ['test'],
  notes: ['pytest とプロジェクトの依存を実行用 Python に導入してください'],
  questions: [],
});
async function projectFiles(
  f: Awaited<ReturnType<typeof fixture>>,
  files: Record<string, string>,
  fetch = true,
) {
  const dir = path.join(f.dir, 'initial');
  for (const [name, contents] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(dir, name)), { recursive: true });
    await writeFile(path.join(dir, name), contents);
  }
  await f.git.command(dir, ['add', '.']);
  await f.git.command(dir, ['commit', '-m', 'project configuration']);
  await f.git.command(dir, ['push', 'origin', 'main']);
  if (fetch) await f.git.clone(f.config.value.repositories[0]!);
}

test('Python の README・CI・言語設定を LLM に渡し、根拠付きの設定案を確認後に反映する', async (t) => {
  const f = await fixture(),
    cli = await fakeCLIs();
  t.after(f.close);
  t.after(cli.close);
  const repo = f.config.value.repositories[0]!;
  await projectFiles(f, {
    'README.md': '# Test\npython -m pytest -v tests\n',
    'pyproject.toml': '[project]\nname="example"\n',
    '.github/workflows/test.yml': 'steps:\n  - run: python -m pytest -v tests\n',
    'tests/test_example.py': 'def test_example(): assert True\n',
  });
  const previous = await f.config.repoConfig(repo);
  previous.commands.test!.env = { PYTHONDONTWRITEBYTECODE: '1' };
  previous.verification.required_github_checks = [{ name: 'ci-tests' }];
  previous.merge.auto.enabled = true;
  await f.config.saveRepo(repo, previous);
  await cli.response(pythonResult());
  const oldAIHash = f.config.aiHash();
  const profile = await selectAI(f.config, { ai: 'claude' });
  const proposal = await proposeConfiguration(f.config, repo, {
    profile,
    git: f.git,
    aiHash: oldAIHash,
    hint: 'テストは python -m pytest -v tests',
  });
  assert.deepEqual(await f.config.repoConfig(repo), previous);
  const request = await cli.request();
  for (const name of ['README.md', 'pyproject.toml', '.github/workflows/test.yml', 'user_hint'])
    assert.ok(request.prompt.includes(name));
  assert.ok(!request.cwd.startsWith(f.root));
  await assert.rejects(access(request.cwd));
  assert.equal(await reviewConfiguration(f.config, repo, proposal, false, f.git), false);
  assert.equal(
    await recoverSetup(f.config, repo, {
      git: f.git,
      required: true,
      confirm: async ({ kind }) => {
        assert.equal(kind, 'configuration');
        return true;
      },
    }),
    true,
  );
  const saved = await f.config.repoConfig(repo);
  assert.deepEqual(saved.commands.test?.argv, ['python', '-m', 'pytest', '-v', 'tests']);
  assert.deepEqual(saved.commands.test?.env, previous.commands.test!.env);
  assert.deepEqual(saved.verification.required_commands, ['test']);
  assert.deepEqual(
    saved.verification.required_github_checks,
    previous.verification.required_github_checks,
  );
  assert.deepEqual(saved.merge, previous.merge);
  assert.deepEqual(saved.design, previous.design);
  assert.equal((await Config.load(f.root, false)).value.ai.profiles.author?.adapter, 'claude');
  assert.equal(await readOptional(path.join(f.config.dataDir, 'configure/web.json')), undefined);
});

test('複数言語・サブディレクトリ・大きな lockfile を扱い、秘密ファイルや symlink は渡さない', async (t) => {
  const f = await fixture();
  t.after(f.close);
  await projectFiles(f, {
    'README.md': '# Monorepo\nSee api and web',
    'api/pyproject.toml': '[project]\nname="api"',
    'api/tests/test_api.py': 'def test_api(): assert True',
    'web/package.json': '{"scripts":{"test":"vitest run"}}',
    'web/package-lock.json': 'x'.repeat(40000),
    '.env': 'SUPER_PRIVATE=do-not-send',
    'setup.py': 'raise Exception("must not execute")',
  });
  const initial = path.join(f.dir, 'initial');
  await symlink('/outside/private', path.join(initial, 'CLAUDE.md'));
  await f.git.command(initial, ['add', 'CLAUDE.md']);
  await f.git.command(initial, ['commit', '-m', 'link']);
  await f.git.command(initial, ['push', 'origin', 'main']);
  const repo = f.config.value.repositories[0]!;
  await f.git.clone(repo);
  const snapshot = await repositorySnapshot(f.git, repo);
  assert.ok(snapshot.omitted.includes('web/package-lock.json'));
  assert.ok(!snapshot.paths.includes('.env'));
  assert.ok(!snapshot.files.some((f) => f.path === 'CLAUDE.md'));
  assert.ok(!JSON.stringify(snapshot).includes('do-not-send'));
  const detection = detectionSchema.parse({
    ...pythonResult(),
    languages: ['Python', 'TypeScript'],
    commands: [
      {
        ...pythonResult().commands[0],
        name: 'test_api',
        cwd: 'api',
        evidence: [{ path: 'api/pyproject.toml', reason: 'Python package' }],
      },
      {
        ...pythonResult().commands[0],
        name: 'test_web',
        argv: ['npm', 'test'],
        cwd: 'web',
        evidence: [{ path: 'web/package.json', reason: 'test script' }],
      },
    ],
    required_commands: ['test_api', 'test_web'],
  });
  const next = detectedConfig(f.config, { version: 1 }, detection, snapshot);
  assert.equal(next.commands.test_api?.cwd, 'api');
  assert.equal(next.commands.test_web?.cwd, 'web');
});

test('不明点・未定義検証・不正な cwd・不正な argv は自動反映しない', async (t) => {
  const f = await fixture(),
    cli = await fakeCLIs();
  t.after(f.close);
  t.after(cli.close);
  const repo = f.config.value.repositories[0]!;
  const file = path.join(f.root, 'config', repo.config),
    original = await readFile(file, 'utf8');
  const unclear = {
    ...pythonResult(),
    commands: [],
    required_commands: [],
    questions: ['テスト方法を教えてください'],
  };
  await cli.response(unclear);
  const options = { profile: f.config.value.ai.profiles.author!, git: f.git };
  const proposal = await proposeConfiguration(f.config, repo, options);
  await assert.rejects(reviewConfiguration(f.config, repo, proposal, true, f.git), /未確定/);
  await assert.rejects(applyConfiguration(f.config, repo, f.git), /未確定/);
  for (const update of [
    { cwd: '../../outside' },
    { cwd: '/tmp' },
    { cwd: 'missing' },
    { argv: [] },
  ]) {
    await cli.response({
      ...pythonResult(),
      commands: [{ ...pythonResult().commands[0], ...update }],
    });
    await assert.rejects(proposeConfiguration(f.config, repo, options));
  }
  await cli.response({ ...pythonResult(), required_commands: ['undefined'] });
  await assert.rejects(proposeConfiguration(f.config, repo, options), /未定義/);
  assert.equal(await readFile(file, 'utf8'), original);
  assert.equal(await readOptional(path.join(f.config.dataDir, 'configure/web.json')), undefined);
});

test('LLM が選んだ独自のビルドコマンドは根拠ファイル名の一致を要求せず保存する', async (t) => {
  const f = await fixture(),
    cli = await fakeCLIs();
  t.after(f.close);
  t.after(cli.close);
  const repo = f.config.repository('web');
  await projectFiles(f, {
    'README.md':
      '# Build\nproject-builder bundle --config build/recipe.toml\npython -m pytest -v tests\n',
    'build/recipe.toml': 'target = "release"\n',
  });
  const build = {
    name: 'build',
    argv: ['project-builder', 'bundle', '--config', 'build/recipe.toml'],
    cwd: '.',
    timeout_seconds: 600,
    evidence: [
      { path: './README.md:2', reason: 'README にプロジェクト独自のビルド手順がある' },
      { path: 'build/recipe.toml', reason: 'README のコマンドが参照する設定ファイル' },
    ],
  };
  const response = {
    ...pythonResult(),
    commands: [build, ...pythonResult().commands],
    required_commands: ['build', 'test'],
  };
  await cli.response(response);
  const proposal = await proposeConfiguration(f.config, repo, {
    profile: f.config.value.ai.profiles.author!,
    git: f.git,
  });
  assert.ok(!proposal.snapshot.files.some((file) => file.path === 'build/recipe.toml'));
  assert.deepEqual(proposal.detection.commands[0]?.evidence, build.evidence);
  await applyConfiguration(f.config, repo, f.git);
  const saved = await f.config.repoConfig(repo);
  assert.deepEqual(saved.commands.build?.argv, build.argv);
  assert.deepEqual(saved.verification.required_commands, ['build', 'test']);
});

test('提案後の手編集・基準ブランチ更新を検知し、古い設定案による上書きを拒否する', async (t) => {
  const f = await fixture(),
    cli = await fakeCLIs();
  t.after(f.close);
  t.after(cli.close);
  const repo = f.config.value.repositories[0]!;
  await cli.response(pythonResult());
  const options = { profile: f.config.value.ai.profiles.author!, git: f.git };
  await proposeConfiguration(f.config, repo, options);
  const changed = await f.config.repoConfig(repo);
  changed.commands.test!.timeout_seconds = 123;
  await f.config.saveRepo(repo, changed);
  await assert.rejects(applyConfiguration(f.config, repo, f.git), /編集されています/);
  await proposeConfiguration(f.config, repo, options);
  await projectFiles(f, { 'README.md': '# updated commands' }, false);
  await assert.rejects(applyConfiguration(f.config, repo, f.git), /基準ブランチ/);
  await proposeConfiguration(f.config, repo, options);
  f.config.value.ai.profiles.author!.model = 'changed';
  await f.config.save();
  await assert.rejects(applyConfiguration(f.config, repo, f.git), /プロジェクト設定/);
});

test('setup は CLI を選んで新規 repo を検出し、既存設定は保持、明示的な再検出で更新する', async (t) => {
  const f = await fixture(),
    cli = await fakeCLIs();
  t.after(f.close);
  t.after(cli.close);
  await projectFiles(f, {
    'README.md': '# tests\npython -m pytest -v tests\n',
    'pyproject.toml': '[project]\nname="example"',
  });
  const originalClone = Git.prototype.clone;
  t.mock.method(Git.prototype, 'clone', async function (this: Git, repo) {
    return originalClone.call(
      new LocalGit(this.config, new FakeGitHub(this.config, f.git.remote), f.git.remote),
      repo,
    );
  });
  t.mock.method(GitHub.prototype, 'repo', async () => ({
    default_branch: 'main',
    has_issues: true,
  }));
  t.mock.method(GitHub.prototype, 'ensureLabel', async () => {});
  await cli.response(pythonResult());
  const root = path.join(f.dir, 'new-factory');
  await mkdir(root);
  await writeFile(path.join(root, 'secrets.env'), 'GITHUB_TOKEN=test-existing-token\n');
  const oldToken = process.env.GITHUB_TOKEN;
  t.after(() => {
    if (oldToken === undefined) delete process.env.GITHUB_TOKEN;
  });
  const config = await setup(root, {
    project: 'new',
    repos: ['acme/web'],
    ai: 'opencode',
    aiModel: 'opencode-go/minimax-m3.1-flash',
  });
  assert.equal(config.value.ai.profiles.author?.adapter, 'opencode');
  assert.equal(config.value.ai.profiles.author?.model, 'opencode-go/minimax-m3.1-flash');
  const loaded = await Config.load(root, false);
  assert.equal(config.aiHash(), loaded.aiHash());
  assert.equal(
    config.runtimeHash(config.repository('web')),
    loaded.runtimeHash(loaded.repository('web')),
  );
  assert.deepEqual(
    (await config.repoConfig(config.repository('web'))).commands.test?.argv,
    pythonResult().commands[0]!.argv,
  );
  await cli.behavior('fail');
  await setup(root, {}); // Complete existing settings do not invoke the LLM.
  await cli.behavior('');
  const redetected = pythonResult();
  redetected.commands[0]!.argv = ['python', '-m', 'pytest', '-q', 'tests'];
  const marker = path.join(root, 'runtime-ready');
  await cli.response({
    ...redetected,
    dependencies: [
      {
        name: 'test runtime',
        reason: 'CI prerequisite',
        check_argv: [
          process.execPath,
          '-e',
          `process.exit(require('node:fs').existsSync(${JSON.stringify(marker)}) ? 0 : 1)`,
        ],
        install_argv: [
          process.execPath,
          '-e',
          `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'ready')`,
        ],
        timeout_seconds: 5,
        requires_sudo: false,
      },
    ],
  });
  await configureRepository(config, 'web', {
    confirm: async ({ kind }) => kind === 'configuration',
  });
  assert.deepEqual(
    (await config.repoConfig(config.repository('web'))).commands.test?.argv,
    redetected.commands[0]!.argv,
  );
  await assert.rejects(access(marker)); // Config approval does not authorize host installation.
  await cli.behavior('fail');
  await recoverSetup(config, config.repository('web'), { confirm: async () => true });
  assert.equal(await readFile(marker, 'utf8'), 'ready');
});

test('旧 setup の保存済み提案はフィールド順だけの違いなら再検出なしで反映し、実際のモデル変更は拒否する', async (t) => {
  const f = await fixture(),
    cli = await fakeCLIs();
  t.after(f.close);
  t.after(cli.close);
  const repo = f.config.repository('web');
  await selectAI(f.config, { ai: 'opencode', aiModel: 'opencode-go/minimax-m3.1-flash' });
  await f.config.save();
  await cli.response(pythonResult());
  const original = await proposeConfiguration(f.config, repo, {
    profile: f.config.value.ai.profiles.author!,
    git: f.git,
  });
  const legacy = { ...original, aiHash: hash(original.ai) };
  assert.notEqual(legacy.aiHash, f.config.aiHash());
  const file = path.join(f.config.dataDir, 'configure/web.json');
  await writeFile(file, JSON.stringify(legacy));
  await cli.behavior('fail'); // Applying the existing proposal must not call the LLM again.
  await applyConfiguration(f.config, repo, f.git);
  assert.deepEqual(
    (await f.config.repoConfig(repo)).commands.test?.argv,
    pythonResult().commands[0]!.argv,
  );
  const next = {
    ...legacy,
    previousHash: hash(await readFile(path.join(f.root, 'config', repo.config), 'utf8')),
  };
  await writeFile(file, JSON.stringify(next));
  f.config.value.ai.profiles.author!.model = 'opencode-go/actually-changed';
  await f.config.save();
  await assert.rejects(applyConfiguration(f.config, repo, f.git), /プロジェクト設定/);
});
