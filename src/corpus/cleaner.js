'use strict';

// Discuz / 网页论坛附件与噪声行模式
const NOISE_LINE_PATTERNS = [
  /^\S+\.(?:png|jpe?g|gif|webp|bmp)\s*\([^)]*(?:下载次数|Bytes|KB|MB|GB)/i,
  /^下载附件\s*$/,
  /^\d{4}-\d{1,2}-\d{1,2}\s+\d{1,2}:\d{2}\s*上传\s*$/,
  /^https?:\/\/\S+\s*$/i,
  /^[-=_*~·]{4,}\s*$/,
  /^…{3,}\s*$/,
  /^\.{4,}\s*$/
];

// 作者开篇前言 / 公告 / 求评闲聊特征（用于从风格范文与正文中剥离元话语）
const FOREWORD_PATTERNS = [
  /^(?:大家好|这里是|第一次|烦请大家|先行谢过|先道个歉|先道歉|写在前面|前言|作者的话|食用指南|内容预警|警告|注意事项|说明|简介[:：]|对于没有看过)/,
  /(?:批评指正|多多支持|多多关照|欢迎私信|请发私信|pixiv|求收藏|求推荐|欢迎评论|标题想法征集|大概率是会持续更新|会尽力去写的|先行道歉|倍率不定|设定杂糅|剧情混乱|或许会持续更新|是按照特定要求进行的写作|感激不尽|期待大家的回复|当作一个新的作品)/i
];

const CHAPTER_HEADING_RE = /^(?:#{1,3}\s+.+|第[零一二三四五六七八九十百千万\d]+[章节幕卷回篇话](?:\s.*)?|NO\.?\s*\d+(?:\s.*)?|Chapter\s+\d+(?:\s.*)?|Part\s+\d+(?:\s.*)?|序章|楔子|尾声|番外.*)$/i;

function stripWebNoise(rawText) {
  const normalized = String(rawText || '')
    .replace(/\r\n?/g, '\n')
    .replace(/\u00a0/g, ' ');

  const lines = normalized.split('\n');
  const kept = [];
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) {
      kept.push('');
      continue;
    }
    if (NOISE_LINE_PATTERNS.some((re) => re.test(line))) {
      continue;
    }
    kept.push(line);
  }

  return kept
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function splitParagraphs(text) {
  return String(text || '')
    .split(/\n+/)
    .map((p) => p.trim())
    .filter(Boolean);
}

function isForewordParagraph(p) {
  const s = String(p || '').trim();
  if (!s) return false;
  if (CHAPTER_HEADING_RE.test(s)) return false;
  if (FOREWORD_PATTERNS.some((re) => re.test(s))) return true;
  // 极短元信息标签行（如《书名》/《副标题》或纯标签说明）
  if (s.length <= 90 && /^(?:《[^》]+》\s*[\/|—-])/.test(s)) return true;
  return false;
}

/**
 * 识别开篇作者前言与真实正文的边界，返回正文起始段落索引。
 * 若前几段未检测到前言特征，返回 0（不误切真实小说开头）。
 */
function detectForewordEnd(paragraphs) {
  const list = Array.isArray(paragraphs) ? paragraphs : [];
  if (list.length <= 2) return 0;

  const probeLimit = Math.min(18, Math.floor(list.length * 0.45));
  let lastForewordIdx = -1;
  let forewordHits = 0;

  for (let i = 0; i < probeLimit; i++) {
    const p = list[i];
    if (CHAPTER_HEADING_RE.test(p)) {
      if (forewordHits > 0) return i;
      break;
    }
    if (isForewordParagraph(p)) {
      lastForewordIdx = i;
      forewordHits += 1;
    } else if (lastForewordIdx >= 0 && i - lastForewordIdx <= 1 && p.length < 70 && !/[「“『]/.test(p)) {
      // 前言区中间夹带的短说明句
      lastForewordIdx = i;
    } else if (forewordHits > 0 && p.length >= 60) {
      // 已经进入长叙述段，停止剥离
      break;
    }
  }

  if (forewordHits === 0) return 0;
  return Math.min(lastForewordIdx + 1, probeLimit);
}

module.exports = {
  CHAPTER_HEADING_RE,
  stripWebNoise,
  splitParagraphs,
  isForewordParagraph,
  detectForewordEnd
};
