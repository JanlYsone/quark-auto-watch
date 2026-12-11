'use strict';

const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const STATE_DIR = path.join(process.env.TMPDIR || os.tmpdir(), 'cinema-watch');
const STATE_PATH = path.join(STATE_DIR, 'state.json');
const MAX_RUNS = 100;

let state = emptyState();
let loaded = false;
let writeChain = Promise.resolve();

function emptyState() {
  return { items: [], quarkCookie: '', scopeFolder: '', runs: [], dedupe: {} };
}

function normalizeItem(raw) {
  if (!raw || typeof raw !== 'object' || !raw.name) return null;
  return {
    name: String(raw.name),
    type: String(raw.type || '综艺'),
    weekday: Number(raw.weekday) || 1,
    time: String(raw.time || '20:00'),
    suffix: String(raw.suffix || ''),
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
  }
  return base;
}

async function init() {
  try {
    const text = await fs.readFile(STATE_PATH, 'utf8');
    state = normalize(JSON.parse(text));
  } catch (err) {
    state = emptyState();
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
  writeChain = writeChain.then(async () => {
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
  MAX_RUNS,
  init,
  current,
  persist,
  appendRun,
  quarkCookie,
  scopeFolder,
  emptyState,
};
