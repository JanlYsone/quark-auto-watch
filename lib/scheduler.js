'use strict';

// 更新窗口调度：更新时间后 1 小时内，每 5 分钟触发一次搜索（对应 scheduler.py）。
const stateStore = require('./state');
const { itemKeyword } = require('./config');
const { log } = require('./log');
const {
  nowMs, isoLocal, isoWeekday, isoDate, addDays, timestampOf,
} = require('./time');
const { runSearch } = require('./pipeline');

/** 判断当前是否落在条目的更新窗口内，返回 {date, slot} 或 null。 */
function activeWindow(item, config, ms) {
  const interval = Number(config.schedule.intervalMinutes);
  const window = Number(config.schedule.windowMinutes);
  for (const offset of [0, -1]) {
    const dayMs = addDays(ms, offset);
    if (!item.weekdays.includes(isoWeekday(dayMs))) continue;
    const start = timestampOf(dayMs, item.time);
    const end = start + window * 60000;
    if (start <= ms && ms < end) {
      const slot = Math.floor((ms - start) / (interval * 60000));
      return { date: isoDate(dayMs), slot };
    }
  }
  return null;
}

/** 返回下一次更新窗口的起点（毫秒时间戳），没有则 null。 */
function nextWindow(item, ms = nowMs()) {
  for (let offset = 0; offset < 8; offset += 1) {
    const dayMs = addDays(ms, offset);
    if (!item.weekdays.includes(isoWeekday(dayMs))) continue;
    const start = timestampOf(dayMs, item.time);
    if (start > ms) return start;
  }
  return null;
}

/** 执行一轮检查，返回本轮产生的运行记录。 */
async function tick(config, items, ms = nowMs()) {
  const state = stateStore.current();
  const interval = Number(config.schedule.intervalMinutes);
  const records = [];

  for (const item of items) {
    if (!item.enabled) continue;
    const window = activeWindow(item, config, ms);
    if (!window) continue;
    const entry = state.dedupe[item.id] || {};
    if (entry.date === window.date && Number(entry.slot === undefined ? -1 : entry.slot) >= window.slot) {
      continue;
    }
    const sameWindow = entry.date === window.date;
    // 本窗口内已保存成功：后续时间槽仍会搜索，但只接受比已保存更新的期数
    //（正片可能晚于广告图/花絮上传，首槽存到旧内容时还能补存正片）。
    const minRank = sameWindow && entry.saved === true && Array.isArray(entry.rank)
      ? entry.rank
      : null;

    log(`触发窗口：${item.name}（${item.time}，第 ${window.slot + 1} 个 ${interval} 分钟）`);
    const keyword = itemKeyword(item, config.search.keywordSuffix);
    let record;
    try {
      record = await runSearch(keyword, config, {
        save: true,
        baseName: item.name,
        derivatives: item.derivatives || [],
        minRank,
      });
    } catch (err) {
      record = {
        time: isoLocal(ms),
        keyword,
        status: 'error',
        link: '',
        saved: false,
        message: String((err && err.message) || err),
      };
      log(`执行失败：${record.message}`);
    }

    record.name = item.name;
    records.push(record);
    stateStore.appendRun(record);

    entry.date = window.date;
    entry.slot = window.slot;
    if (!sameWindow) delete entry.rank;
    entry.saved = (sameWindow && entry.saved === true) || record.saved === true;
    if (record.saved === true && Array.isArray(record.mainRank)) entry.rank = record.mainRank;
    if (record.link) entry.lastLink = record.link;
    state.dedupe[item.id] = entry;
    await stateStore.persist();
    log(`结果：${record.status} ${record.link || ''}`);
  }

  return records;
}

module.exports = { activeWindow, nextWindow, tick };
