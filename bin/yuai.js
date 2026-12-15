#!/usr/bin/env node
'use strict';

const fs = require('fs');
const path = require('path');
const { DEFAULT_ROOT, loadConfig, setRuntimeConn } = require('../src/config');
const { LLMTransport } = require('../src/transport');
const { WorkStore } = require('../src/memory/store');
const { YuAIOrchestrator } = require('../src/engine/orchestrator');
const { importSillyTavernPreset } = require('../src/prompt/st-importer');
const { startServer } = require('../src/server/http-server');

function parseCliArgs(argv) {
  const args = { _: [] };
  const valueFlags = new Set([
    '--pack', '--preset', '--topic', '-t', '--series', '-s', '--length',
    '--work', '--chapter', '--resume-at', '--max-chapters', '--polish-threshold',
    '--key', '--model', '--aux-model', '--base-url', '--provider',
    '--thinking-level', '--query', '-q', '--mode',
    '--max-order', '--limit', '--offset', '--out', '--host', '--port',
    '--billing-mode', '--upload-budget', '--batch-size'
  ]);
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--mock') args.mock = true;
    else if (a === '--no-stream') args.noStream = true;
    else if (a === '--polish') args.polish = true;
    else if (a === '--help' || a === '-h') args.help = true;
    else if (valueFlags.has(a)) {
      const k = a.replace(/^-+/, '');
      const val = argv[i + 1] !== undefined ? argv[++i] : '';
      if (k === 't') args.topic = val;
      else if (k === 's') args.series = val;
      else if (k === 'q') args.query = val;
      else args[k] = val;
    } else if (!a.startsWith('-')) {
      args._.push(a);
    }
  }
  return args;
}

function applyRuntimeOverrides(args) {
  const patch = {};
  if (args.key) patch.apiKey = args.key;
  if (args.model) patch.proseModel = args.model;
  if (args['aux-model']) patch.auxModel = args['aux-model'];
  if (args['base-url']) patch.baseUrl = args['base-url'];
  if (args.provider) patch.provider = args.provider;
  if (args['thinking-level']) patch.thinkingLevel = args['thinking-level'];
  if (args['billing-mode']) patch.billingMode = args['billing-mode'];
  if (args['upload-budget']) patch.uploadBudget = args['upload-budget'];
  if (Object.keys(patch).length > 0) setRuntimeConn(patch);
}

function printHelp() {
  console.log(`YuAI v2 CLI

用法:
  node bin/yuai.js launch [--quick]
  node bin/yuai.js build-pack --pack <id>
  node bin/yuai.js search --pack <id> --query "<词>" [--mode relevance|diversity|rarity] [--max-order N] [--limit N]
  node bin/yuai.js import-preset <st-preset.json> [--out <dest.json>]
  node bin/yuai.js generate --pack <id> [--topic "..."] [--series "..."] [--length 短篇|中篇|长篇] [--billing-mode balanced|per-request|per-token] [--upload-budget compact|standard|deep] [--batch-size N] [--max-chapters N] [--polish] [--polish-threshold N] [--thinking-level low|medium|high] [--mock] [--work <id> --resume-at <idx>]
  node bin/yuai.js polish --work <id> --chapter <1-based章号> [--mock]
  node bin/yuai.js serve [--host 127.0.0.1] [--port 43230] [--mock]
`);
}

