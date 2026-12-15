'use strict';

const crypto = require('crypto');

const CIRCLED_NUMS = ['①', '②', '③', '④', '⑤', '⑥', '⑦', '⑧', '⑨', '⑩', '⑪', '⑫'];

function renderThinkingSteps(baseSteps = [], extraSteps = [], stage = 'draft') {
  const merged = [...(baseSteps || []), ...(extraSteps || [])]
    .filter((s) => s && s.enabled !== false)
    .filter((s) => !Array.isArray(s.stages) || s.stages.length === 0 || s.stages.includes(stage));

  merged.sort((a, b) => Number(a.order ?? 100) - Number(b.order ?? 100));

  const seen = new Set();
  const lines = [];
  for (const step of merged) {
    const text = String(step.text || '').trim();
    if (!text) continue;
    const key = step.id || text;
    if (seen.has(key)) continue;
    seen.add(key);
    const marker = CIRCLED_NUMS[lines.length] || `${lines.length + 1}.`;
    const title = step.title ? `${step.title}：` : '';
    lines.push(`${marker} ${title}${text}`);
  }
  return lines.join('\n');
}

function resolveTemplate(template, vars) {
  return String(template || '').replace(/\{\{\s*([A-Za-z0-9_]+)\s*\}\}/g, (_, key) => {
    if (!(key in vars) || vars[key] === undefined || vars[key] === null) return '';
    const v = vars[key];
    return typeof v === 'string' ? v : JSON.stringify(v, null, 2);
  });
}

function mergeAdjacentMessages(messages) {
  const out = [];
  for (const m of messages) {
    const content = String(m.content || '').trim();
    if (!content) continue;
    const prev = out[out.length - 1];
    if (prev && prev.role === m.role && m.role === 'system') {
      prev.content += '\n\n' + content;
    } else {
      out.push({ role: m.role, content });
    }
  }
  return out;
}

function compilePromptStack(preset, { stage = 'draft', vars = {}, thinkingStepsExtra = [] } = {}) {
  const blocks = Array.isArray(preset && preset.blocks) ? preset.blocks : [];
  const thinkingText = renderThinkingSteps(preset && preset.thinkingSteps, thinkingStepsExtra, stage);
  const fullVars = { ...vars, thinking_steps: thinkingText };

  const prefixRaw = [];
  const dynamicRaw = [];

  for (const b of blocks) {
    if (!b || b.enabled === false) continue;
    if (Array.isArray(b.stages) && b.stages.length > 0 && !b.stages.includes(stage)) continue;

    const content = resolveTemplate(b.content, fullVars).trim();
    if (!content) continue;

    const msg = { role: b.role || 'system', content };
    if (b.slot === 'prefix') prefixRaw.push(msg);
    else dynamicRaw.push(msg);
  }

  const prefixMessages = mergeAdjacentMessages(prefixRaw);
  const dynamicMessages = mergeAdjacentMessages(dynamicRaw);
  const messages = [...prefixMessages, ...dynamicMessages];

  const prefixText = JSON.stringify(prefixMessages);
  const prefixHash = crypto.createHash('sha256').update(prefixText).digest('hex');
  const prefixChars = prefixMessages.reduce((s, m) => s + m.content.length, 0);
  const dynamicChars = dynamicMessages.reduce((s, m) => s + m.content.length, 0);

  return {
    messages,
    prefixMessages,
    dynamicMessages,
    prefixHash,
    stats: {
      prefixChars,
      dynamicChars,
      totalChars: prefixChars + dynamicChars,
      blockCount: messages.length
    }
  };
}

function extractTagBlock(text, tagNames) {
  for (const tag of tagNames) {
    const esc = tag.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp(`<${esc}>([\\s\\S]*?)<\\/${esc}>`, 'i');
    const m = text.match(re);
    if (m) {
      return {
        extracted: m[1].trim(),
        rest: text.replace(re, '').trim(),
        tag
      };
    }
  }
  return { extracted: '', rest: text, tag: null };
}

