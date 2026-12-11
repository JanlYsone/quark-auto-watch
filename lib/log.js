'use strict';

const { clock } = require('./time');

/** 与 Python 的 log() 相同格式：[HH:MM:SS] message */
function log(message) {
  console.log(`[${clock()}] ${message}`);
}

module.exports = { log };
