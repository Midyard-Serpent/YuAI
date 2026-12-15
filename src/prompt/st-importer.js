'use strict';

const fs = require('fs');
const path = require('path');

const DEFAULT_SCAFFOLD_PATH = path.resolve(__dirname, '..', '..', 'presets', 'gemini-fiction-v2.json');

function loadScaffoldPreset(customScaffold) {
  if (customScaffold && typeof customScaffold === 'object') return customScaffold;
  const target = typeof customScaffold === 'string' && customScaffold.trim()
    ? path.resolve(customScaffold)
    : DEFAULT_SCAFFOLD_PATH;
  if (!fs.existsSync(target)) return null;
  return JSON.parse(fs.readFileSync(target, 'utf8'));
}

function attachStageScaffold(importedBlocks, thinkingSteps, opts = {}) {
  if (opts.includeStageScaffold === false) {
    return { blocks: importedBlocks, thinkingSteps, scaffoldAttached: false };
  }
  const scaffold = loadScaffoldPreset(opts.scaffoldPreset);
  if (!scaffold || !Array.isArray(scaffold.blocks)) {
    return { blocks: importedBlocks, thinkingSteps, scaffoldAttached: false };
  }

  const stPrefix = importedBlocks.filter((b) => b.slot === 'prefix').map((b) => ({ ...b, source: 'st' }));
  const stDynamic = importedBlocks.filter((b) => b.slot !== 'prefix').map((b) => ({ ...b, source: 'st' }));

  const scaffoldPrefix = [];
  const scaffoldDynamic = [];
  for (const sb of scaffold.blocks) {
    if (!sb) continue;
    const copy = JSON.parse(JSON.stringify(sb));
    if (copy.id === 'core-craft') {
      copy.stages = ['plan', 'outline', 'polish', 'blueprint'];
    }
    copy.source = 'scaffold';
    if (copy.slot === 'prefix') scaffoldPrefix.push(copy);
    else scaffoldDynamic.push(copy);
  }

  const finalBlocks = [...stPrefix, ...scaffoldPrefix, ...scaffoldDynamic, ...stDynamic];
  const mergedSteps = thinkingSteps.length > 0
    ? thinkingSteps.slice().sort((a, b) => Number(a.order ?? 100) - Number(b.order ?? 100))
    : (Array.isArray(scaffold.thinkingSteps) ? JSON.parse(JSON.stringify(scaffold.thinkingSteps)) : []);

  return {
    blocks: finalBlocks,
    thinkingSteps: mergedSteps,
    scaffoldAttached: true
  };
}

const RP_NOISE_PATTERNS = [
  /^(?:<\/?(?:All_Context|User_Prefs|fox_extra|{{user}}|{{char}})>|------)$/,
  /^<<<\|catgodml\|(?:wiStart|wiEnd|historyEnd|contextStart).*?>>>$/,
  /^\{\{(?:trim|\/\/.*)\}\}$/s
];

function stripStMacros(rawText, varMap) {
  let t = String(rawText || '');

  // 提取并收集 {{setvar::k::v}}（可能多行）
  t = t.replace(/\{\{setvar::([^:}]+)::([\s\S]*?)\}\}/g, (_, k, v) => {
    const key = String(k || '').trim();
    if (key) varMap.set(key, String(v || '').trim());
    return '';
  });

  // 替换 {{getvar::k}}
  t = t.replace(/\{\{getvar::([^}]+)\}\}/g, (_, k) => {
    const key = String(k || '').trim();
    return varMap.has(key) ? varMap.get(key) : '';
  });

  // 清理注释与纯控制宏
  t = t
    .replace(/\{\{\/\/[\s\S]*?\}\}/g, '')
    .replace(/\{\{trim\}\}/g, '')
    .replace(/<<<\|catgodml\|(?:menu|radio|wiStart|wiEnd|historyEnd)[^>]*>>>/g, '')
    .replace(/<run_tool_replacement>/g, '')
    .trim();

  return t;
}

function extractThinkingSteps(rawText) {
  const steps = [];
  const re = /<<<\|catgodml\|registerThinkingStep:(-?\d+(?:\.\d+)?):([^>]*)>>>/g;
  let m;
  while ((m = re.exec(String(rawText || '')))) {
    const order = Number(m[1]);
    const body = String(m[2] || '').trim();
    const parts = body.split(':');
    const title = parts.length > 1 ? parts[0].trim() : '';
    const text = (parts.length > 1 ? parts.slice(1).join(':') : body).trim();
    if (text) {
      steps.push({ id: `st-step-${order}-${steps.length}`, order, title, text, stages: ['draft'], enabled: true });
    }
  }
  return steps;
}

function parseStRegexDescriptor(findRegexStr) {
  const raw = String(findRegexStr || '').trim();
  const m = raw.match(/^\/([\s\S]*)\/([gimsuy]*)$/);
  if (m) return { pattern: m[1], flags: m[2] || 'g' };
  return { pattern: raw, flags: 'g' };
}

function isDisplayOnlyBeautifier(regexEntry) {
  const name = String(regexEntry.scriptName || '');
  const rep = String(regexEntry.replaceString || '');
  if (/(美化|展开|折叠|状态栏|选项|标题|日间|夜间|性能版|转义|点歌)/.test(name)) return true;
  if (/<(?:div|style|details|summary|script|span|button)\b/i.test(rep)) return true;
  return false;
}

