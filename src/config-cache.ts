import { readFile, stat } from 'node:fs/promises';
import { parse } from 'yaml';

// Recheck metadata at every boundary, but only read/parse changed files. Never fall back
// to stale contents after an I/O error. Nanosecond timestamps and inode cover atomic saves.
const files = new Map<string, { fingerprint: string; text: string; value?: unknown }>();
async function fingerprint(file: string) {
  const s = await stat(file, { bigint: true });
  return `${s.dev}:${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`;
}
async function entry(file: string) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const before = await fingerprint(file);
    const old = files.get(file);
    if (old?.fingerprint === before) return old;
    const text = await readFile(file, 'utf8');
    if (before !== (await fingerprint(file))) continue;
    const next: { fingerprint: string; text: string; value?: unknown } = {
      fingerprint: before,
      text,
    };
    if (files.size >= 512) files.delete(files.keys().next().value!);
    files.set(file, next);
    return next;
  }
  throw Object.assign(new Error('設定ファイルが読み取り中に変更されました'), { code: 'EAGAIN' });
}
export async function configText(file: string): Promise<string> {
  return (await entry(file)).text;
}
export async function configYaml(file: string): Promise<any> {
  const cached = await entry(file);
  cached.value ??= parse(cached.text);
  return structuredClone(cached.value);
}
