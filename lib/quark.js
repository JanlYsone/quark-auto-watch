'use strict';

// 夸克网盘保存客户端（Cookie 鉴权，原生接口）。
// 设计原则：只增不删。
//   1. 所有读写严格限制在根目录下的操作目录（默认 watching）内；
//   2. 只转存分享中的「最新一期」文件，不整包转存；配置了衍生节目关键词时，
//      在同一分享里按关键词为每个衍生节目各挑最新一期；
//   3. 绝不删除、重命名或移动任何已有内容。
const SHARE_API = 'https://drive.quark.cn/1/clouddrive';
const PC_API = 'https://drive-pc.quark.cn/1/clouddrive';

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 '
  + '(KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

const DEFAULT_SCOPE_FOLDER = 'watching';
const SCOPE_FID_TTL_MS = 60 * 1000;
const LIST_PAGE_SIZE = 200;
const LIST_MAX_PAGES = 10;
// 剩余空间需要比本次所需多出的余量，避免刚好卡满导致任务失败。
const SPACE_MARGIN = 1.05;
const QUALITY_4K = /4k|2160/i;
// 只有视频文件参与选期：分享里的广告图、说明图等非视频不再被当成「最新一期」。
const VIDEO_EXT = /\.(mp4|mkv|mov|avi|flv|wmv|webm|m4v|ts|m2ts|mts|rmvb|rm|mpg|mpeg|3gp|f4v|vob)$/i;

const scopeCache = new Map();

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// 网盘写操作的全局串行锁：调度与手动保存不会交叉执行。
let writeQueue = Promise.resolve();

function withWriteLock(task) {
  const result = writeQueue.then(task);
  writeQueue = result.then(() => {}, () => {});
  return result;
}

const CN_NUM = { 零: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };

/** 把「十」「十二」「二十三」这类中文数字转成整数；无法识别返回 0。 */
function cnNumber(text) {
  const raw = String(text || '');
  if (!raw) return 0;
  if (/^\d+$/.test(raw)) return Number(raw);
  if (raw === '十') return 10;
  const tenAt = raw.indexOf('十');
  if (tenAt === -1) return CN_NUM[raw] || 0;
  const head = raw.slice(0, tenAt);
  const tail = raw.slice(tenAt + 1);
  const tens = head ? (CN_NUM[head] || 0) : 1;
  const ones = tail ? (CN_NUM[tail] || 0) : 0;
  return tens * 10 + ones;
}

/** 解析「第N期」；没有返回 0。 */
function parsePeriod(name) {
  const match = /第\s*([0-9]+|[零一二两三四五六七八九十]+)\s*期/.exec(String(name || ''));
  return match ? cnNumber(match[1]) : 0;
}

/** 解析 2026.12.12 / 2026-12-12 / 20261212 形式的日期；没有返回 0。 */
function parseDate(name) {
  const match = /(20\d{2})[.\-_/]?(\d{1,2})[.\-_/]?(\d{1,2})/.exec(String(name || ''));
  if (!match) return 0;
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return 0;
  return Number(`${match[1]}${String(month).padStart(2, '0')}${String(day).padStart(2, '0')}`);
}

/** 排序依据：优先「第N期」，其次文件名日期，最后文件更新时间。 */
function episodeRank(file) {
  const name = String((file && file.file_name) || '');
  const period = parsePeriod(name);
  if (period > 0) return [2, period];
  const date = parseDate(name);
  if (date > 0) return [1, date];
  return [0, Number((file && (file.updated_at || file.created_at)) || 0)];
}

/** 比较两个 [种类, 数值] 排序键：left 更新返回正数，更旧返回负数。 */
function compareRank(left, right) {
  return (Number(left[0]) - Number(right[0]))
    || (Number(left[1]) - Number(right[1]));
}

function isVideoFile(file) {
  return VIDEO_EXT.test(String((file && file.file_name) || '').trim());
}

/**
 * 从分享文件里挑出「最新一期」：
 * - 先按 期数 → 日期 → 更新时间 定位最新一组；
 * - 同一组里如果有 4K 版本，只保留 4K，避免同一集存两份。
 */
