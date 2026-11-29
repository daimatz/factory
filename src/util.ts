import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, writeFile, realpath } from 'node:fs/promises';
import path from 'node:path';

export const now = () => new Date().toISOString();
export const uid = () => randomUUID();
export const hash = (value: unknown) =>
  createHash('sha256')
    .update(typeof value === 'string' ? value : JSON.stringify(value))
    .digest('hex');
export const errorMessage = (e: unknown) => (e instanceof Error ? e.message : String(e));
export class UserError extends Error {
  constructor(
    message: string,
    public statusCode = 400,
  ) {
    super(message);
  }
}
export function inside(root: string, child: string): string {
  const result = path.resolve(root, child);
  if (result !== path.resolve(root) && !result.startsWith(path.resolve(root) + path.sep))
    throw new UserError(`パスが作業ディレクトリの外です: ${child}`);
  return result;
}
export async function confined(root: string, child: string): Promise<string> {
  const value = inside(root, child);
  const resolved = await realpath(value);
  inside(await realpath(root), resolved);
  return value;
}
export async function atomicWrite(file: string, text: string, mode = 0o600): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${uid()}.tmp`;
  await writeFile(tmp, text, { mode });
  await rename(tmp, file);
}
export async function readOptional(file: string): Promise<string | undefined> {
  try {
    return await readFile(file, 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw e;
  }
}
export function redact(text: string): string {
  let value = text.replace(/(?:gh[pousr]_[\w]+|github_pat_[\w]+)/g, '[REDACTED]');
  for (const [name, secret] of Object.entries(process.env)) {
    if (/TOKEN|SECRET|PASSWORD|API_KEY|PRIVATE_KEY/.test(name) && secret && secret.length >= 8)
      value = value.split(secret).join('[REDACTED]');
  }
  return value.replace(/(https?:\/\/)[^/\s@]+:[^/\s@]+@/g, '$1[REDACTED]@');
}
// Live snapshots may end halfway through a secret; do not publish that prefix
// while waiting for the rest of the process output.
export function redactPartial(text: string): string {
  let value = redact(text);
  for (const [name, secret] of Object.entries(process.env)) {
    if (!/TOKEN|SECRET|PASSWORD|API_KEY|PRIVATE_KEY/.test(name) || !secret || secret.length < 8)
      continue;
    for (let n = Math.min(value.length, secret.length - 1); n > 0; n--) {
      if (value.endsWith(secret.slice(0, n))) {
        value = value.slice(0, -n) + '[REDACTED]';
        break;
      }
    }
  }
  return value.replace(/https?:\/\/[^/\s@]*:[^/\s@]*$/, '[REDACTED URL]');
}
export function processEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const result = { ...process.env };
  for (const name of Object.keys(result))
    if (/TOKEN|SECRET|PASSWORD|API_KEY|PRIVATE_KEY|^GIT_CONFIG|^GIT_ASKPASS/.test(name))
      delete result[name];
  return { ...result, ...extra };
}
export const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
