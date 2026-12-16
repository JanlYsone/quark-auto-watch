'use strict';

// 追更清单 Web 服务（零依赖 Node.js 版，对应 Flask app.py）。
// 启动：node server.js
// 环境变量：PORT（默认 8000）、QUARK_COOKIE、CINEMA_WATCH_SCHEDULER=0 可关闭调度。
const http = require('node:http');
const fs = require('node:fs/promises');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

const stateStore = require('./lib/state');
const {
  WEEKDAY_NAMES, createConfig, parseTime, parseWeekday, parseDerivatives, itemKeyword,
} = require('./lib/config');
const { runSearch, searchOnly } = require('./lib/pipeline');
const { QuarkClient } = require('./lib/quark');
const scheduler = require('./lib/scheduler');
const { log } = require('./lib/log');
const {
  nowMs, isoLocal, formatMinute, formatDateTime,
} = require('./lib/time');

const PUBLIC_DIR = path.join(__dirname, 'public');
const HOST = '0.0.0.0';
const PORT = Number(process.env.PORT || 8000);
const RUNS_PREVIEW = 12;

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
};

let schedulerOn = false;
let schedulerHint = '';
let schedulerTimer = null;
let tickRunning = false;

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

function readJsonBody(req, limit = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(new Error('请求体过大'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8').trim();
      if (!text) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(text));
      } catch (err) {
        reject(new Error('请求体不是合法 JSON'));
      }
    });
    req.on('error', reject);
  });
}

function config() {
  return createConfig(stateStore.quarkCookie(), stateStore.scopeFolder());
}

function serializeItem(item, cfg, state, ms) {
  const entry = state.dedupe[item.id] || {};
  const upcoming = scheduler.nextWindow(item, ms);
  return {
    id: item.id,
    name: item.name,
    type: item.type,
    weekdays: item.weekdays,
    weekdayName: item.weekdays.map((day) => WEEKDAY_NAMES[day - 1] || '').join('、'),
    time: item.time,
    suffix: item.suffix,
    derivatives: item.derivatives || [],
    enabled: item.enabled,
    keyword: itemKeyword(item, cfg.search.keywordSuffix),
    nextWindow: upcoming ? formatMinute(upcoming) : null,
    lastLink: entry.lastLink || '',
  };
}

async function statePayload() {
  const cfg = config();
  const state = stateStore.current();
  const ms = nowMs();
  const scopeFolder = cfg.scope_folder;
  let scopeFid = null;
  let scopeError = '';
  try {
    const client = new QuarkClient(stateStore.quarkCookie(), { scopeFolder });
    scopeFid = await client.resolveScope();
  } catch (err) {
    scopeError = String((err && err.message) || err);
  }
  const payload = {
    items: state.items.map((item) => serializeItem(item, cfg, state, ms)),
    runs: state.runs.slice(-RUNS_PREVIEW).reverse(),
    schedulerOn,
    quarkConfigured: Boolean(stateStore.quarkCookie()),
    schedulerHint,
    now: isoLocal(ms),
    scope: { folder: scopeFolder, fid: scopeFid },
  };
  if (scopeError) payload.scopeError = scopeError;
  return payload;
}

