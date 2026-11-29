import { mkdir, readFile, rm, lstat, realpath } from 'node:fs/promises';
import path from 'node:path';
import { createInterface } from 'node:readline/promises';
import { stripVTControlCharacters } from 'node:util';
import { stringify } from 'yaml';
import type { AIProfile, Config } from './config.js';
import { checked, run } from './process.js';
import { atomicWrite, inside, processEnv, redact, uid, UserError } from './util.js';
import { RecoveryFailure } from './recovery.js';

export const aiProviders = ['codex', 'claude', 'opencode'] as const;
export type AIProvider = (typeof aiProviders)[number];

export async function checkAI(profile: AIProfile) {
  if (profile.adapter === 'command') {
    if (!profile.argv?.length) throw new UserError('command AI の argv が未設定です');
    return;
  }
  let version: string;
  try {
    version = await checked([profile.adapter, '--version'], { timeout: 15 });
  } catch {
    throw new UserError(
      `${profile.adapter} を起動できません。同じユーザーで CLI のインストール・認証と PATH を確認してください`,
    );
  }
  if (profile.adapter === 'opencode' && !/\bv?2\./.test(version))
    throw new UserError('OpenCode は v2 を使用してください（v1 とは権限設定が異なります）');
}

export async function selectAI(
  config: Config,
  options: { ai?: string; aiModel?: string },
  fresh = false,
) {
  let provider = options.ai;
  if (provider && !aiProviders.includes(provider as AIProvider))
    throw new UserError('--ai は codex / claude / opencode で指定してください');
  if (!provider && fresh) {
    const installed = [];
    for (const candidate of aiProviders) {
      try {
        await checkAI({ ...config.value.ai.profiles.author!, adapter: candidate });
        installed.push(candidate);
      } catch {
        /* Selection only; the final selected CLI is checked again below. */
      }
    }
    if (!installed.length)
      throw new UserError(
        '先に Codex / Claude Code / OpenCode のいずれかをインストール・認証してください。その後 factory setup --ai codex|claude|opencode を実行します',
      );
    if (installed.length === 1) provider = installed[0];
    else {
      if (!process.stdin.isTTY)
        throw new UserError(
          `複数の AI CLI が見つかりました。--ai ${installed.join('|')} で指定してください`,
        );
      const input = createInterface({ input: process.stdin, output: process.stdout });
      try {
        process.stdout.write(installed.map((name, i) => `${i + 1}. ${name}`).join('\n') + '\n');
        const answer = await input.question('Factory で使う AI の番号: ');
        provider = installed[Number(answer) - 1];
        if (!provider) throw new UserError('AI を選択できませんでした。--ai で指定してください');
      } finally {
        input.close();
      }
    }
  }
  if (provider) {
    for (const name of ['author', 'reviewer']) {
      const old = config.value.ai.profiles[name];
      config.value.ai.profiles[name] = {
        adapter: provider as AIProvider,
        timeout_seconds: old?.timeout_seconds ?? 1800,
        max_cost_usd: old?.max_cost_usd ?? 2,
        ...(old?.adapter === provider
          ? { model: old.model, credential_env: old.credential_env }
          : {}),
        ...(options.aiModel ? { model: options.aiModel } : {}),
      };
    }
  } else if (options.aiModel) {
    for (const name of ['author', 'reviewer']) {
      if (config.value.ai.profiles[name]) config.value.ai.profiles[name]!.model = options.aiModel;
    }
  }
  const profile = config.value.ai.profiles.author;
  if (!profile) throw new UserError('検出に使う ai.profiles.author が未設定です');
  await checkAI(profile);
  if (profile.adapter === 'opencode')
    process.stdout.write(
      profile.model
        ? `OpenCode の指定モデル: ${redact(profile.model)}\n`
        : 'OpenCode のモデルは未指定です。CLI の既定を使います。対話画面の選択は引き継がれないため、固定する場合は --ai-model provider/model を指定してください。\n',
    );
  return profile;
}

export interface JSONRun {
  cwd: string;
  artifactDir: string;
  prompt: string;
  schema: object;
  mode: 'detect' | 'review' | 'write';
  signal?: AbortSignal;
  env?: Record<string, string>;
  readDirectories?: string[];
}

