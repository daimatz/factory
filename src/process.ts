import { spawn } from 'node:child_process';
import { mkdir, writeFile, open, readFile, unlink } from 'node:fs/promises';
import { mkdirSync, writeFileSync, readFileSync, unlinkSync } from 'node:fs';
import { readdir } from 'node:fs/promises';
import path from 'node:path';
import { processEnv, redact, UserError } from './util.js';

export interface ProcessResult {
  code: number;
  stdout: string;
  stderr: string;
  milliseconds: number;
}
function processStart(pid: number) {
  try {
    return readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ').slice(1).join(') ').split(' ')[19];
  } catch {
    return undefined;
  }
}
function bootId() {
  try {
    return readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
  } catch {
    return undefined;
  }
}
export async function stopInterruptedProcesses(logDir: string) {
  const files = await readdir(logDir, { recursive: true }).catch(() => []);
  for (const name of files.filter((name) => name.endsWith('.process.json'))) {
    const file = path.join(logDir, name),
      record = JSON.parse(await readFile(file, 'utf8'));
    if (
      Number.isInteger(record.pid) &&
      record.pid > 1 &&
      record.start &&
      record.boot === bootId() &&
      processStart(record.pid) === record.start
    ) {
      try {
        process.kill(
          record.detached === false ? record.pid : -record.pid,
          record.detached === false ? 'SIGTERM' : 'SIGKILL',
        );
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'ESRCH') throw e;
      }
    }
    await unlink(file);
  }
}
export async function run(
  argv: string[],
  options: {
    cwd?: string;
    env?: NodeJS.ProcessEnv;
    input?: string;
    timeout?: number;
    signal?: AbortSignal;
    log?: string;
    maxOutputBytes?: number;
    // Keep the controlling terminal for a sudo supervisor (which forwards signals).
    terminal?: boolean;
  } = {},
): Promise<ProcessResult> {
  if (options.signal?.aborted) throw new UserError('処理は停止されました');
  const started = Date.now();
  const child = spawn(argv[0]!, argv.slice(1), {
    cwd: options.cwd,
    env: options.env ?? processEnv(),
    stdio: [options.terminal ? 'inherit' : 'pipe', 'pipe', 'pipe'],
    detached: !options.terminal && process.platform !== 'win32',
  });
  const processFile = options.log ? options.log + '.process.json' : undefined;
  if (processFile && child.pid) {
    mkdirSync(path.dirname(processFile), { recursive: true });
    writeFileSync(
      processFile,
      JSON.stringify({
        pid: child.pid,
        start: processStart(child.pid),
        boot: bootId(),
        detached: !options.terminal,
      }),
      {
        mode: 0o600,
      },
    );
  }
  let stdout = '',
    stderr = '',
    timeout = false,
    overflow = false;
  let kill: NodeJS.Timeout | undefined;
  const stop = () => {
    if (child.pid) {
      try {
        process.kill(
          options.terminal || process.platform === 'win32' ? child.pid : -child.pid,
          'SIGTERM',
        );
      } catch {}
      if (!kill) {
        kill = setTimeout(() => {
          try {
            process.kill(
              options.terminal || process.platform === 'win32' ? child.pid! : -child.pid!,
              'SIGKILL',
            );
          } catch {}
        }, 1500);
        kill.unref();
      }
    }
  };
  const timer = setTimeout(
    () => {
      timeout = true;
      stop();
    },
    (options.timeout ?? 600) * 1000,
  );
  options.signal?.addEventListener('abort', stop, { once: true });
  let outputBytes = 0;
  const collect = (kind: 'out' | 'err', data: Buffer) => {
    outputBytes += data.length;
    if (outputBytes > (options.maxOutputBytes ?? 8 * 1024 * 1024)) {
      overflow = true;
      stop();
      return;
    }
    if (kind === 'out') stdout += data.toString();
    else stderr += data.toString();
  };
  child.stdout!.on('data', (data) => collect('out', data));
  child.stderr!.on('data', (data) => collect('err', data));
  child.stdin?.on('error', () => {});
  child.stdin?.end(options.input);
  let code: number;
  try {
    code = await new Promise<number>((resolve, reject) => {
      child.on('error', reject);
      child.on('close', (c) => resolve(c ?? 130));
    });
  } finally {
    clearTimeout(timer);
    clearTimeout(kill);
    options.signal?.removeEventListener('abort', stop);
    if (processFile)
      try {
        unlinkSync(processFile);
      } catch {}
  }
  if (timeout) stderr += '\n実行時間の上限に達しました';
  if (overflow) stderr += '\n出力上限に達しました';
  if (options.log) {
    await mkdir(path.dirname(options.log), { recursive: true });
    await writeFile(options.log, redact(stdout + '\n' + stderr), { mode: 0o600 });
  }
  if (options.signal?.aborted) throw new UserError('処理は停止されました');
  return {
    code: timeout || overflow ? 124 : code,
    stdout,
    stderr,
    milliseconds: Date.now() - started,
  };
}
export async function checked(
  argv: string[],
  options: Parameters<typeof run>[1] = {},
): Promise<string> {
  const result = await run(argv, options);
  if (result.code !== 0)
    throw new UserError(
      redact(`${argv[0]} が失敗しました (${result.code}): ${result.stderr.slice(-1500)}`),
    );
  return result.stdout.trim();
}

export async function lock(file: string): Promise<() => Promise<void>> {
  await mkdir(path.dirname(file), { recursive: true });
  for (let i = 0; i < 2; i++) {
    try {
      const fd = await open(file, 'wx', 0o600);
      await fd.writeFile(String(process.pid));
      await fd.close();
      return async () => {
        try {
          if ((await readFile(file, 'utf8')) === String(process.pid)) await unlink(file);
        } catch {}
      };
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
      let content: string;
      try {
        content = await readFile(file, 'utf8');
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === 'ENOENT') continue;
        throw e;
      }
      const pid = Number(content);
      if (!pid) throw new UserError(`実行ロックを確認してください: ${file}`);
      try {
        process.kill(pid, 0);
      } catch (c) {
        const code = (c as NodeJS.ErrnoException).code;
        if (code === 'ESRCH') {
          await unlink(file).catch((e) => {
            if (e.code !== 'ENOENT') throw e;
          });
          continue;
        }
        if (code !== 'EPERM') throw c;
      }
      throw new UserError('別の Factory 処理が実行中です');
    }
  }
  throw new UserError('実行ロックを取得できません');
}