function pickLatest(files) {
  const usable = (files || []).filter((file) => file && file.file_type !== 0 && file.fid);
  if (!usable.length) return [];
  const ranked = usable.map((file) => ({ file, rank: episodeRank(file) }));
  ranked.sort((left, right) => (
    right.rank[0] - left.rank[0] || right.rank[1] - left.rank[1]
  ));
  const top = ranked[0].rank;
  let group = ranked
    .filter((item) => item.rank[0] === top[0] && item.rank[1] === top[1])
    .map((item) => item.file);
  const only4k = group.filter((file) => QUALITY_4K.test(String(file.file_name || '')));
  if (only4k.length) group = only4k;
  return group;
}

/** 文件是否命中衍生节目关键词：同时检查文件名与分享内的目录路径。 */
function matchDerivative(file, tag) {
  const needle = String(tag || '').trim().toLowerCase();
  if (!needle) return false;
  const dir = String((file && file.sharePath) || '');
  const name = String((file && file.file_name) || '');
  return `${dir}/${name}`.toLowerCase().includes(needle);
}

/**
 * 挑出本次要转存的文件（只考虑视频文件）：
 * - 正期：未被任何衍生关键词命中的视频里挑最新一期；
 * - 衍生节目：每个衍生关键词命中的视频里各挑最新一期；
 * - 每组内部同样 4K 优先，结果按 fid 去重。
 * 返回 { files, mainRank }，mainRank 为正期所选组的排序键（无正期时为 null）。
 */
function pickForSave(files, derivatives = []) {
  const usable = (files || []).filter((file) => file
    && file.file_type !== 0 && file.fid && isVideoFile(file));
  if (!usable.length) return { files: [], mainRank: null };
  const tags = (Array.isArray(derivatives) ? derivatives : [derivatives])
    .map((tag) => String(tag || '').trim())
    .filter(Boolean);
  const picked = [];
  const seen = new Set();
  const add = (group) => {
    for (const file of group) {
      if (seen.has(file.fid)) continue;
      seen.add(file.fid);
      picked.push(file);
    }
  };
  const main = tags.length
    ? usable.filter((file) => !tags.some((tag) => matchDerivative(file, tag)))
    : usable;
  const mainPicked = pickLatest(main);
  add(mainPicked);
  const mainRank = mainPicked.length ? episodeRank(mainPicked[0]) : null;
  for (const tag of tags) {
    add(pickLatest(usable.filter((file) => matchDerivative(file, tag))));
  }
  return { files: picked, mainRank };
}

function gb(bytes) {
  return (Number(bytes || 0) / 1024 ** 3).toFixed(2);
}

class QuarkClient {
  constructor(cookie = '', options = {}) {
    this.cookie = cookie || '';
    const folder = String((options && options.scopeFolder) || '').trim();
    this.scopeFolder = folder || DEFAULT_SCOPE_FOLDER;
  }

  hasCookie() {
    return Boolean(this.cookie);
  }

  async _request(url, options = {}) {
    const {
      method = 'GET', query = null, body = null, headers = {},
    } = options;
    const target = query ? `${url}?${new URLSearchParams(query).toString()}` : url;
    const finalHeaders = { 'User-Agent': UA, Referer: 'https://pan.quark.cn/', ...headers };
    const init = {
      method,
      headers: finalHeaders,
      redirect: 'follow',
      signal: AbortSignal.timeout(30000),
    };
    if (body !== null) {
      finalHeaders['Content-Type'] = 'application/json';
      init.body = JSON.stringify(body);
    }
    const response = await fetch(target, init);
    const text = await response.text();
    let data = null;
    try {
      data = JSON.parse(text);
    } catch (err) {
      data = null;
    }
    return { status: response.status, data };
  }

  // ── 作用域解析 ──