function importSillyTavernPreset(input, opts = {}) {
  let obj = input;
  let sourceName = opts.sourceName || 'st-preset';
  if (typeof input === 'string') {
    sourceName = path.basename(input, path.extname(input));
    obj = JSON.parse(fs.readFileSync(input, 'utf8'));
  }
  if (!obj || typeof obj !== 'object') {
    throw new Error('无效的 SillyTavern 预设 JSON');
  }

  const prompts = Array.isArray(obj.prompts) ? obj.prompts : [];
  const promptMap = new Map(prompts.map((p) => [p.identifier, p]));
  const orders = Array.isArray(obj.prompt_order) ? obj.prompt_order : [];
  const chosen = orders.find((o) => o.character_id === 100001) || orders[orders.length - 1];
  const orderedItems = chosen && Array.isArray(chosen.order)
    ? chosen.order
    : prompts.map((p) => ({ identifier: p.identifier, enabled: p.enabled !== false }));

  const varMap = new Map();
  const thinkingSteps = [];
  const importedBlocks = [];
  const skippedBlocks = [];

  for (const item of orderedItems) {
    const p = promptMap.get(item.identifier);
    if (!p) continue;
    const name = p.name || p.identifier || 'unnamed';

    if (!item.enabled) {
      continue;
    }
    if (p.marker) {
      skippedBlocks.push({ name, reason: 'ST 占位 Marker' });
      continue;
    }

    const raw = String(p.content || '');
    const stepsFound = extractThinkingSteps(raw);
    if (stepsFound.length > 0) {
      thinkingSteps.push(...stepsFound);
    }

    const cleaned = stripStMacros(
      raw.replace(/<<<\|catgodml\|registerThinkingStep:[^>]*>>>/g, ''),
      varMap
    );

    if (!cleaned || RP_NOISE_PATTERNS.some((re) => re.test(cleaned))) {
      skippedBlocks.push({ name, reason: '纯控制宏或容器定界符' });
      continue;
    }
    if (cleaned.length < 18 && /^(?:[-=╭╰📌📖🔧]+|[\u4e00-\u9fff]{1,6}[:：]?)$/.test(cleaned)) {
      skippedBlocks.push({ name, reason: '视觉分隔标签' });
      continue;
    }
    if (/(?:小剧场|点歌|画图|行动选项)/.test(name) && cleaned.length < 600) {
      skippedBlocks.push({ name, reason: '纯 RP 互动/娱乐模块' });
      continue;
    }

    const isDepthOrPrefill = p.injection_position === 1 || p.role === 'assistant' || p.role === 'user';
    importedBlocks.push({
      id: `st-${String(p.identifier || importedBlocks.length).slice(0, 40)}`,
      name,
      role: ['system', 'user', 'assistant'].includes(p.role) ? p.role : 'system',
      slot: isDepthOrPrefill ? 'dynamic' : 'prefix',
      stages: ['draft'],
      enabled: true,
      content: cleaned
    });
  }

  const rawRegexes = Array.isArray(obj.extensions && obj.extensions.regex_scripts)
    ? obj.extensions.regex_scripts
    : [];
  const postRegexes = [];
  const skippedRegexes = [];

  for (const r of rawRegexes) {
    if (!r || r.disabled) continue;
    if (isDisplayOnlyBeautifier(r)) {
      skippedRegexes.push({ name: r.scriptName || '', reason: '前端展示美化正则' });
      continue;
    }
    // 只吸收作用于 AI 输出 (placement 包含 2) 的正文清洗/去八股/去标签正则
    const placements = Array.isArray(r.placement) ? r.placement : [];
    if (placements.length > 0 && !placements.includes(2)) {
      skippedRegexes.push({ name: r.scriptName || '', reason: '非 AI 输出阶段正则' });
      continue;
    }
    const { pattern, flags } = parseStRegexDescriptor(r.findRegex);
    if (!pattern) continue;
    postRegexes.push({
      name: r.scriptName || 'imported-regex',
      pattern,
      flags,
      replace: String(r.replaceString || ''),
      enabled: true
    });
  }

  const sampling = {
    temperature: obj.temperature !== undefined ? Number(obj.temperature) : 1.0,
    topP: obj.top_p !== undefined ? Number(obj.top_p) : 0.95,
    topK: obj.top_k !== undefined ? Number(obj.top_k) : 64,
    maxOutputTokens: obj.openai_max_tokens !== undefined ? Number(obj.openai_max_tokens) : 32768,
    thinkingLevel: obj.reasoning_effort || (obj.show_thoughts ? 'medium' : 'low')
  };

  const attached = attachStageScaffold(importedBlocks, thinkingSteps, opts);

  const preset = {
    id: `imported-${sourceName}`,
    name: `${sourceName} (ST 导入)`,
    version: 2,
    sourceType: 'sillytavern-import',
    sampling,
    thinkingSteps: attached.thinkingSteps,
    blocks: attached.blocks,
    postRegexes
  };

  return {
    preset,
    report: {
      sourceName,
      importedBlocksCount: importedBlocks.length,
      totalBlocksCount: attached.blocks.length,
      scaffoldAttached: attached.scaffoldAttached,
      skippedBlocksCount: skippedBlocks.length,
      thinkingStepsCount: attached.thinkingSteps.length,
      importedRegexesCount: postRegexes.length,
      skippedRegexesCount: skippedRegexes.length,
      sampling,
      skippedBlocks: skippedBlocks.slice(0, 20),
      skippedRegexes: skippedRegexes.slice(0, 20)
    }
  };
}

module.exports = {
  stripStMacros,
  extractThinkingSteps,
  importSillyTavernPreset
};
