const $ = (id) => document.getElementById(id);
let users = [];

async function api(path, options = {}) {
  const res = await fetch(path, {
    headers: { 'content-type': 'application/json' },
    ...options,
    body: options.body ? JSON.stringify(options.body) : undefined,
  });
  if (res.status === 401) {
    location.href = '/platform/admin/login';
    throw new Error('unauthorized');
  }
  const data = await res.json();
  if (!res.ok) throw new Error(data.message || data.error || '请求失败');
  return data;
}

function esc(text) {
  const div = document.createElement('div');
  div.textContent = String(text ?? '');
  return div.innerHTML;
}

function fmtTime(ts) {
  if (!ts) return '-';
  return new Date(ts).toLocaleString('zh-CN', { hour12: false });
}

async function loadOverview() {
  const data = await api('/api/admin/overview');
  $('stats').innerHTML = [
    ['用户', `${data.userCount} / ${data.userLimit}`],
    ['配额有效', data.activeQuota],
    ['运行中 worker', data.runningWorkers],
    ['正在观看', data.watchingUsers ?? 0],
    ['网关内存', `${data.memoryMb} MB`],
    ['运行时长', `${Math.floor(data.uptimeSeconds / 3600)} 小时`],
  ].map(([lbl, num]) => `<div class="stat"><div class="num">${esc(num)}</div><div class="lbl">${esc(lbl)}</div></div>`).join('');
}

function quotaTag(user) {
  if (!user.expiresOn) return '<span class="tag off">未分配</span>';
  if (!user.quotaValid) return `<span class="tag bad">已到期 ${esc(user.expiresOn)}</span>`;
  return `<span class="tag ok">剩 ${user.remainingDays} 天 · ${esc(user.expiresOn)}</span>`;
}

function workerTag(user) {
  if (!user.enabled) return '<span class="tag off">已停用</span>';
  const map = { running: ['ok', '运行中'], starting: ['off', '启动中'], stopped: ['off', '已停止'], failed: ['bad', '启动失败'] };
  const [cls, text] = map[user.workerState] ?? ['off', user.workerState];
  return `<span class="tag ${cls}">${text}</span>`;
}

function accountCell(user) {
  const acc = user.gameAccount;
  if (!acc) return '<span class="muted">未绑定</span>';
  const name = acc.nickname || acc.label || acc.id;
  const auto = acc.automationEnabled ? '<span class="tag ok">挂机开</span>' : '<span class="tag off">挂机关</span>';
  return `${esc(name)} <span class="muted">s${esc(acc.worldId ?? '?')}</span> ${auto}`;
}

function presenceCell(user) {
  const p = user.presence;
  if (!p || !p.lastSeen) return '<span class="muted">从未观看</span>';
  const watch = p.watching ? '<span class="tag ok">正在看</span>' : '<span class="tag off">离开</span>';
  const ago = Math.max(0, Math.round((Date.now() - p.lastSeen) / 1000));
  const when = ago < 60 ? `${ago} 秒前` : ago < 3600 ? `${Math.round(ago / 60)} 分钟前` : `${Math.round(ago / 3600)} 小时前`;
  return `${watch}<br><span class="muted">${when} · 查询 ${p.queries}</span>`;
}

async function loadUsers() {
  const data = await api('/api/admin/users');
  users = data.users;
  $('user-count').textContent = `${users.length} / ${data.limit}`;
  $('log-uid').innerHTML = '<option value="">全部用户</option>' + users.map((u) => `<option value="${esc(u.id)}">${esc(u.username)}</option>`).join('');
  $('user-rows').innerHTML = users.map((u) => `
    <tr>
      <td><b>${esc(u.username)}</b><br><span class="muted">${esc(u.id)}</span></td>
      <td>${accountCell(u)}</td>
      <td>${quotaTag(u)}</td>
      <td>${workerTag(u)}</td>
      <td>${presenceCell(u)}</td>
      <td>${esc(u.note) || '<span class="muted">-</span>'}</td>
      <td><div class="row-actions">
        <button class="btn small" data-act="quota" data-id="${esc(u.id)}">分配配额</button>
        <button class="btn ghost small" data-act="config" data-id="${esc(u.id)}">配置</button>
        <button class="btn ghost small" data-act="note" data-id="${esc(u.id)}">备注</button>
        <button class="btn ghost small" data-act="password" data-id="${esc(u.id)}">重置密码</button>
        <button class="btn ghost small" data-act="toggle" data-id="${esc(u.id)}">${u.enabled ? '停用' : '启用'}</button>
        <button class="btn danger small" data-act="delete" data-id="${esc(u.id)}">删除</button>
      </div></td>
    </tr>`).join('');
}

