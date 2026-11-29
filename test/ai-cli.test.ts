import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, readdir, symlink } from 'node:fs/promises';
import path from 'node:path';
import { parse } from 'yaml';
import { z } from 'zod';
import { aiProviders, runAIJSON, selectAI, checkAI, parseOpenCodeOutput } from '../src/ai-cli.js';
import { Config, projectSchema } from '../src/config.js';
import { fakeCLIs } from './ai-cli-helper.js';

test('3 種の CLI の出力を正規化し、検出・レビュー・実装に必要な権限だけ指定する', async (t) => {
  const f = await fakeCLIs();
  t.after(f.close);
  for (const adapter of aiProviders)
    for (const mode of ['detect', 'review', 'write'] as const) {
      const cwd = path.join(f.root, `${adapter}-${mode}`);
      await mkdir(cwd);
      const response = await runAIJSON(
        {
          adapter,
          model: 'chosen-model',
          timeout_seconds: 10,
          max_cost_usd: 1,
          credential_env: 'TEST_AI_API_KEY',
        },
        {
          cwd,
          artifactDir: path.join(cwd, 'artifacts'),
          mode,
          prompt: 'Inspect the supplied snapshot',
          schema: z.toJSONSchema(z.object({ summary: z.string() })),
        },
      );
      assert.deepEqual(response.value, { summary: 'ok' });
      const request = await f.request();
      assert.equal(request.github, undefined);
      assert.equal(request.ai, 'test-ai-secret');
      assert.equal(request.pwd, cwd);
      assert.equal(request.cwd, cwd);
      assert.ok(request.args.includes('chosen-model'));
      if (adapter === 'codex')
        assert.equal(
          request.args[request.args.indexOf('--sandbox') + 1],
          mode === 'write' ? 'workspace-write' : 'read-only',
        );
      if (adapter === 'claude') {
        const tools = request.args[request.args.indexOf('--tools') + 1];
        assert.equal(tools.includes('Bash'), mode === 'write');
        assert.equal(tools.includes('Write'), mode === 'write');
        if (mode === 'detect') assert.equal(tools, '');
        assert.ok(request.args.includes('--strict-mcp-config'));
        assert.ok(!request.args.includes('--dangerously-skip-permissions'));
      }
      if (adapter === 'opencode') {
        assert.ok(request.args.includes('--standalone'));
        const permissions = parse(request.agent.split('---')[1]).permissions;
        assert.deepEqual(permissions[0], { action: '*', resource: '*', effect: 'deny' });
        assert.equal(
          permissions.some((p: any) => p.action === 'shell' && p.effect === 'allow'),
          mode === 'write',
        );
        assert.equal(
          permissions.some((p: any) => p.action === 'edit' && p.effect === 'allow'),
          mode === 'write',
        );
        assert.deepEqual(await readdir(path.join(cwd, '.opencode/agents')), []);
      }
    }
});

test('失敗・空の応答・中断時に以前の AI 結果を使わず秘密値をログへ残さない', async (t) => {
  const f = await fakeCLIs();
  t.after(f.close);
  const profile = {
    adapter: 'codex' as const,
    timeout_seconds: 10,
    max_cost_usd: 1,
    credential_env: 'TEST_AI_API_KEY',
  };
  const input = {
    cwd: f.root,
    artifactDir: path.join(f.root, 'artifacts'),
    mode: 'detect' as const,
    prompt: 'test',
    schema: {},
  };
  await runAIJSON(profile, input);
  await f.behavior('empty');
  await assert.rejects(runAIJSON(profile, input), /有効な JSON/);
  await f.behavior('fail');
  await assert.rejects(runAIJSON(profile, input), /認証・モデル/);
  assert.ok(
    !(await readFile(path.join(input.artifactDir, 'agent.log'), 'utf8')).includes('test-ai-secret'),
  );
  await f.behavior('hang');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 100);
  try {
    await assert.rejects(runAIJSON(profile, { ...input, signal: controller.signal }), /停止/);
  } finally {
    clearTimeout(timer);
  }
});

