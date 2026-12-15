'use strict';

const fs = require('fs');

function loadAntiSlop(filePath) {
  if (!filePath || !fs.existsSync(filePath)) {
    return { phrases: [], regexes: [] };
  }
  const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  return {
    phrases: Array.isArray(parsed.phrases) ? parsed.phrases : [],
    regexes: Array.isArray(parsed.regexes) ? parsed.regexes : []
  };
}

function splitSentences(text) {
  return String(text || '')
    .split(/[。！？!?…]+/)
    .map((s) => s.replace(/\s+/g, '').trim())
    .filter((s) => s.length > 0);
}

function computeDialogueRatio(text) {
  const clean = String(text || '').replace(/\s+/g, '');
  if (!clean.length) return 0;
  const matches = text.match(/[「“『][^」”』]*[」”』]/gs) || [];
  let qLen = 0;
  for (const m of matches) qLen += m.replace(/\s+/g, '').length;
  return Number((qLen / clean.length).toFixed(3));
}

function diagnoseProse(prose, { antiSlop = { phrases: [], regexes: [] }, outlineChapter = null } = {}) {
  const text = String(prose || '').trim();
  const paragraphs = text.split(/\n+/).map((p) => p.trim()).filter(Boolean);
  const sentences = splitSentences(text);
  const totalChars = text.replace(/\s+/g, '').length;
  const dialogueRatio = computeDialogueRatio(text);

  // 1. 套话 / 烂词命中检测
  const antiSlopHits = [];
  for (const phrase of antiSlop.phrases || []) {
    if (!phrase) continue;
    let count = 0;
    let pos = text.indexOf(phrase);
    while (pos >= 0) {
      count += 1;
      pos = text.indexOf(phrase, pos + phrase.length);
    }
    if (count > 0) {
      antiSlopHits.push({ pattern: phrase, type: 'phrase', count });
    }
  }
  for (const rxStr of antiSlop.regexes || []) {
    if (!rxStr) continue;
    try {
      const re = new RegExp(rxStr, 'g');
      const matches = text.match(re) || [];
      if (matches.length > 0) {
        antiSlopHits.push({
          pattern: rxStr,
          type: 'regex',
          count: matches.length,
          samples: matches.slice(0, 3)
        });
      }
    } catch {
      // 忽略无效正则
    }
  }

  // 2. 开头句式重复检测（连续或高频同起手式）
  const openerCounts = new Map();
  for (const p of paragraphs) {
    const head = p.replace(/^[「“『\s]+/, '').slice(0, 3);
    if (head.length >= 2) openerCounts.set(head, (openerCounts.get(head) || 0) + 1);
  }
  const repeatedOpeners = Array.from(openerCounts.entries())
    .filter(([, cnt]) => cnt >= 3)
    .map(([head, count]) => ({ head, count }));

  // 3. 章末完整度与钩子检查（永远只看真实末尾 300 字，绝不截断长章末尾）
  const tail = text.slice(-300);
  const endsWithPunctuation = /[。！？!?…”’」』]$/.test(tail);
  const hasPreachingTail = /(?:这只是个故事|全文完|（完）|请勿模仿|引以为戒|愿你我)/.test(tail);
  const hookText = String((outlineChapter && outlineChapter.hook) || '').trim();
  const hookTokens = (hookText.match(/[\u4e00-\u9fff]{2,}/g) || []).filter((w) => w.length >= 2);
  const hookOverlap = hookTokens.length
    ? hookTokens.filter((w) => tail.includes(w)).length / hookTokens.length
    : null;

  // 4. 残留标签 / 免责声明 / 创作元词汇泄露检查
  const tagLeaks = text.match(/<(?:disclaimer|director_brief|chapter_record|ta_plan|ta_record|think_[a-z~]+)>/gi) || [];
  const proseMetaLeaks = text.match(/(?:大纲里说好|本章大纲|按照大纲|根据大纲|本章节拍|人设卡|字数要求)/g) || [];
  const metaLeakSamples = Array.from(new Set([...tagLeaks, ...proseMetaLeaks])).slice(0, 5);
  const hasMetaLeak = metaLeakSamples.length > 0;

  return {
    totalChars,
    paragraphCount: paragraphs.length,
    sentenceCount: sentences.length,
    dialogueRatio,
    antiSlopTotal: antiSlopHits.reduce((s, x) => s + x.count, 0),
    antiSlopHits,
    repeatedOpeners,
    hookCheck: {
      endsWithPunctuation,
      hasPreachingTail,
      hookOverlap: hookOverlap !== null ? Number(hookOverlap.toFixed(2)) : null
    },
    hasMetaLeak,
    metaLeakSamples
  };
}

module.exports = {
  loadAntiSlop,
  diagnoseProse
};
