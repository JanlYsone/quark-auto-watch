'use strict';

// 搜索 → 评分 → 链接解析 → 保存 的流水线（对应 pipeline.py）。
const { WeiboProvider } = require('./weibo');
const { QuarkClient } = require('./quark');
const { parseDerivatives } = require('./config');
const { rank } = require('./scoring');
const { log } = require('./log');
const { isoLocal, nowMs } = require('./time');

/** 按关键词搜索并评分排序；无结果时按降级关键词重试。 */
async function searchResources(keyword, config, fallbacks = []) {
  const provider = new WeiboProvider(config.weibo || {});
  for (const candidate of [keyword, ...fallbacks]) {
    const results = rank(await provider.search(candidate));
    if (results.length) {
      if (candidate !== keyword) {
        log(`关键词无结果，改用：${candidate}`);
      }
      return { results, keyword: candidate };
    }
  }
  return { results: [], keyword };
}

/** 降级链：原名 + 夸克 → 原名。 */
function fallbackKeywords(keyword, baseName) {
  const candidates = [];
  if (baseName) {
    for (const candidate of [`${baseName} 夸克`, baseName]) {
      if (candidate !== keyword && !candidates.includes(candidate)) {
        candidates.push(candidate);
      }
    }
  }
  return candidates;
}

/** 2=标题以目标名称开头，1=标题包含目标名称，0=不相关。 */
function relevance(resource, keyword) {
  const extra = resource.extra || {};
  const cleaned = String(extra.cleanTitle || resource.title || '').replace(/ /g, '');
  if (!keyword) return 0;
  if (cleaned.startsWith(keyword)) return 2;
  return cleaned.includes(keyword) ? 1 : 0;
}

/** 按「标题包含目标名称」优先、再按分数依次解析夸克链接，返回有序候选列表。 */
async function pickLinks(resources, config, baseName = '') {
  const provider = new WeiboProvider(config.weibo || {});
  const maxTry = Number((config.search || {}).autoTry === undefined ? 5 : config.search.autoTry);
  const keyword = String(baseName || '').replace(/ /g, '');

  const candidates = resources
    .filter((item) => item.source === 'quark')
    .map((item) => ({ item, rel: relevance(item, keyword) }));
  candidates.sort((left, right) => (
    right.rel - left.rel || right.item.extra.score - left.item.extra.score
  ));

  const picked = [];
  for (const candidate of candidates.slice(0, maxTry)) {
    const link = await provider.extractLink(candidate.item);
    if (link) picked.push({ item: candidate.item, link });
  }
  return picked;
}

/** 执行一次完整搜索，返回可落盘的运行记录。 */
async function runSearch(keyword, config, options = {}) {
  const {
    save = true, baseName = '', derivatives = [], minRank = null,
  } = options;
  const record = {
    time: isoLocal(nowMs()),
    keyword,
    status: '',
    link: '',
    title: '',
    user: '',
    score: 0,
    saved: false,
    message: '',
    mainRank: null,
  };

  log(`搜索：${keyword}`);
  const searched = await searchResources(keyword, config, fallbackKeywords(keyword, baseName));
  const results = searched.results;
  record.keyword = searched.keyword;
  record.results = results.length;
  if (!results.length) {
    record.status = 'no_results';
    log('没有搜索结果');
    return record;
  }

  if (!results.some((item) => item.source === 'quark')) {
    record.status = 'no_quark';
    log('结果中没有标注夸克的帖子');
    return record;
  }

  const candidates = await pickLinks(results, config, baseName);
  if (!candidates.length) {
    record.status = 'no_link';
    log('候选帖均未解析出夸克链接（可能已被和谐）');
    return record;
  }

  const first = candidates[0];
  record.link = first.link;
  record.title = first.item.title;
  record.user = (first.item.extra || {}).user || '';
  record.score = first.item.extra.score;
  log(`命中：${first.item.extra.cleanTitle || first.item.title}（${first.link}）`);
  if (candidates.length > 1) {
    log(`共 ${candidates.length} 个候选链接，失效时自动尝试下一个`);
  }

  if (!save) {
    record.status = 'found';
    return record;
  }

  const client = new QuarkClient((config.quark || {}).cookie || '', {
    scopeFolder: config.scope_folder,
  });
  if (!client.hasCookie()) {
    record.status = 'found_no_cookie';
    record.message = '未配置 quark.cookie，仅记录链接';
    log('未配置夸克 Cookie，仅记录链接');
    return record;
  }

  const target = String(baseName || keyword).trim();
  const derivativeTags = parseDerivatives(derivatives);
  log(`转存最新一期到夸克「${config.scope_folder}/${target}」`);
  if (derivativeTags.length) {
    log(`同时匹配衍生节目：${derivativeTags.join('、')}`);
  }

  const failures = [];
  for (const candidate of candidates) {
    const item = candidate.item;
    if (failures.length) {
      log(`上一个链接不可用，改试：${candidate.link}`);
    }
    const result = await client.saveShare(candidate.link, target, {
      derivatives: derivativeTags,
      minRank,
    });
    if (result.status !== 200) {
      failures.push(`${candidate.link}（${result.error || '未知错误'}）`);
      continue;
    }
    record.link = candidate.link;
    record.title = item.title;
    record.user = (item.extra || {}).user || '';
    record.score = item.extra.score;
    record.mainRank = Array.isArray(result.main_rank) ? result.main_rank : null;
    if (result.skipped) {
      record.status = 'duplicate';
      record.message = result.message || '最新一期已存在';
    } else {
      record.status = 'saved';
      record.saved = true;
      record.message = result.message || `新增 ${(result.saved_names || []).length} 个文件`;
    }
    log(record.message);
    if (result.warning) log(`提示：${result.warning}`);
    return record;
  }

  record.status = 'save_failed';
  record.message = `尝试 ${failures.length} 个链接均失败：${failures[failures.length - 1]}`;
  log(`保存失败：${record.message}`);
  return record;
}

function serializeResource(resource) {
  const extra = resource.extra || {};
  return {
    title: resource.title,
    cleanTitle: extra.cleanTitle || '',
    source: resource.source,
    url: resource.url,
    site: resource.site,
    user: extra.user || '',
    createdAt: extra.createdAt || '',
    likes: extra.likes || 0,
    comments: extra.comments || 0,
    quarkUrl: extra.quarkUrl || '',
    score: Number(extra.score || 0),
  };
}

/** 只做搜索与评分，不解析链接、不保存。 */
async function searchOnly(keyword, config) {
  const provider = new WeiboProvider(config.weibo || {});
  const results = rank(await provider.search(keyword));
  return results.map(serializeResource);
}

module.exports = {
  searchResources,
  fallbackKeywords,
  pickLinks,
  runSearch,
  searchOnly,
  serializeResource,
};