  /**
   * 解析操作目录的 fid：只列一次根目录，找不到就抛错。
   * 绝不回退到根目录，也不自动创建目录。结果缓存 60 秒。
   */
  async resolveScope(force = false) {
    const cached = scopeCache.get(this.scopeFolder);
    if (!force && cached
      && cached.cookie === this.cookie
      && Date.now() - cached.at < SCOPE_FID_TTL_MS) {
      return cached.fid;
    }
    if (!this.cookie) {
      throw new Error(`未配置夸克 Cookie，无法定位操作目录 ${this.scopeFolder}`);
    }
    const root = await this._listRootChildren();
    const hit = root.find((item) => item.file_type === 0 && item.file_name === this.scopeFolder);
    if (!hit || !hit.fid) {
      throw new Error(`找不到操作目录 ${this.scopeFolder}，请在网盘根目录创建后重试`);
    }
    scopeCache.set(this.scopeFolder, { fid: hit.fid, at: Date.now(), cookie: this.cookie });
    return hit.fid;
  }

  // ── 保存分享 ──

  /**
   * 把分享中的「最新一期」（以及配置的衍生节目最新一期）转存到 <操作目录>/<节目名> 下。
   * 只新增文件，不删除、不重命名、不移动任何已有内容。
   * 返回 { status, saved_names, bytes } 或 { error, detail }。
   */
  async saveShare(shareUrl, targetName = '', options = {}) {
    if (!this.cookie) {
      return { error: '未配置夸克 Cookie' };
    }
    const derivatives = Array.isArray(options && options.derivatives) ? options.derivatives : [];
    const minRank = Array.isArray(options && options.minRank) ? options.minRank : null;
    return withWriteLock(() => this._saveLatest(shareUrl, targetName, derivatives, { minRank }));
  }

  async _saveLatest(shareUrl, targetName = '', derivatives = [], options = {}) {
    const minRank = Array.isArray(options.minRank) ? options.minRank : null;
    const match = /pan\.quark\.cn\/s\/([a-zA-Z0-9]+)/.exec(String(shareUrl || ''));
    if (!match) {
      return { error: '分享链接格式不正确' };
    }
    const pwdId = match[1];
    const auth = { Cookie: this.cookie };

    try {
      const scopeFid = await this.resolveScope();

      const tokenRes = await this._request(`${SHARE_API}/share/sharepage/token`, {
        method: 'POST',
        body: { pwd_id: pwdId, passcode: '' },
        headers: auth,
      });
      const tokenData = (tokenRes.data || {});
      if (tokenRes.status !== 200 || tokenData.code !== 0 || !(tokenData.data || {}).stoken) {
        const reason = tokenData.message || tokenData.code || tokenRes.status;
        return { error: `分享链接不可用：${reason}` };
      }
      const stoken = tokenData.data.stoken;

      const files = await this._collectShareFiles(pwdId, stoken, auth);
      if (!files.length) {
        return { error: '分享中没有可转存的文件' };
      }

      const { files: picked, mainRank } = pickForSave(files, derivatives);
      if (!picked.length) {
        return { error: '分享中没有可转存的视频文件' };
      }
      // 本窗口已保存过成功内容时，只接受更新的期数（如正片晚于花絮/广告图上传）。
      if (minRank && mainRank && compareRank(mainRank, minRank) <= 0) {
        return {
          status: 200,
          skipped: true,
          saved_names: [],
          bytes: 0,
          main_rank: mainRank,
          message: '没有比窗口内已保存更新的内容，跳过',
        };
      }
      const needBytes = picked.reduce((sum, file) => sum + Number(file.size || 0), 0);

      const capacity = await this._capacity();
      if (capacity && capacity.free < needBytes * SPACE_MARGIN) {
        return {
          error: `网盘空间不足：本次需要 ${gb(needBytes)} GB，剩余 ${gb(capacity.free)} GB，已跳过`,
          detail: { need_bytes: needBytes, free_bytes: capacity.free },
        };
      }

      const targetFid = await this._ensureFolder(String(targetName || '').trim() || 'watch', scopeFid);
      const existing = new Set((await this._listDir(targetFid)).map((item) => item.file_name));
      const missing = picked.filter((file) => !existing.has(file.file_name));

      if (!missing.length) {
        return {
          status: 200,
          skipped: true,
          saved_names: [],
          bytes: 0,
          main_rank: mainRank,
          message: '最新一期已存在，无需重复转存',
        };
      }

      const savedFids = [];
      for (const group of groupByParent(missing)) {
        const saveRes = await this._request(`${SHARE_API}/share/sharepage/save`, {
          method: 'POST',
          query: { pr: 'ucpro', fr: 'pc' },
          body: {
            fid_list: group.files.map((file) => file.fid),
            fid_token_list: group.files.map((file) => file.share_fid_token || ''),
            to_pdir_fid: targetFid,
            pwd_id: pwdId,
            stoken,
            pdir_fid: group.parentFid,
            pdir_save_all: false,
            exclude_fids: [],
            scene: 'link',
          },
          headers: auth,
        });
        const saveData = (saveRes.data || {});
        if (saveRes.status !== 200 || saveData.code !== 0) {
          const reason = saveData.message || saveData.code || saveRes.status;
          return { error: `转存请求失败：${reason}` };
        }
        const taskId = ((saveData.data || {}).task_id) || '';
        const task = await this._waitTask(taskId);
        if (task.error) {
          return { error: task.error };
        }
        savedFids.push(...task.fids);
      }

      const missingBytes = missing.reduce((sum, file) => sum + Number(file.size || 0), 0);
      return {
        status: 200,
        skipped: false,
        saved_fids: savedFids,
        saved_names: missing.map((file) => file.file_name),
        bytes: missingBytes,
        main_rank: mainRank,
        message: `新增 ${missing.length} 个文件（${gb(missingBytes)} GB）`,
      };
    } catch (err) {
      return { error: err.message || String(err) };
    }
  }

