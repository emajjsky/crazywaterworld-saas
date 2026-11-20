const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const fmt = (n) => Number(n).toLocaleString('zh-CN');
const hhmmss = (ts) => { const d = new Date(ts); const p = (x) => String(x).padStart(2, '0'); return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`; };
const fmtDateTime = (ts) => new Date(ts * 1000).toLocaleString('zh-CN', { hour12: false, month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
const isUnixSec = (k, v) => typeof v === 'number' && v > 1e8 && /(Time|At)$/.test(k);

// 卡片注册表：overview 轻卡共用一次 /api/overview；重卡各自懒加载对应 fork 状态 API。
const CARDS = [
  { id: 'role', title: '角色', src: 'overview' },
  { id: 'claimable', title: '可领奖励', src: 'overview' },
  { id: 'resources', title: '资源', src: 'overview' },
  { id: 'items', title: '道具库存', src: 'overview' },
  { id: 'heroes', title: '英雄', src: 'overview' },
  { id: 'afk', title: '挂机收益', src: 'overview' },
  { id: 'water', title: '海面建筑', src: 'overview' },
  { id: 'resFields', title: '资源田', src: 'overview' },
  { id: 'monthCard', title: '月卡', src: 'overview' },
  { id: 'weekCalendar', title: '周历活动', src: 'overview' },
  { id: 'fleets', title: '舰队编队', src: '/api/fleets/formation', heavy: true, ttl: 45000 },
  { id: 'trials', title: '试炼进度', src: '/api/trials', heavy: true, ttl: 60000 },
  { id: 'guild', title: '联盟', src: '/api/guild', heavy: true, ttl: 120000 },
  { id: 'equipment', title: '英雄装备', src: '/api/equipment', heavy: true, ttl: 90000 },
  { id: 'world', title: '世界动态', src: '/api/world', heavy: true, ttl: 60000 },
];
const cardById = Object.fromEntries(CARDS.map((c) => [c.id, c]));

let username = '';
let prefs = { order: [], hidden: [] };
let overviewData = null, overviewTs = 0, overviewStale = false, overviewErr = null, lastOvAttempt = 0;
const heavyState = new Map();
const cardEls = new Map();
const backoff = { overview: 0 };

const prefKey = () => `cw-dash-${username}`;
function loadPrefs() {
  try {
    const raw = JSON.parse(localStorage.getItem(prefKey()) || '{}');
    const ids = CARDS.map((c) => c.id);
    prefs = {
      order: Array.isArray(raw.order) ? raw.order.filter((x) => ids.includes(x)) : [],
      hidden: Array.isArray(raw.hidden) ? raw.hidden.filter((x) => ids.includes(x)) : [],
    };
  } catch { prefs = { order: [], hidden: [] }; }
}
function savePrefs() { localStorage.setItem(prefKey(), JSON.stringify(prefs)); }
function orderedCards() {
  const idx = new Map(prefs.order.map((id, i) => [id, i]));
  return [...CARDS].sort((a, b) => (idx.get(a.id) ?? 1e9) - (idx.get(b.id) ?? 1e9));
}

async function fetchState(path) {
  const res = await fetch(path, { headers: { 'X-GW-Dashboard': '1' } });
  if (res.status === 401) { location.href = '/platform/login'; throw new Error('unauthorized'); }
  if (res.status === 403) { location.href = '/platform/expired'; throw new Error('quota_expired'); }
  const meta = {
    updatedAt: Number(res.headers.get('x-gw-updated-at')) || Date.now(),
    stale: res.headers.get('x-gw-stale') === '1',
  };
  if (!res.ok) {
    const e = await res.json().catch(() => ({}));
    throw Object.assign(new Error(e.message || e.error || '加载失败'), { meta, status: res.status });
  }
  return { data: await res.json(), ...meta };
}

// 通用防御式渲染：任意 JSON 结构都能干净展示，上游字段变动也不会渲染崩溃。
function renderData(v, depth = 0) {
  if (v == null) return '<span class="empty">—</span>';
  if (Array.isArray(v)) {
    if (!v.length) return '<span class="empty">空</span>';
    if (v.every((x) => x && typeof x === 'object' && x.name != null)) {
      return '<div class="chips">' + v.slice(0, 30).map((x) => `<span class="chip">${esc(x.name)}${x.num != null ? ' <b>' + fmt(x.num) + '</b>' : x.count != null ? ' <b>' + fmt(x.count) + '</b>' : x.amount != null ? ' <b>' + fmt(x.amount) + '</b>' : ''}</span>`).join('') + (v.length > 30 ? `<span class="chip">+${v.length - 30}</span>` : '') + '</div>';
    }
    if (v.every((x) => x == null || typeof x !== 'object')) {
      return '<div class="chips">' + v.slice(0, 30).map((x) => `<span class="chip">${esc(x)}</span>`).join('') + '</div>';
    }
    return v.slice(0, 8).map((x) => renderData(x, depth + 1)).join('<hr style="border:none;border-top:1px solid var(--border);margin:6px 0">');
  }
  if (typeof v === 'object') {
    const entries = Object.entries(v).filter(([, val]) => typeof val !== 'function');
    if (!entries.length) return '<span class="empty">—</span>';
    let html = '<div class="kv">';
    const nested = [];
    for (const [k, val] of entries) {
      if (val != null && typeof val === 'object') { nested.push([k, val]); continue; }
      html += `<span class="k">${esc(k)}</span><span class="v">${isUnixSec(k, val) ? fmtDateTime(val) : typeof val === 'number' ? fmt(val) : esc(val)}</span>`;
    }
    html += '</div>';
    for (const [k, val] of nested) {
      html += `<details${depth > 0 ? '' : ' open'}><summary>${esc(k)}${Array.isArray(val) ? ' (' + val.length + ')' : ''}</summary>${renderData(val, depth + 1)}</details>`;
    }
    return html;
  }
  return typeof v === 'number' ? fmt(v) : esc(v);
}

const CLAIM_LABELS = { mainTask: '主线任务', daily: '每日任务', achievement: '成就', email: '邮件', afk: '挂机' };
function renderOverviewCard(card) {
  const d = overviewData;
  if (!d) return '<span class="loading">待加载</span>';
  switch (card.id) {
    case 'role': {
      const p = d.player || {};
      const rows = Object.entries(p).filter(([, v]) => v == null || typeof v !== 'object');
      return '<div class="kv">' + rows.map(([k, v]) => `<span class="k">${esc(k)}</span><span class="v">${typeof v === 'number' ? fmt(v) : esc(v)}</span>`).join('') + '</div>' + (d.status ? `<details><summary>连接状态</summary>${renderData(d.status)}</details>` : '');
    }
    case 'claimable': {
      const c = d.claimable || {};
      return Object.entries(CLAIM_LABELS).map(([k, lbl]) => { const n = c[k] ?? 0; return `<div class="claim-row"><span>${lbl}</span><span class="${n > 0 ? 'has' : ''}">${n > 0 ? fmt(n) + ' 可领' : '—'}</span></div>`; }).join('');
    }
    case 'resources': return renderData(d.resources);
    case 'heroes': {
      const h = d.heroes || {};
      const list = h.list || [];
      const rows = list.slice(0, 12).map((x) => `<span class="k">${esc(x.heroId ?? x.name)}</span><span class="v">lv${x.level ?? '-'} · ${x.star ?? 0}星 · 战力${fmt(x.power ?? 0)}</span>`).join('');
      return `<div class="kv"><span class="k">数量</span><span class="v">${fmt(h.count ?? 0)}</span><span class="k">总战力</span><span class="v">${fmt(h.power ?? 0)}</span>${rows}</div>` + (list.length > 12 ? `<span class="muted">另有 ${list.length - 12} 个英雄未列出</span>` : '');
    }
    case 'items': {
      const it = d.items || {};
      return `<div class="kv"><span class="k">种类</span><span class="v">${fmt(it.kinds ?? 0)}</span><span class="k">总数</span><span class="v">${fmt(it.total ?? 0)}</span></div>` + renderData(it.top);
    }
    case 'weekCalendar': {
      const list = d.weekCalendar?.items || [];
      if (!list.length) return '<span class="empty">空</span>';
      return '<div class="kv">' + list.map((x) => `<span class="k">${esc(x.name)}</span><span class="v">${esc(x.stage ?? '')}${x.endTime ? ' · 至 ' + fmtDateTime(x.endTime) : ''}</span>`).join('') + '</div>';
    }
    case 'afk': return renderData(d.afk);
    case 'water': return renderData(d.water);
    case 'resFields': return renderData(d.resFields);
    case 'monthCard': return renderData(d.monthCard);
    default: return renderData(d);
  }
}

function setBadge(id, text, cls = '') {
  const el = cardEls.get(id)?.querySelector('[data-badge]');
  if (el) { el.textContent = text; el.className = 'badge ' + cls; }
}
function setBody(id, html) {
  const el = cardEls.get(id)?.querySelector('[data-body]');
  if (el) el.innerHTML = html;
}

function renderOverviewCards() {
  for (const card of CARDS.filter((c) => c.src === 'overview')) {
    if (!cardEls.has(card.id)) continue;
    setBody(card.id, renderOverviewCard(card));
    setBadge(card.id, overviewStale ? '稍旧' : hhmmss(overviewTs), overviewStale ? 'stale' : '');
  }
}
function renderOverviewError() {
  for (const card of CARDS.filter((c) => c.src === 'overview')) {
    if (!cardEls.has(card.id)) continue;
    if (!overviewData) setBody(card.id, `<span class="err">${esc(overviewErr || '加载失败')}</span>`);
    setBadge(card.id, '重试中', 'err');
  }
}
function renderHeavy(card) {
  const st = heavyState.get(card.id);
  if (!st?.data) return;
  setBody(card.id, renderData(st.data) + `<details><summary>原始数据</summary><pre>${esc(JSON.stringify(st.data, null, 2))}</pre></details>`);
  setBadge(card.id, st.stale ? '稍旧' : hhmmss(st.ts), st.stale ? 'stale' : '');
}

async function loadOverview() {
  lastOvAttempt = Date.now();
  try {
    const { data, updatedAt, stale } = await fetchState('/api/overview');
    overviewData = data; overviewTs = updatedAt; overviewStale = stale; overviewErr = null; backoff.overview = 0;
    renderOverviewCards();
  } catch (e) {
    overviewErr = e.message; backoff.overview = Math.min(backoff.overview + 1, 4);
    renderOverviewError();
  }
  updateStatus();
}
async function loadHeavy(card, force = false) {
  const st = heavyState.get(card.id) || { visible: false, loaded: false, backoff: 0 };
  if (st.loading) return;
  if (!force && !st.visible) return;
  st.loading = true; heavyState.set(card.id, st);
  setBadge(card.id, '加载中');
  try {
    const { data, updatedAt, stale } = await fetchState(card.src);
    heavyState.set(card.id, { ...st, loading: false, loaded: true, data, ts: updatedAt, stale, err: null, backoff: 0 });
    renderHeavy(card);
  } catch (e) {
    heavyState.set(card.id, { ...st, loading: false, err: e.message, backoff: Math.min((st.backoff || 0) + 1, 4) });
    setBadge(card.id, '重试中', 'err');
    if (!st.loaded) setBody(card.id, `<span class="err">${esc(e.message)}</span>`);
  }
}

function updateStatus() {
  const parts = [];
  if (overviewTs) parts.push(`更新于 ${hhmmss(overviewTs)}`);
  if (overviewStale) parts.push('<span class="stale">数据稍旧</span>');
  if (overviewErr) parts.push(`<span class="stale">${esc(overviewErr)}</span>`);
  if (document.visibilityState !== 'visible') parts.push('已暂停（页面不可见）');
  $('status').innerHTML = parts.join(' · ') || '加载中…';
}

const observer = new IntersectionObserver((entries) => {
  for (const en of entries) {
    const id = en.target.dataset.id;
    const card = cardById[id];
    if (!card?.heavy) continue;
    const st = heavyState.get(id) || { loaded: false, backoff: 0 };
    st.visible = en.isIntersecting;
    heavyState.set(id, st);
    if (en.isIntersecting && !st.loaded) loadHeavy(card);
  }
}, { rootMargin: '100px' });

function buildCards() {
  observer.disconnect();
  cardEls.clear();
  $('grid').innerHTML = '';
  for (const card of orderedCards()) {
    if (prefs.hidden.includes(card.id)) continue;
    const el = document.createElement('section');
    el.className = 'dcard'; el.dataset.id = card.id;
    el.innerHTML = `<div class="dcard-head"><span class="title">${esc(card.title)}</span><span class="spacer"></span><span class="badge" data-badge></span>${card.heavy ? '<button class="icon-btn" data-refresh>刷新</button>' : ''}</div><div class="dcard-body" data-body><span class="loading">待加载</span></div>`;
    $('grid').appendChild(el);
    cardEls.set(card.id, el);
    if (card.heavy) {
      el.querySelector('[data-refresh]').addEventListener('click', () => loadHeavy(card, true));
      const st = heavyState.get(card.id);
      if (st?.loaded) renderHeavy(card);
      observer.observe(el);
    } else if (overviewData) {
      setBody(card.id, renderOverviewCard(card));
      setBadge(card.id, overviewStale ? '稍旧' : hhmmss(overviewTs), overviewStale ? 'stale' : '');
    }
  }
}

function tick() {
  const now = Date.now();
  if (document.visibilityState === 'visible') {
    const ovTtl = 30000 * Math.pow(2, backoff.overview || 0);
    if (now - overviewTs > ovTtl && now - lastOvAttempt > ovTtl) loadOverview();
    for (const card of CARDS.filter((c) => c.heavy)) {
      if (prefs.hidden.includes(card.id)) continue;
      const st = heavyState.get(card.id);
      if (!st?.visible || st.loading) continue;
      const ttl = (card.ttl || 60000) * Math.pow(2, st.backoff || 0);
      if (!st.loaded || now - st.ts > ttl) loadHeavy(card);
    }
  }
  setTimeout(tick, 5000);
}

function renderSettings() {
  $('pref-rows').innerHTML = orderedCards().map((card) => {
    const visible = !prefs.hidden.includes(card.id);
    return `<div class="pref-row" data-id="${card.id}">
      <label><input type="checkbox" data-vis ${visible ? 'checked' : ''}> ${esc(card.title)}${card.heavy ? ' <span class="muted">(按需加载)</span>' : ''}</label>
      <span class="move"><button class="icon-btn" data-up>↑</button><button class="icon-btn" data-down>↓</button></span>
    </div>`;
  }).join('');
}
function bindSettings() {
  $('settings-btn').addEventListener('click', () => { $('settings').hidden = !$('settings').hidden; if (!$('settings').hidden) renderSettings(); });
  $('settings-done').addEventListener('click', () => { $('settings').hidden = true; });
  $('show-all').addEventListener('click', () => { prefs.hidden = []; savePrefs(); renderSettings(); buildCards(); });
  $('reset-order').addEventListener('click', () => { prefs.order = []; savePrefs(); renderSettings(); buildCards(); });
  $('pref-rows').addEventListener('change', (e) => {
    const row = e.target.closest('.pref-row'); if (!row) return;
    const id = row.dataset.id;
    if (e.target.matches('[data-vis]')) {
      prefs.hidden = e.target.checked ? prefs.hidden.filter((x) => x !== id) : [...prefs.hidden, id];
      savePrefs(); buildCards();
    }
  });
  $('pref-rows').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-up],[data-down]'); if (!btn) return;
    const id = btn.closest('.pref-row').dataset.id;
    const order = orderedCards().map((c) => c.id);
    const i = order.indexOf(id);
    const j = btn.hasAttribute('data-up') ? i - 1 : i + 1;
    if (j < 0 || j >= order.length) return;
    [order[i], order[j]] = [order[j], order[i]];
    prefs.order = order; savePrefs(); renderSettings(); buildCards();
  });
  $('refresh-btn').addEventListener('click', () => {
    loadOverview();
    for (const card of CARDS.filter((c) => c.heavy)) {
      const st = heavyState.get(card.id);
      if (st?.visible && !prefs.hidden.includes(card.id)) loadHeavy(card, true);
    }
  });
}

document.addEventListener('visibilitychange', () => {
  updateStatus();
  if (document.visibilityState === 'visible') {
    backoff.overview = 0;
    loadOverview();
    for (const card of CARDS.filter((c) => c.heavy)) {
      const st = heavyState.get(card.id);
      if (st?.visible) { st.backoff = 0; loadHeavy(card, true); }
    }
  }
});

async function init() {
  const res = await fetch('/platform/api/me');
  if (res.status === 401) { location.href = '/platform/login'; return; }
  const me = await res.json();
  if (!me.quotaValid) { location.href = '/platform/expired'; return; }
  username = me.username;
  loadPrefs();
  buildCards();
  bindSettings();
  await loadOverview();
  setTimeout(tick, 5000);
}
init();