'use strict';

const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { parseDerivatives } = require('./config');

const STATE_DIR = path.join(process.env.TMPDIR || os.tmpdir(), 'cinema-watch');
const STATE_PATH = path.join(STATE_DIR, 'state.json');
const MAX_RUNS = 100;

// Upstash Redis（REST）持久化：配置 URL 与 Token 后替代临时目录文件。
// 未配置时回退到本地文件，便于本机运行。
const REDIS_URL = String(process.env.UPSTASH_REDIS_REST_URL || '').trim().replace(/\/+$/, '');
const REDIS_TOKEN = String(process.env.UPSTASH_REDIS_REST_TOKEN || '').trim();
const USE_REDIS = Boolean(REDIS_URL && REDIS_TOKEN);
const STATE_KEY = process.env.CW_STATE_KEY || 'cinema-watch:state';
const STATE_BACKEND = USE_REDIS ? 'redis' : 'file';

let state = emptyState();
let loaded = false;
let writeChain = Promise.resolve();

function emptyState() {
  return { items: [], quarkCookie: '', scopeFolder: '', runs: [], dedupe: {} };
}

function normalizeWeekdays(raw) {
  const source = Array.isArray(raw.weekdays) ? raw.weekdays : [raw.weekday];
  const out = [];
  for (const value of source) {
    const day = Number(value);
    if (Number.isInteger(day) && day >= 1 && day <= 7 && !out.includes(day)) {
      out.push(day);
    }
  }
  out.sort((left, right) => left - right);
  return out.length ? out : [1];
}

function normalizeItem(raw) {
  if (!raw || typeof raw !== 'object' || !raw.name) return null;
  return {
    id: String(raw.id || randomUUID()),
    name: String(raw.name),
    type: String(raw.type || '综艺'),
    weekdays: normalizeWeekdays(raw),
    time: String(raw.time || '20:00'),
    suffix: String(raw.suffix || ''),
    derivatives: parseDerivatives(raw.derivatives),
    enabled: raw.enabled === undefined ? true : Boolean(raw.enabled),
  };
}

function normalize(raw) {
  const base = emptyState();
  if (!raw || typeof raw !== 'object') return base;
  if (Array.isArray(raw.items)) {
    base.items = raw.items.map(normalizeItem).filter(Boolean);
  }
  if (typeof raw.quarkCookie === 'string') {
    base.quarkCookie = raw.quarkCookie;
  }
  if (typeof raw.scopeFolder === 'string') {
    base.scopeFolder = raw.scopeFolder;
  }
  if (Array.isArray(raw.runs)) {
    base.runs = raw.runs.filter((run) => run && typeof run === 'object').slice(-MAX_RUNS);
  }
  if (raw.dedupe && typeof raw.dedupe === 'object' && !Array.isArray(raw.dedupe)) {
    for (const [name, entry] of Object.entries(raw.dedupe)) {
      if (entry && typeof entry === 'object') base.dedupe[name] = entry;
    }
    // 旧版本以名称为键，这里迁移到条目 id，避免同名条目互相覆盖。
    for (const item of base.items) {
      if (base.dedupe[item.name] && !base.dedupe[item.id]) {
        base.dedupe[item.id] = base.dedupe[item.name];
      }
    }
  }
  return base;
}

async function redisRequest(command, init = {}) {
  const response = await fetch(`${REDIS_URL}/${command}`, {
    ...init,
    headers: { Authorization: `Bearer ${REDIS_TOKEN}`, ...(init.headers || {}) },
    signal: AbortSignal.timeout(15000),
  });
  const text = await response.text();
  let data = null;
  try {
    data = JSON.parse(text);
  } catch (err) {
    data = null;
  }
  if (!response.ok || !data || data.error) {
    throw new Error(`Upstash ${command.split('/')[0]} 失败：${(data && data.error) || response.status}`);
  }
  return data.result;
}

/** 读取远端状态；读取失败直接抛错，避免用空状态覆盖已有数据。 */
async function readRemote() {
  const result = await redisRequest(`get/${encodeURIComponent(STATE_KEY)}`);
  if (!result) return emptyState();
  try {
    return normalize(JSON.parse(result));
  } catch (err) {
    throw new Error(`Upstash 中的状态不是合法 JSON：${err.message}`);
  }
}

async function writeRemote(snapshot) {
  await redisRequest(`set/${encodeURIComponent(STATE_KEY)}`, { method: 'POST', body: snapshot });
}

async function init() {
  if (USE_REDIS) {
    state = await readRemote();
  } else {
    try {
      const text = await fs.readFile(STATE_PATH, 'utf8');
      state = normalize(JSON.parse(text));
    } catch (err) {
      state = emptyState();
    }
  }
  loaded = true;
  return state;
}

function current() {
  if (!loaded) throw new Error('state 尚未初始化');
  return state;
}

function persist() {
  const snapshot = JSON.stringify(state, null, 2);
  // 先吞掉上次失败，避免一次网络抖动让后续写入永久失效。
  writeChain = writeChain.catch(() => {}).then(async () => {
    if (USE_REDIS) {
      await writeRemote(snapshot);
      return;
    }
    await fs.mkdir(STATE_DIR, { recursive: true });
    await fs.writeFile(STATE_PATH, snapshot, 'utf8');
  });
  return writeChain;
}

function appendRun(record) {
  state.runs.push(record);
  if (state.runs.length > MAX_RUNS) {
    state.runs = state.runs.slice(-MAX_RUNS);
  }
}

/** 环境变量 QUARK_COOKIE 优先于已保存的 Cookie。 */
function quarkCookie() {
  if (process.env.QUARK_COOKIE) return process.env.QUARK_COOKIE;
  return state.quarkCookie || '';
}

/** 环境变量 CW_SCOPE_FOLDER 优先于已保存的操作目录设置。 */
function scopeFolder() {
  if (process.env.CW_SCOPE_FOLDER) return process.env.CW_SCOPE_FOLDER;
  return state.scopeFolder || '';
}

module.exports = {
  STATE_DIR,
  STATE_PATH,
  STATE_BACKEND,
  USE_REDIS,
  MAX_RUNS,
  init,
  current,
  persist,
  appendRun,
  quarkCookie,
  scopeFolder,
  emptyState,
};
