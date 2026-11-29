import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { Config } from './config.js';
import { Store } from './store.js';
import { run } from './process.js';
import { redact, UserError } from './util.js';
import { failureEvidence, RecoveryFailure } from './recovery.js';

const argv = z.array(z.string()).min(1);
export const dependencySchema = z
  .object({
    name: z.string().min(1).max(120),
    reason: z.string().min(1),
    check_argv: argv,
    install_argv: argv,
    timeout_seconds: z.number().int().positive().max(7200),
    requires_sudo: z.boolean(),
  })
  .strict();
export type Dependency = z.infer<typeof dependencySchema>;

export async function hostContext() {
  const names = new Set<string>();
  for (const directory of [...new Set((process.env.PATH ?? '').split(path.delimiter))]
    .filter(Boolean)
    .slice(0, 30)) {
    const entries = await readdir(directory, { withFileTypes: true }).catch(() => []);
    for (const entry of entries)
      if (entry.isFile() || entry.isSymbolicLink()) names.add(entry.name);
  }
  return {
    platform: process.platform,
    architecture: process.arch,
    os_release: await readFile('/etc/os-release', 'utf8').catch(() => ''),
    is_root: process.getuid?.() === 0,
    path_names: [...names].sort().slice(0, 3000),
    path_names_truncated: names.size > 3000,
    factory_node_requirement: '>=24',
  };
}

export function validateDependencies(value: unknown): Dependency[] {
  const dependencies = z.array(dependencySchema).parse(value);
  for (const dependency of dependencies)
    for (const command of [dependency.check_argv, dependency.install_argv])
      if (!command[0]?.trim() || command.some((arg) => arg.includes('\0')))
        throw new UserError(`依存セットアップの argv が不正です: ${dependency.name}`);
  return dependencies;
}

export async function checkDependency(
  config: Config,
  dependency: Dependency,
  signal?: AbortSignal,
) {
  try {
    return await run(dependency.check_argv, {
      cwd: config.root,
      timeout: 30,
      maxOutputBytes: 64 * 1024,
      signal,
    });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
    return {
      code: 127,
      stdout: '',
      stderr: `${dependency.check_argv[0]} が見つかりません`,
      milliseconds: 0,
    };
  }
}

export async function applyHostDependencies(
  config: Config,
  store: Store,
  group: string,
  dependencies: Dependency[],
  signal?: AbortSignal,
) {
  for (const dependency of dependencies) {
    let checked;
    try {
      checked = await checkDependency(config, dependency, signal);
    } catch (e) {
      if (signal?.aborted) throw e;
      const id = store.run(null, 'dependency', { group, dependency });
      const error = `依存性の確認コマンドに失敗しました: ${dependency.name}\n${failureEvidence(e)}`;
      store.finishRun(id, 'failed', { group, dependency, error });
      throw new RecoveryFailure(error, 'repair');
    }
    if (checked.code === 0) {
      process.stdout.write(`${group} / ${dependency.name}: 導入済み\n`);
      continue;
    }
    const id = store.run(null, 'dependency', { group, dependency });
    const log = path.join(config.dataDir, 'logs', `dependency-${id}.log`);
    process.stdout.write(`${group} / ${dependency.name}: 導入しています… ログ: ${log}\n`);
    try {
      const sudo = dependency.requires_sudo && process.getuid?.() !== 0;
      // sudo reads its password from the controlling terminal, never from Factory.
      // Noninteractive invocations fail promptly when sudo needs credentials.
      const argv = sudo
        ? ['sudo', ...(process.stdin.isTTY ? [] : ['-n']), '--', ...dependency.install_argv]
        : dependency.install_argv;
      const installed = await run(argv, {
        cwd: config.root,
        timeout: dependency.timeout_seconds,
        signal,
        log,
        terminal: sudo,
        progress: `${group} / ${dependency.name}`,
      });
      if (installed.code !== 0)
        throw new UserError(
          `依存導入に失敗しました: ${dependency.name} (${installed.code})\n${redact(installed.stderr.slice(-1200))}\nログ: ${log}`,
        );
      const checked = await checkDependency(config, dependency, signal);
      if (checked.code !== 0)
        throw new UserError(
          `導入後の確認に失敗しました: ${dependency.name}\n${redact((checked.stderr || checked.stdout).slice(-1200))}\nログ: ${log}`,
        );
      store.finishRun(id, 'completed', { group, dependency, log });
      process.stdout.write(`${group} / ${dependency.name}: 導入・確認が完了しました\n`);
    } catch (e) {
      store.finishRun(id, 'failed', { group, dependency, log, error: redact(String(e)) });
      if (signal?.aborted) throw e;
      throw new RecoveryFailure(failureEvidence(e), 'repair');
    }
  }
}