async function main() {
  const args = parseCliArgs(process.argv.slice(2));
  const cmd = args._[0] || 'help';
  if (args.help || cmd === 'help') {
    printHelp();
    return;
  }

  applyRuntimeOverrides(args);
  const cfg = loadConfig(DEFAULT_ROOT);
  const workStore = new WorkStore(cfg.worksDir);

  if (cmd === 'build-pack') {
    const transport = new LLMTransport(cfg, { mock: true });
    const orch = new YuAIOrchestrator({ config: cfg, transport, workStore });
    const packId = args.pack || cfg.defaultPack;
    const stats = orch.rebuildPack(packId);
    console.log(JSON.stringify(stats, null, 2));
    return;
  }

  if (cmd === 'search') {
    const transport = new LLMTransport(cfg, { mock: true });
    const orch = new YuAIOrchestrator({ config: cfg, transport, workStore });
    const packId = args.pack || cfg.defaultPack;
    const rt = orch.getPackRuntime(packId);
    const q = args.query || args._[1] || '';
    const res = rt.index.grepCorpus(q, {
      mode: args.mode === 'regex' || args.mode === 'and' ? args.mode : 'or',
      sortBy: ['diversity', 'rarity', 'relevance'].includes(args.mode) ? args.mode : 'diversity',
      maxOrder: args['max-order'] !== undefined ? Number(args['max-order']) : null,
      offset: Number(args.offset || 0),
      limit: Number(args.limit || 6)
    });
    console.log(`命中 ${res.totalMatched} 个场景 | ${res.distributionFooter}`);
    for (const h of res.hits) {
      console.log(`- [${h.nodeId}][序${h.order}][${h.series}][${h.mood}] ${h.workTitle} / ${h.arcTitle} (score=${h.score}, ${h.charCount}字)`);
      console.log(`  ${h.text.replace(/\s+/g, ' ').slice(0, 110)}...`);
    }
    return;
  }

  if (cmd === 'import-preset') {
    const src = args._[1];
    if (!src) throw new Error('请指定待导入的 SillyTavern 预设 JSON 路径');
    const { preset, report } = importSillyTavernPreset(path.resolve(src));
    const outPath = args.out
      ? path.resolve(args.out)
      : path.join(DEFAULT_ROOT, 'presets', `${report.sourceName}.v2.json`);
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, JSON.stringify(preset, null, 2) + '\n', 'utf8');
    console.log('导入完成 →', outPath);
    console.log(JSON.stringify(report, null, 2));
    return;
  }

  if (cmd === 'generate') {
    const mock = Boolean(args.mock);
    const transport = new LLMTransport(cfg, {
      mock,
      logFile: mock ? null : path.join(cfg.logsDir, 'telemetry.jsonl')
    });
    if (!mock && !transport.hasKey()) {
      throw new Error('缺少 API Key，请设置 GEMINI_API_KEY 或传入 --key / --mock');
    }
    const orch = new YuAIOrchestrator({ config: cfg, transport, workStore });
    const packId = args.pack || cfg.defaultPack;
    const presetPath = args.preset || cfg.defaultPresetPath;

    let workId = args.work || '';
    let startIdx = args['resume-at'] !== undefined ? Number(args['resume-at']) : 0;
    const billingMode = orch.getBillingMode({ billingMode: args['billing-mode'] });

    if (!workId && billingMode === 'per-request') {
      const meta = orch.createWork({
        packId,
        presetPath,
        topic: args.topic || '',
        series: args.series || '',
        lengthTier: args.length || '中篇'
      });
      workId = meta.workId;
      console.log(`[generate][per-request] 创建作品: ${workId}`);
      const bp = await orch.runBlueprint(workId, {
        maxChaptersPerBatch: args['batch-size'] ? Number(args['batch-size']) : undefined
      });
      console.log(`[generate][per-request] ① 蓝图完成: ${bp.plan.title} (${bp.outline.chapters.length} 章, budget=${bp.usedBudget})`);

      const total = bp.outline.chapters.length;
      const maxChapters = args['max-chapters'] !== undefined ? Number(args['max-chapters']) : total;
      const limitSet = new Set(Array.from({ length: Math.min(total, maxChapters) }, (_, idx) => idx));
      const batches = (bp.arcBatches || []).map((b) => b.filter((i) => limitSet.has(i))).filter((b) => b.length > 0);

      for (let bi = 0; bi < batches.length; bi++) {
        const batch = batches[bi];
        console.log(`[generate][per-request] ② 按幕连写第 ${bi + 1}/${batches.length} 批 (章节 ${batch.map((x) => x + 1).join(',')})…`);
        const bRes = await orch.draftArcBatch(workId, batch, { stream: !args.noStream });
        console.log(`           已入库 ${bRes.savedIndices.length} 章 (budget=${bRes.usedBudget})`);
      }

      if (args.polish || args['polish-threshold'] !== undefined) {
        const threshold = args['polish-threshold'] !== undefined ? Number(args['polish-threshold']) : 0;
        const wNow = workStore.getWork(workId);
        for (let i = 0; i < Math.min(total, maxChapters); i++) {
          const d = (wNow.chapters[i] && wNow.chapters[i].meta && wNow.chapters[i].meta.diagnostics) || {};
          if (args.polish || (d.antiSlopTotal || 0) >= threshold || d.hasMetaLeak) {
            const pol = await orch.polishChapter(workId, i, { stream: !args.noStream });
            console.log(`           第 ${i + 1} 章润色完成 ${pol.meta.chars} 字`);
          }
        }
      }

      const book = orch.assembleBook(workId);
      console.log(`[generate][per-request] ③ 成稿汇总完成 → ${book.outPath} (${book.chaptersCompleted} 章, ${book.totalChars} 字)`);
      return;
    }

    if (!workId) {
      if (args['resume-at'] !== undefined) {
        throw new Error('--resume-at 必须同时指定 --work <workId>');
      }
      const meta = orch.createWork({
        packId,
        presetPath,
        topic: args.topic || '',
        series: args.series || '',
        lengthTier: args.length || '中篇'
      });
      workId = meta.workId;
      console.log(`[generate] 创建作品: ${workId}`);
      const pRes = await orch.runPlan(workId);
      console.log(`[generate] ① 策划完成: ${pRes.plan.title} (${pRes.plan.series})`);
      const oRes = await orch.runOutline(workId);
      console.log(`[generate] ② 大纲完成: ${oRes.outline.chapters.length} 章`);
    } else {
      console.log(`[generate] 断点续跑作品 ${workId}，从第 ${startIdx + 1} 章开始`);
    }

    const work = workStore.getWork(workId);
    const total = (work.outline && work.outline.chapters) ? work.outline.chapters.length : 0;
    const maxChapters = args['max-chapters'] !== undefined ? Number(args['max-chapters']) : total;
    const endIdx = Math.min(total, startIdx + Math.max(0, maxChapters));
    for (let i = startIdx; i < endIdx; i++) {
      const chTitle = work.outline.chapters[i].title || `第${i + 1}章`;
      console.log(`[generate] ③ 起草第 ${i + 1}/${total} 章《${chTitle}》…`);
      const chRes = await orch.draftChapter(workId, i, { stream: !args.noStream });
      const diag = chRes.meta.diagnostics || {};
      console.log(`           完成 ${chRes.meta.chars} 字 (prefixHash=${chRes.prefixHash.slice(0, 8)}, antiSlop=${diag.antiSlopTotal || 0})`);
      const threshold = args['polish-threshold'] !== undefined ? Number(args['polish-threshold']) : null;
      const shouldPolish = Boolean(args.polish) || (threshold !== null && ((diag.antiSlopTotal || 0) >= threshold || diag.hasMetaLeak));
      if (shouldPolish) {
        const pol = await orch.polishChapter(workId, i, { stream: !args.noStream });
        console.log(`           润色完成 ${pol.meta.chars} 字 (antiSlop=${pol.meta.diagnostics.antiSlopTotal})`);
      }
    }

    const book = orch.assembleBook(workId);
    console.log(`[generate] ④ 成稿汇总完成 → ${book.outPath} (${book.chaptersCompleted} 章, ${book.totalChars} 字)`);
    return;
  }

  if (cmd === 'polish') {
    const mock = Boolean(args.mock);
    const transport = new LLMTransport(cfg, {
      mock,
      logFile: mock ? null : path.join(cfg.logsDir, 'telemetry.jsonl')
    });
    if (!mock && !transport.hasKey()) {
      throw new Error('缺少 API Key，请设置 GEMINI_API_KEY 或传入 --key / --mock');
    }
    const workId = args.work;
    if (!workId) throw new Error('polish 命令需要指定 --work <workId>');
    const chNum = Number(args.chapter || 1);
    if (!Number.isInteger(chNum) || chNum < 1) {
      throw new Error('--chapter 必须为从 1 开始的正整数');
    }
    const idx = chNum - 1;
    const orch = new YuAIOrchestrator({ config: cfg, transport, workStore });
    const before = workStore.loadChapter(workId, idx);
    const beforeSlop = before.meta && before.meta.diagnostics ? before.meta.diagnostics.antiSlopTotal : '?';
    console.log(`[polish] 开始润色 ${workId} 第 ${chNum} 章 (原 ${before.prose.length} 字, antiSlop=${beforeSlop})…`);
    const pol = await orch.polishChapter(workId, idx, { stream: !args.noStream });
    const afterSlop = pol.meta.diagnostics ? pol.meta.diagnostics.antiSlopTotal : '?';
    console.log(`[polish] 完成 → ${pol.meta.chars} 字 (antiSlop ${beforeSlop} -> ${afterSlop}, swipe=${pol.swipes.versions.length})`);
    const book = orch.assembleBook(workId);
    console.log(`[polish] 已重新汇总成书 → ${book.outPath}`);
    return;
  }

  if (cmd === 'launch') {
    const { runLauncher } = require('./launcher');
    await runLauncher(process.argv.slice(3));
    return;
  }

  if (cmd === 'serve') {
    const host = args.host || cfg.host || '127.0.0.1';
    const port = Number(args.port || cfg.port || 43230);
    const mockDefault = args.mock !== undefined ? Boolean(args.mock) : Boolean(cfg.mockDefault);
    await startServer({ rootDir: DEFAULT_ROOT, host, port, mockDefault });
    return;
  }

  printHelp();
}

main().catch((err) => {
  console.error('[yuai-v2]', err.message || err);
  process.exit(1);
});