function postProcessDraft(rawText, preset = {}) {
  let text = String(rawText || '').replace(/\r\n?/g, '\n').trim();
  const strippedTags = [];

  const briefRes = extractTagBlock(text, ['director_brief', 'ta_plan', 'think_fox~', 'think_nya', 'thinking']);
  if (briefRes.tag) {
    strippedTags.push(briefRes.tag);
    text = briefRes.rest;
  }

  const recRes = extractTagBlock(text, ['chapter_record', 'ta_record', 'summary']);
  if (recRes.tag) {
    strippedTags.push(recRes.tag);
    text = recRes.rest;
  }

  const patchRes = extractTagBlock(text, ['state_patch', 'memory_diff']);
  if (patchRes.tag) {
    strippedTags.push(patchRes.tag);
    text = patchRes.rest;
  }

  // 清除模型偶发附带的免责声明标签
  if (/<disclaimer[\s\S]*?<\/disclaimer>/i.test(text)) {
    strippedTags.push('disclaimer');
    text = text.replace(/<disclaimer[\s\S]*?<\/disclaimer>/gi, '').trim();
  }

  const regexes = Array.isArray(preset && preset.postRegexes) ? preset.postRegexes : [];
  for (const rule of regexes) {
    if (!rule || rule.enabled === false || !rule.pattern) continue;
    try {
      const re = new RegExp(rule.pattern, rule.flags || 'g');
      text = text.replace(re, rule.replace ?? '');
    } catch {
      // 忽略语法无效的外部正则
    }
  }

  text = text.replace(/\n{3,}/g, '\n\n').trim();
  return {
    prose: text,
    directorBrief: briefRes.extracted,
    chapterRecord: recRes.extracted,
    statePatchRaw: patchRes.extracted,
    strippedTags
  };
}

function parseChapterAttrs(attrStr = '', fallbackIdx = 1) {
  const s = String(attrStr || '');
  const idxMatch = s.match(/\bidx\s*=\s*["']?(\d+)["']?/i);
  const titleMatch = s.match(/\btitle\s*=\s*["']([^"']*)["']/i);
  const idx1Based = idxMatch ? Math.max(1, Number(idxMatch[1])) : fallbackIdx;
  return {
    idx1Based,
    chapterIdx: idx1Based - 1,
    titleAttr: titleMatch ? titleMatch[1].trim() : ''
  };
}

class StreamingChapterParser {
  constructor({ onChapterComplete } = {}) {
    this._buffer = '';
    this._cursor = 0;
    this._seq = 0;
    this._onChapterComplete = typeof onChapterComplete === 'function' ? onChapterComplete : null;
  }

  push(delta) {
    if (!delta) return [];
    this._buffer += String(delta);
    const re = /<chapter\b([^>]*)>([\s\S]*?)<\/chapter>/gi;
    re.lastIndex = this._cursor;
    const emitted = [];
    let m;
    while ((m = re.exec(this._buffer))) {
      this._seq += 1;
      const meta = parseChapterAttrs(m[1], this._seq);
      const item = {
        ...meta,
        rawInner: String(m[2] || '').trim()
      };
      this._cursor = re.lastIndex;
      emitted.push(item);
      if (this._onChapterComplete) {
        this._onChapterComplete(item);
      }
    }
    return emitted;
  }

  getBuffer() {
    return this._buffer;
  }
}

function parseArcBatchOutput(rawText, preset = {}) {
  const src = String(rawText || '').replace(/\r\n?/g, '\n');
  const re = /<chapter\b([^>]*)>([\s\S]*?)<\/chapter>/gi;
  const chapters = [];
  let seq = 0;
  let m;
  while ((m = re.exec(src))) {
    seq += 1;
    const meta = parseChapterAttrs(m[1], seq);
    const post = postProcessDraft(m[2] || '', preset);
    chapters.push({
      ...meta,
      ...post
    });
  }
  const outer = src.replace(re, '').trim();
  const patchRes = extractTagBlock(outer, ['state_patch', 'memory_diff']);
  const recRes = extractTagBlock(patchRes.rest, ['chapter_record', 'ta_record', 'summary']);
  return {
    chapters,
    statePatchRaw: patchRes.extracted,
    batchRecord: recRes.extracted
  };
}

module.exports = {
  renderThinkingSteps,
  resolveTemplate,
  compilePromptStack,
  postProcessDraft,
  StreamingChapterParser,
  parseArcBatchOutput
};
