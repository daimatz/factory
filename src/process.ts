import { spawn } from 'node:child_process';
import { mkdir, open, readFile, unlink } from 'node:fs/promises';
import { mkdirSync, writeFileSync, readFileSync, unlinkSync } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { StringDecoder } from 'node:string_decoder';
import path from 'node:path';
import { atomicWrite, errorMessage, processEnv, redact, redactPartial, UserError } from './util.js';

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
async function processTree(
  pid: number,
  remaining = { count: 64 },
): Promise<{ pid: number; name: string; state: string }[]> {
  if (process.platform !== 'linux' || remaining.count-- <= 0) return [];
  try {
    const stat = await readFile(`/proc/${pid}/stat`, 'utf8');
    const end = stat.lastIndexOf(')');
    const result = [
      {
        pid,
        name: stat.slice(stat.indexOf('(') + 1, end),
        state: stat.slice(end + 2).split(' ')[0]!,
      },
    ];
    const children = await readFile(`/proc/${pid}/task/${pid}/children`, 'utf8').catch(() => '');
    for (const child of children.trim().split(/\s+/).filter(Boolean))
      result.push(...(await processTree(Number(child), remaining)));
    return result;
  } catch {
    return [];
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
    // Keep the controlling terminal for sudo authentication, but close command stdin.
    // Installers must not inherit readline's terminal and wait for hidden input.
    terminal?: boolean;
    progress?: string;
  } = {},
): Promise<ProcessResult> {
  if (options.signal?.aborted) throw new UserError('処理は停止されました');
  if (options.log) await atomicWrite(options.log, '');
  const started = Date.now();
  const child = spawn(argv[0]!, argv.slice(1), {
    cwd: options.cwd,
    env: options.env ?? processEnv(),
    stdio: ['pipe', 'pipe', 'pipe'],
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
  const outDecoder = new StringDecoder('utf8'),
    errDecoder = new StringDecoder('utf8');
  let outputVersion = 0,
    loggedVersion = 0;
  let latestKind: 'out' | 'err' = 'out';
  let logWrite: Promise<void> | undefined, logError: unknown;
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
    if (kind === 'out') stdout += outDecoder.write(data);
    else stderr += errDecoder.write(data);
    latestKind = kind;
    outputVersion++;
  };
  child.stdout!.on('data', (data) => collect('out', data));
  child.stderr!.on('data', (data) => collect('err', data));
  child.stdin?.on('error', () => {});
  child.stdin?.end(options.input);
  const liveLog = options.log
    ? setInterval(() => {
        if (logWrite || loggedVersion === outputVersion) return;
        loggedVersion = outputVersion;
        logWrite = atomicWrite(options.log!, redactPartial(stdout) + '\n' + redactPartial(stderr))
          .catch((error) => {
            logError = error;
            stop();
          })
          .finally(() => {
            logWrite = undefined;
          });
      }, 1000)
    : undefined;
  let checking = false,
    finished = false,
    stoppedBefore = '',
    lastProgress = started;
  const progress = options.progress
    ? setInterval(async () => {
        if (checking || !child.pid) return;
        checking = true;
        try {
          const tree = await processTree(child.pid);
          if (finished) return;
          const stopped = tree.filter((p) => p.state === 'T' || p.state === 't');
          const state = stopped.map((p) => `${p.pid}:${p.name}`).join(', ');
          if (state !== stoppedBefore || Date.now() - lastProgress >= 10000) {
            lastProgress = Date.now();
            const elapsed = Math.floor((Date.now() - started) / 1000);
            process.stdout.write(
              `${options.progress}: ${state ? `シグナルによる停止状態 (${state})` : `実行中 (PID ${child.pid})`}、経過 ${elapsed}秒 / 上限 ${options.timeout ?? 600}秒${options.log ? `、ログ: ${options.log}` : ''}\n`,
            );
            if (stoppedBefore && !state)
              process.stdout.write(`${options.progress}: 停止状態が解除されました。\n`);
            const latest = redactPartial(latestKind === 'err' ? stderr : stdout)
              .trim()
              .split(/[\r\n]/)
              .at(-1);
            if (latest) process.stdout.write(`最新出力: ${latest.slice(-240)}\n`);
            stoppedBefore = state;
          }
        } catch {
          // Progress reporting must not change the outcome of the running command.
        } finally {
          checking = false;
        }
      }, 1000)
    : undefined;
  let code = 130,
    processError: unknown;
  try {
    code = await new Promise<number>((resolve, reject) => {
      child.on('error', reject);
      child.on('close', (c) => resolve(c ?? 130));
    });
  } catch (error) {
    processError = error;
    stderr += errorMessage(error);
  } finally {
    finished = true;
    clearTimeout(timer);
    clearTimeout(kill);
    clearInterval(liveLog);
    clearInterval(progress);
    await logWrite;
    options.signal?.removeEventListener('abort', stop);
    if (processFile)
      try {
        unlinkSync(processFile);
      } catch {}
  }
  stdout += outDecoder.end();
  stderr += errDecoder.end();
  if (timeout) stderr += `\n実行時間の上限に達しました (${options.timeout ?? 600}秒)`;
  if (overflow) stderr += '\n出力上限に達しました';
  if (options.log) {
    await atomicWrite(options.log, redactPartial(stdout) + '\n' + redactPartial(stderr));
  }
  if (logError) throw logError;
  if (processError) throw processError;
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
