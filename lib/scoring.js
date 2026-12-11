'use strict';

// 与 scoring.py 完全一致：按表顺序命中第一个关键词即 break（对应 Python dict 插入顺序）。
const QUALITY_SCORES = [
  ['2160p', 100], ['4k', 100], ['uhd', 100],
  ['1080p', 50], ['1080i', 45], ['720p', 20], ['480p', 5],
];

const SOURCE_SCORES = [
  ['bluray', 90], ['remux', 85], ['bdrip', 80],
  ['web-dl', 70], ['webdl', 70], ['webrip', 65], ['hdtv', 40], ['cam', 5],
];

const HDR_SCORES = [
  ['dolby.vision', 30], ['dv', 30], ['hdr10+', 25], ['hdr10', 20], ['hdr', 15],
];

const AUDIO_SCORES = [
  ['atmos', 15], ['truehd', 12], ['dts-hd', 10], ['dts', 8],
  ['eac3', 7], ['ddp', 7], ['ac3', 3], ['aac', 2],
];

const CODEC_SCORES = [
  ['h265', 10], ['hevc', 10], ['x265', 10], ['h264', 5], ['x264', 5],
];

const SUBTITLE_KEYWORDS = ['字幕', 'subtitle', 'chs', 'cht', '中英', '中字', '双语'];

function scoreResource(resource) {
  const text = String(resource.title || '').toLowerCase();
  let score = 0;
  for (const table of [QUALITY_SCORES, SOURCE_SCORES, HDR_SCORES, AUDIO_SCORES, CODEC_SCORES]) {
    for (const [keyword, value] of table) {
      if (text.includes(keyword)) {
        score += value;
        break;
      }
    }
  }
  if (SUBTITLE_KEYWORDS.some((keyword) => text.includes(keyword))) {
    score += 5;
  }
  if (resource.source === 'quark') {
    score += 15;
  }
  return score;
}

function rank(resources) {
  for (const resource of resources) {
    resource.extra = resource.extra || {};
    resource.extra.score = scoreResource(resource);
  }
  return resources.slice().sort((a, b) => b.extra.score - a.extra.score);
}

module.exports = { scoreResource, rank };