function openCodeFailure(stdout: string): UserError | undefined {
  for (const line of stdout.split('\n')) {
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      continue; // Preserve a structured provider failure even if other output is malformed.
    }
    if (!event || (event.type !== 'error' && !event.error)) continue;
    const error = event.error;
    const safe = (value: unknown) =>
      typeof value === 'string'
        ? stripVTControlCharacters(redact(value))
            .replace(/[\x00-\x1f\x7f]/g, ' ')
            .slice(0, 1000)
        : '';
    const details = [safe(error?.type)];
    if (Number.isInteger(error?.status) && error.status >= 100 && error.status <= 599)
      details.push(`HTTP ${error.status}`);
    const label = details.filter(Boolean).join(', ');
    const message = safe(error?.message) || '詳細は実行ログを確認してください';
    const retry =
      Number.isFinite(error?.retryAfterMs) && error.retryAfterMs > 0
        ? ` 再試行の目安: ${Math.ceil(error.retryAfterMs / 1000)} 秒後（プロバイダーの案内）。`
        : '';
    // Do not include response bodies, headers, or other arbitrary provider payloads.
    return new UserError(`OpenCode エラー${label ? ` (${label})` : ''}: ${message}${retry}`);
  }
}

export function parseOpenCodeOutput(stdout: string): unknown {
  const failure = openCodeFailure(stdout);
  if (failure) throw failure;
  const texts = new Map<string, string>();
  for (const line of stdout.split('\n').filter((line) => line.trim())) {
    const event = JSON.parse(line);
    if (event.type === 'text' && typeof event.part?.text === 'string') {
      const key = event.part.messageID ?? event.part.id ?? 'final';
      texts.set(key, (texts.get(key) ?? '') + event.part.text);
    }
  }
  // Tool output, reasoning, and metadata must never be mistaken for the final answer.
  const final = [...texts.values()]
    .at(-1)
    ?.trim()
    .replace(/^```(?:json)?\s*\n([\s\S]*?)\n```$/, '$1');
  if (!final) throw new UserError('OpenCode の最終回答がありません');
  return JSON.parse(final);
}

