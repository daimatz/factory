import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { parse, stringify } from 'yaml';
import { z } from 'zod';
import { configYaml } from './config-cache.js';
import { Config } from './config.js';
import { Store } from './store.js';
import { checked, lock, run } from './process.js';
import { atomicWrite, confined, errorMessage, inside, now, UserError } from './util.js';
import {
  applyHostDependencies,
  checkDependency,
  dependencySchema,
  validateDependencies,
} from './provision.js';

export function osIdentity(source: string | { id: string; version_id: string }) {
  if (typeof source !== 'string') return source;
  const values = new Map(
    source.split('\n').map((line) => {
      const i = line.indexOf('=');
      return [line.slice(0, i), line.slice(i + 1).replace(/^['"]|['"]$/g, '')];
    }),
  );
  return { id: values.get('ID') ?? '', version_id: values.get('VERSION_ID') ?? '' };
}
const environmentSchema = z.object({
  bootstrap: z.array(z.string().min(1)).default([]),
  dependency_setups: z.record(z.string(), z.array(dependencySchema)).default({}),
  inventory: z
    .object({
      tools: z
        .array(
          z.object({
            name: z.string().min(1),
            argv: z.array(z.string()).min(1),
            version: z.string().min(1),
          }),
        )
        .optional(),
      packages: z
        .array(z.object({ name: z.string().min(1), version: z.string().min(1) }))
        .optional(),
    })
    .optional(),
});
export function availablePackageVersions(output: string) {
  const found = new Set<string>();
  for (const line of output.split('\n')) {
    const [name, version, source] = line.split('|').map((s) => s.trim());
    if (name && version && source) found.add(`${name}=${version}`);
  }
  return found;
}

export async function systemPackages() {
  const output = await checked(
    ['dpkg-query', '-W', '-f=${binary:Package}\t${Version}\t${db:Status-Status}\n'],
    { timeout: 30 },
  );
  return output
    .split('\n')
    .map((line) => line.split('\t'))
    .filter((p) => p[2] === 'installed')
    .map((p) => ({ name: p[0]!, version: p[1]! }))
    .sort((a, b) => a.name.localeCompare(b.name));
}
export async function captureEnvironment(config: Config, store: Store) {
  const unlock = await lock(path.join(config.dataDir, 'maintenance.lock'));
  store.set('paused', true);
  try {
    if (store.get<number>('worker.heartbeat', 0) > Date.now() - 15000)
      throw new UserError('実行中の処理が停止してから env capture を再実行してください');
    const file = inside(path.join(config.root, 'config'), config.value.environment.definition),
      env = parse(await readFile(file, 'utf8'));
    const packages = await systemPackages();
    const available = new Set<string>();
    for (let i = 0; i < packages.length; i += 100) {
      const output = await checked(
        ['apt-cache', 'madison', ...packages.slice(i, i + 100).map((p) => p.name)],
        { timeout: 60 },
      );
      for (const key of availablePackageVersions(output)) available.add(key);
    }
    const unavailable = packages.filter(
      (p) =>
        !available.has(`${p.name}=${p.version}`) &&
        !available.has(`${p.name.replace(/:[^:]+$/, '')}=${p.version}`),
    );
    env.inventory ??= {};
    env.inventory.packages = packages;
    env.inventory.unavailable_packages = unavailable;
    env.inventory.package_set = true;
    env.bootstrap ??= [];
    if (!env.bootstrap.includes('bootstrap/05-packages.sh'))
      env.bootstrap.unshift('bootstrap/05-packages.sh');
    const quote = (s: string) => "'" + s.replaceAll("'", "'\\''") + "'";
    const script = [
      '#!/bin/sh',
      'set -eu',
      '# apt 配布元に固定版が存在しない場合は停止します。必要な配布元・アーカイブも別途保存してください。',
      ...(unavailable.length
        ? [
            `printf '%s\\n' ${quote('取得元を確認できないパッケージ: ' + unavailable.map((p) => p.name + '=' + p.version).join(', ') + '。配布元またはアーカイブを用意し、apt-get update 後に env capture をやり直してください。')} >&2`,
            'exit 1',
          ]
        : []),
      'factory_sudo=',
      'if [ "$(id -u)" -ne 0 ]; then factory_sudo="sudo -n"; fi',
      '$factory_sudo apt-get update',
      `$factory_sudo apt-get install --yes --no-install-recommends ${packages
        .filter((p) => !unavailable.includes(p))
        .map((p) => quote(p.name + '=' + p.version))
        .join(' ')}\n`,
    ].join('\n');
    await atomicWrite(path.join(config.root, 'config/bootstrap/05-packages.sh'), script, 0o700);
    await atomicWrite(file, stringify(env));
    store.event(
      null,
      'environment',
      `導入済み Debian パッケージを記録しました。取得元未確認: ${unavailable.length} 件。配布元の設定を確認して env apply で検証してください`,
    );
  } finally {
    await unlock();
  }
}

export interface EnvironmentStatus {
  definition: string;
  applied?: string;
  valid: boolean;
  checks: { name: string; expected?: string; actual?: string; ok: boolean }[];
  error?: string;
}
export async function environmentStatus(
  config: Config,
  store: Store,
  signal?: AbortSignal,
): Promise<EnvironmentStatus> {
  const definition = await config.environmentHash(),
    applied = store.get<string | undefined>('environment.applied', undefined);
  const env = await configYaml(
    inside(path.join(config.root, 'config'), config.value.environment.definition),
  );
  const checks: EnvironmentStatus['checks'] = [];
  for (const [group, value] of Object.entries(env.dependency_setups ?? {}))
    for (const dependency of validateDependencies(value)) {
      try {
        const result = await checkDependency(config, dependency, signal);
        checks.push({
          name: `${group} / ${dependency.name}`,
          actual: (result.stdout || result.stderr).slice(-1200),
          ok: result.code === 0,
        });
      } catch (e) {
        checks.push({ name: `${group} / ${dependency.name}`, actual: errorMessage(e), ok: false });
      }
    }
  for (const item of env.inventory?.tools ?? []) {
    try {
      const actual = await checked(item.argv, { cwd: config.root, timeout: 15, signal });
      checks.push({ name: item.name, expected: item.version, actual, ok: actual === item.version });
    } catch (e) {
      checks.push({ name: item.name, expected: item.version, actual: errorMessage(e), ok: false });
    }
  }
  if (env.inventory?.packages?.length) {
    try {
      const installed = await systemPackages(),
        versions = new Map(installed.map((p) => [p.name, p.version]));
      for (const pkg of env.inventory.packages) {
        const actual = versions.get(pkg.name);
        checks.push({ name: pkg.name, expected: pkg.version, actual, ok: actual === pkg.version });
      }
      if (env.inventory.package_set) {
        const declared = new Set(env.inventory.packages.map((p: any) => p.name)),
          added = installed.filter((p) => !declared.has(p.name));
        checks.push({
          name: '未記録の OS パッケージ',
          actual: added.map((p) => p.name).join(', '),
          ok: !added.length,
        });
      }
    } catch (e) {
      checks.push({ name: 'OS パッケージ', actual: errorMessage(e), ok: false });
    }
  }
  const platform = `${process.platform}/${process.arch}`;
  if (env.base?.platform)
    checks.push({
      name: 'platform',
      expected: env.base.platform,
      actual: platform,
      ok: platform === env.base.platform,
    });
  if (env.base?.os && process.platform === 'linux') {
    const actual = osIdentity(await readFile('/etc/os-release', 'utf8')),
      expected = osIdentity(env.base.os);
    for (const key of ['id', 'version_id'] as const)
      checks.push({
        name: 'OS ' + key,
        expected: expected[key],
        actual: actual[key],
        ok: (key === 'version_id' || !!expected[key]) && actual[key] === expected[key],
      });
  }
  return {
    definition,
    applied,
    valid: definition === applied && checks.every((c) => c.ok),
    checks,
  };
}
export async function applyEnvironment(config: Config, store: Store): Promise<EnvironmentStatus> {
  const unlock = await lock(path.join(config.dataDir, 'maintenance.lock'));
  const wasPaused = store.get('paused', false);
  store.set('paused', true);
  try {
    if (store.get<number>('worker.heartbeat', 0) > Date.now() - 15000)
      throw new UserError(
        '実行中の Run が終了してから env apply を再実行してください。新規ジョブは停止しました',
      );
    const status = await applyEnvironmentSteps(config, store);
    if (!wasPaused) store.set('paused', false);
    return status;
  } finally {
    await unlock();
  }
}

// Caller holds maintenance.lock and keeps the worker paused for the entire operation.
export async function applyEnvironmentSteps(
  config: Config,
  store: Store,
  signal?: AbortSignal,
  dependencyGroup?: string,
): Promise<EnvironmentStatus> {
  const env = parse(
    await readFile(
      inside(path.join(config.root, 'config'), config.value.environment.definition),
      'utf8',
    ),
  );
  const revision = await config.environmentHash();
  const validated = environmentSchema.parse(env);
  for (const script of env.bootstrap ?? []) {
    const filename = await confined(path.join(config.root, 'config'), script),
      id = store.run(null, 'environment', { script, revision });
    const result = await run(['sh', filename], {
      cwd: config.root,
      timeout: 1800,
      signal,
      log: path.join(config.dataDir, 'logs', `environment-${id}.log`),
    });
    store.finishRun(id, result.code === 0 ? 'completed' : 'failed', {
      script,
      revision,
      code: result.code,
    });
    if (result.code !== 0) throw new UserError(`環境構築に失敗しました: ${script}`);
  }
  for (const [group, dependencies] of Object.entries(validated.dependency_setups))
    if (!dependencyGroup || group === dependencyGroup)
      await applyHostDependencies(config, store, group, dependencies, signal);
  const status = await environmentStatus(config, store, signal);
  if (signal?.aborted) throw new UserError('環境構築は停止されました');
  const failed = status.checks.filter((c) => !c.ok);
  if (failed.length) {
    const otherGroups = Object.keys(validated.dependency_setups).filter(
      (g) => g !== dependencyGroup,
    );
    if (
      dependencyGroup &&
      failed.every((c) => otherGroups.some((g) => c.name.startsWith(g + ' / ')))
    )
      return { ...status, valid: false };
    throw new UserError(
      '構築後のツールの版が環境定義と一致しません: ' +
        failed.map((c) => `${c.name}: ${c.actual}`).join('\n'),
    );
  }
  if ((await config.environmentHash()) !== revision)
    throw new UserError('適用中に環境定義が変わりました');
  store.set('environment.applied', revision);
  store.set('environment.applied_at', now());
  store.event(null, 'environment', 'VM の環境定義を適用しました');
  return { ...status, applied: revision, valid: true };
}

export async function profileEnvironment(
  config: Config,
  name?: string,
): Promise<Record<string, string>> {
  if (!name) return {};
  const env = await configYaml(
    inside(path.join(config.root, 'config'), config.value.environment.definition),
  );
  const profile = env.profiles?.[name];
  if (!profile) throw new UserError(`環境プロファイルがありません: ${name}`);
  const values: Record<string, string> = { ...profile.env };
  if (profile.path?.length)
    values.PATH =
      profile.path
        .map((p: string) => (path.isAbsolute(p) ? p : inside(config.root, p)))
        .join(path.delimiter) +
      path.delimiter +
      process.env.PATH;
  return values;
}
