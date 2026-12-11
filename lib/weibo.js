'use strict';

// 微博实时流资源搜索：正文/评论中的指代词链接解析（对应 providers/weibo.py）。

const UA_MOBILE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) '
  + 'AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1';
const UA_PLAIN = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X)';

const QUARK_RE = /pan\.quark\.cn\/s\/[A-Za-z0-9]+/;
const SHORT_RE = /https?:\/\/(?:t\.cn|weibo\.cn\/sinaurl?)[^\s"'<>\\]*/;
const HREF_RE = /href=["']([^"']+)["']/i;
const LABEL_RE = /([A-Za-z]{1,3}|[\u4e00-\u9fff]{1,3})\s*[:：]\s*$/;

// 评论区常用指代词：k/kk/胯/垮/跨 = 夸克，d/dd/嘟/渡 = 百度
const QUARK_LABELS = new Set(['夸克', '夸', '胯', '跨', '垮', '克', 'k', 'kk', 'kkk']);
const BAIDU_LABELS = new Set(['百度', '度', '嘟', '渡', 'd', 'dd', 'bd', 'b']);

const NOISE_WORDS = [
  '资源', '已更', '更新', '更第', '更', '高码', '先再取', '先取', '先', '再取', '后取', '自取', '速存', '秒转',
  '谢谢', '蟹蟹', '绝对有', '真的有', '真有', '让让', '超前', '中字', '网盘', '网页链接', '见', '赞',
  '4K', '1080P', '2160P', '夸克', '百度', '迅雷', '度', '↓↓', '⬇', '↓',
];

// HTML 实体表：微博正文只会用到常见命名实体，未知实体保持原样（与 html.unescape 行为一致）。
const NAMED_ENTITIES = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'",
  nbsp: '\u00a0', ensp: '\u2002', emsp: '\u2003', thinsp: '\u2009',
  zwnj: '\u200c', zwj: '\u200d', lrm: '\u200e', rlm: '\u200f',
  ndash: '\u2013', mdash: '\u2014', hellip: '\u2026',
  lsquo: '\u2018', rsquo: '\u2019', sbquo: '\u201a',
  ldquo: '\u201c', rdquo: '\u201d', bdquo: '\u201e',
  laquo: '\u00ab', raquo: '\u00bb', lsaquo: '\u2039', rsaquo: '\u203a',
  bull: '\u2022', middot: '\u00b7', permil: '\u2030', prime: '\u2032', Prime: '\u2033',
  dagger: '\u2020', Dagger: '\u2021', copy: '\u00a9', reg: '\u00ae', trade: '\u2122',
  sect: '\u00a7', para: '\u00b6', deg: '\u00b0', plusmn: '\u00b1',
  times: '\u00d7', divide: '\u00f7', micro: '\u00b5', frac12: '\u00bd',
  frac14: '\u00bc', frac34: '\u00be', sup2: '\u00b2', sup3: '\u00b3',
  euro: '\u20ac', pound: '\u00a3', yen: '\u00a5', cent: '\u00a2',
  iexcl: '\u00a1', iquest: '\u00bf', szlig: '\u00df',
  there4: '\u2234', asymp: '\u2248', ne: '\u2260', le: '\u2264', ge: '\u2265',
  larr: '\u2190', uarr: '\u2191', rarr: '\u2192', darr: '\u2193', harr: '\u2194',
};