export async function runAIJSON(profile: AIProfile, input: JSONRun) {
  await mkdir(input.artifactDir, { recursive: true });
  const output = path.join(input.artifactDir, 'result.json');
  const schema = path.join(input.artifactDir, 'schema.json');
  const log = path.join(input.artifactDir, 'agent.log');
  await atomicWrite(schema, JSON.stringify(input.schema));
  // A retry may reuse the artifact directory. Never accept a previous response.
  await rm(output, { force: true });
  const env: Record<string, string> = {
    ...input.env,
    PWD: input.cwd,
    FACTORY_RESULT_FILE: output,
    FACTORY_SCHEMA_FILE: schema,
  };
  if (profile.credential_env && process.env[profile.credential_env])
    env[profile.credential_env] = process.env[profile.credential_env]!;
  let argv: string[];
  let agentFile: string | undefined;
  try {
    switch (profile.adapter) {
      case 'codex':
        argv = [
          'codex',
          'exec',
          '--ephemeral',
          '--color',
          'never',
          '--sandbox',
          input.mode === 'write' ? 'workspace-write' : 'read-only',
          '--output-schema',
          schema,
          '--output-last-message',
          output,
        ];
        if (input.mode === 'detect') argv.push('--skip-git-repo-check');
        if (profile.model) argv.push('--model', profile.model);
        argv.push('-');
        break;
      case 'claude': {
        const tools =
          input.mode === 'detect'
            ? ''
            : input.mode === 'review'
              ? 'Read,Glob,Grep'
              : 'Read,Glob,Grep,Edit,Write,Bash';
        argv = [
          'claude',
          '-p',
          '--output-format',
          'json',
          '--json-schema',
          JSON.stringify(input.schema),
          '--no-session-persistence',
          '--permission-mode',
          'dontAsk',
          '--tools',
          tools,
          '--strict-mcp-config',
          '--mcp-config',
          '{"mcpServers":{}}',
          '--disable-slash-commands',
          '--settings',
          '{"disableAllHooks":true}',
          '--setting-sources',
          'user',
        ];
        if (tools) argv.push('--allowedTools', tools);
        for (const dir of input.readDirectories ?? []) argv.push('--add-dir', dir);
        if (profile.model) argv.push('--model', profile.model);
        break;
      }
      case 'opencode': {
        await checkAI(profile);
        const name = 'factory-' + uid();
        const dir = path.join(input.cwd, '.opencode/agents');
        // Never follow a repository symlink while creating the temporary agent definition.
        for (const relative of ['.opencode', '.opencode/agents']) {
          const file = path.join(input.cwd, relative);
          try {
            if ((await lstat(file)).isSymbolicLink())
              throw new UserError('OpenCode の設定ディレクトリがシンボリックリンクです');
          } catch (e) {
            if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
          }
        }
        await mkdir(dir, { recursive: true });
        inside(await realpath(input.cwd), await realpath(dir));
        agentFile = path.join(dir, name + '.md');
        const permissions = [{ action: '*', resource: '*', effect: 'deny' }];
        if (input.mode !== 'detect') {
          for (const action of [
            'read',
            'glob',
            'grep',
            ...(input.mode === 'write' ? ['edit', 'shell'] : []),
          ])
            permissions.push({ action, resource: '*', effect: 'allow' });
          permissions.push({ action: 'edit', resource: '.git/*', effect: 'deny' });
          permissions.push({ action: 'shell', resource: 'git push *', effect: 'deny' });
          for (const dir of input.readDirectories ?? []) {
            permissions.push({
              action: 'external_directory',
              resource: dir + '/*',
              effect: 'allow',
            });
            permissions.push({ action: 'edit', resource: dir + '/*', effect: 'deny' });
          }
        }
        await atomicWrite(
          agentFile,
          '---\n' +
            stringify({ description: 'Factory worker', mode: 'primary', permissions }) +
            '---\nReturn only the requested JSON object.\n',
        );
        argv = [
          'opencode',
          'run',
          '--standalone',
          '--archived',
          '--format',
          'json',
          '--agent',
          name,
        ];
        if (profile.model) argv.push('--model', profile.model);
        break;
      }
      case 'command':
        if (!profile.argv?.length) throw new UserError('command AI アダプターには argv が必要です');
        argv = profile.argv;
    }
    let result;
    try {
      result = await run(argv, {
        cwd: input.cwd,
        input: input.prompt + '\n\nJSON Schema:\n' + JSON.stringify(input.schema),
        timeout: profile.timeout_seconds,
        signal: input.signal,
        log,
        progress: input.mode === 'detect' ? 'AI による設定検出・修正案の生成' : undefined,
        env: processEnv(env),
      });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT')
        throw new UserError(
          `${argv[0]} が見つかりません。Factory 実行ユーザーの PATH を確認してください`,
        );
      throw error;
    }
    if (profile.adapter === 'opencode') {
      const failure = openCodeFailure(result.stdout);
      if (failure)
        throw new UserError(
          `${failure.message}\n指定モデル: ${redact(profile.model ?? '未指定（OpenCode の既定）')}。` +
            (!profile.model
              ? '対話画面のモデル選択は引き継がれません。--ai-model provider/model で明示してください。'
              : '') +
            `\nログ: ${log}`,
        );
    }
    if (result.code !== 0)
      throw new UserError(
        `AI 実行が失敗しました (${result.code})。CLI の認証・モデルを確認してください。ログ: ${log}`,
      );
    let value: unknown;
    try {
      if (profile.adapter === 'claude') {
        const response = JSON.parse(result.stdout);
        if (response.is_error)
          throw new RecoveryFailure(
            `Claude Code が実行を完了できませんでした。認証・利用枠を確認してください。ログ: ${log}`,
            'human',
          );
        if (!response.structured_output) throw new Error('Missing structured_output');
        value = response.structured_output;
      } else if (profile.adapter === 'opencode') value = parseOpenCodeOutput(result.stdout);
      else {
        let raw: string;
        try {
          raw = await readFile(output, 'utf8');
        } catch (e) {
          if (profile.adapter !== 'command' || (e as NodeJS.ErrnoException).code !== 'ENOENT')
            throw e;
          raw = result.stdout;
        }
        value = JSON.parse(raw);
      }
    } catch (e) {
      if (e instanceof RecoveryFailure) throw e;
      throw new RecoveryFailure(
        `AI の最終結果が有効な JSON ではありません。ログ: ${log}\n出力: ${redact(result.stdout).slice(-4096)}`,
        'repair',
      );
    }
    await atomicWrite(output, JSON.stringify(value, null, 2));
    return { value, milliseconds: result.milliseconds, log };
  } finally {
    if (agentFile) await rm(agentFile, { force: true });
  }
}
