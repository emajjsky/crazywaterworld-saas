const $ = (id) => document.getElementById(id);
let users = [];
let invites = [];
let editingInvite = null;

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
    ['用户', data.userCount],
    ['已授权角色', data.activeQuota],
    ['运行中 worker', data.runningWorkers],
    ['网关内存', `${data.memoryMb} MB`],
    ['运行时长', `${Math.floor(data.uptimeSeconds / 3600)} 小时`],
  ].map(([lbl, num]) => `<div class="stat"><div class="num">${esc(num)}</div><div class="lbl">${esc(lbl)}</div></div>`).join('');
}

function workerTag(user) {
  if (!user.enabled) return '<span class="tag off">已停用</span>';
  const map = { running: ['ok', '运行中'], starting: ['off', '启动中'], stopped: ['off', '已停止'], failed: ['bad', '启动失败'] };
  const [cls, text] = map[user.workerState] ?? ['off', user.workerState];
  return `<span class="tag ${cls}">${text}</span>`;
}

function accountCell(user) {
  const count = `<span class="account-count ${user.gameAccountCount ? 'has-accounts' : ''}">${user.gameAccountCount} / ${user.gameAccountLimit} 个游戏角色</span>`;
  if (!user.gameAccounts.length) return `${count}<span class="muted">未绑定</span>`;
  return `${count}<div class="game-account-list">${user.gameAccounts.map(acc => {
    const name = acc.nickname || acc.label || acc.id;
    const auto = acc.automationEnabled ? '<span class="tag ok">挂机开</span>' : '<span class="tag off">挂机关</span>';
    const quota = acc.quota;
    const quotaControl = !quota?.assigned
      ? '<span class="tag off">待用户分配额度</span>'
      : quota.valid
        ? `<span class="tag ok">剩 ${quota.remainingDays} 天 · 到期 ${esc(quota.expiresOn)} · 已锁定</span>`
        : `<span class="tag bad">已到期 ${esc(quota.expiresOn)} · 已锁定</span>`;
    return `<div class="game-account-row"><span>${esc(name)} <span class="muted">s${esc(acc.worldId ?? '?')}</span></span><div class="row-actions">${auto}${quotaControl}</div></div>`;
  }).join('')}</div>`;
}

