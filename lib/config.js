'use strict';

const { parseTime } = require('./time');

const WEEKDAY_NAMES = ['周一', '周二', '周三', '周四', '周五', '周六', '周日'];

const WEEKDAY_ALIASES = {
  1: 1, 一: 1, 周一: 1, 星期一: 1, mon: 1, monday: 1,
  2: 2, 二: 2, 周二: 2, 星期二: 2, tue: 2, tuesday: 2,
  3: 3, 三: 3, 周三: 3, 星期三: 3, wed: 3, wednesday: 3,
  4: 4, 四: 4, 周四: 4, 星期四: 4, thu: 4, thursday: 4,
  5: 5, 五: 5, 周五: 5, 星期五: 5, fri: 5, friday: 5,
  6: 6, 六: 6, 周六: 6, 星期六: 6, sat: 6, saturday: 6,
  7: 7, 日: 7, 天: 7, 周日: 7, 周天: 7, 星期日: 7, sun: 7, sunday: 7,
};

/** 与 config.py 的 DEFAULT_CONFIG 一致；scope_folder 可被环境变量 CW_SCOPE_FOLDER 覆盖。 */
function createConfig(quarkCookie = '', scopeFolder = '') {
  const scope = String(scopeFolder || process.env.CW_SCOPE_FOLDER || 'watching').trim();
  return {
    quark: { cookie: quarkCookie || '' },
    // 所有网盘操作的唯一落点：根目录下的这个文件夹。
    scope_folder: scope || 'watching',
    search: {
      keywordSuffix: '4K夸克',
      maxResults: 10,
      autoTry: 5,
    },
    weibo: {
      maxPages: 1,
      resolveComments: true,
      commentPages: 2,
      maxResolve: 8,
      cookie: '',
    },
    schedule: {
      intervalMinutes: 5,
      windowMinutes: 60,
      pollSeconds: 30,
    },
  };
}

/** 把 1-7、周一、mon 等写法统一成 1-7（1=周一）。 */
function parseWeekday(value) {
  const key = String(value === undefined || value === null ? '' : value).trim().toLowerCase();
  if (Object.prototype.hasOwnProperty.call(WEEKDAY_ALIASES, key)) {
    return WEEKDAY_ALIASES[key];
  }
  throw new Error(`无法识别的星期：${value}（可用 1-7 或 周一…周日）`);
}

/** 把逗号、顿号、空白分隔的关键词文本或数组规整为去重后的列表。 */
function parseDerivatives(value) {
  const raw = Array.isArray(value)
    ? value
    : String(value === undefined || value === null ? '' : value).split(/[,，、;；\s]+/);
  const out = [];
  for (const entry of raw) {
    const tag = String(entry || '').trim();
    if (tag && !out.includes(tag)) out.push(tag);
  }
  return out;
}

/** 关键词 = 名称 + 后缀；后缀为空或已包含在名称里时只用名称。 */
function itemKeyword(item, defaultSuffix) {
  const suffix = item.suffix || defaultSuffix || '';
  if (!suffix || item.name.includes(suffix)) {
    return item.name;
  }
  return `${item.name} ${suffix}`;
}

module.exports = {
  WEEKDAY_NAMES,
  createConfig,
  parseWeekday,
  parseTime,
  parseDerivatives,
  itemKeyword,
};
