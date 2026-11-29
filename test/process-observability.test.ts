import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, writeFile, rm, stat, access } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { run } from '../src/process.js';

async function eventually<T>(read: () => Promise<T>, ready: (value: T) => boolean): Promise<T> {
  const due = Date.now() + 6000;
  while (Date.now() < due) {
    const value = await read();
    if (ready(value)) return value;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error('expected process observation did not arrive');
}

test('終了前にログを読め、分割された秘密値を伏せて UTF-8 出力を保持する', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'factory-live-log-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const key = 'FACTORY_TEST_STREAM_SECRET',
    previous = process.env[key];
  const secret = 'live-log-private-value-for-test';
  process.env[key] = secret;
  t.after(() => {
    if (previous === undefined) delete process.env[key];
    else process.env[key] = previous;
  });
  const log = path.join(dir, 'process.log'),
    gate = path.join(dir, 'continue');
  const controller = new AbortController();
  t.after(() => controller.abort());
  const running = run(
    [
      process.execPath,
      '-e',
      `
    const fs=require('node:fs');
    const secret=${JSON.stringify(secret)};
    process.stdout.write('started\\n'+secret.slice(0,12));
    const timer=setInterval(()=>{
      if(!fs.existsSync(${JSON.stringify(gate)})) return;
      clearInterval(timer);
      process.stdout.write(secret.slice(12)+'\\n');
      const bytes=Buffer.from('日本語');
      process.stdout.write(bytes.subarray(0,1));
      setTimeout(()=>process.stdout.write(bytes.subarray(1)),50);
    },20);
  `,
    ],
    { log, signal: controller.signal, timeout: 10 },
  );
  void running.catch(() => {});
  const snapshot = await eventually(
    () => readFile(log, 'utf8').catch(() => ''),
    (s) => s.includes('started'),
  );
  assert.match(snapshot, /REDACTED/);
  assert.ok(!snapshot.includes(secret.slice(0, 12)));
  assert.equal((await stat(log)).mode & 0o777, 0o600);
  await access(log + '.process.json');
  await writeFile(gate, 'continue');
  const result = await running;
  assert.equal(result.code, 0);
  assert.match(result.stdout, /日本語/);
  const final = await readFile(log, 'utf8');
  assert.ok(!final.includes(secret));
  assert.match(final, /日本語/);
  await assert.rejects(access(log + '.process.json'));
});

test('端末を維持する導入でも、親の開いた stdin を引き継がず EOF を渡す', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'factory-stdin-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'parent.mjs');
  await writeFile(
    file,
    `
    import {run} from ${JSON.stringify(new URL('../src/process.ts', import.meta.url).href)};
    const result=await run([process.execPath,'-e',"process.stdin.resume();process.stdin.on('end',()=>console.log('EOF'));"],{terminal:true,timeout:2});
    console.log(JSON.stringify(result));
    process.exit(result.code);
  `,
  );
  const child = spawn(process.execPath, ['--import', 'tsx', file], {
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  t.after(() => child.kill('SIGKILL'));
  let stdout = '',
    stderr = '';
  child.stdout.on('data', (chunk) => (stdout += chunk));
  child.stderr.on('data', (chunk) => (stderr += chunk));
  // Keep this input open, as the interactive Factory CLI does after approval.
  const [code] = await once(child, 'close');
  assert.equal(code, 0, stderr + stdout);
  assert.match(stdout, /EOF/);
});

test(
  '子孫の SIGSTOP を進捗に表示し、勝手に解除せず外部からの再開後に完了する',
  { skip: process.platform !== 'linux' },
  async (t) => {
    const dir = await mkdtemp(path.join(tmpdir(), 'factory-stopped-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const log = path.join(dir, 'process.log'),
      controller = new AbortController();
    t.after(() => controller.abort());
    const label = 'stopped-fixture';
    let progress = '';
    const original = process.stdout.write.bind(process.stdout);
    t.mock.method(process.stdout, 'write', (chunk: any, ...args: any[]) => {
      if (String(chunk).includes(label)) progress += chunk;
      return (original as any)(chunk, ...args);
    });
    const childScript = `console.log('descendant PID='+process.pid);process.kill(process.pid,'SIGSTOP');console.log('resumed');`;
    const running = run(
      [
        process.execPath,
        '-e',
        `
    require('node:child_process').spawn(process.execPath,['-e',${JSON.stringify(childScript)}],{stdio:'inherit'}).on('exit', code=>process.exit(code));
  `,
      ],
      { log, progress: label, signal: controller.signal, timeout: 10 },
    );
    void running.catch(() => {});
    const stopped = await eventually(
      async () => progress,
      (s) => s.includes('シグナルによる停止状態'),
    );
    const pid = Number(/\((\d+):/.exec(stopped)![1]);
    const record = JSON.parse(await readFile(log + '.process.json', 'utf8'));
    assert.notEqual(record.pid, pid); // Detect the stopped grandchild, not just the supervisor.
    assert.match(await readFile(`/proc/${pid}/status`, 'utf8'), /State:\s+T/);
    await eventually(
      () => readFile(log, 'utf8'),
      (value) => value.includes('descendant PID='),
    );
    process.kill(pid, 'SIGCONT');
    const result = await running;
    assert.equal(result.code, 0);
    assert.match(result.stdout, /resumed/);
  },
);

test('起動できないコマンドの原因も空ログにせず保存する', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'factory-spawn-log-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const log = path.join(dir, 'process.log');
  await assert.rejects(run([path.join(dir, 'missing')], { log }), { code: 'ENOENT' });
  assert.match(await readFile(log, 'utf8'), /ENOENT/);
});
