'use strict';

const fs = require('fs');
const path = require('path');
const { UPLOAD_BUDGETS, normalizeBillingMode, normalizeUploadBudget } = require('../config');
const { loadPackConfig, readJsonStrict } = require('../corpus/loader');
const { buildPackTree } = require('../corpus/tree-builder');
const { CorpusIndex, getSeriesWorldbook } = require('../corpus/retrieval');
const { compilePromptStack, postProcessDraft, StreamingChapterParser, parseArcBatchOutput } = require('../prompt/compiler');
const { applyMemoryDiff, formatMemoryForPrompt, formatLockedOverridesForPrompt } = require('../memory/store');
const { parseJSONSafe } = require('../transport');
const { loadAntiSlop, diagnoseProse } = require('./quality');

class YuAIOrchestrator {
  constructor({ config, transport, workStore }) {
    this.config = config;
    this.transport = transport;
    this.workStore = workStore;
    this._packCache = new Map();
  }

  listPacks() {
    const dir = this.config.packsDir;
    if (!fs.existsSync(dir)) return [];
    const list = [];
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!ent.isDirectory()) continue;
      const pDir = path.join(dir, ent.name);
      const packJson = path.join(pDir, 'pack.json');
      if (!fs.existsSync(packJson)) continue;
      const cfg = loadPackConfig(pDir);
      const statsFile = path.join(pDir, 'built', 'stats.json');
      const stats = fs.existsSync(statsFile) ? readJsonStrict(statsFile) : null;
      list.push({
        id: cfg.id || ent.name,
        name: cfg.name || ent.name,
        description: cfg.description || '',
        built: Boolean(stats),
        stats
      });
    }
    return list;
  }

  getPackRuntime(packId) {
    const id = packId || this.config.defaultPack || 'demo';
    if (this._packCache.has(id)) return this._packCache.get(id);

    const packDir = path.join(this.config.packsDir, id);
    const packConfig = loadPackConfig(packDir);
    const idxFile = path.join(packDir, 'built', 'tree_index.json');
    if (!fs.existsSync(idxFile)) {
      buildPackTree(packDir, { packConfig });
    }
    const index = CorpusIndex.fromPackDir(packDir);
    const worldbook = packConfig.worldbookPath && fs.existsSync(packConfig.worldbookPath)
      ? readJsonStrict(packConfig.worldbookPath)
      : { series: {} };
    const antiSlop = loadAntiSlop(packConfig.antiSlopPath);

    const rt = { id, packDir, packConfig, index, worldbook, antiSlop };
    this._packCache.set(id, rt);
    return rt;
  }

  rebuildPack(packId) {
    const id = packId || this.config.defaultPack || 'demo';
    const packDir = path.join(this.config.packsDir, id);
    const res = buildPackTree(packDir);
    this._packCache.delete(id);
    return res.stats;
  }

  loadPreset(presetPath) {
    const target = presetPath
      ? (path.isAbsolute(presetPath) ? presetPath : path.resolve(this.config.rootDir, presetPath))
      : this.config.defaultPresetPath;
    if (!fs.existsSync(target)) {
      throw new Error(`预设文件不存在: ${target}`);
    }
    return readJsonStrict(target);
  }

  _buildPrefixVars(packRt, { series = '', mood = '' } = {}) {
    // 1. 只注入当前匹配到的单一系列世界书（告别全量 31KB 硬塞）
    const wbHit = getSeriesWorldbook(packRt.worldbook, series);
    const worldbookBlock = wbHit
      ? `当前沿用系列「${wbHit.seriesName}」设定：\n${JSON.stringify(wbHit.data, null, 2)}`
      : '（本作为原创独立世界观，按策划与大纲自主展开）';

    // 2. 选取 2 段完整连续、无前言污染的原文作为语感范文
    const exemplars = packRt.index.selectExemplars({
      series,
      mood,
      count: 2,
      maxTotalChars: 6500
    });
    const exemplarsBlock = exemplars.length
      ? exemplars.map((ex, i) => `### 范文 ${i + 1}（${ex.workTitle} · ${ex.arcTitle} · ${ex.mood}）\n${ex.text}`).join('\n\n')
      : '（暂无语料范文，遵循核心小说笔法撰写）';

    return {
      pack_name: packRt.packConfig.name || packRt.id,
      worldbook_block: worldbookBlock,
      exemplars_block: exemplarsBlock,
      exemplarNodes: exemplars.map((e) => e.nodeId)
    };
  }

  getBillingMode(opts = {}) {
    return normalizeBillingMode(opts.billingMode || (this.config && this.config.billingMode));
  }

  getUploadBudget(opts = {}) {
    return normalizeUploadBudget(opts.uploadBudget || (this.config && this.config.uploadBudget));
  }

  _nextLowerBudget(budget) {
    if (budget === 'deep') return 'standard';
    if (budget === 'standard') return 'compact';
    return null;
  }

  computeArcBatches(chapters = [], { maxBatchChars = 14000, maxChaptersPerBatch = 4 } = {}) {
    const list = Array.isArray(chapters) ? chapters : [];
    if (!list.length) return [];
    const maxChars = Math.max(3000, Number(maxBatchChars || 14000));
    const maxCount = Math.max(1, Number(maxChaptersPerBatch || 4));
    const batches = [];
    let cur = [];
    let curChars = 0;

    for (let i = 0; i < list.length; i++) {
      const est = Math.max(800, Number((list[i] && list[i].targetChars) || 2600));
      if (cur.length > 0 && (cur.length >= maxCount || curChars + est > maxChars)) {
        batches.push(cur);
        cur = [];
        curChars = 0;
      }
      cur.push(i);
      curChars += est;
    }
    if (cur.length > 0) batches.push(cur);
    return batches;
  }

  _buildAntiSlopRulesText(packRt) {
    const phrases = (packRt.antiSlop && Array.isArray(packRt.antiSlop.phrases)) ? packRt.antiSlop.phrases : [];
    const regexes = (packRt.antiSlop && Array.isArray(packRt.antiSlop.regexes)) ? packRt.antiSlop.regexes : [];
    if (!phrases.length && !regexes.length) {
      return '- 避免陈词滥调与总结性升华，用具体物理感官与动作推进。';
    }
    const items = phrases.slice(0, 30).map((p) => `「${p}」`);
    return `严禁出现以下高频套话：${items.join('、')}${regexes.length ? `（另附 ${regexes.length} 条句式禁用模式，避免泛化空洞修饰）` : ''}。`;
  }

  _buildWholeWorksBlock(packRt, { series = '', topic = '', maxChars = 120000, maxWorks = 0, alwaysApplyExclude = false } = {}) {
    const res = packRt.index.selectWholeWorks({ series, topic, maxChars, maxWorks, alwaysApplyExclude });
    if (!res.works.length) return '（暂无可用原著整篇语料）';
    return res.works.map((w, i) => `### 原著参考 ${i + 1}：${w.workTitle}（${w.series} · ${w.charCount} 字）\n${w.text}`).join('\n\n');
  }

  _buildFullPrevChapters(work, beforeIdx, maxChars = 80000) {
    const budget = Math.max(2000, Number(maxChars || 80000));
    const picked = [];
    let total = 0;
    let omitted = 0;

    for (let i = beforeIdx - 1; i >= 0; i--) {
      const ch = work.chapters && work.chapters[i];
      const outlineCh = work.outline && work.outline.chapters && work.outline.chapters[i];
      const title = (outlineCh && outlineCh.title) || `第${i + 1}章`;
      const body = ch && ch.prose ? ch.prose.trim() : '';
      const rec = ch && ch.meta && ch.meta.chapterRecord ? ch.meta.chapterRecord.trim() : '';
      const entry = body
        ? `### 第 ${i + 1} 章《${title}》\n${body}`
        : (rec ? `### 第 ${i + 1} 章《${title}》（仅场记）\n${rec}` : '');
      if (!entry) continue;

      if (total + entry.length > budget && picked.length > 0) {
        omitted += 1;
        continue;
      }
      const clipped = entry.length > budget ? entry.slice(-budget) : entry;
      picked.push(clipped);
      total += clipped.length;
    }

    if (!picked.length) return '（首幕起点，尚无前序正文）';
    picked.reverse();
    const prefix = omitted > 0 ? `（为控制单次总包体，更早的 ${omitted} 章正文已自动略去，以下保留最近连贯章节原文）\n\n` : '';
    return prefix + picked.join('\n\n');
  }

  createWork({ packId, presetPath, topic = '', series = '', lengthTier = '中篇', workId = '' } = {}) {
    const packRt = this.getPackRuntime(packId);
    const preset = this.loadPreset(presetPath);
    return this.workStore.createWork({
      workId,
      packId: packRt.id,
      presetPath: presetPath || this.config.defaultPresetPath,
      presetId: preset.id,
      topic,
      series: series || '原创',
      lengthTier
    });
  }

  async runPlan(workId, opts = {}) {
    const work = this.workStore.getWork(workId);
    const packRt = this.getPackRuntime(work.meta.packId);
    const preset = this.loadPreset(opts.presetPath || work.meta.presetPath);

    const seriesCatalog = (packRt.index.treeIndex.seriesTree || [])
      .map((s) => `- ${s.series}（${s.works.length} 篇）`)
      .join('\n');

    const compiled = compilePromptStack(preset, {
      stage: 'plan',
      vars: {
        pack_name: packRt.packConfig.name || packRt.id,
        topic: opts.topic ?? work.meta.topic ?? '自主拟题',
        series: opts.series ?? work.meta.series ?? '原创',
        length_tier: opts.lengthTier ?? work.meta.lengthTier ?? '中篇',
        series_catalog: seriesCatalog || '（无）'
      }
    });

    const { data: plan } = await this.transport.chatJSON(compiled.messages, {
      traffic: 'aux',
      stage: 'plan',
      prefixHash: compiled.prefixHash,
      model: opts.auxModel
    });

    if ((opts.series || work.meta.series) && (opts.series || work.meta.series) !== '原创') {
      const requested = opts.series || work.meta.series;
      const wb = getSeriesWorldbook(packRt.worldbook, requested);
      plan.series = wb ? wb.seriesName : requested;
    }

    this.workStore.savePlan(workId, plan);
    return { plan, compileStats: compiled.stats, prefixHash: compiled.prefixHash };
  }

  async runOutline(workId, opts = {}) {
    const work = this.workStore.getWork(workId);
    if (!work.plan) throw new Error('尚未生成策划 (plan.json)');

    const packRt = this.getPackRuntime(work.meta.packId);
    const preset = this.loadPreset(opts.presetPath || work.meta.presetPath);
    const prefixVars = this._buildPrefixVars(packRt, { series: work.plan.series || '' });

    const query = [work.plan.title, work.plan.series, work.plan.premise, ...(work.plan.tags || [])]
      .filter(Boolean)
      .join(' ');
    const ret = packRt.index.grepCorpus(query, {
      series: work.plan.series,
      sortBy: 'diversity',
      limit: 4
    });
    const retrievedBlock = ret.hits.length
      ? ret.hits.map((h) => `【${h.workTitle} · ${h.arcTitle}】\n${h.text.slice(0, 1400)}`).join('\n\n') + `\n\n（${ret.distributionFooter}）`
      : '（无特定匹配片段）';

    const compiled = compilePromptStack(preset, {
      stage: 'outline',
      vars: {
        ...prefixVars,
        plan_json: JSON.stringify(work.plan, null, 2),
        retrieved_block: retrievedBlock
      }
    });

    const { data: rawOutline } = await this.transport.chatJSON(compiled.messages, {
      traffic: 'aux',
      stage: 'outline',
      prefixHash: compiled.prefixHash,
      model: opts.auxModel
    });

    const chapters = Array.isArray(rawOutline) ? rawOutline : (rawOutline.chapters || []);
    const outline = { chapters };
    this.workStore.saveOutline(workId, outline);
    return { outline, compileStats: compiled.stats, prefixHash: compiled.prefixHash };
  }

  async draftChapter(workId, chapterIndex, opts = {}) {
    const idx = Number(chapterIndex);
    const work = this.workStore.getWork(workId);
    if (!work.plan || !work.outline || !Array.isArray(work.outline.chapters)) {
      throw new Error('缺少策划或分章大纲');
    }
    const ch = work.outline.chapters[idx];
    if (!ch) throw new Error(`章节索引越界: ${idx}`);

    // 重写保护：先将记忆精确回滚到上一章结束时的检查点，防重跑状态漂移
    const baseMemory = this.workStore.rollbackMemoryToChapter(workId, idx);
    const packRt = this.getPackRuntime(work.meta.packId);
    const preset = this.loadPreset(opts.presetPath || work.meta.presetPath);

    // 静态前缀：默认以系列维度固定，不随单章 mood 变动（确保全书连续命中 Gemini Prefix Cache）
    const prefixVars = this._buildPrefixVars(packRt, {
      series: work.plan.series || '',
      mood: opts.cacheStablePrefix === false ? (ch.mood || '') : ''
    });

    // 动态上下文：前章紧凑场记 + 上一章真实结尾 1200 字 + 按需召回片段
    const prevSummaries = [];
    for (let i = 0; i < idx; i++) {
      const prevCh = work.chapters[i];
      const rec = prevCh && prevCh.meta && prevCh.meta.chapterRecord;
      if (rec) {
        prevSummaries.push(`- 第 ${i + 1} 章场记：${rec}`);
      } else {
        const outlineCh = work.outline.chapters[i];
        prevSummaries.push(`- 第 ${i + 1} 章《${outlineCh.title}》：${outlineCh.hook || ''}`);
      }
    }

    const billingMode = this.getBillingMode(opts);
    const chapterTarget = Number(opts.chapterTarget || ch.targetChars || Math.max(2000, Math.round((work.plan.targetLength || 7500) / Math.max(1, work.outline.chapters.length))));

    // 按量模式下压缩动态检索、前章尾巴与记忆体积；均衡与按次模式保持宽松
    const tailLimit = billingMode === 'per-token' ? 800 : 1200;
    let prevTail = '';
    if (idx > 0 && work.chapters[idx - 1] && work.chapters[idx - 1].prose) {
      const tailText = work.chapters[idx - 1].prose.slice(-tailLimit);
      prevTail = `上一章末尾原文（紧接其后延续氛围与时空）：\n「${tailText}」`;
    }

    const beatQuery = [
      work.plan.series,
      ch.title,
      ch.scene,
      ...(ch.beats || []).map((b) => (typeof b === 'string' ? b : b.t || ''))
    ].filter(Boolean).join(' ');
    const ret = packRt.index.grepCorpus(beatQuery, {
      series: work.plan.series,
      sortBy: 'diversity',
      limit: billingMode === 'per-token' ? 2 : 3
    });
    const maxHitChars = billingMode === 'per-token' ? 1400 : 0;
    const retrievedBlock = ret.hits.length
      ? ret.hits.map((h) => `【${h.workTitle} · ${h.arcTitle}】\n${maxHitChars ? h.text.slice(0, maxHitChars) : h.text}`).join('\n\n') + `\n\n（${ret.distributionFooter}）`
      : '（无额外召回片段）';

    const memoryBlock = formatMemoryForPrompt(baseMemory, { compact: billingMode === 'per-token' });

    const compiled = compilePromptStack(preset, {
      stage: 'draft',
      vars: {
        ...prefixVars,
        chapter_num: String(idx + 1),
        chapter_title: ch.title || `第${idx + 1}章`,
        total_chapters: String(work.outline.chapters.length),
        chapter_target: String(chapterTarget),
        plan_summary: `${work.plan.title}｜系列：${work.plan.series || '原创'}\n前提：${work.plan.premise || ''}\n核心冲突：${work.plan.coreConflict || ''}`,
        chapter_outline: JSON.stringify(ch, null, 2),
        memory_block: memoryBlock,
        prev_summaries: prevSummaries.length ? prevSummaries.join('\n') : '（首章，无前序场记）',
        prev_tail: prevTail,
        retrieved_block: retrievedBlock
      }
    });

    const sampling = preset.sampling || {};
    const rtOv = (this.config && this.config._runtimeOverrides) || {};
    const modeDefaultThinking = billingMode === 'per-token'
      ? (['cold', 'dialog'].includes(String(ch.mood || '').toLowerCase()) ? 'low' : 'medium')
      : (billingMode === 'per-request' ? 'high' : sampling.thinkingLevel);
    const chosenThinking = opts.thinkingLevel ?? rtOv.thinkingLevel ?? modeDefaultThinking;

    let rawOutput = '';
    let finishReason = '';
    let rescued = false;
    try {
      const res = await this.transport.chat(compiled.messages, {
        traffic: 'prose',
        stage: 'draft',
        stream: opts.stream !== false,
        onChunk: opts.onChunk,
        prefixHash: compiled.prefixHash,
        useExplicitCache: billingMode === 'per-token',
        model: opts.model,
        temperature: opts.temperature ?? rtOv.temperature ?? sampling.temperature,
        topP: opts.topP ?? sampling.topP,
        topK: opts.topK ?? sampling.topK,
        maxOutputTokens: opts.maxOutputTokens ?? rtOv.maxOutputTokens ?? sampling.maxOutputTokens,
        thinkingLevel: chosenThinking
      });
      rawOutput = res.text;
      finishReason = res.finishReason || '';
    } catch (err) {
      // 断流抢救：若流式已产出足够正文，带真实尾部补写一次而不作废整章
      if (err.partialText && err.partialText.trim().length > 120) {
        rescued = true;
        const partial = err.partialText.trim();
        const contMsgs = [
          ...compiled.messages,
          { role: 'assistant', content: partial },
          { role: 'user', content: `上一轮流式输出在末尾中断。请紧接以下末尾文字继续写完本章剩余部分并补全 </chapter_record>，不要重复已写文字：\n「${partial.slice(-800)}」` }
        ];
        const contRes = await this.transport.chat(contMsgs, {
          traffic: 'prose',
          stage: 'draft',
          stream: opts.stream !== false,
          onChunk: opts.onChunk,
          prefixHash: compiled.prefixHash,
          useExplicitCache: billingMode === 'per-token',
          model: opts.model,
          thinkingLevel: chosenThinking
        });
        rawOutput = partial + '\n' + contRes.text;
        finishReason = contRes.finishReason || '';
      } else {
        throw err;
      }
    }

    let post = postProcessDraft(rawOutput, preset);
    let diagnostics = diagnoseProse(post.prose, {
      antiSlop: packRt.antiSlop,
      outlineChapter: ch,
      prevTail
    });

    // HTTP 200 MAX_TOKENS 抗截断自动补齐尾段
    if (!opts._isRescue && finishReason === 'MAX_TOKENS' && diagnostics.hookCheck && !diagnostics.hookCheck.endsWithPunctuation && post.prose.length >= 200) {
      try {
        rescued = true;
        const contMsgs = [
          ...compiled.messages,
          { role: 'assistant', content: post.prose.slice(-1600) },
          { role: 'user', content: `输出在最大长度处被截断。请紧接以上结尾文字无缝写完本章余下收尾至钩子落点，并补全 <chapter_record>，勿重复已有文字：\n「${post.prose.slice(-800)}」` }
        ];
        const contRes = await this.transport.chat(contMsgs, {
          traffic: 'prose',
          stage: 'draft',
          stream: opts.stream !== false,
          onChunk: opts.onChunk,
          prefixHash: compiled.prefixHash,
          useExplicitCache: billingMode === 'per-token',
          model: opts.model,
          thinkingLevel: chosenThinking
        });
        const contPost = postProcessDraft(contRes.text, preset);
        post = {
          ...post,
          prose: `${post.prose}\n${contPost.prose}`.replace(/\n{3,}/g, '\n\n').trim(),
          chapterRecord: contPost.chapterRecord || post.chapterRecord,
          statePatchRaw: contPost.statePatchRaw || post.statePatchRaw
        };
        diagnostics = diagnoseProse(post.prose, {
          antiSlop: packRt.antiSlop,
          outlineChapter: ch,
          prevTail
        });
      } catch {
        // 续写失败时保留已生成的完整草稿
      }
    }

    const saved = this.workStore.saveChapterResult(workId, idx, {
      prose: post.prose,
      directorBrief: post.directorBrief,
      chapterRecord: post.chapterRecord,
      model: opts.model || this.config.profiles.prose.model,
      diagnostics,
      keepSwipe: opts.keepSwipe !== false
    });

    // 若已随正文输出合法 <state_patch>/<memory_diff> 且处于按次模式，直接内联应用并跳过独立 memory 请求
    let updatedMemory = baseMemory;
    let inlineMemoryApplied = false;
    if (post.statePatchRaw && billingMode === 'per-request' && opts.forceMemoryCall !== true) {
      try {
        const inlineDiff = parseJSONSafe(post.statePatchRaw);
        updatedMemory = applyMemoryDiff(baseMemory, inlineDiff);
        inlineMemoryApplied = true;
      } catch {
        inlineMemoryApplied = false;
      }
    }

    if (opts.updateMemory !== false && !inlineMemoryApplied) {
      try {
        const memCompiled = compilePromptStack(preset, {
          stage: 'memory',
          vars: {
            chapter_num: String(idx + 1),
            memory_json: JSON.stringify(baseMemory, null, 2),
            chapter_text: post.prose.slice(0, billingMode === 'per-token' ? 8000 : 12000)
          }
        });
        const { data: diff } = await this.transport.chatJSON(memCompiled.messages, {
          traffic: 'aux',
          stage: 'memory',
          model: opts.auxModel,
          thinkingLevel: billingMode === 'per-token' ? 'low' : undefined
        });
        updatedMemory = applyMemoryDiff(baseMemory, diff);
      } catch (memErr) {
        // 记忆更新失败时记录警告但不丢失正文，检查点仍以 baseMemory 保底保存
        saved.memoryWarning = String(memErr.message || memErr).slice(0, 180);
      }
    }
    this.workStore.saveMemory(workId, updatedMemory);
    this.workStore.saveMemoryCheckpoint(workId, idx, updatedMemory);

    return {
      ...saved,
      rescued,
      inlineMemoryApplied,
      billingMode,
      memory: updatedMemory,
      compileStats: compiled.stats,
      prefixHash: compiled.prefixHash
    };
  }

  async runBlueprint(workId, opts = {}) {
    const work = this.workStore.getWork(workId);
    const packRt = this.getPackRuntime(work.meta.packId);
    const preset = this.loadPreset(opts.presetPath || work.meta.presetPath);
    const billingMode = this.getBillingMode(opts);
    let budget = this.getUploadBudget(opts);

    const requestedSeries = opts.series ?? work.meta.series ?? '原创';
    const wbHit = getSeriesWorldbook(packRt.worldbook, requestedSeries);
    const worldbookBlock = wbHit
      ? `当前沿用系列「${wbHit.seriesName}」设定：\n${JSON.stringify(wbHit.data, null, 2)}`
      : '（本作为原创独立世界观，按策划与大纲自主展开）';
    const seriesCatalog = (packRt.index.treeIndex.seriesTree || [])
      .map((s) => `- ${s.series}（${s.works.length} 篇）`)
      .join('\n');

    let raw = null;
    let lastCompiled = null;
    while (true) {
      const budgetCfg = UPLOAD_BUDGETS[budget] || UPLOAD_BUDGETS.standard;
      const bpTopic = String(opts.topic ?? work.meta.topic ?? '自主拟题');
      const wholeWorksBlock = billingMode === 'per-request'
        ? this._buildWholeWorksBlock(packRt, {
          series: requestedSeries,
          topic: bpTopic,
          maxChars: Math.min(budgetCfg.maxCorpusChars, 28000),
          maxWorks: 2,
          alwaysApplyExclude: true
        })
        : '（按量/均衡模式：蓝图阶段省略原著全文以节省输入 Token）';

      lastCompiled = compilePromptStack(preset, {
        stage: 'blueprint',
        vars: {
          pack_name: packRt.packConfig.name || packRt.id,
          topic: opts.topic ?? work.meta.topic ?? '自主拟题',
          series: requestedSeries,
          length_tier: opts.lengthTier ?? work.meta.lengthTier ?? '中篇',
          series_catalog: seriesCatalog || '（无）',
          worldbook_block: worldbookBlock,
          exemplars_block: '',
          whole_works_block: wholeWorksBlock
        }
      });

      try {
        const res = await this.transport.chatJSON(lastCompiled.messages, {
          traffic: billingMode === 'per-request' ? 'prose' : 'aux',
          stage: 'blueprint',
          prefixHash: lastCompiled.prefixHash,
          model: billingMode === 'per-request' ? opts.model : opts.auxModel,
          thinkingLevel: opts.thinkingLevel || (billingMode === 'per-request' ? 'high' : 'low')
        });
        raw = res.data;
        break;
      } catch (err) {
        const nextBudget = this._nextLowerBudget(budget);
        if (err && err.code === 'PAYLOAD_TOO_LARGE' && nextBudget) {
          budget = nextBudget;
          continue;
        }
        throw err;
      }
    }

    const plan = (raw && raw.plan && typeof raw.plan === 'object') ? { ...raw.plan } : { ...(raw || {}) };
    if (requestedSeries && requestedSeries !== '原创') {
      plan.series = wbHit ? wbHit.seriesName : requestedSeries;
    }
    const chapters = Array.isArray(raw && raw.chapters) ? raw.chapters : [];
    const outline = { chapters };

    this.workStore.savePlan(workId, plan);
    this.workStore.saveOutline(workId, outline);

    let memory = this.workStore.loadMemory(workId);
    if (raw && raw.initialMemory && typeof raw.initialMemory === 'object') {
      memory = applyMemoryDiff(memory, raw.initialMemory);
      this.workStore.saveMemory(workId, memory);
    }

    const fallbackBatches = this.computeArcBatches(chapters, {
      maxBatchChars: opts.maxBatchChars,
      maxChaptersPerBatch: opts.maxChaptersPerBatch
    });
    let arcBatches = fallbackBatches;
    if (Array.isArray(raw && raw.arcBatches) && raw.arcBatches.length > 0 && chapters.length > 0) {
      const converted = raw.arcBatches
        .map((b) => (Array.isArray(b) ? b.map((n) => Number(n) - 1).filter((idx) => Number.isInteger(idx) && idx >= 0 && idx < chapters.length) : []))
        .filter((b) => b.length > 0);
      const flat = converted.flat();
      const allCovered = flat.length === chapters.length && new Set(flat).size === chapters.length;
      if (allCovered) arcBatches = converted;
    }

    return {
      plan,
      outline,
      memory,
      arcBatches,
      usedBudget: budget,
      compileStats: lastCompiled.stats,
      prefixHash: lastCompiled.prefixHash
    };
  }

  async draftArcBatch(workId, chapterIndices = [], opts = {}) {
    const sortedIndices = Array.from(new Set((chapterIndices || []).map(Number)))
      .filter((n) => Number.isInteger(n) && n >= 0)
      .sort((a, b) => a - b);
    if (!sortedIndices.length) throw new Error('draftArcBatch 需要至少一个有效章节索引');

    const work = this.workStore.getWork(workId);
    if (!work.plan || !work.outline || !Array.isArray(work.outline.chapters)) {
      throw new Error('缺少策划或分章大纲');
    }
    for (const idx of sortedIndices) {
      if (!work.outline.chapters[idx]) throw new Error(`章节索引越界: ${idx}`);
    }

    const packRt = this.getPackRuntime(work.meta.packId);
    const preset = this.loadPreset(opts.presetPath || work.meta.presetPath);
    const series = work.plan.series || '';
    const wbHit = getSeriesWorldbook(packRt.worldbook, series);
    const worldbookBlock = wbHit
      ? `当前沿用系列「${wbHit.seriesName}」设定：\n${JSON.stringify(wbHit.data, null, 2)}`
      : '（本作为原创独立世界观，按策划与大纲自主展开）';

    const baseMemory = this.workStore.rollbackMemoryToChapter(workId, sortedIndices[0]);
    const lockedOverrides = formatLockedOverridesForPrompt(baseMemory) || '（无人工锁定覆写项）';
    const antiSlopRules = this._buildAntiSlopRulesText(packRt);
    const batchOutlineList = sortedIndices.map((idx) => ({
      ...work.outline.chapters[idx],
      idx: idx + 1
    }));

    let budget = this.getUploadBudget(opts);
    const savedResults = new Map();

    const persistChapter = ({ chapterIdx, prose, directorBrief = '', chapterRecord = '' }) => {
      let targetIdx = Number(chapterIdx);
      if (!sortedIndices.includes(targetIdx)) {
        targetIdx = sortedIndices.find((idx) => !savedResults.has(idx));
      }
      if (targetIdx === undefined || savedResults.has(targetIdx)) return null;

      const chOutline = work.outline.chapters[targetIdx];
      const diagnostics = diagnoseProse(prose, {
        antiSlop: packRt.antiSlop,
        outlineChapter: chOutline
      });
      const saved = this.workStore.saveChapterResult(workId, targetIdx, {
        prose,
        directorBrief,
        chapterRecord,
        model: opts.model || this.config.profiles.prose.model,
        diagnostics,
        keepSwipe: opts.keepSwipe !== false
      });
      savedResults.set(targetIdx, saved);
      if (typeof opts.onChapterSaved === 'function') {
        opts.onChapterSaved({
          chapterIndex: targetIdx,
          chars: saved.meta.chars,
          diagnostics
        });
      }
      return saved;
    };

    const sampling = preset.sampling || {};
    const rtOv = (this.config && this.config._runtimeOverrides) || {};
    const chosenThinking = opts.thinkingLevel ?? rtOv.thinkingLevel ?? 'high';
    const maxOut = Math.max(Number(opts.maxOutputTokens ?? rtOv.maxOutputTokens ?? sampling.maxOutputTokens ?? 32768), 32768);

    let rawOutput = '';
    let finishReason = '';
    let rescued = false;
    let lastCompiled = null;

    while (true) {
      const budgetCfg = UPLOAD_BUDGETS[budget] || UPLOAD_BUDGETS.standard;
      const prevMaxChars = Math.min(Math.floor(budgetCfg.maxTotalUploadChars * 0.4), Math.max(8000, budgetCfg.maxTotalUploadChars - 20000));
      const fullPrevChapters = this._buildFullPrevChapters(work, sortedIndices[0], prevMaxChars);
      const remainingCorpusChars = Math.max(12000, Math.min(budgetCfg.maxCorpusChars, budgetCfg.maxTotalUploadChars - fullPrevChapters.length - 12000));
      const wholeWorksBlock = this._buildWholeWorksBlock(packRt, {
        series,
        topic: work.plan.premise || work.meta.topic || '',
        maxChars: remainingCorpusChars
      });

      lastCompiled = compilePromptStack(preset, {
        stage: 'arc-batch',
        vars: {
          pack_name: packRt.packConfig.name || packRt.id,
          worldbook_block: worldbookBlock,
          exemplars_block: '',
          whole_works_block: wholeWorksBlock,
          full_prev_chapters: fullPrevChapters,
          locked_overrides: lockedOverrides,
          plan_summary: `${work.plan.title}｜系列：${work.plan.series || '原创'}\n前提：${work.plan.premise || ''}\n核心冲突：${work.plan.coreConflict || ''}`,
          batch_outline: JSON.stringify(batchOutlineList, null, 2),
          anti_slop_rules: antiSlopRules
        }
      });

      const parser = new StreamingChapterParser({
        onChapterComplete: (item) => {
          const post = postProcessDraft(item.rawInner, preset);
          if (post.prose) {
            persistChapter({
              chapterIdx: item.chapterIdx,
              prose: post.prose,
              directorBrief: post.directorBrief,
              chapterRecord: post.chapterRecord
            });
          }
        }
      });

      try {
        const res = await this.transport.chat(lastCompiled.messages, {
          traffic: 'prose',
          stage: 'arc-batch',
          stream: opts.stream !== false,
          onChunk: (delta, isThought) => {
            if (typeof opts.onChunk === 'function') opts.onChunk(delta, isThought);
            if (!isThought) parser.push(delta);
          },
          prefixHash: lastCompiled.prefixHash,
          model: opts.model,
          temperature: opts.temperature ?? rtOv.temperature ?? sampling.temperature,
          topP: opts.topP ?? sampling.topP,
          topK: opts.topK ?? sampling.topK,
          maxOutputTokens: maxOut,
          thinkingLevel: chosenThinking
        });
        rawOutput = res.text;
        finishReason = res.finishReason || '';
        break;
      } catch (err) {
        const nextBudget = this._nextLowerBudget(budget);
        if (err && err.code === 'PAYLOAD_TOO_LARGE' && savedResults.size === 0 && nextBudget) {
          budget = nextBudget;
          continue;
        }
        const remaining = sortedIndices.filter((i) => !savedResults.has(i));
        if (!opts._isRescue && remaining.length > 0 && err.partialText && err.partialText.trim().length > 120) {
          const partial = err.partialText.trim();
          const lastClose = partial.lastIndexOf('</chapter>');
          const tailPartial = lastClose >= 0 ? partial.slice(lastClose + '</chapter>'.length).trim() : partial;
          if (tailPartial.length > 80) {
            rescued = true;
            const remList = remaining.map((idx) => ({ ...work.outline.chapters[idx], idx: idx + 1 }));
            const contMsgs = [
              ...lastCompiled.messages,
              { role: 'assistant', content: tailPartial.slice(-2000) },
              {
                role: 'user',
                content: `流式输出在未完成时中断，前面已闭环的章节均已入库。请紧接未完内容继续写完剩余章节（${remList.map((c) => `第${c.idx}章《${c.title}》`).join('、')}），每章用 <chapter idx="..." title="...">...</chapter> 包裹，并在结尾补全 <state_patch>。`
              }
            ];
            const rescueParser = new StreamingChapterParser({
              onChapterComplete: (item) => {
                const post = postProcessDraft(item.rawInner, preset);
                if (post.prose) {
                  persistChapter({
                    chapterIdx: item.chapterIdx,
                    prose: post.prose,
                    directorBrief: post.directorBrief,
                    chapterRecord: post.chapterRecord
                  });
                }
              }
            });
            try {
              const contRes = await this.transport.chat(contMsgs, {
                traffic: 'prose',
                stage: 'arc-batch',
                stream: opts.stream !== false,
                onChunk: (delta, isThought) => {
                  if (typeof opts.onChunk === 'function') opts.onChunk(delta, isThought);
                  if (!isThought) rescueParser.push(delta);
                },
                prefixHash: lastCompiled.prefixHash,
                model: opts.model,
                maxOutputTokens: maxOut,
                thinkingLevel: chosenThinking
              });
              rawOutput = partial + '\n' + contRes.text;
              break;
            } catch (rescueErr) {
              rescueErr.savedIndices = Array.from(savedResults.keys());
              throw rescueErr;
            }
          }
        }
        err.savedIndices = Array.from(savedResults.keys());
        throw err;
      }
    }

    const parsed = parseArcBatchOutput(rawOutput, preset);
    for (const chOut of parsed.chapters) {
      if (!savedResults.has(chOut.chapterIdx) && chOut.prose) {
        persistChapter({
          chapterIdx: chOut.chapterIdx,
          prose: chOut.prose,
          directorBrief: chOut.directorBrief,
          chapterRecord: chOut.chapterRecord
        });
      }
    }

    if (savedResults.size === 0 && sortedIndices.length === 1 && rawOutput.trim()) {
      const post = postProcessDraft(rawOutput, preset);
      if (post.prose) {
        persistChapter({
          chapterIdx: sortedIndices[0],
          prose: post.prose,
          directorBrief: post.directorBrief,
          chapterRecord: post.chapterRecord
        });
      }
    }

    // HTTP 200 抗截断检查：若有缺席章节或末章触发 MAX_TOKENS 未闭合，仅对残缺/缺席尾部补写一次
    let finalStatePatchRaw = parsed.statePatchRaw;
    const missingIndices = sortedIndices.filter((idx) => !savedResults.has(idx));
    const doneNow = Array.from(savedResults.keys()).sort((a, b) => a - b);
    const lastIdxDone = doneNow[doneNow.length - 1];
    const lastSavedObj = lastIdxDone !== undefined ? savedResults.get(lastIdxDone) : null;
    const lastTruncated = Boolean(
      finishReason === 'MAX_TOKENS' &&
      lastSavedObj &&
      lastSavedObj.meta &&
      lastSavedObj.meta.diagnostics &&
      lastSavedObj.meta.diagnostics.hookCheck &&
      !lastSavedObj.meta.diagnostics.hookCheck.endsWithPunctuation
    );

    if (!opts._isRescue && (missingIndices.length > 0 || lastTruncated)) {
      rescued = true;
      const lastClosePos = rawOutput.lastIndexOf('</chapter>');
      const trailingAfterClose = lastClosePos >= 0 ? rawOutput.slice(lastClosePos + '</chapter>'.length) : rawOutput;
      const openHalfMatch = trailingAfterClose.match(/<chapter\b([^>]*)>([\s\S]*)$/i);
      const halfInner = openHalfMatch ? postProcessDraft(openHalfMatch[2] || '', preset).prose : '';
      const tailHint = halfInner
        ? halfInner.slice(-1000)
        : (lastSavedObj && lastSavedObj.prose ? lastSavedObj.prose.slice(-1000) : '');

      const targetIndices = lastTruncated && lastIdxDone !== undefined
        ? [lastIdxDone, ...missingIndices]
        : missingIndices;
      const targetList = targetIndices.map((idx) => ({ ...work.outline.chapters[idx], idx: idx + 1 }));
      const contPrompt = lastTruncated
        ? `上一批输出在第 ${lastIdxDone + 1} 章末尾因长度限制被截断。已完结章节已入库，请紧接以下末尾文字写完该章余下部分（若仍有后续章节则一并写出），每章用 <chapter idx="..." title="...">...</chapter> 包裹，并在结尾附 <state_patch>：\n「${tailHint}」`
        : (halfInner
          ? `上一批输出在未闭合当前章时结束。前面已闭合章节已入库，请紧接以下半章末尾继续写完剩余章节（${targetList.map((c) => `第${c.idx}章《${c.title}》`).join('、')}），每章用 <chapter idx="..." title="...">...</chapter> 包裹，并在结尾附 <state_patch>：\n「${tailHint}」`
          : `上一批输出尚未包含全部章节，前面已闭合章节已入库。请接着前序结尾直接写出剩余章节（${targetList.map((c) => `第${c.idx}章《${c.title}》`).join('、')}），每章用 <chapter idx="..." title="...">...</chapter> 包裹，并在结尾附 <state_patch>。`);

      try {
        const contRes = await this.transport.chat([
          ...lastCompiled.messages,
          ...(tailHint ? [{ role: 'assistant', content: tailHint }] : []),
          { role: 'user', content: contPrompt }
        ], {
          traffic: 'prose',
          stage: 'arc-batch-rescue',
          stream: opts.stream !== false,
          onChunk: opts.onChunk,
          prefixHash: lastCompiled.prefixHash,
          model: opts.model,
          maxOutputTokens: maxOut,
          thinkingLevel: chosenThinking
        });

        const contParsed = parseArcBatchOutput(contRes.text, preset);
        if (contParsed.chapters.length === 0 && contRes.text.trim()) {
          const cleaned = postProcessDraft(contRes.text.replace(/<\/?chapter[^>]*>/gi, ''), preset);
          const fallbackIdx = lastTruncated && lastIdxDone !== undefined ? lastIdxDone : missingIndices[0];
          if (cleaned.prose && fallbackIdx !== undefined) {
            contParsed.chapters.push({
              chapterIdx: fallbackIdx,
              prose: cleaned.prose,
              directorBrief: cleaned.directorBrief,
              chapterRecord: cleaned.chapterRecord
            });
          }
        }
        for (const chOut of contParsed.chapters) {
          if (lastTruncated && chOut.chapterIdx === lastIdxDone && lastSavedObj) {
            const mergedProse = `${lastSavedObj.prose}\n${chOut.prose}`.replace(/\n{3,}/g, '\n\n').trim();
            const diagMerged = diagnoseProse(mergedProse, {
              antiSlop: packRt.antiSlop,
              outlineChapter: work.outline.chapters[lastIdxDone]
            });
            const updated = this.workStore.saveChapterResult(workId, lastIdxDone, {
              prose: mergedProse,
              directorBrief: lastSavedObj.meta ? lastSavedObj.meta.directorBrief : '',
              chapterRecord: chOut.chapterRecord || (lastSavedObj.meta ? lastSavedObj.meta.chapterRecord : ''),
              model: opts.model || this.config.profiles.prose.model,
              diagnostics: diagMerged,
              keepSwipe: opts.keepSwipe !== false
            });
            savedResults.set(lastIdxDone, updated);
          } else if (missingIndices.includes(chOut.chapterIdx) && chOut.prose) {
            let finalProse = chOut.prose;
            if (halfInner && chOut.chapterIdx === missingIndices[0]) {
              finalProse = `${halfInner}\n${chOut.prose}`.replace(/\n{3,}/g, '\n\n').trim();
            }
            persistChapter({
              chapterIdx: chOut.chapterIdx,
              prose: finalProse,
              directorBrief: chOut.directorBrief,
              chapterRecord: chOut.chapterRecord
            });
          }
        }
        if (contParsed.statePatchRaw) {
          finalStatePatchRaw = contParsed.statePatchRaw;
        }
      } catch {
        // 续写失败时保留前面已安全落盘的章节
      }
    }

    let updatedMemory = baseMemory;
    if (finalStatePatchRaw) {
      try {
        const diff = parseJSONSafe(finalStatePatchRaw);
        updatedMemory = applyMemoryDiff(baseMemory, diff);
      } catch {
        // 解析失败时保留现有记忆不中断批处理
      }
    }
    const savedIndices = Array.from(savedResults.keys()).sort((a, b) => a - b);
    this.workStore.saveMemory(workId, updatedMemory);
    if (savedIndices.length > 0) {
      this.workStore.saveMemoryCheckpoint(workId, savedIndices[savedIndices.length - 1], updatedMemory);
    }

    return {
      savedChapters: savedIndices.map((idx) => savedResults.get(idx)),
      savedIndices,
      memory: updatedMemory,
      usedBudget: budget,
      rescued,
      compileStats: lastCompiled.stats,
      prefixHash: lastCompiled.prefixHash
    };
  }

  async spanPolishChapter(workId, chapterIndex, opts = {}) {
    const idx = Number(chapterIndex);
    const work = this.workStore.getWork(workId);
    const chData = this.workStore.loadChapter(workId, idx);
    if (!chData || !chData.prose) throw new Error(`第 ${idx + 1} 章尚无正文可润色`);

    const packRt = this.getPackRuntime(work.meta.packId);
    const preset = this.loadPreset(opts.presetPath || work.meta.presetPath);
    const paras = String(chData.prose).split(/\n{2,}/).map((p) => p.trim()).filter(Boolean);

    const isParaFlagged = (p) => {
      for (const phrase of (packRt.antiSlop && packRt.antiSlop.phrases) || []) {
        if (phrase && p.includes(phrase)) return true;
      }
      for (const rxStr of (packRt.antiSlop && packRt.antiSlop.regexes) || []) {
        if (!rxStr) continue;
        try {
          if (new RegExp(rxStr).test(p)) return true;
        } catch {}
      }
      return /(?:大纲里说好|本章大纲|按照大纲|根据大纲|本章节拍|人设卡|字数要求)/.test(p);
    };

    const flagged = [];
    for (let i = 0; i < paras.length; i++) {
      if (isParaFlagged(paras[i])) flagged.push(i);
    }

    if (flagged.length === 0 && !opts.focus) {
      return {
        ...chData,
        skipped: true,
        reason: '未检出套话或元词汇，跳过按量润色'
      };
    }

    const targetSet = new Set(flagged.length > 0 ? flagged : paras.slice(0, 3).map((_, i) => i));
    const includeSet = new Set();
    for (const i of targetSet) {
      if (i - 1 >= 0) includeSet.add(i - 1);
      includeSet.add(i);
      if (i + 1 < paras.length) includeSet.add(i + 1);
    }

    const includeIndices = Array.from(includeSet).sort((a, b) => a - b);
    const spansBlock = includeIndices
      .map((i) => `${targetSet.has(i) ? `[REWRITE P${i}]` : `[CONTEXT P${i}]`} ${paras[i]}`)
      .join('\n\n');

    const diag = chData.meta && chData.meta.diagnostics
      ? chData.meta.diagnostics
      : diagnoseProse(chData.prose, { antiSlop: packRt.antiSlop });
    const hitsText = diag.antiSlopHits && diag.antiSlopHits.length
      ? diag.antiSlopHits.map((h) => `- ${h.pattern}（命中 ${h.count} 次）`).join('\n')
      : '（无显式套话命中，按聚焦要求微调表达）';

    const compiled = compilePromptStack(preset, {
      stage: 'span-polish',
      vars: {
        anti_slop_hits: hitsText,
        polish_focus: opts.focus || '保持剧情与物理站位完全不变，替换套话为具体动作与感官细节。',
        spans_block: spansBlock
      }
    });

    const { data } = await this.transport.chatJSON(compiled.messages, {
      traffic: 'prose',
      stage: 'span-polish',
      model: opts.model,
      thinkingLevel: 'low'
    });

    const reps = Array.isArray(data && data.replacements) ? data.replacements : [];
    const nextParas = paras.slice();
    let replacedCount = 0;
    for (const rep of reps) {
      if (!rep || rep.index === undefined || typeof rep.text !== 'string') continue;
      const pIdx = Number(rep.index);
      if (!targetSet.has(pIdx) || !nextParas[pIdx]) continue;
      const clean = rep.text.replace(/\r\n?/g, '\n').trim();
      if (clean.length < Math.floor(nextParas[pIdx].length * 0.3)) continue;
      nextParas[pIdx] = clean;
      replacedCount += 1;
    }

    const nextProse = nextParas.join('\n\n');
    const nextDiag = diagnoseProse(nextProse, {
      antiSlop: packRt.antiSlop,
      outlineChapter: work.outline && work.outline.chapters && work.outline.chapters[idx]
    });

    const saved = this.workStore.saveChapterResult(workId, idx, {
      prose: nextProse,
      directorBrief: chData.meta ? chData.meta.directorBrief : '',
      chapterRecord: chData.meta ? chData.meta.chapterRecord : '',
      model: opts.model || this.config.profiles.prose.model,
      diagnostics: nextDiag,
      keepSwipe: true
    });
    return {
      ...saved,
      spanPolish: true,
      replacedCount
    };
  }

  async polishChapter(workId, chapterIndex, opts = {}) {
    if (this.getBillingMode(opts) === 'per-token' && !opts.fullChapter) {
      try {
        return await this.spanPolishChapter(workId, chapterIndex, opts);
      } catch (err) {
        if (!/JSON/i.test(String((err && err.message) || ''))) {
          throw err;
        }
      }
    }
    const idx = Number(chapterIndex);
    const work = this.workStore.getWork(workId);
    const chData = this.workStore.loadChapter(workId, idx);
    if (!chData || !chData.prose) throw new Error(`第 ${idx + 1} 章尚无正文可润色`);

    const packRt = this.getPackRuntime(work.meta.packId);
    const preset = this.loadPreset(opts.presetPath || work.meta.presetPath);
    const prefixVars = this._buildPrefixVars(packRt, { series: (work.plan && work.plan.series) || '' });

    const diag = chData.meta && chData.meta.diagnostics
      ? chData.meta.diagnostics
      : diagnoseProse(chData.prose, { antiSlop: packRt.antiSlop });

    const hitsText = diag.antiSlopHits && diag.antiSlopHits.length
      ? diag.antiSlopHits.map((h) => `- ${h.pattern}（命中 ${h.count} 次）`).join('\n')
      : '（未检出高频套话，重点强化动作触感与句式呼吸）';

    const compiled = compilePromptStack(preset, {
      stage: 'polish',
      vars: {
        ...prefixVars,
        anti_slop_hits: hitsText,
        polish_focus: opts.focus || '保持剧情与物理站位完全不变，增强感官细节与短长句自然交替。',
        draft_text: chData.prose
      }
    });

    const res = await this.transport.chat(compiled.messages, {
      traffic: 'prose',
      stage: 'polish',
      stream: opts.stream !== false,
      onChunk: opts.onChunk,
      prefixHash: compiled.prefixHash,
      model: opts.model,
      temperature: 0.7
    });

    const post = postProcessDraft(res.text, preset);
    const origChars = chData.prose.replace(/\s+/g, '').length;
    const polChars = post.prose.replace(/\s+/g, '').length;
    if (origChars >= 400 && polChars < Math.floor(origChars * 0.55)) {
      throw new Error(`润色结果过短（${polChars}/${origChars} 字），疑似模型截断，已保留原正文`);
    }

    const nextDiag = diagnoseProse(post.prose, {
      antiSlop: packRt.antiSlop,
      outlineChapter: work.outline && work.outline.chapters && work.outline.chapters[idx]
    });

    return this.workStore.saveChapterResult(workId, idx, {
      prose: post.prose,
      directorBrief: chData.meta ? chData.meta.directorBrief : '',
      chapterRecord: chData.meta ? chData.meta.chapterRecord : '',
      model: opts.model || this.config.profiles.prose.model,
      diagnostics: nextDiag,
      keepSwipe: true
    });
  }

  saveManualChapter(workId, chapterIndex, prose) {
    const idx = Number(chapterIndex);
    const work = this.workStore.getWork(workId);
    const chData = this.workStore.loadChapter(workId, idx);
    const packRt = this.getPackRuntime(work.meta.packId);
    const cleanProse = String(prose || '').replace(/\r\n?/g, '\n').trim();
    if (!cleanProse) throw new Error('保存的正文内容不能为空');

    const prevTail = (idx > 0 && work.chapters[idx - 1] && work.chapters[idx - 1].prose)
      ? work.chapters[idx - 1].prose.slice(-1200)
      : '';
    const diagnostics = diagnoseProse(cleanProse, {
      antiSlop: packRt.antiSlop,
      outlineChapter: work.outline && work.outline.chapters && work.outline.chapters[idx],
      prevTail
    });

    return this.workStore.saveChapterResult(workId, idx, {
      prose: cleanProse,
      directorBrief: chData.meta ? chData.meta.directorBrief : '',
      chapterRecord: chData.meta ? chData.meta.chapterRecord : '',
      model: 'manual-edit',
      diagnostics,
      keepSwipe: true
    });
  }

  assembleBook(workId) {
    const work = this.workStore.getWork(workId);
    const plan = work.plan || { title: work.meta.title, series: work.meta.series, tags: [], premise: '' };
    const chapters = (work.outline && Array.isArray(work.outline.chapters)) ? work.outline.chapters : [];

    let totalChars = 0;
    let chaptersCompleted = 0;
    const sections = [];

    for (let i = 0; i < chapters.length; i++) {
      const title = chapters[i].title || `第${i + 1}章`;
      const chDisk = this.workStore.loadChapter(workId, i);
      const body = (chDisk && chDisk.prose) ? chDisk.prose.trim() : '（本章尚未生成）';
      if (chDisk && chDisk.prose && chDisk.prose.trim()) {
        chaptersCompleted += 1;
        totalChars += chDisk.prose.trim().length;
      }
      sections.push(`## ${title}\n\n${body}\n`);
    }

    const md = [
      `# ${plan.title || work.meta.title}`,
      '',
      `> 系列：${plan.series || '原创'}｜tags：${(plan.tags || []).join('、')}｜字数：${totalChars}｜生成时间：${new Date().toISOString()}`,
      plan.premise ? `> ${plan.premise}` : '',
      '',
      '## 目录',
      ...chapters.map((c, i) => `- ${i + 1}. ${c.title || `第${i + 1}章`}`),
      '',
      ...sections
    ].join('\n');

    const outPath = this.workStore.saveBook(workId, md, { chaptersCompleted, totalChars });
    return { outPath, totalChars, chaptersCompleted };
  }
}

module.exports = { YuAIOrchestrator };