test('AI 選択は author と reviewer に反映し、複数候補・CLI 不在・不正な名前を明示する', async (t) => {
  const f = await fakeCLIs();
  t.after(f.close);
  const config = new Config(f.root, projectSchema.parse({ version: 1, project: { name: 'test' } }));
  await selectAI(config, { ai: 'claude', aiModel: 'model-id' });
  assert.equal(config.value.ai.profiles.author?.adapter, 'claude');
  assert.equal(config.value.ai.profiles.reviewer?.model, 'model-id');
  await assert.rejects(selectAI(config, { ai: 'unknown' }), /codex \/ claude \/ opencode/);
  await assert.rejects(selectAI(config, {}, true), /複数の AI CLI/);
  const old = process.env.PATH;
  process.env.PATH = path.join(f.root, 'missing');
  try {
    await assert.rejects(checkAI(config.value.ai.profiles.author!), /PATH/);
  } finally {
    process.env.PATH = old;
  }
});

test('OpenCode の一時設定では symlink をたどらず、エラーイベントを回答として採用しない', async (t) => {
  const f = await fakeCLIs();
  t.after(f.close);
  const cwd = path.join(f.root, 'workspace'),
    outside = path.join(f.root, 'outside');
  await mkdir(cwd);
  await mkdir(outside);
  await symlink(outside, path.join(cwd, '.opencode'));
  await assert.rejects(
    runAIJSON(
      { adapter: 'opencode', timeout_seconds: 10, max_cost_usd: 1 },
      {
        cwd,
        artifactDir: path.join(f.root, 'artifacts'),
        prompt: 'test',
        schema: {},
        mode: 'detect',
      },
    ),
    /シンボリックリンク/,
  );
  assert.deepEqual(await readdir(outside), []);
  assert.throws(
    () => parseOpenCodeOutput('{"type":"error","error":{"message":"failed"}}'),
    /エラー/,
  );
  assert.throws(() => parseOpenCodeOutput('{"type":"tool_use","part":{"text":"{}"}}'), /最終回答/);
});

test('OpenCode Go のモデルを明示し、無料枠エラーの種別・429・待機時間をそのまま案内する', async (t) => {
  const f = await fakeCLIs();
  t.after(f.close);
  const model = 'opencode-go/minimax-m3.1-flash';
  const config = new Config(f.root, projectSchema.parse({ version: 1, project: { name: 'test' } }));
  const profile = await selectAI(config, { ai: 'opencode', aiModel: model });
  assert.equal(config.value.ai.profiles.reviewer?.model, model);
  const input = {
    cwd: f.root,
    artifactDir: path.join(f.root, 'artifacts'),
    mode: 'detect' as const,
    prompt: 'test',
    schema: {},
  };
  await runAIJSON(profile, input);
  const request = await f.request();
  assert.equal(request.args[request.args.indexOf('--model') + 1], model);

  const providerError = {
    type: 'provider.free-limit',
    message: 'Free usage limit reached. test-ai-secret\u001b[31m',
    status: 429,
    retryAfterMs: 73294000,
    response: { body: 'private-response-body', headers: { authorization: 'private-header' } },
  };
  await f.response(providerError);
  for (const behavior of ['provider-error', 'provider-error-zero']) {
    await f.behavior(behavior);
    await assert.rejects(runAIJSON(profile, input), (error: Error) => {
      assert.match(error.message, /provider\.free-limit/);
      assert.match(error.message, /HTTP 429/);
      assert.match(error.message, /Free usage limit reached/);
      assert.match(error.message, /73294 秒後/);
      assert.match(error.message, /指定モデル: opencode-go\/minimax-m3\.1-flash/);
      assert.match(error.message, /agent\.log/);
      assert.doesNotMatch(
        error.message,
        /有効な JSON|test-ai-secret|\u001b|private-response|private-header/,
      );
      return true;
    });
    assert.deepEqual(await readdir(path.join(f.root, '.opencode/agents')), []);
    await assert.rejects(readFile(path.join(input.artifactDir, 'result.json')), { code: 'ENOENT' });
  }
  await assert.rejects(
    runAIJSON({ ...profile, model: undefined }, input),
    /--ai-model provider\/model/,
  );
  assert.throws(
    () =>
      parseOpenCodeOutput(
        'unexpected output\n' + JSON.stringify({ type: 'error', error: providerError }),
      ),
    /HTTP 429/,
  );
});