  /** 列出分享内所有文件（最多两层目录），带父目录 fid 与所在目录路径。 */
  async _collectShareFiles(pwdId, stoken, auth) {
    const out = [];
    const walk = async (pdirFid, depth, dirs) => {
      const list = await this._listShare(pwdId, stoken, pdirFid, auth);
      for (const item of list) {
        if (item.file_type === 0) {
          if (depth < 2 && item.fid) {
            await walk(item.fid, depth + 1, [...dirs, String(item.file_name || '')]);
          }
          continue;
        }
        out.push({ ...item, parentFid: pdirFid, sharePath: dirs.join('/') });
      }
    };
    await walk('0', 0, []);
    return out;
  }

  async _listShare(pwdId, stoken, pdirFid, auth) {
    const all = [];
    for (let page = 1; page <= LIST_MAX_PAGES; page += 1) {
      const res = await this._request(`${SHARE_API}/share/sharepage/detail`, {
        query: {
          pwd_id: pwdId,
          stoken,
          pdir_fid: pdirFid,
          _page: String(page),
          _size: String(LIST_PAGE_SIZE),
          pr: 'ucpro',
          fr: 'pc',
        },
        headers: auth,
      });
      const list = (((res.data || {}).data || {}).list) || [];
      all.push(...list);
      if (list.length < LIST_PAGE_SIZE) break;
    }
    return all;
  }

  /** 账号容量；查询失败返回 null（不阻塞保存）。 */
  async _capacity() {
    const res = await this._request(`${PC_API}/member`, {
      query: { pr: 'ucpro', fr: 'pc' },
      headers: { Cookie: this.cookie },
    });
    const data = ((res.data || {}).data) || {};
    const total = Number(data.total_capacity || 0);
    const used = Number(data.use_capacity || 0);
    if (!total) return null;
    return { total, used, free: Math.max(0, total - used) };
  }

