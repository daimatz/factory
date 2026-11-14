import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { parse, stringify } from 'yaml';
import { Config } from './config.js';
import { Store } from './store.js';
import { checked, lock, run } from './process.js';
import { atomicWrite, confined, errorMessage, inside, now, UserError } from './util.js';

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
    env.inventory ??= {};
    env.inventory.packages = packages;
    env.inventory.package_set = true;
    env.bootstrap ??= [];
    if (!env.bootstrap.includes('bootstrap/05-packages.sh'))
      env.bootstrap.unshift('bootstrap/05-packages.sh');
    const quote = (s: string) => "'" + s.replaceAll("'", "'\\''") + "'";
    const script = [
      '#!/bin/sh',
      'set -eu',
      '# apt 配布元に固定版が存在しない場合は停止します。必要な配布元・アーカイブも別途保存してください。',
      'factory_sudo=',
      'if [ "$(id -u)" -ne 0 ]; then factory_sudo="sudo -n"; fi',
      '$factory_sudo apt-get update',
      `$factory_sudo apt-get install --yes --no-install-recommends ${packages.map((p) => quote(p.name + '=' + p.version)).join(' ')}\n`,
    ].join('\n');
    await atomicWrite(path.join(config.root, 'config/bootstrap/05-packages.sh'), script, 0o700);
    await atomicWrite(file, stringify(env));
    store.event(
      null,
      'environment',
      '導入済み Debian パッケージと固定版の導入手順を記録しました。env apply で検証してください',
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
export async function environmentStatus(config: Config, store: Store): Promise<EnvironmentStatus> {
  const definition = await config.environmentHash(),
    applied = store.get<string | undefined>('environment.applied', undefined);
  const env = parse(
    await readFile(
      inside(path.join(config.root, 'config'), config.value.environment.definition),
      'utf8',
    ),
  );
  const checks: EnvironmentStatus['checks'] = [];
  for (const item of env.inventory?.tools ?? []) {
    try {
      const actual = await checked(item.argv, { cwd: config.root, timeout: 15 });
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
    const os = await readFile('/etc/os-release', 'utf8');
    checks.push({ name: 'OS', expected: env.base.os, actual: os, ok: os === env.base.os });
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
    const env = parse(
      await readFile(
        inside(path.join(config.root, 'config'), config.value.environment.definition),
        'utf8',
      ),
    );
    const revision = await config.environmentHash();
    if (JSON.stringify(env).match(/<[^>]+>/)) throw new UserError('環境定義に未入力の値があります');
    for (const script of env.bootstrap ?? []) {
      const filename = await confined(path.join(config.root, 'config'), script),
        id = store.run(null, 'environment', { script, revision });
      const result = await run(['sh', filename], {
        cwd: config.root,
        timeout: 1800,
        log: path.join(config.dataDir, 'logs', `environment-${id}.log`),
      });
      store.finishRun(id, result.code === 0 ? 'completed' : 'failed', {
        script,
        revision,
        code: result.code,
      });
      if (result.code !== 0) throw new UserError(`環境構築に失敗しました: ${script}`);
    }
    const status = await environmentStatus(config, store);
    if (status.checks.some((c) => !c.ok))
      throw new UserError('構築後のツールの版が環境定義と一致しません');
    if ((await config.environmentHash()) !== revision)
      throw new UserError('適用中に環境定義が変わりました');
    store.set('environment.applied', revision);
    store.set('environment.applied_at', now());
    store.event(null, 'environment', 'VM の環境定義を適用しました');
    if (!wasPaused) store.set('paused', false);
    return environmentStatus(config, store);
  } finally {
    await unlock();
  }
}

export async function profileEnvironment(
  config: Config,
  name?: string,
): Promise<Record<string, string>> {
  if (!name) return {};
  const env = parse(
    await readFile(
      inside(path.join(config.root, 'config'), config.value.environment.definition),
      'utf8',
    ),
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
