const $ = (s) => document.querySelector(s),
  esc = (v) =>
    String(v ?? '').replace(
      /[&<>"']/g,
      (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c],
    );
const safeUrl = (v) => {
  try {
    const u = new URL(v, location.origin);
    return ['http:', 'https:'].includes(u.protocol) ? esc(u.href) : '#';
  } catch {
    return '#';
  }
};
const labels = {
  queued: '待機中',
  clarifying: '回答待ち',
  designing: '設計中',
  design_reviewing: '設計レビュー',
  awaiting_design_approval: '設計承認待ち',
  design_merging: '設計マージ待ち',
  implementing: '実装中',
  verifying: '検証中',
  implementation_reviewing: '実装レビュー',
  awaiting_implementation_approval: '実装承認待ち',
  ready_to_merge: 'マージ待ち',
  merging: 'マージ中',
  completed: '完了',
  paused: '停止中',
  blocked: '確認が必要',
  rejected: '却下',
  cancelled: '取消',
};
const badge = (state) =>
  `<span class="pill ${state?.includes('approval') ? 'yellow' : state === 'blocked' ? 'red' : state === 'completed' ? 'green' : ['implementing', 'designing', 'verifying'].includes(state) ? 'blue' : ''}">${esc(labels[state] ?? state ?? '未着手')}</span>`;
let state,
  selected = new URLSearchParams(location.search).get('task'),
  page = 'tickets',
  configRevision = '',
  requestId = crypto.randomUUID();
async function api(url, body, method = 'POST', headers = {}) {
  const res = await fetch(
    url,
    body === undefined
      ? {}
      : {
          method,
          headers: { 'Content-Type': 'application/json', 'X-Factory-Request': '1', ...headers },
          body: JSON.stringify(body),
        },
  );
  const data = await res.json();
  if (!res.ok) throw new Error(data.error ?? res.statusText);
  return data;
}
function notice(text, error = false) {
  const n = $('#notice');
  n.hidden = !text;
  n.textContent = text;
  n.classList.toggle('error', error);
}
const actor = () =>
  localStorage.getItem('factory.actor') || prompt('操作記録に残すお名前を入力してください') || '';
function displayPage(next) {
  page = next;
  for (const name of ['tickets', 'detail', 'environment', 'settings'])
    $(`#${name}-page`).hidden = name !== next;
  for (const nav of document.querySelectorAll('.nav'))
    nav.classList.toggle('active', nav.dataset.page === next);
  $('#heading').textContent = {
    tickets: 'チケット',
    detail: 'チケット詳細',
    environment: 'VM 環境',
    settings: 'リポジトリ設定',
  }[next];
  $('#subtitle').textContent =
    next === 'tickets'
      ? 'Issue から設計、実装、マージまで。'
      : 'プロジェクトの状況を確認して、次の作業へ。';
}
async function refresh() {
  state = await api('/api/state');
  $('#project').textContent = state.project;
  $('#connection').textContent = state.paused ? '一時停止中' : '稼働中';
  $('#discord').textContent = 'Discord: ' + state.discord;
  $('#last-sync').textContent = state.lastSync
    ? '同期 ' + new Date(state.lastSync).toLocaleTimeString()
    : '初回同期を待っています';
  $('#toggle-project').textContent = state.paused ? '処理を再開' : '一時停止';
  for (const id of ['repo-filter', 'create-repo', 'settings-repo']) {
    const element = $('#' + id),
      value = element.value;
    const options = state.repositories
      .map(
        (r) =>
          `<option value="${esc(id === 'settings-repo' ? r.alias : r.github)}">${esc(r.github)}</option>`,
      )
      .join('');
    if (element.dataset.options !== options) {
      element.innerHTML =
        (id === 'repo-filter' ? '<option value="">すべてのリポジトリ</option>' : '') + options;
      element.value = value || element.options[0]?.value;
      element.dataset.options = options;
    }
  }
  renderTickets();
  if (page === 'detail' && selected) await renderDetail(selected);
}
function renderTickets() {
  const tasks = state.tasks;
  $('#stats').innerHTML = [
    [
      '進行中',
      tasks.filter((t) => !['completed', 'cancelled', 'rejected'].includes(t.state)).length,
    ],
    ['承認待ち', tasks.filter((t) => t.state.includes('approval')).length],
    ['確認が必要', tasks.filter((t) => ['blocked', 'clarifying'].includes(t.state)).length],
    ['完了', tasks.filter((t) => t.state === 'completed').length],
  ]
    .map(
      ([label, count]) => `<div class="stat"><span>${label}</span><strong>${count}</strong></div>`,
    )
    .join('');
  let issues = [...state.issues];
  for (const t of tasks)
    if (!issues.some((i) => i.id === t.issueId)) issues.push({ ...t.issue, repo: t.repo });
  const q = $('#search').value.toLowerCase(),
    repo = $('#repo-filter').value,
    filter = $('#state-filter').value;
  issues = issues.filter((i) => {
    const t = tasks.find((t) => t.issueId === i.id);
    return (
      (!q || (i.title + ' ' + i.number + ' ' + i.repo).toLowerCase().includes(q)) &&
      (!repo || i.repo === repo) &&
      (filter === 'all' ||
        (filter === 'open' && i.state === 'open') ||
        (filter === 'closed' && i.state === 'closed') ||
        (filter === 'approval' && t?.state.includes('approval')) ||
        (filter === 'blocked' && ['blocked', 'clarifying', 'paused'].includes(t?.state)))
    );
  });
  $('#tickets').innerHTML = issues
    .map((i) => {
      const t = tasks.find((t) => t.issueId === i.id);
      return `<tr><td><a href="${safeUrl(i.html_url)}" target="_blank" rel="noopener">#${i.number}</a><span class="repo-label">${esc(i.repo)}</span></td><td><a href="#" class="ticket-title" data-task="${esc(t?.id ?? '')}" data-issue="${esc(i.repo + '#' + i.number)}">${esc(i.title)}</a>${t?.reason ? `<span class="repo-label">${esc(t.reason.split('\n')[0].slice(0, 80))}</span>` : ''}</td><td>${badge(t?.state)}</td><td class="muted">${new Date(i.updated_at).toLocaleDateString()}</td><td><button class="secondary" data-task="${esc(t?.id ?? '')}" data-issue="${esc(i.repo + '#' + i.number)}">${t ? '詳細' : '開始'}</button></td></tr>`;
    })
    .join('');
  $('#empty').hidden = issues.length > 0;
  $('#pending').innerHTML =
    state.intakes
      .map(
        (o) =>
          `<div class="panel"><b>Issue 登録待ち: ${esc(o.body.title)}</b><p>${esc(o.body.error ?? '処理中')}</p></div>`,
      )
      .join('') +
    state.repositories
      .filter((r) => r.error)
      .map((r) => `<p class="inline-error">${esc(r.github)}: ${esc(r.error)}</p>`)
      .join('');
}
async function openTask(id) {
  selected = id;
  history.replaceState(null, '', '/?task=' + encodeURIComponent(id));
  displayPage('detail');
  await renderDetail(id);
}
async function renderDetail(id) {
  const data = await api('/api/tasks/' + encodeURIComponent(id)),
    t = data.task,
    phase = t.state.includes('design') || !t.design.mergedSha ? 'design' : 'implementation',
    rev = t[phase],
    replyTarget = phase === 'design' && t.design.url ? '設計 PR' : 'Issue';
  const activeText = document.activeElement?.id === 'reply-text' ? $('#reply-text').value : '';
  $('#detail').innerHTML =
    `<h2 class="detail-title">${esc(t.issue.title)}</h2><div class="detail-meta"><a href="${safeUrl(t.issue.html_url)}" target="_blank" rel="noopener">${esc(t.repo)}#${t.issueNumber} ↗</a>${badge(t.state)}<span class="muted">${esc(t.id)}</span></div><div class="detail-grid"><div><div class="panel"><h3>依頼内容</h3><div class="detail-body">${esc(t.issue.body)}</div><div class="links">${t.design.url ? `<a href="${safeUrl(t.design.url)}" target="_blank" rel="noopener">設計 PR ↗</a>` : ''}${t.implementation.url ? `<a href="${safeUrl(t.implementation.url)}" target="_blank" rel="noopener">実装 PR ↗</a>` : ''}</div></div><div class="panel"><h3>検証とレビュー</h3><p class="detail-body">${esc(t.reason)}</p>${t.syncError ? `<p class="inline-error">Issue 同期: ${esc(t.syncError)}</p>` : ''}${t.verification?.results.map((r) => `<div class="check">${esc(r.name)} <b>${r.code === 0 ? '成功' : '失敗'}</b></div>`).join('') ?? ''}${rev.review ? `<p>${esc(rev.review.summary)}</p>${rev.review.findings.map((f) => `<p class="inline-error">${esc(f.severity)} · ${esc(f.file)}:${f.line}<br>${esc(f.message)}</p>`).join('')}` : ''}<details><summary>実行ログ (${data.runs.length})</summary>${data.runs.map((r) => `<p><a href="/api/tasks/${encodeURIComponent(id)}/logs/${encodeURIComponent(r.id)}" target="_blank" rel="noopener">${esc(r.kind)} · ${esc(r.status)} · ${new Date(r.created_at).toLocaleString()}</a></p>`).join('')}</details></div><div class="panel"><h3>補足・質問への回答</h3><textarea id="reply-text" rows="4" aria-label="補足内容">${esc(activeText)}</textarea><button id="send-reply">${replyTarget} に追記</button><p class="muted">入力は GitHub の ${replyTarget} にコメントとして保存します。</p></div></div><div><div class="panel"><h3>次の操作</h3><div class="action-stack">${t.state === 'awaiting_design_approval' ? `<a href="${safeUrl(t.design.url)}" target="_blank" rel="noopener">GitHub で設計をレビュー ↗</a>` : ''}${t.state === 'awaiting_implementation_approval' ? '<button data-action="approve">この版を承認</button><button class="secondary" data-action="changes">修正を依頼</button>' : ''}${phase === 'implementation' && t.state === 'blocked' && rev.review?.findings.some((f) => t.config.review.blocking_severities.includes(f.severity)) ? '<button class="secondary" data-action="accept-findings">指摘を例外として受容</button>' : ''}${['blocked', 'paused', 'clarifying'].includes(t.state) ? '<button data-action="resume">確認して再開</button>' : ''}${!['completed', 'rejected', 'cancelled'].includes(t.state) ? '<button class="secondary" data-action="pause">一時停止</button><button class="danger" data-action="cancel">依頼を取り消す</button>' : ''}</div>${rev.sha ? `<p class="muted">対象 commit<br><code>${esc(rev.sha.slice(0, 12))}</code></p>` : ''}<p class="muted">実行時間: ${(t.activeMilliseconds / 60000).toFixed(1)} 分</p></div><div class="panel"><h3>履歴</h3><ul class="timeline">${data.events
      .slice(0, 15)
      .map(
        (e) =>
          `<li><small>${new Date(e.created_at).toLocaleString()}</small><p>${esc(e.message)}</p></li>`,
      )
      .join('')}</ul></div></div></div>`;
  for (const b of document.querySelectorAll('[data-action]'))
    b.onclick = () =>
      handle(async () => {
        const action = b.dataset.action,
          name = actor();
        if (!name) return;
        if (
          action === 'cancel' &&
          !confirm('Issue と作業中の PR を閉じて、この依頼を取り消しますか？')
        )
          return;
        const message =
          action === 'changes'
            ? prompt('修正内容を入力してください')
            : action === 'accept-findings'
              ? prompt(
                  'この版のブロッキング指摘すべてを受容する根拠を入力してください。自動マージは無効になり、別途承認が必要です。',
                )
              : undefined;
        if (['changes', 'accept-findings'].includes(action) && !message) return;
        localStorage.setItem('factory.actor', name);
        await api('/api/tasks/' + id + '/action', {
          action,
          actor: name,
          sha: rev.sha,
          inputHash: t.inputHash,
          message,
        });
        await refresh();
      });
  $('#send-reply').onclick = () =>
    handle(async () => {
      const message = $('#reply-text').value,
        name = actor();
      if (!name || !message.trim()) return;
      const response = await api('/api/tasks/' + id + '/reply', {
        message,
        actor: name,
        requestId: crypto.randomUUID(),
      });
      notice(response.pending ? 'GitHub への反映を待っています' : '補足を保存しました');
      $('#reply-text').value = '';
      await refresh();
    });
}
async function showEnvironment() {
  displayPage('environment');
  const data = await api('/api/environment');
  $('#environment').innerHTML =
    `<p>${badge(data.status.valid ? 'completed' : 'blocked')}</p>${data.status.checks.map((c) => `<div class="check">${esc(c.name)}<b>${c.ok ? '一致' : '不一致'}</b><p class="muted">${esc(c.actual)}${!c.ok ? `<br>定義: ${esc(c.expected)}` : ''}</p></div>`).join('')}<p>最終適用: ${esc(data.lastApplied ?? '未適用')}</p><p>バックアップ: ${esc(state.backup?.at ?? '未作成')}</p>`;
}
async function loadConfig() {
  const data = await api(
    '/api/repositories/' + encodeURIComponent($('#settings-repo').value) + '/config',
  );
  $('#config-editor').value = data.yaml;
  $('#config-editor').readOnly = !data.writable;
  $('#save-config').disabled = !data.writable;
  $('#config-token-label').hidden = !data.writable;
  $('#config-access').textContent = data.writable
    ? '保存には設定変更用トークンが必要です。トークンはブラウザーに保存しません。'
    : '設定は閲覧のみです。変更は VM 上の設定ファイルで行ってください。';
  configRevision = data.revision;
}
async function handle(fn) {
  try {
    await fn();
  } catch (e) {
    notice(e.message, true);
  }
}
async function importIssue() {
  const issue = prompt('GitHub Issue の URL または repo#番号を入力してください');
  if (!issue) return;
  const result = await api('/api/start', { issue });
  $('#create-dialog').close();
  await openTask(result.task.id);
}
document.addEventListener('click', (event) => {
  const item = event.target.closest('[data-task]');
  if (item) {
    event.preventDefault();
    handle(async () => {
      if (item.dataset.task) await openTask(item.dataset.task);
      else {
        const result = await api('/api/start', { issue: item.dataset.issue });
        await openTask(result.task.id);
      }
    });
  }
});
for (const b of document.querySelectorAll('.nav'))
  b.onclick = () =>
    handle(async () => {
      if (b.dataset.page === 'environment') await showEnvironment();
      else {
        displayPage(b.dataset.page);
        if (page === 'settings') await loadConfig();
      }
    });
$('#back').onclick = () => {
  selected = null;
  history.replaceState(null, '', '/');
  displayPage('tickets');
};
$('#new-ticket').onclick = () => {
  $('#actor').value = localStorage.getItem('factory.actor') ?? '';
  $('#create-dialog').showModal();
};
$('#close-dialog').onclick = () => $('#create-dialog').close();
$('#import-ticket').onclick = $('#import-dialog').onclick = () => handle(importIssue);
$('#sync').onclick = () =>
  handle(async () => {
    await api('/api/sync', {});
    await refresh();
    notice('同期しました');
  });
$('#toggle-project').onclick = () =>
  handle(async () => {
    await api('/api/control', { paused: !state.paused });
    await refresh();
  });
for (const id of ['search', 'repo-filter', 'state-filter'])
  $('#' + id).oninput = () => renderTickets();
$('#settings-repo').onchange = () => handle(loadConfig);
$('#save-config').onclick = () =>
  handle(async () => {
    await api(
      '/api/repositories/' + $('#settings-repo').value + '/config',
      { yaml: $('#config-editor').value, revision: configRevision },
      'PUT',
      { Authorization: 'Bearer ' + $('#config-token').value },
    );
    $('#config-token').value = '';
    await loadConfig();
    notice('設定を保存しました');
  });
$('#create-form').onsubmit = (event) => {
  event.preventDefault();
  handle(async () => {
    const button = event.submitter;
    button.disabled = true;
    try {
      const fields = Object.fromEntries(new FormData(event.target));
      localStorage.setItem('factory.actor', fields.actor);
      const result = await api('/api/issues', { ...fields, requestId });
      requestId = crypto.randomUUID();
      $('#create-dialog').close();
      event.target.reset();
      await refresh();
      if (result.task) await openTask(result.task.id);
      else notice('依頼を保存しました。GitHub Issue への登録を待っています');
    } finally {
      button.disabled = false;
    }
  });
};
await handle(async () => {
  await refresh();
  if (selected) await openTask(selected);
});
setInterval(() => {
  if (
    !document.hidden &&
    !['reply-text', 'config-editor'].includes(document.activeElement?.id) &&
    !$('#create-dialog').open
  )
    handle(refresh);
}, 5000);