  /** 在操作目录内确保存在同名子目录，返回其 fid。只创建，不删除。 */
  async _ensureFolder(name, scopeFid) {
    if (!scopeFid || scopeFid === '0') throw new Error('操作目录 fid 无效，拒绝创建目录');
    const children = await this._listChildren(scopeFid);
    const hit = children.find((item) => item.file_type === 0 && item.file_name === name);
    if (hit && hit.fid) return hit.fid;
    const created = await this._mkdir(name, scopeFid);
    if (created) return created;
    // 并发创建时可能已被别人建好，再查一次。
    const again = await this._listChildren(scopeFid);
    const found = again.find((item) => item.file_type === 0 && item.file_name === name);
    if (found && found.fid) return found.fid;
    throw new Error(`创建节目目录失败：${name}`);
  }

  // ── 网盘文件读取（全部限定在操作目录内） ──

  /** 根目录列表：只允许作用域解析使用。 */
  async _listRootChildren() {
    return this._listDir('0');
  }

  /** 操作目录内的直接子项列表；拒绝以根目录作为父目录。 */
  async _listChildren(fid) {
    if (!fid || fid === '0') {
      throw new Error('操作目录 fid 无效，拒绝列出根目录');
    }
    return this._listDir(fid);
  }

  async _listDir(pdirFid) {
    const all = [];
    for (let page = 1; page <= LIST_MAX_PAGES; page += 1) {
      const response = await this._request(`${PC_API}/file/sort`, {
        query: {
          pr: 'ucpro',
          fr: 'pc',
          pdir_fid: pdirFid,
          _page: String(page),
          _size: String(LIST_PAGE_SIZE),
          _fetch_total: '1',
          _sort: 'file_type:asc,updated_at:desc',
        },
        headers: { Cookie: this.cookie },
      });
      const list = ((response.data || {}).data || {}).list || [];
      all.push(...list);
      if (list.length < LIST_PAGE_SIZE) break;
    }
    return all;
  }

  /** 在操作目录内创建子目录。 */
  async _mkdir(name, scopeFid) {
    if (!scopeFid || scopeFid === '0') throw new Error('操作目录 fid 无效，拒绝创建目录');
    const response = await this._request(`${PC_API}/file`, {
      method: 'POST',
      query: { pr: 'ucpro', fr: 'pc' },
      body: {
        pdir_fid: scopeFid, file_name: name, dir_path: '', dir_path_file_name: '',
      },
      headers: { Cookie: this.cookie },
    });
    const data = (response.data || {});
    if (response.status !== 200 || data.code !== 0) return '';
    return (data.data || {}).fid || '';
  }

  /** 轮询转存任务；成功返回 fid 列表，失败返回夸克原始错误。 */
  async _waitTask(taskId, timeoutSeconds = 40) {
    if (!taskId) return { fids: [], error: '未获取到转存任务 ID' };
    const deadline = Date.now() + timeoutSeconds * 1000;
    while (Date.now() < deadline) {
      const response = await this._request(`${PC_API}/task`, {
        query: {
          pr: 'ucpro', fr: 'pc', task_id: taskId, retry_index: '0',
        },
        headers: { Cookie: this.cookie },
      });
      const data = (response.data || {}).data || {};
      if (data.status === 2) {
        const saveAs = data.save_as || {};
        const fids = saveAs.save_as_select_top_fids || saveAs.save_as_top_fids || [];
        if (!fids.length) return { fids: [], error: '转存完成但没有返回落盘文件' };
        return { fids };
      }
      if (data.status === 3) {
        const reason = data.message || data.error_message || data.error || data.errno || data.code || '未知原因';
        return { fids: [], error: `转存任务失败：${reason}` };
      }
      await sleep(1000);
    }
    return { fids: [], error: '转存任务超时（40 秒）' };
  }
}

/** 按分享内的父目录分组，一次 save 请求只处理同一个父目录下的文件。 */
function groupByParent(files) {
  const map = new Map();
  for (const file of files) {
    const key = file.parentFid || '0';
    if (!map.has(key)) map.set(key, { parentFid: key, files: [] });
    map.get(key).files.push(file);
  }
  return [...map.values()];
}

module.exports = {
  QuarkClient,
  DEFAULT_SCOPE_FOLDER,
  pickLatest,
  pickForSave,
  matchDerivative,
  parsePeriod,
  parseDate,
  episodeRank,
};
