import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { writeFile, readFile } from 'node:fs/promises';
import { fixture, advance, approve, result } from './helpers.js';
import { issueInputHash } from '../src/service.js';
import { repoSchema } from '../src/config.js';

test('Issue → 設計 PR → 人間承認 → 実装 PR → 検証・レビュー → マージを実際の git で通す', async (t) => {
  const f = await fixture();
  t.after(() => f.close());
  const task = await f.service.start('web#1');
  assert.equal((await f.service.start(task.issue.html_url)).id, task.id);
  const draft = await advance(f, task.id, 'design_reviewing');
  assert.equal(f.github.pullValues[0]!.draft, true);
  f.github.approvals.set(draft.design.pr!, {
    actor: 'early',
    sha: draft.design.sha!,
    at: '2000-01-01T00:00:00.000Z',
  });
  let current = await advance(f, task.id, 'awaiting_design_approval');
  assert.equal(f.github.pullValues[0]!.draft, false);
  assert.equal(f.agent.calls.length, 2);
  assert.ok(!f.github.createdBodies[0]!.includes('Closes'));
  assert.equal(f.github.issueValue.state, 'open');
  await f.engine.step(current, new AbortController().signal);
  assert.equal(f.store.task(task.id).state, 'awaiting_design_approval');
  assert.ok(!f.agent.calls.some((c) => c.phase === 'implementation'));
  await approve(f, current);
  await advance(f, task.id, 'implementation_reviewing');
  assert.equal(f.github.pullValues[1]!.draft, true);
  current = await advance(f, task.id, 'awaiting_implementation_approval');
  assert.equal(f.github.pullValues[1]!.draft, false);
  assert.ok(current.design.mergedSha);
  assert.ok(current.verification?.passed);
  assert.equal(f.github.issueValue.state, 'open');
  assert.match(f.github.createdBodies[1]!, /Closes acme\/web#1/);
  await approve(f, current);
  await advance(f, task.id, 'completed');
  await f.service.syncProgress(task.id);
  assert.equal(f.github.issueValue.state, 'closed');
  assert.equal(f.github.mergeCalls.length, 2);
  assert.equal(f.github.pullValues.length, 2);
  assert.equal(f.github.reports.length, 2);
  assert.deepEqual(
    new Set(
      f.github.statusValues
        .filter((s) => s.context === 'factory/design-approval')
        .map((s) => s.sha),
    ),
    new Set([f.github.mergeCalls[0].sha]),
  );
  assert.deepEqual(
    f.github.statusValues
      .filter((s) => s.context === 'factory/implementation-approval')
      .map((s) => s.sha),
    [f.github.mergeCalls[1].sha],
  );
  assert.ok(f.store.events(task.id).filter((e) => e.kind === 'approval').length === 2);
});
test('許可された README 変更は設計承認後、実装承認なしで自動マージする', async (t) => {
  const f = await fixture();
  t.after(() => f.close());
  const repo = f.config.value.repositories[0]!,
    rc = await f.config.repoConfig(repo);
  rc.merge.auto.enabled = true;
  await f.config.saveRepo(repo, rc);
  const task = await f.service.start('web#1');
  await approve(f, await advance(f, task.id, 'awaiting_design_approval'));
  const current = await advance(f, task.id, 'completed');
  assert.equal(current.implementation.approval, undefined);
  assert.equal(f.github.mergeCalls.length, 2);
});
test('古い承認・PR 更新・Issue 変更は進行を止めて設計を再評価する', async (t) => {
  const f = await fixture();
  t.after(() => f.close());
  const task = await f.service.start('web#1'),
    current = await advance(f, task.id, 'awaiting_design_approval');
  await assert.rejects(
    f.service.action(task.id, 'approve', {
      actor: 'human',
      sha: 'old',
      inputHash: current.inputHash,
    }),
    /GitHub の設計 PR/,
  );
  f.github.issueValue.body = '新しい仕様です';
  await assert.rejects(approve(f, current));
  assert.equal(f.store.task(task.id).state, 'designing');
  assert.equal(f.github.mergeCalls.length, 0);
  const revised = await advance(f, task.id, 'awaiting_design_approval');
  await approve(f, revised);
  const workspace = path.join(f.config.workspacesDir, revised.design.workspace);
  await writeFile(
    path.join(workspace, revised.config.design.directory, revised.id + '.md'),
    '# Human edit\n' + '変更した設計内容。'.repeat(50),
  );
  await f.git.commit(workspace, 'human update');
  await f.git.push(workspace, revised.design.branch);
  await f.engine.step(f.store.task(task.id), new AbortController().signal);
  assert.equal(f.store.task(task.id).state, 'design_reviewing');
  assert.equal(f.store.task(task.id).design.approval, undefined);
  assert.equal(f.github.mergeCalls.length, 0);
});
test('AI 実行中に取消した場合、古い結果を push しない', async (t) => {
  const f = await fixture();
  t.after(() => f.close());
  const task = await f.service.start('web#1');
  await advance(f, task.id, 'designing');
  f.agent.hook = async () => {
    await f.service.action(task.id, 'cancel', { actor: 'human' });
    return undefined;
  };
  await f.engine.tick();
  assert.equal(f.store.task(task.id).state, 'cancelled');
  assert.equal(f.github.pullValues.length, 0);
  assert.equal(f.github.mergeCalls.length, 0);
});
test('Issue 作成の応答喪失と再送を照合し二重登録しない', async (t) => {
  const f = await fixture();
  t.after(() => f.close());
  f.github.lostCreate = true;
  const first = await f.service.create('web', '依頼', '本文', 'web:test', 'request1');
  assert.ok(first.pending);
  const second = await f.service.create('web', '依頼', '本文', 'web:test', 'request1');
  assert.ok(second.task);
  assert.equal(f.github.createdIssues, 1);
  assert.equal(f.store.tasks().length, 1);
  await f.service.reply(second.task.id, '補足', 'human', 'reply1');
  await f.service.reply(second.task.id, '補足', 'human', 'reply1');
  assert.equal(f.github.commentValues.filter((c) => c.key === 'reply:reply1').length, 1);
});
test('進捗コメント・ラベルを要件変更として取り込まない', async (t) => {
  const f = await fixture();
  t.after(() => f.close());
  const task = await f.service.start('web#1');
  await f.service.syncProgress(task.id);
  await f.service.refresh(task.id);
  assert.equal(f.store.task(task.id).inputHash, task.inputHash);
  assert.equal(f.store.task(task.id).generation, 0);
  assert.equal(
    issueInputHash(task.issue, []),
    issueInputHash(
      { ...task.issue, labels: [{ name: 'anything' }] },
      [
        {
          id: 1,
          body: '<!-- factory:internal:test --> message',
          updated_at: '',
          user: { login: 'factory' },
        },
      ],
      [1],
    ),
  );
});

test('人間のコメント内の Factory マーカーを理由に要件を無視しない', async (t) => {
  const f = await fixture();
  t.after(() => f.close());
  const task = await f.service.start('web#1');
  f.github.commentValues.push({
    id: 99,
    body: '追加要件 <!-- factory:internal:copied -->',
    user: { login: 'human' },
    updated_at: '',
  });
  const changed = await f.service.refresh(task.id);
  assert.notEqual(changed.inputHash, task.inputHash);
  assert.equal(changed.state, 'designing');
});
test('重大な AI 指摘がある設計も一度のレビューで人間に渡し、承認後に実装へ進む', async (t) => {
  const f = await fixture();
  t.after(() => f.close());
  f.agent.hook = async (input) =>
    input.review && input.phase === 'design'
      ? {
          ...result,
          findings: [{ severity: 'high', file: 'README.md', line: 1, message: '要件が不足' }],
          design_changed: true,
        }
      : undefined;
  const task = await f.service.start('web#1');
  const current = await advance(f, task.id, 'awaiting_design_approval');
  f.github.checkFailures = async () => ['設計 CI が失敗'];
  await f.engine.step(current, new AbortController().signal);
  assert.equal(current.design.reviewRepair, undefined);
  assert.match(f.github.reports[0]!.body, /要件が不足/);
  assert.equal(f.github.pullValues[0]?.draft, false);
  assert.equal(f.github.pullValues.length, 1);
  assert.equal(f.agent.calls.length, 2);
  assert.equal(f.store.task(task.id).state, 'awaiting_design_approval');
  assert.equal(f.github.mergeCalls.length, 0);
  await approve(f, current);
  f.github.gateAllowed = false;
  await f.engine.step(f.store.task(task.id), new AbortController().signal);
  assert.equal(f.store.task(task.id).state, 'design_merging');
  assert.equal(f.github.mergeCalls.length, 0);
  f.github.gateAllowed = true;
  await advance(f, task.id, 'implementing');
  assert.equal(f.github.mergeCalls.length, 1);
});

test('設計レビューの掲載に失敗しても同じレビューを再利用する', async (t) => {
  const f = await fixture();
  t.after(f.close);
  const task = await f.service.start('web#1');
  const draft = await advance(f, task.id, 'design_reviewing');
  const publish = f.github.reviewReport.bind(f.github);
  f.github.reviewReport = async () => {
    throw new Error('publication failed');
  };
  await assert.rejects(f.engine.step(draft, new AbortController().signal), /publication failed/);
  assert.ok(f.store.task(task.id).design.review);
  assert.equal(f.github.pullValues[0]?.draft, true);
  f.github.reviewReport = publish;
  await advance(f, task.id, 'awaiting_design_approval');
  assert.equal(f.agent.calls.length, 2);
  assert.equal(f.github.reports.length, 1);
});

test('旧版で AI の差し戻しを待っていた設計はその版のまま人間に渡す', async (t) => {
  const f = await fixture();
  t.after(f.close);
  const task = await f.service.start('web#1');
  const draft = await advance(f, task.id, 'design_reviewing');
  f.store.change(task.id, (t) => {
    t.state = 'designing';
    t.design.review = {
      ...result,
      sha: draft.design.sha!,
      baseSha: draft.design.baseSha,
      inputHash: t.inputHash,
    };
    t.design.reviewRepair = {
      sha: draft.design.sha!,
      tree: 'old-tree',
      inputHash: t.inputHash,
      blockers: ['旧版の指摘'],
      stalled: 1,
    };
  });
  const handedOff = await advance(f, task.id, 'awaiting_design_approval');
  assert.equal(handedOff.design.sha, draft.design.sha);
  assert.equal(f.agent.calls.length, 1);
  assert.equal(f.github.pullValues[0]?.draft, false);
});

test('修正で前の指摘が解消された間は、3 回を超えても同じ Draft PR を改善する', async (t) => {
  const f = await fixture();
  t.after(f.close);
  let reviews = 0;
  f.agent.hook = async (input) => {
    if (!input.review || input.phase !== 'implementation') return;
    const ordinal = ++reviews;
    if (ordinal === 5) return result;
    const previous = input.task.implementation.reviewRepair;
    if (ordinal > 1) {
      assert.equal(previous?.stalled, 0);
      assert.match(previous!.blockers[0]!, new RegExp(`指摘 ${ordinal - 1}$`));
    }
    return {
      ...result,
      findings: [{ severity: 'high', file: input.designPath, line: 1, message: `指摘 ${ordinal}` }],
      ...(previous
        ? { resolved_blockers: [{ id: 1, evidence: `${input.designPath}: 修正済み` }] }
        : {}),
    };
  };
  const task = await f.service.start('web#1');
  await approve(f, await advance(f, task.id, 'awaiting_design_approval'));
  await advance(f, task.id, 'implementing');
  const approvedVersion = await advance(f, task.id, 'awaiting_implementation_approval');
  assert.equal(reviews, 5);
  assert.equal(f.github.pullValues.length, 2);
  assert.equal(approvedVersion.implementation.approval, undefined);
});

test('同じ指摘が残る修正を上限で止め、再開時に進展をあらためて評価する', async (t) => {
  const f = await fixture();
  t.after(f.close);
  let reviews = 0;
  f.agent.hook = async (input) => {
    if (!input.review || input.phase !== 'implementation') return;
    if (++reviews === 5) return result;
    return {
      ...result,
      findings: [
        { severity: 'high', file: input.designPath, line: reviews, message: '復旧条件が不足' },
      ],
      resolved_blockers: [{ id: 1, evidence: '設計書を更新しました' }],
    };
  };
  const task = await f.service.start('web#1');
  await approve(f, await advance(f, task.id, 'awaiting_design_approval'));
  await advance(f, task.id, 'implementing');
  const blocked = await advance(f, task.id, 'blocked');
  assert.equal(reviews, 4);
  assert.equal(blocked.implementation.reviewRepair?.stalled, 3);
  assert.match(blocked.reason, /指摘の解消を確認できませんでした/);
  assert.equal(f.github.pullValues[1]?.draft, true);
  const resumed = await f.service.action(task.id, 'resume', { actor: 'human' });
  assert.equal(resumed.implementation.reviewRepair, undefined);
  await advance(f, task.id, 'awaiting_implementation_approval');
  assert.equal(f.github.pullValues.length, 2);
});

test('Issue の close は取消、reopen は確認待ちに戻す', async (t) => {
  const f = await fixture();
  t.after(() => f.close());
  const task = await f.service.start('web#1');
  f.github.issueValue.state = 'closed';
  assert.equal((await f.service.refresh(task.id)).state, 'cancelled');
  f.github.issueValue.state = 'open';
  assert.equal((await f.service.refresh(task.id)).state, 'paused');
  await f.service.syncProgress(task.id);
  assert.equal(f.github.issueValue.state, 'open');
  await f.service.action(task.id, 'resume', { actor: 'human' });
  assert.equal(f.store.task(task.id).state, 'designing');
});
test('GitHub の必須条件が不足している間は承認済みでもマージしない', async (t) => {
  const f = await fixture();
  t.after(() => f.close());
  const task = await f.service.start('web#1');
  await approve(f, await advance(f, task.id, 'awaiting_design_approval'));
  f.github.gateAllowed = false;
  await f.engine.step(f.store.task(task.id), new AbortController().signal);
  assert.equal(f.github.mergeCalls.length, 0);
  assert.equal(f.store.task(task.id).state, 'design_merging');
  assert.match(f.store.task(task.id).reason, /CI pending/);
});
test('旧予算上限で停止した Task を既存設定のまま再開して設計とレビューを続ける', async (t) => {
  const f = await fixture();
  t.after(() => f.close());
  const repo = f.config.value.repositories[0]!,
    rc = await f.config.repoConfig(repo);
  assert.doesNotMatch(
    await readFile(path.join(f.root, 'config', repo.config), 'utf8'),
    /max_ai_cost_usd_per_task/,
  );
  assert.doesNotMatch(
    await readFile(path.join(f.root, 'config/factory.yaml'), 'utf8'),
    /max_cost_usd/,
  );
  rc.limits.max_ai_cost_usd_per_task = 1;
  f.config.value.ai.profiles.author!.max_cost_usd = 12;
  await f.config.save();
  await f.config.saveRepo(repo, rc);
  const task = await f.service.start('web#1');
  f.store.change(task.id, (current) => {
    current.state = 'blocked';
    current.previousState = 'designing';
    current.reason = 'AI 予算の上限に達しました（プロファイル単価による予約）';
    current.costUsd = 10;
  });
  const resumed = await f.service.action(task.id, 'resume', { actor: 'human' });
  assert.equal(resumed.configHash, task.configHash);
  assert.equal(resumed.runtimeHash, task.runtimeHash);
  assert.equal(resumed.design.number, task.design.number);
  const reviewed = await advance(f, task.id, 'awaiting_design_approval');
  assert.ok(reviewed.design.pr);
  assert.equal(f.agent.calls.length, 2);
  assert.equal(reviewed.costUsd, 10);
  assert.ok(f.store.runs(task.id).every((run) => !('estimated_cost_usd' in run.body)));
});

test('検証コマンドの失敗を修正し、成功後にレビューする', async (t) => {
  const f = await fixture();
  t.after(() => f.close());
  const repo = f.config.value.repositories[0]!,
    rc = await f.config.repoConfig(repo),
    flag = path.join(f.dir, 'first-test-failed');
  rc.commands.test.argv = [
    process.execPath,
    '-e',
    `const fs=require('node:fs');if(!fs.existsSync(${JSON.stringify(flag)})){fs.writeFileSync(${JSON.stringify(flag)},'1');process.exit(1)}`,
  ];
  await f.config.saveRepo(repo, rc);
  const task = await f.service.start('web#1');
  await approve(f, await advance(f, task.id, 'awaiting_design_approval'));
  const current = await advance(f, task.id, 'awaiting_implementation_approval');
  assert.equal(current.implementation.iterations, 1);
  assert.equal(current.verification?.passed, true);
  assert.equal(f.github.pullValues.length, 2);
  assert.ok(f.store.runs(task.id).some((r) => r.kind === 'verification' && r.status === 'failed'));
});

test('実装中の設計変更は改訂設計と再承認を経て、新しい実装 clone で続行する', async (t) => {
  const f = await fixture();
  t.after(() => f.close());
  let changed = false;
  f.agent.hook = async (input) => {
    if (input.phase === 'implementation' && !input.review && !changed) {
      changed = true;
      return {
        ...result,
        design_changed: true,
        summary: '新しい要件を設計に反映する必要があります',
        questions: ['新しい要件をどこまで取り込みますか'],
      };
    }
    return undefined;
  };
  const task = await f.service.start('web#1');
  await approve(f, await advance(f, task.id, 'awaiting_design_approval'));
  await advance(f, task.id, 'implementing');
  await f.engine.step(f.store.task(task.id), new AbortController().signal);
  assert.equal(f.store.task(task.id).state, 'designing');
  const revised = await advance(f, task.id, 'awaiting_design_approval');
  assert.equal(revised.design.number, 2);
  assert.equal(revised.implementation.number, 2);
  assert.equal(f.github.mergeCalls.length, 1);
  assert.ok(
    await readFile(
      path.join(f.config.workspacesDir, task.implementation.workspace, 'README.md'),
      'utf8',
    ),
  );
  await approve(f, revised);
  const impl = await advance(f, task.id, 'awaiting_implementation_approval');
  await approve(f, impl);
  await advance(f, task.id, 'completed');
  assert.equal(f.github.mergeCalls.length, 3);
  assert.ok(
    f.store
      .history(task.id)
      .some((h: any) => h.kind === 'design' && h.body.number === 1 && h.body.approval),
  );
});

test('GitHub の修正要求を一度だけ反映し、元の PR を更新する', async (t) => {
  const f = await fixture();
  t.after(() => f.close());
  const task = await f.service.start('web#1');
  const current = await advance(f, task.id, 'awaiting_design_approval');
  f.github.requestedChanges = async () => [{ key: 'review-1', text: '手順を明確にしてください' }];
  await f.engine.step(current, new AbortController().signal);
  assert.equal(f.store.task(task.id).state, 'designing');
  const revised = await advance(f, task.id, 'awaiting_design_approval');
  await f.engine.step(revised, new AbortController().signal);
  assert.equal(f.store.task(task.id).state, 'awaiting_design_approval');
  assert.equal(f.github.pullValues.length, 1);
  assert.deepEqual(f.store.task(task.id).design.handledReviews, ['review-1']);
});

test('マージ応答を失っても再開時に照合し、二重マージしない', async (t) => {
  const f = await fixture();
  t.after(() => f.close());
  const task = await f.service.start('web#1');
  await approve(f, await advance(f, task.id, 'awaiting_design_approval'));
  const merge = f.github.merge.bind(f.github);
  let once = true;
  f.github.merge = async (...args) => {
    const value = await merge(...args);
    if (once) {
      once = false;
      throw new Error('response lost');
    }
    return value;
  };
  await f.engine.tick();
  assert.equal(f.store.task(task.id).state, 'blocked');
  assert.equal(f.github.mergeCalls.length, 1);
  await f.service.action(task.id, 'resume', { actor: 'human' });
  await advance(f, task.id, 'implementing');
  assert.equal(f.github.mergeCalls.length, 1);
});

test('ブロッキング指摘の受容は根拠と版を記録し、人間の実装承認を別途求める', async (t) => {
  const f = await fixture();
  t.after(() => f.close());
  const repo = f.config.value.repositories[0]!,
    config = await f.config.repoConfig(repo);
  config.review.max_fix_iterations = 0;
  config.merge.auto.enabled = true;
  await f.config.saveRepo(repo, config);
  f.agent.hook = async (input) =>
    input.phase === 'implementation' && input.review
      ? {
          ...result,
          findings: [{ severity: 'high', file: 'README.md', line: 1, message: '確認が必要な表現' }],
        }
      : undefined;
  const task = await f.service.start('web#1');
  await approve(f, await advance(f, task.id, 'awaiting_design_approval'));
  await advance(f, task.id, 'implementation_reviewing');
  await f.engine.tick();
  const blocked = f.store.task(task.id);
  assert.equal(blocked.state, 'blocked');
  const accepted = await f.service.action(task.id, 'accept-findings', {
    actor: 'human',
    sha: blocked.implementation.sha,
    inputHash: blocked.inputHash,
    message: '既存仕様と照合し、誤検出であることを確認した',
  });
  assert.equal(accepted.state, 'awaiting_implementation_approval');
  assert.equal(accepted.implementation.approval, undefined);
  assert.ok(accepted.implementation.exception);
  await approve(f, accepted);
  await advance(f, task.id, 'completed');
  assert.ok(f.store.events(task.id).some((e) => e.kind === 'review_exception'));
});

test('複数 repo を参照し、同じ Issue 番号でも別 Task として扱う', async (t) => {
  const f = await fixture();
  t.after(() => f.close());
  const api = {
    alias: 'api',
    github: 'acme/api',
    config: 'repositories/api.yaml',
    base_branch: 'main',
    enabled: true,
  };
  f.config.value.repositories.push(api);
  await f.config.save();
  await f.config.saveRepo(api, repoSchema.parse({ version: 1 }));
  await f.git.clone(api);
  const original = f.github.issue.bind(f.github);
  f.github.issue = (async (repo: string) => {
    const issue = await original();
    if (repo === 'acme/api') {
      issue.id = 200;
      issue.html_url = 'https://github.com/acme/api/issues/1';
    }
    return issue;
  }) as any;
  const webTask = await f.service.start('web#1'),
    apiTask = await f.service.start('api#1');
  assert.notEqual(webTask.id, apiTask.id);
  await advance(f, webTask.id, 'awaiting_design_approval');
  const reference = f.agent.calls[0]!.references[0]!;
  assert.equal(reference.repo, 'acme/api');
  assert.equal(await f.git.head(reference.path), reference.sha);
  assert.equal(f.store.tasks().length, 2);
});

test('基準ブランチが変わると取り込んで検証・レビュー・実装承認をやり直す', async (t) => {
  const f = await fixture();
  t.after(() => f.close());
  const task = await f.service.start('web#1');
  await approve(f, await advance(f, task.id, 'awaiting_design_approval'));
  const impl = await advance(f, task.id, 'awaiting_implementation_approval');
  await approve(f, impl);
  const initial = path.join(f.dir, 'initial');
  await f.git.command(initial, ['pull', '--ff-only', 'origin', 'main']);
  await writeFile(path.join(initial, 'other.txt'), 'another change');
  await f.git.commit(initial, 'other task');
  await f.git.push(initial, 'main');
  await f.engine.step(f.store.task(task.id), new AbortController().signal);
  const current = f.store.task(task.id);
  assert.equal(current.state, 'verifying');
  assert.equal(current.verification, undefined);
  assert.equal(current.implementation.approval, undefined);
  assert.notEqual(current.implementation.sha, impl.implementation.sha);
  assert.equal(f.github.mergeCalls.length, 1);
});