/** Python html.unescape 的等价实现（命名实体 + 十进制/十六进制数字实体）。 */
function decodeEntities(text) {
  if (!text) return '';
  return String(text)
    .replace(/&#x([0-9a-fA-F]+);/g, (match, hex) => codePointText(parseInt(hex, 16), match))
    .replace(/&#(\d+);/g, (match, dec) => codePointText(parseInt(dec, 10), match))
    .replace(/&([a-zA-Z][a-zA-Z0-9]{1,31});/g, (match, name) => (
      Object.prototype.hasOwnProperty.call(NAMED_ENTITIES, name) ? NAMED_ENTITIES[name] : match
    ));
}

function codePointText(code, fallback) {
  if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff) return fallback;
  try {
    return String.fromCodePoint(code);
  } catch (err) {
    return fallback;
  }
}

/** 等价于 Python re.findall / finditer（包含捕获组时返回匹配对象数组）。 */
function findAll(re, text) {
  const flags = re.flags.includes('g') ? re.flags : `${re.flags}g`;
  return Array.from(String(text || '').matchAll(new RegExp(re.source, flags)));
}

function plainText(textHtml) {
  let text = String(textHtml || '').replace(/<br\s*\/?>/gi, ' ');
  text = text.replace(/<[^>]+>/g, '');
  return decodeEntities(text).replace(/\s+/g, ' ').trim();
}

function queryParam(href, key) {
  try {
    const url = new URL(href, 'https://m.weibo.cn/');
    return url.searchParams.get(key) || '';
  } catch (err) {
    return '';
  }
}

function hrefs(textHtml) {
  const html = String(textHtml || '');
  const out = [];
  for (const match of findAll(HREF_RE, html)) {
    const href = decodeEntities(match[1]);
    if (href.includes('sinaurl')) {
      const target = queryParam(href, 'u');
      if (target) out.push(decodeEntities(target));
    } else if (href.startsWith('http')) {
      out.push(href);
    }
  }
  for (const link of findAll(SHORT_RE, decodeEntities(html))) {
    out.push(link[0]);
  }
  return Array.from(new Set(out));
}

function labelBefore(textHtml, pos) {
  let prefix = textHtml.slice(0, pos);
  const cut = prefix.lastIndexOf('<a');
  if (cut !== -1) prefix = prefix.slice(0, cut);
  prefix = prefix.replace(/<[^>]+>/g, ' ');
  const match = LABEL_RE.exec(decodeEntities(prefix));
  return match ? match[1] : '';
}

/** 排序权重：夸克指代 < 无标注 < 百度指代。 */
function labelRank(label) {
  const key = String(label || '').toLowerCase();
  if (QUARK_LABELS.has(key)) return 0;
  if (BAIDU_LABELS.has(key)) return 2;
  return 1;
}

/** 提取 (指代词, 链接) 对，识别「胯: 网页链接」这类标注。 */
function labeledLinks(textHtml) {
  const html = String(textHtml || '');
  const out = [];
  for (const match of findAll(HREF_RE, html)) {
    const href = decodeEntities(match[1]);
    let url = '';
    if (href.includes('sinaurl')) {
      url = decodeEntities(queryParam(href, 'u'));
    } else if (href.startsWith('http')) {
      url = href;
    }
    if (url) out.push([labelBefore(html, match.index), url]);
  }
  for (const match of findAll(QUARK_RE, plainText(html))) {
    out.push(['夸克', `https://${match[0]}`]);
  }
  return out;
}

function findQuark(text, links) {
  const match = QUARK_RE.exec(String(text || ''));
  if (match) return `https://${match[0]}`;
  for (const link of links || []) {
    const found = QUARK_RE.exec(link);
    if (found) return `https://${found[0]}`;
  }
  return '';
}

/** 剥离推广噪声，得到相对干净的片名。 */
function cleanTitle(text) {
  const raw = String(text || '');
  let title = raw.replace(/https?:\/\/\S+/g, ' ');
  title = title.replace(/#[^#]{0,30}#/g, ' ');
  title = title.replace(/#\S*/g, ' ');
  title = title.replace(/[（(【\[][^）)】\]]*[）)】\]]/g, ' ');
  for (const word of NOISE_WORDS) {
    title = title.split(word).join(' ');
  }
  title = title.replace(/\d{1,2}[.\-]\d{1,2}\s*期?/g, ' ');
  title = title.replace(/第?\d{1,2}期[上下]?/g, ' ');
  title = title.replace(/[^\p{L}\p{N}_]+/gu, ' ');
  return title.replace(/\s+/g, ' ').trim() || raw.trim().slice(0, 80);
}

function iterMblogs(card) {
  const out = [];
  if (card && card.mblog) out.push(card.mblog);
  for (const node of (card && card.card_group) || []) {
    if (node && node.mblog) out.push(node.mblog);
  }
  return out;
}

class WeiboProvider {
  constructor(options = {}) {
    this.options = options || {};
    this.name = 'weibo';
    this._cookie = '';
  }

  async _get(url, headers = {}, timeoutSeconds = 20, init = {}) {
    const response = await fetch(url, {
      ...init,
      headers,
      redirect: 'follow',
      signal: AbortSignal.timeout(timeoutSeconds * 1000),
    });
    return response.text();
  }

  async cookie() {
    const fixed = this.options.cookie || '';
    if (fixed) return fixed;
    if (!this._cookie) {
      this._cookie = await this._fetchVisitorCookie();
    }
    return this._cookie;
  }

  /** 两步获取访客 SUB/SUBP。 */
  async _fetchVisitorCookie() {
    try {
      const body = new URLSearchParams({ cb: 'gen_callback', fp: '{"os":"1"}' }).toString();
      const first = await this._get('https://visitor.passport.weibo.cn/visitor/genvisitor', {
        'User-Agent': UA_PLAIN,
        'Content-Type': 'application/x-www-form-urlencoded',
      }, 20, { method: 'POST', body }).catch(() => null);
      if (first === null) return '';
      const generated = /"tid":"([^"]+)"/.exec(first);
      if (!generated) return '';
      const second = await this._get(
        'https://visitor.passport.weibo.cn/visitor/visitor?a=incarnate&t=' + generated[1]
        + '&w=2&c=095&gc=&cb=cross_domain&from=sinawap&_rand=0.123',
        { 'User-Agent': UA_PLAIN },
        20,
      );
      const sub = /"sub":"([^"]+)"/.exec(second);
      const subp = /"subp":"([^"]+)"/.exec(second);
      if (!sub || !subp) return '';
      return `SUB=${sub[1]}; SUBP=${subp[1]}; WEIBOCN_FROM=1110003030`;
    } catch (err) {
      return '';
    }
  }

  /** 调用 m.weibo.cn API；Cookie 失效时刷新重试一次。 */
  async api(path, params) {
    const url = 'https://m.weibo.cn' + path + '?' + new URLSearchParams(params).toString();
    for (let attempt = 0; attempt < 2; attempt += 1) {
      let raw;
      try {
        raw = await this._get(url, {
          'User-Agent': UA_MOBILE,
          Referer: 'https://m.weibo.cn/',
          Cookie: await this.cookie(),
        }, 20);
      } catch (err) {
        return null;
      }
      if (raw.trimStart().startsWith('{')) {
        try {
          return JSON.parse(raw);
        } catch (err) {
          // 非 JSON，继续按失败处理
        }
      }
      if (attempt === 0 && !this.options.cookie) {
        this._cookie = '';
      }
    }
    return null;
  }

  /** 实时标签搜索，返回按发布时间倒序去重后的资源列表。 */
  async search(keyword) {
    const pages = Number(this.options.maxPages === undefined ? 1 : this.options.maxPages);
    const cards = [];
    for (let page = 1; page <= Math.max(1, pages); page += 1) {
      const data = await this.api('/api/container/getIndex', {
        containerid: `100103type=61&q=${keyword}&t=0`,
        page_type: 'searchall',
        page,
      });
      if (!data || data.ok !== 1) break;
      const payload = data.data || {};
      cards.push(...(payload.cards || []));
    }

    const resources = [];
    const seen = new Set();
    for (const card of cards) {
      for (const mblog of iterMblogs(card)) {
        const resource = this._toResource(mblog);
        if (!resource) continue;
        const dedupeKey = resource.title.replace(/[^\p{L}\p{N}_]+/gu, '').slice(0, 40);
        if (seen.has(dedupeKey)) continue;
        seen.add(dedupeKey);
        resources.push(resource);
      }
    }
    return resources;
  }

  _toResource(mblog) {
    const mid = String(mblog.id || '');
    if (!mid) return null;
    const textHtml = mblog.text || '';
    const text = plainText(textHtml);
    const quarkUrl = findQuark(text, hrefs(textHtml));
    const user = (mblog.user || {}).screen_name || '';

    let source;
    if (quarkUrl || text.includes('夸克')) {
      source = 'quark';
    } else if (text.includes('百度') || text.includes('度')) {
      source = 'baidu';
    } else {
      source = 'other';
    }

    return {
      title: text.slice(0, 120),
      source,
      url: `https://m.weibo.cn/detail/${mid}`,
      site: this.name,
      extra: {
        mid,
        user,
        createdAt: mblog.created_at || '',
        likes: mblog.attitudes_count || 0,
        comments: mblog.comments_count || 0,
        reposts: mblog.reposts_count || 0,
        quarkUrl,
        cleanTitle: cleanTitle(text),
      },
    };
  }

  /** 从正文与评论中解析夸克分享链接，指代「夸克」的槽位优先。 */
  async extractLink(resource) {
    const extra = resource.extra || {};
    if (extra.quarkUrl) return extra.quarkUrl;

    const mid = extra.mid;
    if (!mid) return null;

    const pairs = await this._postLinkPairs(mid);
    if (this.options.resolveComments !== false) {
      const pages = Number(this.options.commentPages === undefined ? 2 : this.options.commentPages);
      pairs.push(...await this._commentLinkPairs(mid, pages));
    }

    const merged = new Map();
    for (const [label, link] of pairs) {
      const current = merged.get(link);
      if (current === undefined || labelRank(label) < labelRank(current)) {
        merged.set(link, label);
      }
    }
    const ordered = Array.from(merged.entries())
      .sort((left, right) => labelRank(left[1]) - labelRank(right[1]));

    const limit = Number(this.options.maxResolve === undefined ? 8 : this.options.maxResolve);
    for (const [link] of ordered.slice(0, limit)) {
      let match = QUARK_RE.exec(link);
      if (match) return `https://${match[0]}`;
      const final = await this._resolve(link);
      match = QUARK_RE.exec(final || '');
      if (match) return `https://${match[0]}`;
    }
    return null;
  }

  async _postLinkPairs(mid) {
    const data = await this.api('/statuses/show', { id: mid });
    if (!data) return [];
    const mblog = data.data || data;
    return labeledLinks(mblog.text || '');
  }

  async _commentLinkPairs(mid, pages) {
    const pairs = [];
    for (let page = 1; page <= pages; page += 1) {
      const data = await this.api('/api/comments/show', { id: mid, page });
      if (!data || data.ok !== 1) break;
      const payload = data.data;
      const items = (payload && typeof payload === 'object' && !Array.isArray(payload))
        ? (payload.data || [])
        : (payload || []);
      if (!items.length) break;
      for (const item of items) {
        pairs.push(...labeledLinks(item.text || ''));
        for (const sub of item.comments || []) {
          pairs.push(...labeledLinks(sub.text || ''));
        }
      }
      if (payload && typeof payload === 'object' && !Array.isArray(payload) && payload.max === 0) {
        break;
      }
    }
    return pairs;
  }

  /** 跟随短链跳转，返回最终地址。 */
  async _resolve(url) {
    try {
      const response = await fetch(url, {
        headers: { 'User-Agent': UA_MOBILE },
        redirect: 'follow',
        signal: AbortSignal.timeout(15000),
      });
      return response.url || '';
    } catch (err) {
      return '';
    }
  }
}

module.exports = {
  WeiboProvider,
  cleanTitle,
  plainText,
  decodeEntities,
};
