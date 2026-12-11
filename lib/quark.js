'use strict';

// 夸克网盘保存客户端（Cookie 鉴权，原生接口）——对应 quark.py。
// 安全约束：所有读写都严格限制在网盘根目录下的操作目录（默认 watching）内。
// 根目录列表只用于解析操作目录的 fid；删除/重命名/移动/保存都不会以 "0" 作为父目录。
const SHARE_API = 'https://drive.quark.cn/1/clouddrive';
const PC_API = 'https://drive-pc.quark.cn/1/clouddrive';

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 '
  + '(KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

const DEFAULT_SCOPE_FOLDER = 'watching';
const SCOPE_FID_TTL_MS = 60 * 1000;

// 操作目录 fid 缓存：key 为目录名，命中时校验 Cookie 未变化。
const scopeCache = new Map();

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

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

  /** 保存分享链接到操作目录，并把落盘目录重命名为 targetName（同名旧目录先备份再清理）。 */
  async saveShare(shareUrl, targetName = '') {
    if (!this.cookie) {
      return { error: 'Not logged in' };
    }
    return this._saveRaw(shareUrl, targetName);
  }

  async _saveRaw(shareUrl, targetName = '') {
    const match = /pan\.quark\.cn\/s\/([a-zA-Z0-9]+)/.exec(String(shareUrl || ''));
    if (!match) {
      return { error: 'Invalid share URL' };
    }
    const pwdId = match[1];
    const auth = { Cookie: this.cookie };

    try {
      const scopeFid = await this.resolveScope();

      let response = await this._request(`${SHARE_API}/share/sharepage/token`, {
        method: 'POST',
        body: { pwd_id: pwdId, passcode: '' },
        headers: auth,
      });
      if (response.status !== 200 || !response.data || response.data.code !== 0) {
        return { error: 'Failed to get share token' };
      }
      const stoken = response.data.data.stoken;

      // 这里列的是分享（源）的根目录，与用户网盘无关。
      response = await this._request(`${SHARE_API}/share/sharepage/detail`, {
        query: {
          pwd_id: pwdId, stoken, pdir_fid: '0', _page: '1', _size: '50', pr: 'ucpro', fr: 'pc',
        },
        headers: auth,
      });
      if (response.status !== 200) {
        return { error: 'Failed to list share files' };
      }
      const files = ((response.data || {}).data || {}).list || [];
      if (!files.length) {
        return { error: 'Share is empty' };
      }

      const before = (await this._listChildren(scopeFid)).map((item) => item.fid);

      response = await this._request(`${SHARE_API}/share/sharepage/save`, {
        method: 'POST',
        query: { pr: 'ucpro', fr: 'pc' },
        body: {
          fid_list: files.map((item) => item.fid),
          fid_token_list: files.map((item) => item.share_fid_token || ''),
          to_pdir_fid: scopeFid,
          pwd_id: pwdId,
          stoken,
          pdir_fid: '0',
          pdir_save_all: true,
          exclude_fids: [],
          scene: 'link',
        },
        headers: auth,
      });
      if (response.status !== 200) {
        return { error: `Save failed: ${response.status}` };
      }

      const taskId = ((response.data || {}).data || {}).task_id || '';
      const savedFids = await this._waitTask(taskId);
      if (!savedFids.length) {
        return { error: 'Save task failed' };
      }

      let warning = '';
      if (targetName) {
        const replaced = await this._replaceWithName(savedFids, targetName, before, scopeFid);
        warning = replaced.warning || '';
      }
      const result = { status: 200, saved_fids: savedFids, renamed_to: targetName };
      if (warning) result.warning = warning;
      return result;
    } catch (err) {
      return { error: err.message || String(err) };
    }
  }

  // ── 网盘文件管理（全部限定在操作目录内） ──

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
    const response = await this._request(`${PC_API}/file/sort`, {
      query: {
        pr: 'ucpro',
        fr: 'pc',
        pdir_fid: pdirFid,
        _page: '1',
        _size: '200',
        _fetch_total: '1',
        _sort: 'file_type:asc,updated_at:desc',
      },
      headers: { Cookie: this.cookie },
    });
    return ((response.data || {}).data || {}).list || [];
  }

  /** 解析保存任务真正落盘的顶层 fid：只在操作目录里回查，不碰根目录。 */
  async _resolveSavedFid(fids, before, scopeFid) {
    let children = await this._listChildren(scopeFid);
    for (let attempt = 0; attempt < 10; attempt += 1) {
      const hit = fids.find((fid) => children.some((item) => item.fid === fid));
      if (hit) return { fid: hit, children };
      await sleep(1000);
      children = await this._listChildren(scopeFid);
    }
    const fresh = children.filter((item) => !before.includes(item.fid) && item.file_type === 0);
    if (fresh.length) return { fid: fresh[0].fid, children };
    throw new Error('保存完成但未在操作目录找到新目录');
  }

  /** 校验 fid 是操作目录的直接子项，且不是操作目录本身。 */
  async _assertInScope(fid, scopeFid, children = null) {
    if (!fid) throw new Error('缺少目标 fid，拒绝操作');
    if (!scopeFid || scopeFid === '0') throw new Error('操作目录 fid 无效，拒绝操作');
    if (fid === scopeFid) throw new Error('拒绝操作操作目录本身');
    const list = children || await this._listChildren(scopeFid);
    if (!list.some((item) => item.fid === fid)) {
      throw new Error('目标不在操作目录内，拒绝操作');
    }
  }

  /** 在操作目录内完成同名替换；返回 { warning } 表示成功但有遗留提示。 */
  async _replaceWithName(fids, name, before = [], scopeFid) {
    const clean = String(name || '').replace(/[\\/:*?"<>|]/g, '-').trim();
    if (!clean) return {};

    const { fid: savedFid, children } = await this._resolveSavedFid(fids, before, scopeFid);
    const target = children.find((item) => item.file_name === clean && item.file_type === 0);

    // 秒传把新内容合并进了现有同名目录：无需替换
    if (target && target.fid === savedFid) {
      return {};
    }

    const backupName = `${clean}~backup-${Date.now()}`;
    let backup = null;
    if (target) {
      await this._renameInScope(target.fid, backupName, scopeFid);
      backup = target;
    }

    let expectedFid = savedFid;
    try {
      if (fids.length === 1 && savedFid) {
        await this._renameInScope(savedFid, clean, scopeFid);
      } else {
        const folder = await this._mkdir(clean, scopeFid);
        if (!folder) throw new Error('创建目标目录失败');
        await this._move(fids, folder, scopeFid);
        expectedFid = folder;
      }
    } catch (err) {
      if (backup) {
        try { await this._renameInScope(backup.fid, clean, scopeFid); } catch (e) { /* 保留备份名 */ }
      }
      throw err;
    }

    let verified = false;
    for (let attempt = 0; attempt < 8 && !verified; attempt += 1) {
      const after = await this._listChildren(scopeFid);
      verified = after.some((item) => item.fid === expectedFid && item.file_name === clean);
      if (!verified) await sleep(1000);
    }
    if (!verified) {
      if (backup) {
        try { await this._renameInScope(backup.fid, clean, scopeFid); } catch (e) { /* 保留备份名 */ }
      }
      throw new Error('重命名后未确认目标目录，已恢复原目录');
    }

    if (!backup) return {};
    try {
      await this._deleteInScope(backup.fid);
    } catch (err) {
      return { warning: `新目录已就位，但清理旧目录失败：${err.message}` };
    }
    const after = await this._listChildren(scopeFid);
    if (!after.some((item) => item.fid === expectedFid)) {
      throw new Error('清理旧目录后目标目录消失，请到夸克回收站找回');
    }
    return {};
  }

  /** 唯一的删除入口：只接受操作目录的直接子项，且不以 "0" 作为父目录。 */
  async _deleteInScope(fid) {
    if (!fid) throw new Error('缺少目标 fid，拒绝删除');
    const scopeFid = await this.resolveScope();
    if (!scopeFid || scopeFid === '0') throw new Error('操作目录 fid 无效，拒绝删除');
    await this._assertInScope(fid, scopeFid);
    const response = await this._request(`${PC_API}/file/delete`, {
      method: 'POST',
      query: { pr: 'ucpro', fr: 'pc' },
      body: {
        fid_list: [fid], current_dir_fid: scopeFid, dir_path: '', filelist: [],
      },
      headers: { Cookie: this.cookie },
    });
    this._ensureOk(response, '删除目录失败');
  }

  /** 重命名：只允许操作目录的直接子项，并以操作目录作为父目录。 */
  async _renameInScope(fid, name, scopeFid) {
    if (!scopeFid || scopeFid === '0') throw new Error('操作目录 fid 无效，拒绝重命名');
    await this._assertInScope(fid, scopeFid);
    const response = await this._request(`${PC_API}/file/rename`, {
      method: 'POST',
      query: { pr: 'ucpro', fr: 'pc' },
      body: {
        fid, file_name: name, pdir_fid: scopeFid, current_dir_fid: scopeFid,
      },
      headers: { Cookie: this.cookie },
    });
    this._ensureOk(response, '重命名失败');
  }

  _ensureOk(response, message) {
    if (response.status !== 200 || (response.data && response.data.code !== 0)) {
      throw new Error(`${message}：${(response.data && response.data.message) || response.status}`);
    }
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
    return ((response.data || {}).data || {}).fid || '';
  }

  /** 移动：源与目标都必须位于操作目录内。 */
  async _move(fids, toFid, scopeFid) {
    if (!scopeFid || scopeFid === '0') throw new Error('操作目录 fid 无效，拒绝移动');
    const children = await this._listChildren(scopeFid);
    for (const fid of fids) {
      if (!children.some((item) => item.fid === fid)) {
        throw new Error('目标不在操作目录内，拒绝移动');
      }
    }
    await this._request(`${PC_API}/file/move`, {
      method: 'POST',
      query: { pr: 'ucpro', fr: 'pc' },
      body: {
        fid_list: fids, to_pdir_fid: toFid, pdir_fid: scopeFid,
      },
      headers: { Cookie: this.cookie },
    });
  }

  /** 轮询保存任务，返回落盘后的顶层 fid 列表。 */
  async _waitTask(taskId, timeoutSeconds = 40) {
    if (!taskId) return [];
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
        return saveAs.save_as_select_top_fids || saveAs.save_as_top_fids || [];
      }
      if (data.status === 3) {
        return [];
      }
      await sleep(1000);
    }
    return [];
  }
}

module.exports = { QuarkClient, DEFAULT_SCOPE_FOLDER };
