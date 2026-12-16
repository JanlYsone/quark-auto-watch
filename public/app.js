'use strict';

const WEEKDAY_NAMES = ['周一', '周二', '周三', '周四', '周五', '周六', '周日'];

const STATUS_TEXT = {
  saved: '已保存',
  found: '已找到',
  found_no_cookie: '已找到（未保存）',
  duplicate: '重复跳过',
  no_results: '无搜索结果',
  no_quark: '无夸克资源',
  no_link: '未解析到链接',
  save_failed: '保存失败',
  error: '执行出错',
};

const OK_STATUSES = new Set(['saved', 'found', 'found_no_cookie', 'duplicate']);
const WARN_STATUSES = new Set(['no_results', 'no_quark', 'no_link']);

const el = (id) => document.getElementById(id);

let itemsById = new Map();
let editingId = '';

function escapeHtml(value) {
  return String(value === undefined || value === null ? '' : value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

async function api(method, url, payload) {
  const options = { method, headers: {} };
  if (payload !== undefined) {
    options.headers['Content-Type'] = 'application/json';
    options.body = JSON.stringify(payload);
  }
  const response = await fetch(url, options);
  let data = null;
  try {
    data = await response.json();
  } catch (err) {
    data = null;
  }
  if (!response.ok) {
    throw new Error((data && data.error) || `请求失败（${response.status}）`);
  }
  return data;
}

function flash(message, kind) {
  const isError = kind === 'error';
  const box = document.createElement('div');
  box.className = `flash ${isError ? 'error' : 'ok'}`;

  const tag = document.createElement('span');
  tag.className = 'flash-tag';
  tag.textContent = isError ? 'ERROR' : 'OK';

  const text = document.createElement('span');
  text.className = 'flash-text';
  text.textContent = message;

  box.appendChild(tag);
  box.appendChild(text);
  el('flashes').appendChild(box);
  setTimeout(() => box.remove(), 8000);
}

function itemStatus(item) {
  if (!item.enabled) return '<span class="stamp off">已停用</span>';
  if (item.lastLink) {
    return `<a class="stamp live" href="${escapeHtml(item.lastLink)}" target="_blank" rel="noopener">最近命中</a>`;
  }
  return '<span class="stamp wait">等待窗口</span>';
}

function renderItems(items) {
  itemsById = new Map(items.map((item) => [item.id, item]));
  el('item-count').textContent = String(items.length);
  el('items-wrap').hidden = items.length === 0;
  el('items-empty').hidden = items.length > 0;

  el('items-body').innerHTML = items.map((item) => {
    const name = escapeHtml(item.name);
    const id = escapeHtml(item.id);
    const weekday = escapeHtml(item.weekdayName || (item.weekdays || [])
      .map((day) => WEEKDAY_NAMES[day - 1] || '').join('、'));
    const derivatives = (item.derivatives || []).join('、');
    const keywordText = derivatives ? `${item.keyword}（衍生：${derivatives}）` : item.keyword;
    return `
      <tr class="${item.enabled ? '' : 'disabled'}">
        <td class="cell-name"><span class="name">${name}</span></td>
        <td>${escapeHtml(item.type)}</td>
        <td class="mono">${weekday} ${escapeHtml(item.time)}</td>
        <td class="mono ellipsis" title="${escapeHtml(keywordText)}">${escapeHtml(keywordText)}</td>
        <td class="mono">${item.nextWindow ? escapeHtml(item.nextWindow) : '—'}</td>
        <td>${itemStatus(item)}</td>
        <td class="right actions-cell">
          <button class="btn tiny" data-action="run" data-id="${id}">立即搜索</button>
          <button class="btn tiny" data-action="edit" data-id="${id}">编辑</button>
          <button class="btn tiny" data-action="toggle" data-id="${id}">${item.enabled ? '停用' : '启用'}</button>
          <button class="btn tiny danger" data-action="delete" data-id="${id}">删除</button>
        </td>
      </tr>`;
  }).join('');
}

function renderRuns(runs) {
  el('runs-wrap').hidden = runs.length === 0;
  el('runs-empty').hidden = runs.length > 0;

  el('runs-body').innerHTML = runs.map((run) => {
    const status = run.status || '';
    const stampClass = OK_STATUSES.has(status) ? 'ok' : (WARN_STATUSES.has(status) ? 'warn' : 'err');
    const time = String(run.time || '').replace('T', ' ').slice(5, 16);
    const link = run.link
      ? `<a href="${escapeHtml(run.link)}" target="_blank" rel="noopener">${escapeHtml(run.link)}</a>`
      : '<span class="muted">—</span>';
    return `
      <tr>
        <td class="mono">${escapeHtml(time)}</td>
        <td class="cell-name"><span class="name">${escapeHtml(run.name || '—')}</span></td>
        <td class="mono ellipsis">${escapeHtml(run.keyword || '')}</td>
        <td><span class="stamp ${stampClass}">${escapeHtml(STATUS_TEXT[status] || status)}</span></td>
        <td class="ellipsis link-cell">${link}</td>
      </tr>`;
  }).join('');
}

function renderState(data) {
  const pill = el('scheduler-pill');
  pill.textContent = data.schedulerOn ? '调度运行中' : '调度未启动';
  pill.className = `pill ${data.schedulerOn ? 'on' : 'off'}`;
  pill.title = data.schedulerHint || '';

  el('clock').textContent = String(data.now || '').replace('T', ' ');

  const status = el('quark-status');
  status.textContent = data.quarkConfigured ? '已配置' : '未配置';
  status.className = `stamp ${data.quarkConfigured ? 'live' : 'off'}`;

  const scope = data.scope || {};
  el('scope-folder').textContent = scope.folder || '—';
  const scopeWarning = el('scope-warning');
  if (data.scopeError) {
    scopeWarning.textContent = `操作目录未就绪：${data.scopeError}`;
    scopeWarning.hidden = false;
  } else {
    scopeWarning.textContent = '';
    scopeWarning.hidden = true;
  }

  renderItems(data.items || []);
  renderRuns(data.runs || []);
}

async function refresh() {
  renderState(await api('GET', '/api/state'));
}

function weekdayInputs() {
  return [...el('field-weekdays').querySelectorAll('input[type="checkbox"]')];
}

function checkedWeekdays() {
  return weekdayInputs()
    .filter((input) => input.checked)
    .map((input) => Number(input.value))
    .sort((left, right) => left - right);
}

function setWeekdays(days) {
  const picked = new Set(days);
  for (const input of weekdayInputs()) {
    input.checked = picked.has(Number(input.value));
  }
}

function resetForm() {
  editingId = '';
  el('item-form').reset();
  el('field-time').value = '20:00';
  el('field-enabled').checked = true;
  setWeekdays([1]);
  el('form-title').textContent = '添加追更';
  el('submit-btn').textContent = '添加';
  el('cancel-edit').hidden = true;
}

function startEdit(id) {
  const item = itemsById.get(id);
  if (!item) return;
  editingId = id;
  el('field-name').value = item.name;
  el('field-type').value = item.type;
  setWeekdays(item.weekdays || [item.weekday] || [1]);
  el('field-time').value = item.time;
  el('field-suffix').value = item.suffix || '';
  el('field-derivatives').value = (item.derivatives || []).join('、');
  el('field-enabled').checked = Boolean(item.enabled);
  el('form-title').textContent = '编辑条目';
  el('submit-btn').textContent = '保存修改';
  el('cancel-edit').hidden = false;
  el('field-name').focus();
}

async function handleAction(button) {
  const id = button.dataset.id;
  const action = button.dataset.action;
  const item = itemsById.get(id) || {};
  const name = item.name || '';

  if (action === 'edit') {
    startEdit(id);
    return;
  }

  try {
    if (action === 'delete') {
      if (!window.confirm(`确定删除 ${name} 吗？`)) return;
      await api('DELETE', `/api/items/${encodeURIComponent(id)}`);
      flash(`已删除：${name}`, 'ok');
      if (editingId === id) resetForm();
    } else if (action === 'toggle') {
      const data = await api('POST', `/api/items/${encodeURIComponent(id)}/toggle`);
      flash(`${name} 已${data.item.enabled ? '启用' : '停用'}`, 'ok');
    } else if (action === 'run') {
      const original = button.textContent;
      button.disabled = true;
      button.setAttribute('aria-busy', 'true');
      button.textContent = '搜索中…';
      try {
        const record = await api('POST', `/api/items/${encodeURIComponent(id)}/run`);
        const status = STATUS_TEXT[record.status] || record.status;
        let message = `${name}：${status}`;
        if (record.link) message += ` · ${record.link}`;
        if (record.message) message += ` · ${record.message}`;
        flash(message, OK_STATUSES.has(record.status) ? 'ok' : 'error');
      } finally {
        button.disabled = false;
        button.removeAttribute('aria-busy');
        button.textContent = original;
      }
    }
    await refresh();
  } catch (err) {
    flash(err.message, 'error');
  }
}

el('items-body').addEventListener('click', (event) => {
  const button = event.target.closest('button[data-action]');
  if (button) handleAction(button);
});

el('empty-focus').addEventListener('click', () => {
  el('field-name').focus();
});

el('item-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const weekdays = checkedWeekdays();
  if (!weekdays.length) {
    flash('请至少选择一个更新日', 'error');
    return;
  }
  const payload = {
    name: el('field-name').value.trim(),
    type: el('field-type').value,
    weekdays,
    time: el('field-time').value || '20:00',
    suffix: el('field-suffix').value.trim(),
    derivatives: el('field-derivatives').value.trim(),
    enabled: el('field-enabled').checked,
  };
  if (editingId) payload.id = editingId;
  try {
    await api('POST', '/api/items', payload);
    flash(editingId ? `已更新：${payload.name}` : `已添加：${payload.name}`, 'ok');
    resetForm();
    await refresh();
  } catch (err) {
    flash(err.message, 'error');
  }
});

el('cancel-edit').addEventListener('click', resetForm);

el('settings-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const cookie = el('field-cookie').value.trim();
  try {
    const data = await api('POST', '/api/settings', { cookie });
    el('field-cookie').value = '';
    flash(data.quarkConfigured ? '夸克 Cookie 已保存' : '夸克 Cookie 已清空', 'ok');
    await refresh();
  } catch (err) {
    flash(err.message, 'error');
  }
});

refresh().catch((err) => flash(err.message, 'error'));
