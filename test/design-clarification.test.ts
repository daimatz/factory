import test from 'node:test';
import assert from 'node:assert/strict';
import { advance, approve, fixture, result } from './helpers.js';

type Fixture = Awaited<ReturnType<typeof fixture>>;

function answer(f: Fixture, id: number, body: string) {
  f.github.commentValues.push({
    id,
    body,
    user: { login: 'human', type: 'User' },
    updated_at: new Date().toISOString(),
  });
}

test('旧版の回答待ちを再開すると確認事項付きの設計書も PR に出し、レビューで不要な確認を外す', async (t) => {
  const f = await fixture();
  t.after(f.close);
  const task = await f.service.start('web#1');
  const question = '既存仕様をそのまま採用してよいか';
  answer(f, 200, '既存仕様のままで進めてください');
  await f.service.refresh(task.id);
  f.store.change(task.id, (t) => {
    t.state = 'clarifying';
    t.previousState = 'designing';
    t.reason = question;
  });
  const resumed = await f.service.action(task.id, 'resume', { actor: 'human' });
  assert.equal(resumed.designClarificationAsked, true);
  f.agent.hook = async (input) => {
    assert.ok(input.task.comments.some((c) => c.body === '既存仕様のままで進めてください'));
    if (!input.review) return { ...result, questions: [question] };
    assert.deepEqual(input.authorQuestions, [question]);
    return result;
  };

  const reviewed = await advance(f, task.id, 'awaiting_design_approval');
  assert.ok(reviewed.design.pr);
  assert.equal(reviewed.implementation.pr, undefined);
  assert.equal(f.agent.calls.length, 2);
  assert.equal(f.github.reports.length, 1);
  assert.equal(
    f.github.commentValues.some((c) => c.key?.includes(':questions:')),
    false,
  );
});

test('レビューで本当に必要な判断は設計 PR で見え、回答・再レビュー・承認まで実装を始めない', async (t) => {
  const f = await fixture();
  t.after(f.close);
  const task = await f.service.start('web#1');
  const question = '変更後に既存データを移行してよいか判断が必要です';
  f.agent.hook = async (input) =>
    input.review && !input.task.comments.some((c) => c.user.login === 'human')
      ? { ...result, questions: [question] }
      : result;
  const waiting = await advance(f, task.id, 'clarifying');
  assert.ok(waiting.design.pr);
  assert.match(f.github.reports[0].body, /人の判断が必要な事項/);
  assert.ok(f.github.reports[0].body.includes(question));
  assert.equal(f.github.mergeCalls.length, 0);
  await assert.rejects(
    f.service.action(task.id, 'approve', {
      actor: 'human',
      sha: waiting.design.sha,
      inputHash: waiting.inputHash,
    }),
    /承認待ちではありません/,
  );

  answer(f, 201, '既存データは移行しないでください');
  const updated = await f.service.refresh(task.id);
  assert.equal(updated.state, 'designing');
  const reviewed = await advance(f, task.id, 'awaiting_design_approval');
  assert.equal(reviewed.design.pr, waiting.design.pr);
  assert.notEqual(reviewed.design.sha, waiting.design.sha);
  assert.equal(f.github.mergeCalls.length, 0);
  await approve(f, reviewed);
  await advance(f, task.id, 'implementing');
  assert.equal(f.github.mergeCalls.length, 1);
});

test('設計書を作れない場合の Issue への質問は一度で、回答後は再質問せず設計作成を修復する', async (t) => {
  const f = await fixture();
  t.after(f.close);
  const task = await f.service.start('web#1');
  t.mock.method(f.agent, 'execute', async () => ({
    result: { ...result, questions: ['対象範囲はどこですか'] },
    log: 'design-fixture.log',
    milliseconds: 1,
  }));

  const waiting = await advance(f, task.id, 'clarifying');
  assert.equal(waiting.design.pr, undefined);
  assert.equal(waiting.designClarificationAsked, true);
  answer(f, 202, '対象は README です');
  await f.service.refresh(task.id);
  await f.engine.tick();
  const repairing = f.store.task(task.id);
  assert.equal(repairing.state, 'designing');
  assert.equal(repairing.design.iterations, 1);
  assert.match(repairing.design.feedback ?? '', /設計書にまとめ/);
  assert.equal(f.github.commentValues.filter((c) => c.key?.includes(':questions:')).length, 1);
});
