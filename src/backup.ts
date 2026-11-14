import { mkdir, readdir, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import * as tar from 'tar';
import { Config } from './config.js';
import { Store } from './store.js';
import { lock } from './process.js';
import { inside, now, sleep, UserError } from './util.js';

const secretName = (name: string) =>
  !name.endsWith('.example') &&
  /^\.env(?:\.|$)|^secrets(?:\.env|$)|\.(pem|key)$/.test(path.basename(name));
export async function backup(config: Config, store: Store, output: string): Promise<void> {
  const destination = path.resolve(output);
  if (destination.startsWith(config.root + path.sep))
    throw new UserError('バックアップ先は Factory ルート外にしてください');
  const unlock = await lock(path.join(config.dataDir, 'maintenance.lock'));
  store.set('paused', true);
  const snapshot = path.join(config.dataDir, 'factory.backup.sqlite');
  try {
    for (let i = 0; i < 200 && store.get<number>('worker.heartbeat', 0) > Date.now() - 15000; i++)
      await sleep(100);
    if (store.get<number>('worker.heartbeat', 0) > Date.now() - 15000)
      throw new UserError('実行中の処理が停止していません。停止後に再実行してください');
    await rm(snapshot, { force: true });
    store.exportSnapshot(snapshot);
    await mkdir(path.dirname(destination), { recursive: true });
    const entries = ['config', config.value.server.data_dir, config.value.server.workspaces_dir];
    await tar.c(
      {
        file: destination,
        cwd: config.root,
        gzip: true,
        portable: true,
        noMtime: false,
        filter: (name, entry) => {
          const normalized = name.replace(/\\/g, '/');
          if (normalized.split('/').some(secretName)) return false;
          if (
            /(?:^|\/)factory\.sqlite(?:-wal|-shm)?$/.test(normalized) ||
            /\.(lock|tmp)$/.test(normalized)
          )
            return false;
          if (
            normalized
              .split('/')
              .some((p) => ['node_modules', '.venv', '__pycache__', '.cache'].includes(p))
          )
            return false;
          return true;
        },
      },
      entries,
    );
    store.set('backup.last', { at: now(), file: destination });
    store.event(null, 'backup', 'バックアップを作成しました。自動実行は停止中です');
  } finally {
    await rm(snapshot, { force: true });
    await unlock();
  }
}
export async function restore(root: string, archive: string): Promise<void> {
  await mkdir(root, { recursive: true });
  if ((await readdir(root)).length)
    throw new UserError('復元先は空のディレクトリを指定してください');
  const invalid: string[] = [];
  let count = 0,
    size = 0;
  await tar.t({
    file: path.resolve(archive),
    onReadEntry: (entry) => {
      const name = entry.path.replace(/\\/g, '/');
      count++;
      size += entry.size;
      try {
        if (
          path.isAbsolute(name) ||
          !['config', 'data', 'workspaces'].includes(name.split('/')[0] ?? '')
        )
          throw new Error();
        inside(root, name);
        if (name.split('/').some(secretName)) throw new Error();
        if (
          ![
            'File',
            'Directory',
            'SymbolicLink',
            'Link',
            'ExtendedHeader',
            'GlobalExtendedHeader',
          ].includes(entry.type)
        )
          throw new Error();
        if (entry.type === 'SymbolicLink')
          inside(root, path.resolve(root, path.dirname(name), entry.linkpath ?? ''));
        if (entry.type === 'Link') inside(root, entry.linkpath ?? '');
        if (path.isAbsolute(entry.linkpath ?? '')) throw new Error();
      } catch {
        invalid.push(name);
      }
    },
  });
  if (invalid.length || count > 200000 || size > 20 * 1024 ** 3)
    throw new UserError(
      'バックアップに復元できないパス・容量が含まれています: ' + invalid.slice(0, 3).join(', '),
    );
  await tar.x({ file: path.resolve(archive), cwd: root, strict: true, preservePaths: false });
  const config = await Config.load(root),
    snapshot = path.join(config.dataDir, 'factory.backup.sqlite');
  await rename(snapshot, path.join(config.dataDir, 'factory.sqlite'));
  const store = new Store(path.join(config.dataDir, 'factory.sqlite'));
  try {
    store.set('paused', true);
    store.set('worker.heartbeat', 0);
    store.set('environment.applied', null);
    for (const task of store.tasks())
      store.change(task.id, (t) => {
        delete t.verification;
        delete t.implementation.approval;
        t.generation++;
        if (!['completed', 'cancelled', 'rejected'].includes(t.state)) {
          t.previousState = t.design.mergedSha
            ? t.implementation.pr
              ? 'verifying'
              : 'implementing'
            : t.design.pr
              ? 'design_reviewing'
              : 'designing';
          t.state = 'paused';
          t.reason = 'VM 復元後の再検証を待っています';
        }
      });
    store.event(
      null,
      'restore',
      'バックアップを復元しました。認証情報を戻し、setup --restore と env apply を実行してください',
    );
  } finally {
    store.close();
  }
}
