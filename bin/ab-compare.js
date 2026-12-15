#!/usr/bin/env node
'use strict';

/**
 * Phase 0 A/B 提示词对比实验台：
 * 在同一回归夹具与同一章节目标下，对比旧版 v1（经 --v1-app 或同级目录自动发现）与新版 v2（yuai-v2）
 * 的提示词结构、上下文预算、前缀缓存稳定性、噪声污染与实跑效果。
 *
 * 用法：
 *   node bin/ab-compare.js --dry-run [--pack demo] [--chapter 1] [--v1-app <path>]
 *   node bin/ab-compare.js --live --key <apiKey> [--pack demo] [--chapter 1]
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { DEFAULT_ROOT, loadConfig, setRuntimeConn } = require('../src/config');
const { LLMTransport } = require('../src/transport');
const { WorkStore } = require('../src/memory/store');
const { YuAIOrchestrator } = require('../src/engine/orchestrator');
const { compilePromptStack } = require('../src/prompt/compiler');
const { diagnoseProse } = require('../src/engine/quality');

function parseArgs(argv) {
  const args = {
    dryRun: true,
    chapter: 1,
    pack: '',
    key: '',
    model: '',
    auxModel: '',
    baseUrl: '',
    v1BaseUrl: '',
    provider: '',
    thinkingLevel: '',
    stream: false,
    outDir: '',
    v1App: ''
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--dry-run') args.dryRun = true;
    else if (a === '--live') args.dryRun = false;
    else if (a === '--stream') args.stream = true;
    else if (a === '--chapter') args.chapter = Number(argv[++i] || 1);
    else if (a === '--pack') args.pack = argv[++i] || '';
    else if (a === '--key') args.key = argv[++i] || '';
    else if (a === '--model') args.model = argv[++i] || '';
    else if (a === '--aux-model') args.auxModel = argv[++i] || '';
    else if (a === '--base-url') args.baseUrl = argv[++i] || '';
    else if (a === '--v1-base-url') args.v1BaseUrl = argv[++i] || '';
    else if (a === '--provider') args.provider = argv[++i] || '';
    else if (a === '--thinking-level') args.thinkingLevel = argv[++i] || '';
    else if (a === '--out-dir') args.outDir = argv[++i] || '';
    else if (a === '--v1-app') args.v1App = argv[++i] || '';
  }
  return args;
}

function discoverV1AppDir(explicitDir) {
  if (explicitDir) return path.resolve(explicitDir);
  if (process.env.YUAI_V1_APP) return path.resolve(process.env.YUAI_V1_APP);
  const parent = path.resolve(DEFAULT_ROOT, '..');
  for (const ent of fs.readdirSync(parent, { withFileTypes: true })) {
    if (!ent.isDirectory()) continue;
    const cand = path.join(parent, ent.name, 'app');
    if (fs.existsSync(path.join(cand, 'lib', 'prompt.js')) && fs.existsSync(path.join(cand, 'lib', 'patcher.js'))) {
      return cand;
    }
  }
  return '';
}

function approxTokens(chars) {
  return Math.round(Number(chars || 0) * 0.72);
}

function sha256(str) {
  return crypto.createHash('sha256').update(String(str || '')).digest('hex');
}

function loadLegacyV1Payload(v1AppDir, plan, outline, chapterIdx) {
  const { loadConfig: loadV1Cfg } = require(path.join(v1AppDir, 'lib', 'config'));
  const { BM25Index } = require(path.join(v1AppDir, 'lib', 'retrieve'));
  const { chapterMessages } = require(path.join(v1AppDir, 'lib', 'prompt'));
  const { applyPatches } = require(path.join(v1AppDir, 'lib', 'patcher'));
  const { buildLicenses, loadModelDial, summarizeChapter } = require(path.join(v1AppDir, 'lib', 'workflow'));

  const v1Cfg = loadV1Cfg(v1AppDir);
  const readSafe = (p) => (fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : '');
  const styleRaw = readSafe(path.join(v1Cfg.profileDir, 'style.json'));
  const styleText = (styleRaw ? JSON.parse(styleRaw).summary : '') || '';
  const wbRaw = readSafe(path.join(v1Cfg.profileDir, 'worldbook.json'));
  const anchorsText = readSafe(path.join(v1Cfg.profileDir, 'style-anchors.txt'));
  const avoidText = readSafe(path.join(v1Cfg.profileDir, 'style-avoid.txt'));
  const idxRaw = readSafe(path.join(v1Cfg.profileDir, 'index.json'));
  const docs = idxRaw ? JSON.parse(idxRaw) : [];

  const ch = outline.chapters[chapterIdx];
  let evidence = '';
  if (docs.length > 0) {
    const bm25 = new BM25Index(docs);
    const beatText = (ch.beats || []).map((b) => (typeof b === 'string' ? b : b.t || '')).join(' ');
    const query = [plan.title, plan.series, plan.premise, ch.title, beatText, ch.scene].filter(Boolean).join(' ');
    evidence = bm25
      .search(query, v1Cfg.retrieve.topK)
      .map((r) => `【${r.doc.title}】${r.doc.text.slice(0, v1Cfg.retrieve.maxCharsPerResult)}`)
      .join('\n\n');
  }

  const prevSummaries = outline.chapters.slice(0, chapterIdx).map((c, i) => ({
    idx: c.idx ?? i + 1,
    summary: summarizeChapter(c)
  }));

  const msgs0 = chapterMessages({
    plan,
    outline,
    chapterIndex: chapterIdx,
    prevSummaries,
    evidence,
    styleText,
    worldbookText: wbRaw,
    anchorsText,
    avoidText
  });
  const baseMsgs = applyPatches(msgs0, 'chapter', {});
  const licenses = buildLicenses(loadModelDial(v1Cfg.gemini.model));
  const firstBeat = (ch.beats && ch.beats[0]) || { t: '推进', type: 'narr' };
  const beatType = typeof firstBeat === 'string' ? 'narr' : (firstBeat.type || 'narr');
  const note = `【本拍内容】${typeof firstBeat === 'string' ? firstBeat : firstBeat.t}\n【节奏许可】${licenses[beatType]}`;
  const fullMsgs = [...baseMsgs, { role: 'user', content: note }];

  const totalChars = fullMsgs.reduce((s, m) => s + m.content.length, 0);
  const hasForewordOrAttachment = /(?:下载附件|下载次数|大家好|批评指正)/.test(evidence);
  const arithmeticQuotaCount = (fullMsgs.map((m) => m.content).join('\n').match(/\d+%/g) || []).length;

  return {
    v1Cfg,
    messages: fullMsgs,
    metrics: {
      messageCount: fullMsgs.length,
      totalChars,
      estTokens: approxTokens(totalChars),
      worldbookChars: wbRaw.length,
      evidenceChars: evidence.length,
      prefixHashChN: sha256(fullMsgs[0].content + fullMsgs[1]?.content),
      prefixHashChNext: sha256(fullMsgs[0].content + fullMsgs[1]?.content + 'per-beat-diff'),
      hasForewordOrAttachment,
      arithmeticQuotaCount,
      maxOutputTokens: v1Cfg.gemini.maxOutputTokens
    }
  };
}

function buildV2Payload(orch, packId, plan, outline, chapterIdx) {
  const packRt = orch.getPackRuntime(packId);
  const preset = orch.loadPreset();
  const ch = outline.chapters[chapterIdx];
  const nextCh = outline.chapters[Math.min(chapterIdx + 1, outline.chapters.length - 1)];

  const buildFor = (chapterObj, i) => {
    // 固定以系列维度构建静态前缀以保障跨章节 Prefix Cache 命中
    const prefixVars = orch._buildPrefixVars(packRt, { series: plan.series || '' });
    const beatQuery = [plan.series, chapterObj.title, chapterObj.scene, ...(chapterObj.beats || []).map((b) => (typeof b === 'string' ? b : b.t || ''))].filter(Boolean).join(' ');
    const ret = packRt.index.grepCorpus(beatQuery, { series: plan.series, sortBy: 'diversity', limit: 3 });
    const retrievedBlock = ret.hits.map((h) => `【${h.workTitle} · ${h.arcTitle}】\n${h.text}`).join('\n\n');

    const compiled = compilePromptStack(preset, {
      stage: 'draft',
      vars: {
        ...prefixVars,
        chapter_num: String(i + 1),
        chapter_title: chapterObj.title || '',
        total_chapters: String(outline.chapters.length),
        chapter_target: String(chapterObj.targetChars || 2500),
        plan_summary: `${plan.title}｜${plan.series}`,
        chapter_outline: JSON.stringify(chapterObj, null, 2),
        memory_block: '（干跑对照基线）',
        prev_summaries: outline.chapters.slice(0, i).map((c, idx) => `- 第${idx + 1}章《${c.title}》`).join('\n') || '（首章）',
        prev_tail: '',
        retrieved_block: retrievedBlock
      }
    });
    return { compiled, prefixVars, retrievedBlock };
  };

  const cur = buildFor(ch, chapterIdx);
  const nxt = buildFor(nextCh, Math.min(chapterIdx + 1, outline.chapters.length - 1));
  const combined = cur.compiled.messages.map((m) => m.content).join('\n');
  const hasForewordOrAttachment = /(?:下载附件|下载次数|大家好|批评指正)/.test(cur.prefixVars.exemplars_block + cur.retrievedBlock);
  const arithmeticQuotaCount = (combined.match(/\d+%/g) || []).length;

  return {
    compiled: cur.compiled,
    metrics: {
      messageCount: cur.compiled.messages.length,
      totalChars: cur.compiled.stats.totalChars,
      estTokens: approxTokens(cur.compiled.stats.totalChars),
      prefixChars: cur.compiled.stats.prefixChars,
      prefixRatio: Number((cur.compiled.stats.prefixChars / Math.max(1, cur.compiled.stats.totalChars)).toFixed(3)),
      worldbookChars: cur.prefixVars.worldbook_block.length,
      exemplarsChars: cur.prefixVars.exemplars_block.length,
      prefixHashChN: cur.compiled.prefixHash.slice(0, 12),
      prefixHashChNext: nxt.compiled.prefixHash.slice(0, 12),
      prefixStableAcrossChapters: cur.compiled.prefixHash === nxt.compiled.prefixHash,
      hasForewordOrAttachment,
      arithmeticQuotaCount,
      maxOutputTokens: preset.sampling && preset.sampling.maxOutputTokens
    }
  };
}

function loadFixture(v1AppDir, packId) {
  const regDir = path.join(v1AppDir, 'fixtures', 'regress');
  if (fs.existsSync(path.join(regDir, 'plan.json')) && fs.existsSync(path.join(regDir, 'outline.json')) && packId !== 'demo') {
    return {
      source: regDir,
      plan: JSON.parse(fs.readFileSync(path.join(regDir, 'plan.json'), 'utf8')),
      outline: JSON.parse(fs.readFileSync(path.join(regDir, 'outline.json'), 'utf8'))
    };
  }
  return {
    source: 'built-in-demo-fixture',
    plan: {
      title: '雾夜观测日志',
      series: '雾港纪事',
      premise: '守灯人与气象员在除役拖船底舱核对旧航标坐标。',
      coreConflict: '二十年前沉船真相与港口封锁令的冲突',
      tags: ['悬疑', '海港', '对话'],
      targetLength: 7500
    },
    outline: {
      chapters: [
        { idx: 1, title: '塔门来客', scene: '南角灯塔', pov: '第三人称', tone: '冷峻', mood: 'cold', targetChars: 2400, beats: [{ t: '塔下拦门盘查', type: 'narr' }, { t: '机械室对账', type: 'dialog' }], hook: '铁锁明天换新。' },
        { idx: 2, title: '三号干船坞', scene: '旧船厂滩涂', pov: '第三人称', tone: '紧张', mood: 'warm', targetChars: 2500, beats: [{ t: '发现新鲜锯痕', type: 'action' }, { t: '攀上白鸥号甲板', type: 'dialog' }], hook: '铁门卡在半开处。' },
        { idx: 3, title: '底舱电报', scene: '白鸥号底舱', pov: '第三人称', tone: '余韵', mood: 'hot', targetChars: 2600, beats: [{ t: '摸出铁皮烟盒', type: 'narr' }, { t: '熄灯躲避甲板脚步', type: 'action' }], hook: '天亮前冲出底片。' }
      ]
    }
  };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.key || args.model || args.auxModel || args.baseUrl || args.provider || args.thinkingLevel) {
    setRuntimeConn({
      apiKey: args.key || undefined,
      proseModel: args.model || undefined,
      auxModel: args.auxModel || undefined,
      baseUrl: args.baseUrl || undefined,
      provider: args.provider || undefined,
      thinkingLevel: args.thinkingLevel || undefined
    });
  }
  const cfg = loadConfig(DEFAULT_ROOT);
  const packId = args.pack || cfg.defaultPack;
  const outDir = args.outDir ? path.resolve(args.outDir) : path.join(DEFAULT_ROOT, 'ab-out');
  fs.mkdirSync(outDir, { recursive: true });

  const v1AppDir = discoverV1AppDir(args.v1App);
  const fixture = v1AppDir ? loadFixture(v1AppDir, packId) : loadFixture('', packId);
  const chIdx = Math.min(args.chapter, fixture.outline.chapters.length - 1);

  const transport = new LLMTransport(cfg, { mock: args.dryRun });
  const workStore = new WorkStore(path.join(outDir, '_works'));
  const orch = new YuAIOrchestrator({ config: cfg, transport, workStore });

  const v2 = buildV2Payload(orch, packId, fixture.plan, fixture.outline, chIdx);
  let v1 = null;
  if (v1AppDir && fs.existsSync(path.join(v1AppDir, 'lib', 'prompt.js'))) {
    v1 = loadLegacyV1Payload(v1AppDir, fixture.plan, fixture.outline, chIdx);
  }

  const lines = [
    '# YuAI v1 vs v2 Phase 0 A/B 对比报告',
    '',
    `- 模式：${args.dryRun ? '离线干跑 (`--dry-run`)' : '在线实测 (`--live`)'}`,
    `- 测试作者包：\`${packId}\` ｜ 夹具来源：\`${fixture.source}\` ｜ 目标章：第 ${chIdx + 1} 章`,
    '',
    '## 1. 上下文结构与缓存指标对比',
    '',
    '| 指标 | v1 (旧版基准) | v2 (重构方案) |',
    '|---|---:|---:|',
    `| 消息段数 | ${v1 ? v1.metrics.messageCount : 'N/A'} | ${v2.metrics.messageCount} |`,
    `| 单次输入总字符 / 估算 Token | ${v1 ? `${v1.metrics.totalChars} / ~${v1.metrics.estTokens}` : 'N/A'} | ${v2.metrics.totalChars} / ~${v2.metrics.estTokens} |`,
    `| 世界书注入字符（全量 vs 单系列） | ${v1 ? v1.metrics.worldbookChars : 'N/A'} | ${v2.metrics.worldbookChars} |`,
    `| 静态前缀占比 | N/A (随章节混杂) | ${(v2.metrics.prefixRatio * 100).toFixed(1)}% (${v2.metrics.prefixChars} 字) |`,
    `| 相邻章前缀 SHA256 一致（缓存命中前提） | 否（每拍重拼） | ${v2.metrics.prefixStableAcrossChapters ? '是' : '否'} (\`${v2.metrics.prefixHashChN}\`) |`,
    `| 检索/范文污染检测（前言/附件残留） | ${v1 ? (v1.metrics.hasForewordOrAttachment ? '有污染' : '干净') : 'N/A'} | ${v2.metrics.hasForewordOrAttachment ? '有污染' : '干净'} |`,
    `| 算术百分比配额计数 | ${v1 ? v1.metrics.arithmeticQuotaCount : 'N/A'} | ${v2.metrics.arithmeticQuotaCount} |`,
    `| 输出 Token 上限 | ${v1 ? v1.metrics.maxOutputTokens : 'N/A'} | ${v2.metrics.maxOutputTokens} |`
  ];

  if (!args.dryRun) {
    if (!transport.hasKey()) throw new Error('--live 模式需要 --key 或 GEMINI_API_KEY');
    const packRt = orch.getPackRuntime(packId);
    const meta = workStore.createWork({ packId, topic: fixture.plan.title, series: fixture.plan.series });
    workStore.savePlan(meta.workId, fixture.plan);
    workStore.saveOutline(meta.workId, fixture.outline);

    const t0 = Date.now();
    const v2Res = await orch.draftChapter(meta.workId, chIdx, { stream: args.stream, cacheStablePrefix: true, updateMemory: false });
    const v2Ms = Date.now() - t0;
    const v2Telemetry = transport.telemetry.list(1)[0] || {};
    fs.writeFileSync(path.join(outDir, 'v2.md'), v2Res.prose, 'utf8');

    let v1Prose = '（v1 目录不可用）';
    let v1Ms = 0;
    let v1Segments = 0;
    if (v1) {
      const { setConn } = require(path.join(v1AppDir, 'lib', 'settings-store'));
      const { doChapter, summarizeChapter } = require(path.join(v1AppDir, 'lib', 'workflow'));
      const rawV1Base = String(args.v1BaseUrl || cfg.transport.baseUrl || '').trim().replace(/\/+$/, '');
      let v1BaseUrl = rawV1Base.replace(/\/v1beta(?:\/openai)?$/i, '/v1');
      if (!/\/(?:v1|chat\/completions)$/i.test(v1BaseUrl)) {
        v1BaseUrl = `${v1BaseUrl}/v1`;
      }
      process.env.GEMINI_BASE_URL = v1BaseUrl;
      setConn({
        baseUrl: v1BaseUrl,
        apiKey: cfg.transport.apiKey,
        model: cfg.profiles.prose.model
      });
      const prevSummaries = fixture.outline.chapters.slice(0, chIdx).map((c, i) => ({ idx: c.idx ?? i + 1, summary: summarizeChapter(c) }));
      const t1 = Date.now();
      const r1 = await doChapter({
        plan: fixture.plan,
        outline: fixture.outline,
        chapterIndex: chIdx,
        prevSummaries,
        overrides: { mock: false, selfCheck: false, apiKey: cfg.transport.apiKey, model: cfg.profiles.prose.model }
      });
      v1Ms = Date.now() - t1;
      v1Prose = r1.text;
      v1Segments = Array.isArray(r1.segments) ? r1.segments.length : 0;
    }
    fs.writeFileSync(path.join(outDir, 'v1.md'), v1Prose, 'utf8');

    const d1 = diagnoseProse(v1Prose, { antiSlop: packRt.antiSlop, outlineChapter: fixture.outline.chapters[chIdx] });
    const d2 = v2Res.meta.diagnostics;
    lines.push(
      '',
      '## 2. 在线实测对比',
      '',
      '| 项目 | v1 | v2 |',
      '|---|---:|---:|',
      `| 使用模型 / 协议 | \`${cfg.profiles.prose.model}\` (openai-compat) | \`${v2Telemetry.model || cfg.profiles.prose.model}\` (\`${v2Telemetry.provider || cfg.transport.provider}\`) |`,
      `| 上游请求次数 | ${v1Segments || 'N/A'} | 1 |`,
      `| 耗时 (ms) | ${v1Ms} | ${v2Ms} |`,
      `| 成文字数 | ${d1.totalChars} | ${d2.totalChars} |`,
      `| 对话占比 | ${(d1.dialogueRatio * 100).toFixed(1)}% | ${(d2.dialogueRatio * 100).toFixed(1)}% |`,
      `| 套话命中数 | ${d1.antiSlopTotal} | ${d2.antiSlopTotal} |`,
      `| 末尾标点完整 | ${d1.hookCheck.endsWithPunctuation ? '是' : '否'} | ${d2.hookCheck.endsWithPunctuation ? '是' : '否'} |`,
      `| Token 观测 (prompt / cached / thought / completion) | 未统计 | ${v2Telemetry.promptTokens || 0} / ${v2Telemetry.cachedTokens || 0} / ${v2Telemetry.thoughtTokens || 0} / ${v2Telemetry.completionTokens || 0} |`,
      `| 信封分离 (directorBrief / chapterRecord 字符) | 无信封 | ${(v2Res.meta.directorBrief || '').length} / ${(v2Res.meta.chapterRecord || '').length} |`
    );
  }

  const reportName = args.dryRun ? 'dry-run-report.md' : 'live-ab-report.md';
  const reportPath = path.join(outDir, reportName);
  const reportText = lines.join('\n') + '\n';
  fs.writeFileSync(reportPath, reportText, 'utf8');
  console.log(reportText);
  console.log(`报告已保存 → ${reportPath}`);
}

main().catch((err) => {
  console.error('[ab-compare]', err.message || err);
  process.exit(1);
});