async function upsertItem(req, res) {
  const body = await readJsonBody(req);
  const name = String(body.name || '').trim();
  if (!name) {
    sendJson(res, 400, { error: '名称不能为空' });
    return;
  }

  let weekdays;
  let timeText;
  try {
    const rawList = Array.isArray(body.weekdays)
      ? body.weekdays
      : (body.weekday === undefined || body.weekday === null
        || String(body.weekday).trim() === '') ? [1] : [body.weekday];
    weekdays = [...new Set(rawList.map((value) => parseWeekday(value)))].sort((a, b) => a - b);
    if (!weekdays.length) {
      sendJson(res, 400, { error: '至少选择一个星期' });
      return;
    }
    timeText = String(body.time || '20:00').trim();
    parseTime(timeText);
  } catch (err) {
    sendJson(res, 400, { error: err.message });
    return;
  }

  const state = stateStore.current();
  const suffix = String(body.suffix || '').trim();
  const derivatives = parseDerivatives(body.derivatives);
  const enabled = body.enabled === undefined ? true : Boolean(body.enabled);
  const existing = body.id
    ? state.items.find((item) => item.id === String(body.id))
    : null;

  let item;
  if (existing) {
    existing.name = name;
    if (body.type) existing.type = String(body.type);
    existing.weekdays = weekdays;
    existing.time = timeText;
    existing.suffix = suffix;
    existing.derivatives = derivatives;
    existing.enabled = enabled;
    item = existing;
  } else {
    item = {
      id: randomUUID(),
      name,
      type: String(body.type || '综艺'),
      weekdays,
      time: timeText,
      suffix,
      derivatives,
      enabled,
    };
    state.items.push(item);
  }

  await stateStore.persist();
  sendJson(res, 200, { ok: true, item: serializeItem(item, config(), state, nowMs()) });
}

async function toggleItem(res, id) {
  const state = stateStore.current();
  const item = state.items.find((entry) => entry.id === id);
  if (!item) {
    sendJson(res, 404, { error: `未找到条目：${id}` });
    return;
  }
  item.enabled = !item.enabled;
  await stateStore.persist();
  sendJson(res, 200, { ok: true, item: serializeItem(item, config(), state, nowMs()) });
}

async function deleteItem(res, id) {
  const state = stateStore.current();
  const item = state.items.find((entry) => entry.id === id);
  if (!item) {
    sendJson(res, 404, { error: `未找到条目：${id}` });
    return;
  }
  state.items = state.items.filter((entry) => entry.id !== id);
  delete state.dedupe[id];
  await stateStore.persist();
  sendJson(res, 200, { ok: true, id, name: item.name });
}

async function runItem(res, id) {
  const state = stateStore.current();
  const item = state.items.find((entry) => entry.id === id);
  if (!item) {
    sendJson(res, 404, { error: `未找到条目：${id}` });
    return;
  }

  const cfg = config();
  let record;
  try {
    record = await runSearch(itemKeyword(item, cfg.search.keywordSuffix), cfg, {
      save: true,
      baseName: item.name,
      derivatives: item.derivatives || [],
    });
  } catch (err) {
    log(`执行失败：${(err && err.message) || err}`);
    sendJson(res, 500, { error: String((err && err.message) || err) });
    return;
  }
  record.name = item.name;
  stateStore.appendRun(record);
  await stateStore.persist();
  sendJson(res, 200, record);
}

async function searchHandler(res, query) {
  const keyword = String(query || '').trim();
  if (!keyword) {
    sendJson(res, 400, { error: '缺少查询参数 q' });
    return;
  }
  const results = await searchOnly(keyword, config());
  sendJson(res, 200, { query: keyword, results });
}

async function saveSettings(req, res) {
  const body = await readJsonBody(req);
  const state = stateStore.current();
  if (body.cookie !== undefined) {
    state.quarkCookie = String(body.cookie || '').trim();
  }
  await stateStore.persist();
  sendJson(res, 200, { ok: true, quarkConfigured: Boolean(stateStore.quarkCookie()) });
}

async function serveStatic(res, pathname) {
  const relative = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
  const filePath = path.resolve(PUBLIC_DIR, relative);
  if (filePath !== PUBLIC_DIR && !filePath.startsWith(PUBLIC_DIR + path.sep)) {
    sendJson(res, 404, { error: 'Not found' });
    return;
  }
  try {
    const data = await fs.readFile(filePath);
    res.writeHead(200, {
      'Content-Type': MIME_TYPES[path.extname(filePath).toLowerCase()] || 'application/octet-stream',
      'Cache-Control': 'no-store',
      'Content-Length': data.length,
    });
    res.end(data);
  } catch (err) {
    sendJson(res, 404, { error: 'Not found' });
  }
}

