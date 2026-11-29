import { minimatch } from 'minimatch';
import { Task, FileChange, Phase } from './types.js';
import { hash } from './util.js';

export function reviewRequirementMet(task: Task, phase: Phase): boolean {
  const revision = task[phase],
    review = revision.review;
  if (
    !review ||
    !revision.sha ||
    review.sha !== revision.sha ||
    review.inputHash !== task.inputHash ||
    review.baseSha !== revision.baseSha
  )
    return false;
  if (phase === 'design') return true;
  return (
    !review.design_changed &&
    review.questions.length === 0 &&
    review.acceptance.length > 0 &&
    review.acceptance.every((c) => c.passed && c.evidence.trim()) &&
    (!review.findings.some((f) => task.config.review.blocking_severities.includes(f.severity)) ||
      (revision.exception?.sha === revision.sha && revision.exception.reviewHash === hash(review)))
  );
}
export function approved(task: Task, phase: Phase): boolean {
  const rev = task[phase];
  return (
    !!rev.approval && rev.approval.sha === rev.sha && rev.approval.inputHash === task.inputHash
  );
}
export function autoMergeReasons(task: Task, files: FileChange[], environment: string): string[] {
  const { auto, human_required_paths } = task.config.merge,
    reasons: string[] = [];
  if (!auto.enabled) reasons.push('自動マージが無効です');
  if (!approved(task, 'design') || !task.design.mergedSha)
    reasons.push('設計の承認・マージが必要です');
  if (!reviewRequirementMet(task, 'implementation'))
    reasons.push('最新の AI レビューが完了していません');
  const review = task.implementation.review;
  if (!review || review.risk === 'unknown' || !auto.allowed_risks.includes(review.risk))
    reasons.push('変更リスクが自動マージの対象外です');
  if (!review?.acceptance.length || review.acceptance.some((c) => !c.passed || !c.evidence.trim()))
    reasons.push('受け入れ条件の検証結果が不足しています');
  const v = task.verification;
  if (
    !v?.passed ||
    v.sha !== task.implementation.sha ||
    v.baseSha !== task.implementation.baseSha ||
    v.environment !== environment ||
    !task.config.verification.required_commands.length
  )
    reasons.push('最新の環境・commit に対する検証が不足しています');
  if (task.implementation.exception) reasons.push('レビュー指摘に人間の例外判断があります');
  if (!files.length || files.length > auto.max_changed_files)
    reasons.push('変更ファイル数が条件外です');
  if (files.reduce((n, f) => n + f.additions + f.deletions, 0) > auto.max_changed_lines)
    reasons.push('差分行数が上限を超えています');
  for (const f of files) {
    for (const p of [f.filename, f.previous_filename].filter((v): v is string => !!v)) {
      if (!auto.allowed_paths.some((glob) => minimatch(p, glob, { dot: true })))
        reasons.push(`${p}: 自動マージの許可パス外です`);
      if (human_required_paths.some((glob) => minimatch(p, glob, { dot: true })))
        reasons.push(`${p}: 人間の承認が必要です`);
      // A broad docs/** allow-list must not silently allow scripts, symlinks, or binary files.
      if (!/\.(md|txt|rst)$/i.test(p)) reasons.push(`${p}: 通常の説明文以外の変更です`);
    }
    if (f.binary || f.patch === undefined)
      reasons.push(`${f.filename}: 差分を完全に評価できません`);
    if (
      (f.status !== 'removed' && f.mode !== '100644') ||
      (f.previousMode !== undefined && f.previousMode !== '100644')
    )
      reasons.push(`${f.filename}: 通常のテキストファイルではありません`);
  }
  if (task.issue.state !== 'open') reasons.push('Issue が close されています');
  return [...new Set(reasons)];
}
