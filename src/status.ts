import { stat } from 'node:fs/promises';
import path from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import type { Config } from './config.js';
import type { RecoveryState } from './recovery.js';
import { Store } from './store.js';
import { type State, type Task, terminal } from './types.js';
import { readOptional, redact } from './util.js';

const taskLabels: Record<State, string> = {
  queued: 'キュー',
  clarifying: '回答待ち',
  designing: '設計',
  design_reviewing: '設計レビュー',
  awaiting_design_approval: '設計承認待ち',
  design_merging: '設計マージ待ち',
  implementing: '実装',
  verifying: '検証',
  implementation_reviewing: '実装レビュー',
  awaiting_implementation_approval: '実装承認待ち',
  ready_to_merge: 'マージ待ち',
  merging: 'マージ',
  completed: '完了',
  paused: '個別停止',
  blocked: 'ブロック',
  rejected: '却下',
  cancelled: '取消',
};
const setupLabels: Record<RecoveryState, string> = {
  running: '導入処理中',
  investigating: '調査中',
  repairing: '修正案を作成中',
  awaiting_approval: '確認待ち',
  waiting_input: '回答・条件待ち',
  waiting_retry: '再試行待ち',
  exhausted: '復旧上限',
  cancelled: '中断',
  completed: '完了',
};
const approval = (t: Task) =>
  t.state === 'awaiting_design_approval' || t.state === 'awaiting_implementation_approval';
const stopped = (t: Task) => t.state === 'blocked' || t.state === 'paused';
const issue = (t: Task) => `${t.repo}#${t.issueNumber}`;
const oneLine = (value: string) =>
  stripVTControlCharacters(redact(value))
    .trim()
    .split(/[\r\n\u2028\u2029]/, 1)[0]!
    .slice(0, 140);

async function lockPid(file: string): Promise<number | undefined> {
  const pid = Number(await readOptional(file));
  if (!Number.isSafeInteger(pid) || pid < 2 || pid > 0x7fffffff) return;
  try {
    process.kill(pid, 0);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ESRCH') return;
    if (code !== 'EPERM') throw error;
  }
  if (process.platform === 'linux') {
    const info = await readOptional(`/proc/${pid}/stat`);
    if (!info || /^[ZX]/.test(info.slice(info.lastIndexOf(')') + 2))) return;
  }
  return pid;
}

export async function factoryStatus(config: Config): Promise<string> {
  const filename = path.join(config.dataDir, 'factory.sqlite');
  const hasDb = await stat(filename).then(
    () => true,
    (error) => {
      if (error.code === 'ENOENT') return false;
      throw error;
    },
  );
  const store = hasDb ? new Store(filename, { readOnly: true }) : undefined;
  try {
    const pid = await lockPid(path.join(config.dataDir, 'server.lock'));
    const paused = store?.get('paused', false) ?? false;
    const tasks = store?.tasks() ?? [];
    const open = tasks.filter((t) => !terminal.has(t.state));
    const activeId =
      pid && (store?.get('worker.heartbeat', 0) ?? 0) > Date.now() - 15000
        ? store?.get('worker.last', '')
        : undefined;
    const current = open.find((t) => t.id === activeId);
    const counts = [
      ['キュー', open.filter((t) => t.state === 'queued').length],
      [
        '工程途中',
        open.filter(
          (t) => t.state !== 'queued' && !stopped(t) && !approval(t) && t.state !== 'clarifying',
        ).length,
      ],
      ['承認待ち', open.filter(approval).length],
      ['回答待ち', open.filter((t) => t.state === 'clarifying').length],
      ['停止・ブロック', open.filter(stopped).length],
      ['完了', tasks.filter((t) => t.state === 'completed').length],
    ];
    const repositories = config.value.repositories.filter((r) => r.enabled);
    const lastSync = repositories
      .map((r) => store?.get('issues.updated:' + r.github, '') ?? '')
      .sort()
      .at(-1);
    const github = repositories.length ? lastSync || '記録なし' : '有効な repo なし';
    const discord = config.value.discord.enabled ? store?.get('discord.status', '未接続') : '無効';
    const lines = [
      `Factory: ${oneLine(config.value.project.name)}`,
      `サーバー: ${pid ? `起動中 (PID ${pid})` : '停止中'}`,
      `開発処理: ${paused ? '一時停止中' : pid ? '有効' : '起動待ち'}`,
      `ワーカー: ${current ? `${issue(current)}（${taskLabels[current.state]}）` : pid ? '実行中のタスクなし' : '停止中'}`,
      `GitHub 最終同期: ${github} / Discord${pid || !config.value.discord.enabled ? '' : ' 最終記録'}: ${oneLine(discord ?? '未接続')}`,
      `タスク: ${counts.map(([label, count]) => `${label} ${count}`).join(' / ')}`,
    ];
    const priority = (t: Task) =>
      t === current ? 0 : stopped(t) ? 1 : approval(t) || t.state === 'clarifying' ? 2 : 3;
    open.sort((a, b) => priority(a) - priority(b));
    for (const t of open.slice(0, 6)) {
      const reason =
        (stopped(t) || t.state === 'clarifying' || t.retry) && t.reason
          ? ` — ${oneLine(t.reason)}`
          : '';
      lines.push(`  [${taskLabels[t.state]}] ${issue(t)} ${oneLine(t.issue.title)}${reason}`);
    }
    if (open.length > 6)
      lines.push(`  他 ${open.length - 6} 件は factory task list で確認できます`);
    for (const repo of repositories) {
      const syncError = store?.get<string | null>('sync.error:' + repo.github, null);
      if (syncError) lines.push(`GitHub 同期エラー (${repo.alias}): ${oneLine(syncError)}`);
      const setup = store?.get<
        { state: RecoveryState; error?: string; retry?: { due: number } } | undefined
      >('setup.recovery:' + repo.alias, undefined);
      if (!setup) continue;
      const running = ['running', 'investigating', 'repairing', 'waiting_retry'].includes(
        setup.state,
      );
      const pid =
        running && (await lockPid(path.join(config.dataDir, `setup-recovery-${repo.alias}.lock`)));
      const label =
        running && !pid
          ? '中断（前回 ' + setupLabels[setup.state] + '）'
          : setupLabels[setup.state];
      const due =
        setup.state === 'waiting_retry' && setup.retry
          ? `（${new Date(setup.retry.due).toLocaleString('ja-JP')}）`
          : '';
      lines.push(
        `セットアップ (${repo.alias}): ${label}${due}${setup.error ? ' — ' + oneLine(setup.error) : ''}`,
      );
    }
    return lines.join('\n');
  } finally {
    store?.close();
  }
}