async function loadUsers() {
  const data = await api('/api/admin/users');
  users = data.users;
  $('user-count').textContent = `已注册 ${users.length} 位用户`;
  $('log-uid').innerHTML = '<option value="">全部用户</option>' + users.map((u) => `<option value="${esc(u.id)}">${esc(u.username)}</option>`).join('');
  $('user-rows').innerHTML = users.map((u) => `
    <tr>
      <td><b>${esc(u.username)}</b><br><span class="muted">可分配 ${u.quotaSummary.availableDays} 天</span></td>
      <td>${accountCell(u)}</td>
      <td>${workerTag(u)}</td>
      <td>${esc(u.note) || '<span class="muted">-</span>'}</td>
      <td><div class="row-actions">
        <button class="btn ghost small" data-act="quota" data-id="${esc(u.id)}">增加可分配天数</button>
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
      const input = prompt(`给「${user.username}」增加几天可分配额度？`, '30');
      if (!input) return;
      const days = Number(input);
      if (!Number.isInteger(days) || days < 1 || days > 3650) return alert('请输入 1 至 3650 的整数天数。');
      btn.disabled = true;
      try {
        await api(`/api/admin/users/${user.id}/quota`, { method: 'POST', body: { days } });
      } finally { btn.disabled = false; }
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

const inviteForm = $('invite-form');
const inviteFields = inviteForm.elements;
const expiryDay = expiresAt => expiresAt ? new Date(expiresAt - 1 + 8 * 3600000).toISOString().slice(0, 10) : '';
function setInviteError(message) {
  $('invite-error').textContent = message;
  $('invite-error').hidden = !message;
}

function editInvite(invite) {
  editingInvite = invite?.id ?? null;
  inviteForm.reset();
  if (invite) {
    inviteFields.code.value = invite.code ?? '';
    inviteFields.maxUses.value = invite.maxUses;
    inviteFields.days.value = invite.days;
    inviteFields.expiresOn.value = expiryDay(invite.expiresAt);
    inviteFields.maxUses.focus();
  }
  $('invite-submit').textContent = invite ? '保存邀请码设置' : '生成邀请码';
  $('invite-cancel').hidden = !invite;
}

async function loadInvites() {
  ({ invites } = await api('/api/admin/invites'));
  $('invite-rows').innerHTML = invites.length ? invites.map(invite => {
    const state = !invite.enabled ? '已停用' : invite.expiresAt !== null && invite.expiresAt <= Date.now()
      ? '已过期' : invite.uses >= invite.maxUses ? '已用完' : '可用';
    const code = invite.code
      ? `<div class="invite-code-cell"><code>${esc(invite.code)}</code><button class="btn ghost small" data-invite="copy" data-id="${invite.id}">复制</button></div>`
      : '<span class="muted">旧记录未保存明文</span>';
    return `<tr>
      <td>${code}</td>
      <td>${esc(fmtTime(invite.createdAt))}</td>
      <td>${invite.uses} / ${invite.maxUses}</td>
      <td>${invite.days}</td>
      <td>${expiryDay(invite.expiresAt) || '长期有效'}</td>
      <td>${state}</td>
      <td><div class="row-actions">
        <button class="btn ghost small" data-invite="edit" data-id="${invite.id}">编辑</button>
        ${invite.code ? '' : `<button class="btn ghost small" data-invite="rotate" data-id="${invite.id}">换新码</button>`}
        <button class="btn ghost small" data-invite="toggle" data-id="${invite.id}">${invite.enabled ? '停用' : '启用'}</button>
      </div></td>
    </tr>`;
  }).join('') : '<tr><td colspan="7" class="muted">暂无邀请码</td></tr>';
}

inviteForm.addEventListener('submit', async event => {
  event.preventDefault();
  setInviteError('');
  $('invite-submit').disabled = true;
  try {
    const path = editingInvite ? '/api/admin/invites/' + editingInvite : '/api/admin/invites';
    const { invite } = await api(path, { method: editingInvite ? 'PATCH' : 'POST', body: {
      maxUses: inviteFields.maxUses.valueAsNumber, days: inviteFields.days.valueAsNumber,
      code: inviteFields.code.value.trim() || undefined,
      expiresOn: inviteFields.expiresOn.value || null,
    } });
    if (invite.code) {
      $('generated-invite').value = invite.code;
      $('invite-result').hidden = false;
      $('copy-invite').textContent = '复制';
    }
    editInvite(null);
    await loadInvites();
  } catch (error) {
    setInviteError(error.message);
  } finally {
    $('invite-submit').disabled = false;
  }
});

$('invite-cancel').addEventListener('click', () => editInvite(null));
$('copy-invite').addEventListener('click', async () => {
  const field = $('generated-invite');
  try {
    await navigator.clipboard.writeText(field.value);
    $('copy-invite').textContent = '已复制';
  } catch {
    field.select();
  }
});
$('invite-rows').addEventListener('click', async event => {
  const button = event.target.closest('button[data-invite]');
  const invite = invites.find(row => row.id === button?.dataset.id);
  if (!invite) return;
  setInviteError('');
  if (button.dataset.invite === 'edit') return editInvite(invite);
  if (button.dataset.invite === 'copy') {
    try {
      await navigator.clipboard.writeText(invite.code);
      button.textContent = '已复制';
    } catch {
      setInviteError('浏览器未授予剪贴板权限，请复制邀请码单元格中的文本。');
    }
    return;
  }
  if (button.dataset.invite === 'rotate') {
    if (!confirm('旧邀请码明文无法恢复。换新码后，之前发出的旧码将立即失效，确定继续吗？')) return;
    button.disabled = true;
    try {
      const { invite: rotated } = await api('/api/admin/invites/' + invite.id, { method: 'PATCH', body: { rotateCode: true } });
      $('generated-invite').value = rotated.code;
      $('invite-result').hidden = false;
      $('copy-invite').textContent = '复制';
      await loadInvites();
    } catch (error) {
      setInviteError(error.message);
    } finally {
      button.disabled = false;
    }
    return;
  }
  button.disabled = true;
  try {
    await api('/api/admin/invites/' + invite.id, { method: 'PATCH', body: { enabled: !invite.enabled } });
    await loadInvites();
  } catch (error) {
    setInviteError(error.message);
  } finally {
    button.disabled = false;
  }
});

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
  await Promise.all([loadOverview(), loadUsers(), loadInvites()]);
}

refresh().catch((err) => alert(err.message));
loadLogs().catch(() => {});
setInterval(refresh, 30000);