$('user-rows').addEventListener('click', async (e) => {
  const btn = e.target.closest('button[data-act]');
  if (!btn) return;
  const user = users.find((u) => u.id === btn.dataset.id);
  if (!user) return;
  const act = btn.dataset.act;
  try {
    if (act === 'quota') {
      const input = prompt(`给 ${user.username} 分配几天配额？（当前到期：${user.expiresOn ?? '未分配'}）`, '30');
      if (!input) return;
      await api(`/api/admin/users/${user.id}/quota`, { method: 'POST', body: { days: Number(input) } });
    } else if (act === 'note') {
      const note = prompt(`给 ${user.username} 设置备注`, user.note ?? '');
      if (note === null) return;
      await api(`/api/admin/users/${user.id}`, { method: 'PATCH', body: { note } });
    } else if (act === 'password') {
      const password = prompt(`为 ${user.username} 设置新密码（≥6位，用户会话将失效）`);
      if (!password) return;
      await api(`/api/admin/users/${user.id}/password`, { method: 'POST', body: { password } });
    } else if (act === 'toggle') {
      await api(`/api/admin/users/${user.id}`, { method: 'PATCH', body: { enabled: !user.enabled } });
    } else if (act === 'config') {
      const data = await api(`/api/admin/users/${user.id}/config`);
      $('modal-title').textContent = `${user.username} 的账号与挂机配置（只读）`;
      $('modal-body').textContent = JSON.stringify(data, null, 2);
      $('modal').style.display = 'flex';
      return;
    } else if (act === 'delete') {
      if (!confirm(`确认删除 ${user.username}？\n级联操作：停止 worker、删除全部数据目录、配额记录、会话与日志，不可恢复。`)) return;
      await api(`/api/admin/users/${user.id}`, { method: 'DELETE' });
    }
    await refresh();
  } catch (err) {
    alert(err.message);
  }
});

$('create-btn').addEventListener('click', async () => {
  const username = $('new-username').value.trim();
  const password = $('new-password').value;
  const note = $('new-note').value.trim();
  if (!username || !password) return alert('请填写用户名和初始密码');
  try {
    await api('/api/admin/users', { method: 'POST', body: { username, password, note } });
    $('new-username').value = '';
    $('new-password').value = '';
    $('new-note').value = '';
    await refresh();
  } catch (err) {
    alert(err.message);
  }
});

async function loadLogs() {
  const params = new URLSearchParams();
  if ($('log-uid').value) params.set('uid', $('log-uid').value);
  if ($('log-level').value) params.set('level', $('log-level').value);
  if ($('log-keyword').value.trim()) params.set('keyword', $('log-keyword').value.trim());
  params.set('limit', '200');
  const data = await api(`/api/admin/logs?${params}`);
  $('log-list').innerHTML = data.records.length
    ? data.records.map((r) => `
      <div class="log-line ${esc(r.level)}">
        <span class="meta">${esc(fmtTime(r.t))} · ${esc(r.uid)} · ${esc(r.accountName || r.account || '-')} · ${esc(r.category || r.module || '-')}</span><br>
        ${esc(r.message)}
      </div>`).join('')
    : '<p class="muted">暂无日志</p>';
}

$('log-search').addEventListener('click', () => loadLogs().catch((err) => alert(err.message)));
$('modal-close').addEventListener('click', () => { $('modal').style.display = 'none'; });
$('modal').addEventListener('click', (e) => { if (e.target === $('modal')) $('modal').style.display = 'none'; });
$('admin-password-btn').addEventListener('click', async () => {
  const oldPassword = prompt('请输入原密码');
  if (!oldPassword) return;
  const newPassword = prompt('请输入新密码（≥6位）');
  if (!newPassword) return;
  try {
    await api('/api/admin/password', { method: 'POST', body: { oldPassword, newPassword } });
    alert('密码已修改，当前会话仍有效');
  } catch (err) {
    alert(err.message);
  }
});
$('logout-btn').addEventListener('click', async () => {
  await fetch('/api/admin/logout', { method: 'POST' });
  location.href = '/platform/admin/login';
});

async function refresh() {
  await Promise.all([loadOverview(), loadUsers()]);
}

refresh().catch((err) => alert(err.message));
loadLogs().catch(() => {});
setInterval(refresh, 30000);