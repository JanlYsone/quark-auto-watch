'use strict';

// 全部时间逻辑固定使用 Asia/Shanghai（UTC+8），与服务器本地时区无关。
// 做法：把「上海墙钟时间」编码成一个 Date 对象，用 getUTC* 读取，等价于去掉时区偏移的朴素时间。
const SHANGHAI_OFFSET_MS = 8 * 60 * 60 * 1000;

function nowMs() {
  return Date.now() + SHANGHAI_OFFSET_MS;
}

function addDays(ms, days) {
  return ms + days * 86400000;
}

function isoDate(ms) {
  return new Date(ms).toISOString().slice(0, 10);
}

/** 2026-12-11T20:05:00（Python datetime.isoformat(timespec="seconds") 风格） */
function isoLocal(ms = nowMs()) {
  return new Date(ms).toISOString().slice(0, 19);
}

/** 20:05:00 */
function clock(ms = nowMs()) {
  return new Date(ms).toISOString().slice(11, 19);
}

/** 1=周一 … 7=周日 */
function isoWeekday(ms) {
  const day = new Date(ms).getUTCDay();
  return day === 0 ? 7 : day;
}

/** MM-DD HH:MM */
function formatMinute(ms) {
  const iso = new Date(ms).toISOString();
  return `${iso.slice(5, 10)} ${iso.slice(11, 16)}`;
}

/** YYYY-MM-DD HH:MM */
function formatDateTime(ms) {
  const iso = new Date(ms).toISOString();
  return `${iso.slice(0, 10)} ${iso.slice(11, 16)}`;
}

function parseTime(value) {
  const text = String(value === undefined || value === null ? '' : value).trim();
  const match = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(text);
  if (!match) {
    throw new Error(`无法识别的时间：${value}（格式 HH:MM）`);
  }
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  const second = Number(match[3] || 0);
  if (hour > 23 || minute > 59 || second > 59) {
    throw new Error(`时间超出范围：${value}`);
  }
  return { hour, minute, second };
}

/** 取 ms 所在日期（上海）的 HH:MM[:SS] 对应的绝对毫秒时间戳。 */
function timestampOf(ms, timeText) {
  const { hour, minute, second } = parseTime(timeText);
  const date = new Date(ms);
  return Date.UTC(
    date.getUTCFullYear(),
    date.getUTCMonth(),
    date.getUTCDate(),
    hour,
    minute,
    second,
  );
}

module.exports = {
  SHANGHAI_OFFSET_MS,
  nowMs,
  addDays,
  isoDate,
  isoLocal,
  clock,
  isoWeekday,
  formatMinute,
  formatDateTime,
  parseTime,
  timestampOf,
};
