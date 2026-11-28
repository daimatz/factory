export const discordSetupPage = `<!doctype html><html lang="ja"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>Factory · Discord 接続</title>
<style>
body{font-family:system-ui,sans-serif;max-width:760px;margin:48px auto;padding:0 20px;line-height:1.8;color:#17212f;background:#f7f9fc}
main{background:white;padding:28px;border:1px solid #dce2eb;border-radius:12px}fieldset{border:0;margin:0;padding:0;min-width:0}h1{font-size:24px}h2{font-size:19px;margin-top:28px}
button,.button{display:inline-block;background:#4353b4;color:white;border:0;border-radius:6px;padding:10px 16px;font:inherit;text-decoration:none;cursor:pointer}
button:disabled{opacity:.5;cursor:default}input,select{box-sizing:border-box;width:100%;font:inherit;padding:10px;margin:8px 0 14px;border:1px solid #b7c1d1;border-radius:5px}label{display:block}#status{white-space:pre-wrap;overflow-wrap:anywhere}a{color:#334ca0}li{margin:4px 0}[hidden]{display:none}
</style><main><h1>Factory の Discord 接続</h1>
<fieldset id="controls"><section id="credentials"><h2>1. 専用 Bot を用意する</h2>
<ol><li><a href="https://discord.com/developers/applications" target="_blank" rel="noopener noreferrer">Discord Developer Portal を開く</a> → New Application で名前を付けて作成します。</li>
<li>Bot → Reset Token でトークンを発行し、下に貼り付けます。</li></ol>
<p>Application ID のコピー、OAuth2 URL Generator、特権 Intent の設定は不要です。</p>
<form id="token-form"><label for="token">Bot トークン</label><input id="token" type="password" autocomplete="off" spellcheck="false" maxlength="512">
<p id="saved-token" hidden>保存済みのトークンがあります。空欄のまま進めると再利用します。</p>
<button type="submit">Bot を確認</button></form></section>
<section id="destination" hidden><h2>2. Bot を招待する</h2><p id="identity"></p>
<a id="invite" class="button" target="_blank" rel="noopener noreferrer">Discord に招待する</a>
<p>Discord の画面で対象サーバーを選び、認証してください。追加済みならそのまま次へ進めます。</p>
<h2>3. 使うチャンネルを選ぶ</h2><button id="refresh" type="button">一覧と権限を更新</button>
<p id="guild-hint"></p><label for="guild">サーバー</label><select id="guild"><option value="">選択してください</option></select>
<label for="channel">チャンネル</label><select id="channel" disabled><option value="">サーバーを選択してください</option></select>
<p id="permissions"></p><button id="save" type="button" disabled>設定を保存する</button></section></fieldset>
<p id="status" role="status" aria-live="polite"></p>
<script src="/setup.js" defer></script></main></html>`;

export const discordSetupScript = `
const el = id => document.getElementById(id);
let busy = false, connected = false, finished = false;
async function api(path, body = {}) {
  const response = await fetch(path, { method: 'POST', headers: {
    'Content-Type': 'application/json', 'X-Factory-Setup': '1'
  }, body: JSON.stringify(body) });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || '接続を確認できませんでした');
  return result;
}
async function action(fn) {
  if (busy || finished) return;
  busy = true;
  el('controls').disabled = true;
  el('status').textContent = '確認しています…';
  try { await fn(); } catch (error) { el('status').textContent = error.message; }
  finally { busy = false; el('controls').disabled = false; }
}
function resetChannels() {
  el('channel').replaceChildren(new Option('チャンネルを選択してください', ''));
  el('channel').disabled = true;
  el('save').disabled = true;
  el('permissions').textContent = '';
}
async function guilds() {
  const result = await api('/guilds');
  const selected = el('guild').value;
  el('guild').replaceChildren(new Option('選択してください', ''));
  for (const g of result.guilds) el('guild').add(new Option(g.name, g.id));
  if (result.guilds.some(g => g.id === selected)) el('guild').value = selected;
  else resetChannels();
  el('guild-hint').textContent = result.guilds.length ? 'Bot が参加しているサーバーから選べます。' : '招待の完了を待っています。一覧は自動更新されます。';
  el('status').textContent = '';
}
el('token-form').addEventListener('submit', event => {
  event.preventDefault();
  action(async () => {
    const token = el('token').value;
    el('token').value = '';
    const result = await api('/token', { token });
    connected = true;
    el('credentials').hidden = true;
    el('destination').hidden = false;
    el('identity').textContent = '接続する Bot: ' + result.name;
    el('invite').href = result.invite;
    await guilds();
  });
});
el('refresh').addEventListener('click', () => action(async () => {
  await guilds();
  if (el('guild').value) await channels();
}));
async function channels() {
  resetChannels();
  const guildId = el('guild').value;
  if (!guildId) return;
    const result = await api('/channels', { guildId });
    if (el('guild').value !== guildId) return;
    for (const c of result.channels) {
      const option = new Option('#' + c.name + (c.missing.length ? '（権限不足）' : ''), c.id);
      option.disabled = !!c.missing.length;
      el('channel').add(option);
    }
    el('channel').disabled = false;
    const missing = result.channels.filter(c => c.missing.length);
    el('permissions').textContent = missing.length ? missing.map(c => '#' + c.name + ': ' + c.missing.join(', ')).join(' / ') + ' — Discord のチャンネル権限を修正し、「一覧と権限を更新」を押してください。' : '投稿・履歴参照・スレッド作成と管理の権限を確認しました。';
    el('status').textContent = result.channels.length ? '' : '通常のテキストチャンネルを Discord で作成してください。';
}
el('guild').addEventListener('change', () => action(channels));
el('channel').addEventListener('change', () => { el('save').disabled = !el('channel').value; });
el('save').addEventListener('click', () => action(async () => {
  await api('/complete', { guildId: el('guild').value, channelId: el('channel').value });
  finished = true;
  clearInterval(timer);
  el('destination').hidden = true;
  el('status').textContent = 'Discord の接続設定を保存し、/factory コマンドを登録しました。factory serve で起動してください。起動済みの場合は再起動してください。';
}));
const timer = setInterval(() => {
  if (connected && !el('guild').value) action(guilds);
}, 5000);
action(async () => {
  const state = await api('/state');
  el('saved-token').hidden = !state.hasToken;
  el('status').textContent = '';
});
`;