async function handle(req, res) {
  const method = req.method || 'GET';
  const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
  let pathname;
  try {
    pathname = decodeURIComponent(url.pathname);
  } catch (err) {
    sendJson(res, 400, { error: '非法路径' });
    return;
  }

  if (method === 'GET' && pathname === '/api/health') {
    sendJson(res, 200, { status: 'ok', time: isoLocal(nowMs()) });
    return;
  }

  if (method === 'GET' && pathname === '/api/state') {
    sendJson(res, 200, await statePayload());
    return;
  }

  if (method === 'POST' && pathname === '/api/items') {
    await upsertItem(req, res);
    return;
  }

  if (method === 'POST' && pathname === '/api/settings') {
    await saveSettings(req, res);
    return;
  }

  if (method === 'GET' && pathname === '/api/search') {
    await searchHandler(res, url.searchParams.get('q'));
    return;
  }

  const action = /^\/api\/items\/([^/]+)\/(toggle|run)$/.exec(pathname);
  if (action && method === 'POST') {
    const id = action[1];
    if (action[2] === 'toggle') {
      await toggleItem(res, id);
    } else {
      await runItem(res, id);
    }
    return;
  }

  const single = /^\/api\/items\/([^/]+)$/.exec(pathname);
  if (single && method === 'DELETE') {
    await deleteItem(res, single[1]);
    return;
  }

  if (method === 'GET' || method === 'HEAD') {
    await serveStatic(res, pathname);
    return;
  }

  sendJson(res, 405, { error: '方法不支持' });
}

function startScheduler() {
  if (process.env.CINEMA_WATCH_SCHEDULER === '0') {
    schedulerHint = '调度未启动（CINEMA_WATCH_SCHEDULER=0）';
    log('调度未启动（CINEMA_WATCH_SCHEDULER=0）');
    return;
  }

  const cfg = config();
  const poll = Number(cfg.schedule.pollSeconds) || 30;
  schedulerOn = true;
  schedulerHint = `每 ${poll} 秒检查一次；更新后 ${cfg.schedule.windowMinutes} 分钟内`
    + `每 ${cfg.schedule.intervalMinutes} 分钟搜索一次`;

  const items = stateStore.current().items;
  log(`调度启动：${items.length} 个条目，每 ${poll} 秒检查一次`);
  for (const item of items) {
    const upcoming = scheduler.nextWindow(item, nowMs());
    if (upcoming) {
      log(`  ${item.name}：下次窗口 ${formatDateTime(upcoming)}`);
    } else {
      log(`  ${item.name}：未启用或星期配置异常`);
    }
  }

  schedulerTimer = setInterval(runSchedulerTick, poll * 1000);
  runSchedulerTick();
}

async function runSchedulerTick() {
  if (tickRunning) return;
  tickRunning = true;
  try {
    await scheduler.tick(config(), stateStore.current().items);
  } catch (err) {
    log(`本轮执行异常：${(err && err.message) || err}`);
  } finally {
    tickRunning = false;
  }
}

async function main() {
  await stateStore.init();
  log(`状态存储：${stateStore.USE_REDIS ? 'Upstash Redis' : stateStore.STATE_PATH}`);

  const server = http.createServer((req, res) => {
    handle(req, res).catch((err) => {
      log(`请求处理失败：${(err && err.message) || err}`);
      if (!res.headersSent) {
        sendJson(res, 500, { error: '服务器内部错误' });
      } else {
        res.end();
      }
    });
  });

  server.listen(PORT, HOST, () => {
    log(`Web 服务已启动：http://${HOST}:${PORT}`);
  });

  startScheduler();

  const shutdown = () => {
    if (schedulerTimer) clearInterval(schedulerTimer);
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 2000).unref();
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((err) => {
  log(`启动失败：${(err && err.stack) || err}`);
  process.exit(1);
});
