// Optional acceptance check with the real uv 0.8.17 binary, without sudo.
// node --import tsx test/uv-recovery-smoke.ts /absolute/path/to/uv
// Downloads Python and pip into the temporary fixture; no global installs.
import assert from 'node:assert/strict';
import path from 'node:path';
import { writeFile } from 'node:fs/promises';
import { fixture } from './helpers.js';
import { checked } from '../src/process.js';
import { saveDependencyPlan } from '../src/dependencies.js';
import { recoverSetup } from '../src/setup-recovery.js';

const uv = path.resolve(process.argv[2] ?? '');
assert.match(await checked([uv, '--version']), /^uv 0\.8\.17\b/);
const f = await fixture();
try {
  const repo = f.config.repository('web'),
    script = path.join(f.root, 'managed-python.cjs');
  const managed = path.join(f.root, 'python'),
    bin = path.join(f.root, 'bin'),
    cache = path.join(f.root, 'uv-cache');
  const environment = {
    UV_PYTHON_INSTALL_DIR: managed,
    UV_PYTHON_BIN_DIR: bin,
    UV_CACHE_DIR: cache,
    UV_NO_CONFIG: '1',
    UV_NATIVE_TLS: '1',
  };
  await writeFile(
    script,
    `
const {execFileSync}=require('node:child_process');
const uv=${JSON.stringify(uv)},env={...process.env,...${JSON.stringify(environment)}};
const run=(args)=>execFileSync(uv,args,{env,encoding:'utf8',stdio:['ignore','pipe','pipe']}).trim();
const mode=process.argv[2];
if(mode==='broken')run(['python','install','--bin-dir',${JSON.stringify(bin)},'3.12']);
if(mode==='install')run(['python','install','--install-dir',${JSON.stringify(managed)},'3.12']);
const python=run(['python','find','--managed-python','3.12']);
execFileSync(python,['-c','import sys; assert sys.version_info[:2]==(3,12)'],{env});
if(mode==='venv')run(['venv','--seed','--python',python,'.venv']);
console.log('Python 3.12 verified: '+python);
`,
  );
  const command = (mode: string) => [process.execPath, script, mode];
  const dependency = {
    name: 'Python 3.12 via real uv',
    reason: 'acceptance check',
    check_argv: command('check'),
    install_argv: command('broken'),
    timeout_seconds: 180,
    requires_sudo: false,
  };
  const rc = await f.config.repoConfig(repo);
  rc.commands.install = { argv: command('venv'), cwd: '.', timeout_seconds: 180, env: {} };
  rc.commands.test = {
    argv: ['.venv/bin/python', '-c', 'import sys,pip; assert sys.version_info[:2]==(3,12)'],
    cwd: '.',
    timeout_seconds: 10,
    env: {},
  };
  await f.config.saveRepo(repo, rc);
  await saveDependencyPlan(f.config, repo, await f.git.head(f.config.repoDir(repo)), rc, [
    dependency,
  ]);
  let calls = 0;
  const approvals: string[] = [];
  await recoverSetup(f.config, repo, {
    git: f.git,
    installYes: true,
    runner: async (_profile, input) => {
      calls++;
      if (calls === 2) assert.ok(input.prompt.includes('--install-dir'));
      return {
        milliseconds: 0,
        log: 'scripted-model',
        value: {
          summary: '実機 help の --install-dir を採用し、取得した Python を venv でも使用',
          languages: ['Python'],
          notes: [],
          questions: [],
          dependencies: calls === 1 ? [] : [{ ...dependency, install_argv: command('install') }],
          investigation:
            calls === 1
              ? [
                  {
                    reason: '同じ uv の python install オプションを確認',
                    argv: [uv, 'python', 'install', '--help'],
                    cwd: 'host',
                    timeout_seconds: 5,
                  },
                ]
              : [],
          commands:
            calls === 1
              ? []
              : Object.entries(rc.commands).map(([name, c]) => ({
                  name,
                  argv: c.argv,
                  cwd: c.cwd,
                  timeout_seconds: c.timeout_seconds,
                  evidence: [{ path: 'README.md', reason: 'Python 3.12' }],
                })),
          required_commands: calls === 1 ? [] : ['test'],
        },
      };
    },
    confirm: async (request) => {
      approvals.push(request.kind);
      return true;
    },
  });
  assert.deepEqual(approvals, ['investigation', 'configuration', 'installation']);
  const installed = f.store.get<{ workspace: string }>('dependency.setup:web', { workspace: '' });
  await checked(rc.commands.test.argv, { cwd: installed.workspace });
  console.log(
    'PASS: real uv failure -> actual help -> reapproval -> Python 3.12 install -> seeded venv -> verification',
  );
} finally {
  await f.close();
}
