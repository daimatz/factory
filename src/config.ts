import { mkdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { stringify } from 'yaml';
import { configText, configYaml } from './config-cache.js';
import { z } from 'zod';
import { atomicWrite, hash, inside, readOptional, UserError } from './util.js';

const command = z
  .object({
    argv: z.array(z.string()).min(1),
    cwd: z.string().default('.'),
    timeout_seconds: z.number().int().positive().default(600),
    env: z.record(z.string(), z.string()).default({}),
  })
  .strict();
export const githubRepository = z
  .string()
  .regex(/^[\w.-]+\/[\w.-]+$/)
  .refine((name) => name.split('/').every((p) => p !== '.' && p !== '..'), 'owner/repo が不正です');
// Keep the normalized v1 defaults for existing Task, proposal and dependency-plan hashes.
// These values have no effect on AI execution.
const legacyProfileCost = 2;
const legacyTaskBudget = 10;
const profile = z
  .object({
    adapter: z.enum(['codex', 'claude', 'opencode', 'command']).default('codex'),
    argv: z.array(z.string()).optional(),
    model: z.string().optional(),
    credential_env: z.string().optional(),
    timeout_seconds: z.number().positive().default(1800),
    max_cost_usd: z.number().positive().default(legacyProfileCost),
  })
  .strict();
export const repoSchema = z
  .object({
    version: z.literal(1),
    environment: z
      .object({ profile: z.string().optional(), env: z.record(z.string(), z.string()).default({}) })
      .default({ env: {} }),
    design: z
      .object({
        directory: z.string().default('docs/designs'),
        approval_required: z.literal(true).default(true),
      })
      .default({ directory: 'docs/designs', approval_required: true }),
    agents: z
      .object({
        designer: z.string().default('author'),
        implementer: z.string().default('author'),
        reviewer: z.string().default('reviewer'),
      })
      .default({ designer: 'author', implementer: 'author', reviewer: 'reviewer' }),
    commands: z.record(z.string(), command).default({}),
    verification: z
      .object({
        required_commands: z.array(z.string()).default([]),
        required_github_checks: z
          .array(z.object({ name: z.string(), app_id: z.number().optional() }))
          .default([]),
        github_timeout_seconds: z.number().positive().default(3600),
      })
      .default({ required_commands: [], required_github_checks: [], github_timeout_seconds: 3600 }),
    review: z
      .object({
        blocking_severities: z
          .array(z.enum(['critical', 'high', 'medium', 'low', 'informational']))
          .default(['critical', 'high', 'medium']),
        max_fix_iterations: z.number().int().nonnegative().default(3),
        max_diff_bytes: z
          .number()
          .int()
          .positive()
          .max(8 * 1024 * 1024)
          .default(256 * 1024),
        max_diff_lines: z.number().int().positive().default(6000),
        max_diff_files: z.number().int().positive().default(100),
      })
      .default({
        blocking_severities: ['critical', 'high', 'medium'],
        max_fix_iterations: 3,
        max_diff_bytes: 256 * 1024,
        max_diff_lines: 6000,
        max_diff_files: 100,
      }),
    merge: z
      .object({
        method: z.enum(['squash', 'merge', 'rebase']).default('squash'),
        auto: z
          .object({
            enabled: z.boolean().default(false),
            allowed_risks: z.array(z.enum(['low', 'medium', 'high'])).default(['low']),
            allowed_paths: z.array(z.string()).default(['docs/**', 'README.md']),
            max_changed_files: z.number().positive().default(10),
            max_changed_lines: z.number().positive().default(200),
          })
          .default({
            enabled: false,
            allowed_risks: ['low'],
            allowed_paths: ['docs/**', 'README.md'],
            max_changed_files: 10,
            max_changed_lines: 200,
          }),
        human_required_paths: z
          .array(z.string())
          .default([
            '.github/**',
            'docs/designs/**',
            '**/auth/**',
            '**/migrations/**',
            'infra/**',
            '**/package.json',
            '**/*lock*',
            '**/pyproject.toml',
          ]),
      })
      .default({
        method: 'squash',
        auto: {
          enabled: false,
          allowed_risks: ['low'],
          allowed_paths: ['docs/**', 'README.md'],
          max_changed_files: 10,
          max_changed_lines: 200,
        },
        human_required_paths: [
          '.github/**',
          'docs/designs/**',
          '**/auth/**',
          '**/migrations/**',
          'infra/**',
          '**/package.json',
          '**/*lock*',
          '**/pyproject.toml',
        ],
      }),
    limits: z
      .object({
        concurrent_tasks: z.literal(1).default(1),
        max_active_minutes_per_task: z.number().positive().default(60),
        max_ai_cost_usd_per_task: z.number().positive().default(legacyTaskBudget),
      })
      .default({
        concurrent_tasks: 1,
        max_active_minutes_per_task: 60,
        max_ai_cost_usd_per_task: legacyTaskBudget,
      }),
  })
  .strict();
export const projectSchema = z
  .object({
    version: z.literal(1),
    project: z.object({ name: z.string().min(1) }),
    server: z
      .object({
        listen: z.string().default('127.0.0.1:8080'),
        public_url: z.string().url().default('http://localhost:8080'),
        config_write_token_env: z
          .string()
          .regex(/^[A-Z_][A-Z0-9_]*$/)
          .refine(
            (name) => name.includes('TOKEN'),
            '設定用トークンの変数名には TOKEN を含めてください',
          )
          .default('FACTORY_CONFIG_WRITE_TOKEN'),
        data_dir: z.string().default('data'),
        repositories_dir: z.string().default('repositories'),
        workspaces_dir: z.string().default('workspaces'),
      })
      .default({
        listen: '127.0.0.1:8080',
        public_url: 'http://localhost:8080',
        config_write_token_env: 'FACTORY_CONFIG_WRITE_TOKEN',
        data_dir: 'data',
        repositories_dir: 'repositories',
        workspaces_dir: 'workspaces',
      }),
    discord: z
      .object({
        enabled: z.boolean().default(true),
        mode: z.literal('gateway').default('gateway'),
        application_id: z.string().default(''),
        bot_token_env: z.string().default('DISCORD_BOT_TOKEN'),
        guild_id: z.string().default(''),
        channel_id: z.string().default(''),
      })
      .default({
        enabled: true,
        mode: 'gateway',
        application_id: '',
        bot_token_env: 'DISCORD_BOT_TOKEN',
        guild_id: '',
        channel_id: '',
      }),
    github: z
      .object({
        credentials_file: z.string().default('../secrets/github.json'),
        token_env: z.string().default('GITHUB_TOKEN'),
        api_url: z.string().url().default('https://api.github.com'),
        sync_mode: z.enum(['polling', 'webhook']).default('polling'),
        poll_interval_seconds: z.number().min(5).default(60),
        reconcile_interval_seconds: z.number().min(5).default(900),
        webhook_secret_env: z.string().default('GITHUB_WEBHOOK_SECRET'),
      })
      .default({
        credentials_file: '../secrets/github.json',
        token_env: 'GITHUB_TOKEN',
        api_url: 'https://api.github.com',
        sync_mode: 'polling',
        poll_interval_seconds: 60,
        reconcile_interval_seconds: 900,
        webhook_secret_env: 'GITHUB_WEBHOOK_SECRET',
      }),
    tickets: z
      .object({
        provider: z.literal('github_issues').default('github_issues'),
        start_label: z.string().default('factory:requested'),
        status_label_prefix: z.string().default('factory:status:'),
      })
      .default({
        provider: 'github_issues',
        start_label: 'factory:requested',
        status_label_prefix: 'factory:status:',
      }),
    ai: z.object({ profiles: z.record(z.string(), profile) }).default({
      profiles: {
        author: { adapter: 'codex', timeout_seconds: 1800, max_cost_usd: legacyProfileCost },
        reviewer: { adapter: 'codex', timeout_seconds: 1800, max_cost_usd: legacyProfileCost },
      },
    }),
    environment: z
      .object({
        definition: z.string().default('environment.yaml'),
        execution: z.literal('vm').default('vm'),
      })
      .default({ definition: 'environment.yaml', execution: 'vm' }),
    limits: z
      .object({ concurrent_tasks: z.literal(1).default(1) })
      .default({ concurrent_tasks: 1 }),
    repositories: z
      .array(
        z.object({
          alias: z.string().regex(/^[a-zA-Z0-9_-]+$/),
          github: githubRepository,
          config: z.string(),
          base_branch: z.string().default('main'),
          enabled: z.boolean().default(true),
        }),
      )
      .default([]),
  })
  .strict();
export type ProjectConfig = z.infer<typeof projectSchema>;
export type RepoConfig = z.infer<typeof repoSchema>;
export function repoConfigYaml(config: RepoConfig): string {
  const { max_ai_cost_usd_per_task, ...limits } = config.limits;
  return stringify({
    ...config,
    limits: max_ai_cost_usd_per_task === legacyTaskBudget ? limits : config.limits,
  });
}
export type Repository = ProjectConfig['repositories'][number];
export type AIProfile = z.infer<typeof profile>;

export class Config {
  constructor(
    public root: string,
    public value: ProjectConfig,
  ) {
    const aliases = value.repositories.map((r) => r.alias);
    if (
      new Set(aliases).size !== aliases.length ||
      new Set(value.repositories.map((r) => r.github.toLowerCase())).size !== aliases.length
    )
      throw new UserError('repo の登録が重複しています');
    for (const dir of [
      value.server.data_dir,
      value.server.repositories_dir,
      value.server.workspaces_dir,
    ])
      inside(root, dir);
    if (
      value.server.data_dir !== 'data' ||
      value.server.workspaces_dir !== 'workspaces' ||
      value.server.repositories_dir !== 'repositories'
    )
      throw new UserError(
        '現在の保存先は data / workspaces / repositories に固定です。配置先は --root で変更してください',
      );
    inside(path.join(root, 'secrets'), path.resolve(root, 'config', value.github.credentials_file));
  }
  static root(input?: string): string {
    return path.resolve(input || process.env.FACTORY_ROOT || path.join(homedir(), 'factory'));
  }
  static async load(root: string, secrets = true): Promise<Config> {
    if (secrets) await Config.loadSecrets(root);
    const file = path.join(root, 'config/factory.yaml');
    try {
      return new Config(root, projectSchema.parse(await configYaml(file)));
    } catch (e) {
      if (secrets && (e as NodeJS.ErrnoException).code === 'ENOENT')
        throw new UserError(`設定がありません。factory setup を実行してください: ${file}`);
      throw e;
    }
  }
  static async loadSecrets(root: string): Promise<void> {
    const secrets = await readOptional(path.join(root, 'secrets.env'));
    if (secrets)
      for (const line of secrets.split('\n')) {
        const match = /^(?:export\s+)?([A-Z_][A-Z0-9_]*)\s*=\s*(.*)$/.exec(line.trim());
        if (match && !process.env[match[1]!])
          process.env[match[1]!] = match[2]!.replace(/^['"]|['"]$/g, '');
      }
  }
  get dataDir() {
    return inside(this.root, this.value.server.data_dir);
  }
  get workspacesDir() {
    return inside(this.root, this.value.server.workspaces_dir);
  }
  repository(ref: string): Repository {
    const found = this.value.repositories.find(
      (r) => r.alias === ref || r.github.toLowerCase() === ref.toLowerCase(),
    );
    if (!found) throw new UserError(`未登録のリポジトリです: ${ref}`);
    return found;
  }
  repoDir(repo: Repository) {
    return inside(this.root, path.join(this.value.server.repositories_dir, repo.alias));
  }
  aiHash(value = this.value.ai) {
    // Schema parsing restores field order after model selection or a YAML reload.
    return hash(projectSchema.shape.ai.parse(value));
  }
  runtimeHash(repo: Repository) {
    return hash({
      ai: projectSchema.shape.ai.parse(this.value.ai),
      environment: this.value.environment,
      repo: { github: repo.github, base_branch: repo.base_branch },
      references: this.value.repositories.map((r) => ({
        github: r.github,
        base_branch: r.base_branch,
        enabled: r.enabled,
      })),
    });
  }
  async repoConfig(repo: Repository): Promise<RepoConfig> {
    return this.validateRepoConfig(
      await configYaml(inside(path.join(this.root, 'config'), repo.config)),
    );
  }
  validateRepoConfig(value: unknown): RepoConfig {
    const result = repoSchema.parse(value);
    inside('/work', result.design.directory);
    if (
      path.isAbsolute(result.design.directory) ||
      result.design.directory === '.' ||
      result.design.directory.startsWith('.git')
    )
      throw new UserError('設計書の保存先が不正です');
    for (const name of result.verification.required_commands)
      if (!result.commands[name]) throw new UserError(`必須コマンド ${name} が未定義です`);
    for (const p of Object.values(result.agents))
      if (!this.value.ai.profiles[p]) throw new UserError(`AI プロファイル ${p} が未定義です`);
    return result;
  }
  async save() {
    const profiles = Object.fromEntries(
      Object.entries(this.value.ai.profiles).map(([name, value]) => {
        const { max_cost_usd, ...settings } = value;
        return [name, max_cost_usd === legacyProfileCost ? settings : value];
      }),
    );
    await atomicWrite(
      path.join(this.root, 'config/factory.yaml'),
      stringify({ ...this.value, ai: { profiles } }),
    );
  }
  async saveRepo(repo: Repository, value: unknown) {
    await atomicWrite(
      inside(path.join(this.root, 'config'), repo.config),
      repoConfigYaml(this.validateRepoConfig(value)),
    );
  }
  async environmentHash(): Promise<string> {
    const file = inside(path.join(this.root, 'config'), this.value.environment.definition),
      source = await configText(file),
      env = await configYaml(file);
    const scripts: string[] = [];
    for (const script of env.bootstrap || [])
      scripts.push(await configText(inside(path.join(this.root, 'config'), script)));
    return hash({ source, scripts });
  }
  async initializeDirs() {
    for (const p of [
      this.dataDir,
      this.workspacesDir,
      inside(this.root, this.value.server.repositories_dir),
    ])
      await mkdir(p, { recursive: true });
  }
}
