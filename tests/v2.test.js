'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');

const {
  UPLOAD_BUDGETS,
  exportPortableConfig,
  importPortableConfig,
  saveProfileSnapshot,
  listSavedProfiles,
  deleteProfileSnapshot,
  loadConfig,
  setRuntimeConn,
  resetRuntimeConn,
  getPublicConn,
  saveLocalConfig,
  resetLocalConfig,
  saveLocalApiKey,
  deleteLocalApiKey,
  maskSecret
} = require('../src/config');
const { isPortAvailable, findAvailablePort } = require('../src/launcher/preflight');
const { parseJSONSafe, resolveProvider } = require('../src/transport');
const { mergeUsage } = require('../src/transport/telemetry');
const { buildGeminiEndpoint, buildGeminiPayload, normalizeModelParams, inspectGeminiSoftError } = require('../src/transport/gemini-native');
const { inspectOpenAISoftError } = require('../src/transport/openai-compat');
const { stripWebNoise, splitParagraphs, detectForewordEnd } = require('../src/corpus/cleaner');
const { loadCorpusWorks } = require('../src/corpus/loader');
const { buildPackTree } = require('../src/corpus/tree-builder');
const { CorpusIndex, getSeriesWorldbook } = require('../src/corpus/retrieval');
const { compilePromptStack, postProcessDraft, StreamingChapterParser, parseArcBatchOutput } = require('../src/prompt/compiler');
const { importSillyTavernPreset } = require('../src/prompt/st-importer');
const { WorkStore, CorruptDataError, applyMemoryDiff, formatMemoryForPrompt, formatLockedOverridesForPrompt } = require('../src/memory/store');
const { diagnoseProse } = require('../src/engine/quality');
const { LLMTransport } = require('../src/transport');
const { YuAIOrchestrator } = require('../src/engine/orchestrator');
const { createAppServer, startServer } = require('../src/server/http-server');
const { stageRelease } = require('../scripts/pack-release');

function makeTmpDir(prefix = 'yuai-v2-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('Corpus cleaner strips forum attachments and forewords while preserving story prose', () => {
  const raw = [
    '122001abc.png (1.79 MB, 下载次数: 2)',
    '下载附件',
    '2025-7-20 14:00 上传',
    '大家好！这里是测试作者，第一次写这种题材，欢迎批评指正！',
    'https://example.com/profile',
    '…………',
    '第1章 夜色初降',
    '铁门在风里发出均匀的低鸣。他走下楼梯，手里握着黄铜扳手。'
  ].join('\n');

  const cleaned = stripWebNoise(raw);
  assert.equal(cleaned.includes('下载附件'), false);
  assert.equal(cleaned.includes('https://example.com'), false);

  const paras = splitParagraphs(cleaned);
  const fwEnd = detectForewordEnd(paras);
  assert.equal(paras[fwEnd], '第1章 夜色初降');
});

test('Dual corpus loader reads both plain .txt/.md and legacy meta.json + 正文.txt', () => {
  const tmp = makeTmpDir();
  const cDir = path.join(tmp, 'corpus');
  fs.mkdirSync(path.join(cDir, 'legacy_work'), { recursive: true });
  fs.writeFileSync(path.join(cDir, 'legacy_work', 'meta.json'), JSON.stringify({
    tid: '101',
    title: '【短篇】旧日海港',
    tags: ['海港', '海港', '悬疑']
  }), 'utf8');
  fs.writeFileSync(path.join(cDir, 'legacy_work', '正文.txt'), '潮水慢慢退去，堤岸露出一串湿冷的脚印。\n\n他站在灯塔门前确认了铁锁。'.repeat(3), 'utf8');

  fs.writeFileSync(path.join(cDir, '01_纯文本.txt'), '第1章 起风\n\n夜雾漫过防波堤，老式铜钟敲了两下。\n\n她把铝制箱子放到台面上。'.repeat(3), 'utf8');

  const works = loadCorpusWorks(cDir, { seriesRules: [{ key: '海港', label: '海港线', pattern: '海港' }] });
  assert.equal(works.length, 2);
  const legacy = works.find((w) => w.sourceFormat === 'legacy-dir');
  assert.ok(legacy);
  assert.deepEqual(legacy.tags, ['海港', '悬疑']);
  assert.equal(legacy.series, '海港线');
  assert.ok(works.some((w) => w.sourceFormat === 'txt'));

  fs.rmSync(tmp, { recursive: true, force: true });
});

test('Tree builder & LoreCodex retrieval: alias expansion, maxOrder gate, delayed reveal, buckets & footer', () => {
  const demoPack = path.join(ROOT, 'packs', 'demo');
  buildPackTree(demoPack);
  const idx = CorpusIndex.fromPackDir(demoPack);

  // 第 1 场景时（maxOrder=1），延迟揭晓边 revealOrder=2 尚未解锁：搜索“灰衣测绘员”不得返回第 2 章后才揭示的“苏澄”在场景 1 的独占词，反之搜索“苏澄”不应串查“灰衣测绘员”
  const beforeReveal = idx.expandTerms('苏澄', 1);
  assert.equal(beforeReveal.expandedGroups[0].includes('灰衣测绘员'), false);

  const afterReveal = idx.expandTerms('苏澄', 99);
  assert.equal(afterReveal.expandedGroups[0].includes('灰衣测绘员'), true);

  // maxOrder=1 时，检索结果严格满足 order <= 1
  const gated = idx.grepCorpus('白鸥号', { maxOrder: 1 });
  assert.ok(gated.hits.every((h) => h.order <= 1));

  // 全量检索应附带盲区分布提示，并支持 diversity / rarity
  const divRes = idx.grepCorpus('林沉', { sortBy: 'diversity', limit: 2 });
  assert.ok(divRes.totalMatched >= 1);
  assert.ok(divRes.distributionFooter.startsWith('分布:'));

  const rarRes = idx.grepCorpus('电报', { sortBy: 'rarity', limit: 2 });
  assert.ok(rarRes.hits.length >= 1);

  // 系列级世界书只返回单一系列
  const wb = JSON.parse(fs.readFileSync(path.join(demoPack, 'worldbook.json'), 'utf8'));
  const single = getSeriesWorldbook(wb, '雾港纪事');
  assert.equal(single.seriesName, '雾港纪事');
  assert.equal(getSeriesWorldbook(wb, '原创'), null);

  // selectExemplars 应优先保证作品多样性、遵守排除正则与系列优先级
  const synthetic = new CorpusIndex({
    packConfig: {
      exemplarSeriesPriority: ['优选系列'],
      exemplarExcludePattern: '禁止样本'
    },
    treeIndex: { seriesTree: [], scenes: [] },
    scenesMap: {},
    exemplars: [
      { nodeId: 'e1', order: 1, series: '禁止系列', workTitle: '禁止样本A', arcTitle: '1', mood: 'warm', charCount: 1000, text: 'x' },
      { nodeId: 'e2', order: 2, series: '优选系列', workTitle: '作品甲', arcTitle: '1', mood: 'cold', charCount: 1000, text: 'x' },
      { nodeId: 'e3', order: 3, series: '优选系列', workTitle: '作品甲', arcTitle: '2', mood: 'warm', charCount: 1000, text: 'x' },
      { nodeId: 'e4', order: 4, series: '优选系列', workTitle: '作品乙', arcTitle: '1', mood: 'dialog', charCount: 1000, text: 'x' }
    ]
  });
  const exPicked = synthetic.selectExemplars({ series: '原创', count: 2 });
  assert.equal(exPicked.length, 2);
  assert.equal(exPicked.some((e) => e.workTitle === '禁止样本A'), false);
  assert.equal(new Set(exPicked.map((e) => e.workTitle)).size, 2);
});

test('Prompt compiler maintains byte-stable prefixHash across consecutive chapters and extracts envelopes', () => {
  const preset = JSON.parse(fs.readFileSync(path.join(ROOT, 'presets', 'gemini-fiction-v2.json'), 'utf8'));
  const commonPrefix = {
    pack_name: '测试作者包',
    worldbook_block: '系列设定固定内容',
    exemplars_block: '范文固定内容'
  };

  const c1 = compilePromptStack(preset, {
    stage: 'draft',
    vars: { ...commonPrefix, chapter_num: '1', chapter_title: '第一章', total_chapters: '3', chapter_target: '2500', plan_summary: 'p', chapter_outline: '{}', memory_block: 'm1', prev_summaries: 'none', prev_tail: '', retrieved_block: 'r1' }
  });
  const c2 = compilePromptStack(preset, {
    stage: 'draft',
    vars: { ...commonPrefix, chapter_num: '2', chapter_title: '第二章', total_chapters: '3', chapter_target: '2500', plan_summary: 'p', chapter_outline: '{}', memory_block: 'm2', prev_summaries: 's1', prev_tail: 'tail1', retrieved_block: 'r2' }
  });

  assert.equal(c1.prefixHash, c2.prefixHash);
  assert.ok(c1.stats.prefixChars > 0 && c1.stats.dynamicChars > 0);

  const rawOut = `<director_brief>\n站位确认\n</director_brief>\n\n正文第一段。\n\n正文第二段。\n<disclaimer>不应保留</disclaimer>\n<chapter_record>\n时间地点记录\n</chapter_record>`;
  const post = postProcessDraft(rawOut, preset);
  assert.equal(post.directorBrief, '站位确认');
  assert.equal(post.chapterRecord, '时间地点记录');
  assert.equal(post.prose, '正文第一段。\n\n正文第二段。');
});

test('ST preset importer parses all real community presets in _refs/presets if present', () => {
  const refsPresetsDir = path.resolve(ROOT, '..', '_refs', 'presets');
  if (!fs.existsSync(refsPresetsDir)) return;

  const files = fs.readdirSync(refsPresetsDir).filter((f) => f.endsWith('.json'));
  assert.ok(files.length > 0);

  for (const f of files) {
    const full = path.join(refsPresetsDir, f);
    const { preset, report } = importSillyTavernPreset(full);
    assert.equal(preset.version, 2);
    assert.equal(report.scaffoldAttached, true);
    assert.ok(preset.blocks.length > 0, `${f} should import >=1 prompt blocks`);
    assert.ok(report.sampling.temperature > 0);

    // 验证导入后的预设可直接编译全 5 个阶段（plan / outline / draft / polish / memory）且前缀哈希稳定
    for (const stg of ['plan', 'outline', 'draft', 'polish', 'memory']) {
      const c = compilePromptStack(preset, {
        stage: stg,
        vars: {
          pack_name: '测试包', topic: '雾夜', series: '雾港', length_tier: '短篇', series_catalog: '雾港',
          worldbook_block: 'WB_FIXED', exemplars_block: 'EX_FIXED', plan_json: '{}', retrieved_block: 'RET',
          chapter_num: '1', chapter_title: 'c1', total_chapters: '2', chapter_target: '2400', plan_summary: 'ps',
          chapter_outline: '{}', memory_block: 'mem', prev_summaries: 'prev', prev_tail: '',
          anti_slop_hits: '无', polish_focus: '润色', draft_text: '草稿正文', memory_json: '{}', chapter_text: '正文'
        }
      });
      assert.ok(c.messages.length >= 1, `${f} stage=${stg} should compile messages`);
    }
    const d1 = compilePromptStack(preset, { stage: 'draft', vars: { worldbook_block: 'WB', exemplars_block: 'EX', chapter_num: '1' } });
    const d2 = compilePromptStack(preset, { stage: 'draft', vars: { worldbook_block: 'WB', exemplars_block: 'EX', chapter_num: '2' } });
    assert.equal(d1.prefixHash, d2.prefixHash);
  }
});

test('Transactional WorkStore handles atomic writes, rollback, locked fields, and CorruptDataError', () => {
  const tmp = makeTmpDir();
  const store = new WorkStore(tmp);
  const meta = store.createWork({ packId: 'demo', topic: '测试' });

  const mem1 = applyMemoryDiff(store.loadMemory(meta.workId), {
    charactersUpsert: [{ name: '林沉', physical: '灰工装', status: '值守' }],
    chronicleAdd: [{ chapter: 1, event: '初遇' }]
  });
  mem1.characters[0].locked = true;
  store.saveMemory(meta.workId, mem1);
  store.saveMemoryCheckpoint(meta.workId, 0, mem1);

  // 尝试覆盖 locked 角色与新增第 2 章记忆
  const mem2 = applyMemoryDiff(mem1, {
    charactersUpsert: [{ name: '林沉', physical: '应该被锁住不覆盖', status: '错误覆盖' }],
    chronicleAdd: [{ chapter: 2, event: '第二章事件' }]
  });
  assert.equal(mem2.characters[0].physical, '灰工装');
  assert.equal(mem2.chronicle.length, 2);
  store.saveMemory(meta.workId, mem2);
  store.saveMemoryCheckpoint(meta.workId, 1, mem2);

  // 回滚至第 1 章结束（targetChapterIdx=1 -> 读 ch_01 检查点）
  const rolled = store.rollbackMemoryToChapter(meta.workId, 1);
  assert.equal(rolled.chronicle.length, 1);
  assert.equal(rolled.chronicle[0].event, '初遇');

  // 损坏 JSON 必须抛 CorruptDataError，不得静默伪装为空
  const badPath = path.join(store.workDir(meta.workId), 'memory', 'latest.json');
  fs.writeFileSync(badPath, '{corrupt json!!!', 'utf8');
  assert.throws(() => store.loadMemory(meta.workId), CorruptDataError);

  fs.rmSync(tmp, { recursive: true, force: true });
});

test('Transport layer: balanced JSON extraction, soft error detection, and native Gemini payload shape', () => {
  // 字符串内含花括号不应破坏提取
  const noisy = '前置解释 {"msg": "括号 } 测试", "ok": true, "arr": [1, 2]} 后置废话 {不闭合';
  const parsed = parseJSONSafe(noisy);
  assert.deepEqual(parsed, { msg: '括号 } 测试', ok: true, arr: [1, 2] });

  const defaultCfg = loadConfig(ROOT);
  assert.equal(defaultCfg.transport.provider, 'gemini-native');
  assert.match(defaultCfg.transport.baseUrl, /\/v1beta$/);

  assert.equal(
    buildGeminiEndpoint('https://example.com/', 'gemini-test', true),
    'https://example.com/v1beta/models/gemini-test:streamGenerateContent?alt=sse'
  );
  assert.equal(
    buildGeminiEndpoint('https://example.com/v1beta/openai', 'gemini-test', false),
    'https://example.com/v1beta/models/gemini-test:generateContent'
  );

  assert.equal(resolveProvider('auto', 'https://generativelanguage.googleapis.com/v1beta'), 'gemini-native');
  assert.equal(resolveProvider('auto', 'https://example.com/v1beta'), 'gemini-native');
  assert.equal(resolveProvider('auto', 'https://example.com/v1'), 'openai-compat');
  assert.equal(resolveProvider('auto', 'https://generativelanguage.googleapis.com/v1beta/openai'), 'openai-compat');
  assert.deepEqual(
    mergeUsage({ promptTokens: 100, cachedTokens: 80, thoughtTokens: 120, completionTokens: 10 }, { promptTokens: 100, cachedTokens: 0, thoughtTokens: 200, completionTokens: 50 }),
    { promptTokens: 100, cachedTokens: 80, thoughtTokens: 200, completionTokens: 50 }
  );

  const payload = buildGeminiPayload([
    { role: 'system', content: '规则A' },
    { role: 'system', content: '规则B' },
    { role: 'user', content: '写第一章' }
  ], { temperature: 1.0, thinkingLevel: 'medium', json: true });
  assert.equal(payload.systemInstruction.parts.length, 2);
  assert.equal(payload.contents[0].role, 'user');
  assert.equal(payload.generationConfig.responseMimeType, 'application/json');
  assert.equal(payload.generationConfig.thinkingConfig.thinkingLevel, 'MEDIUM');
  assert.ok(Array.isArray(payload.safetySettings) && payload.safetySettings.length === 5);
  assert.equal(payload.safetySettings[0].threshold, 'OFF');

  const defaultSafetyPayload = buildGeminiPayload([{ role: 'user', content: 'hi' }], { safetyThreshold: 'default' });
  assert.equal('safetySettings' in defaultSafetyPayload, false);

  assert.match(inspectGeminiSoftError({ promptFeedback: { blockReason: 'PROHIBITED_CONTENT' } }), /PROHIBITED/);
  assert.match(inspectOpenAISoftError('<html>502 Bad Gateway</html>', null), /HTML/);
  assert.match(inspectOpenAISoftError('blockReason: PROHIBITED_CONTENT\nblockReasonMessage: blocked', null), /PROHIBITED/);
});

test('End-to-end mock Orchestrator + CLI resume-at & --key safety', async () => {
  resetRuntimeConn();
  const tmpWorks = makeTmpDir();
  const cfg = loadConfig(ROOT);
  const store = new WorkStore(tmpWorks);
  const transport = new LLMTransport(cfg, { mock: true });
  const orch = new YuAIOrchestrator({ config: cfg, transport, workStore: store });

  const meta = orch.createWork({ packId: 'demo', topic: '雾夜灯塔守望者', series: '雾港纪事' });
  await orch.runPlan(meta.workId);
  const outRes = await orch.runOutline(meta.workId);
  assert.equal(outRes.outline.chapters.length, 3);

  for (let i = 0; i < 3; i++) {
    await orch.draftChapter(meta.workId, i, { stream: false });
  }
  await orch.polishChapter(meta.workId, 1, { stream: false });

  const ch2 = store.loadChapter(meta.workId, 1);
  assert.equal(ch2.swipes.versions.length, 2);
  store.selectSwipe(meta.workId, 1, 0);
  assert.equal(store.loadChapter(meta.workId, 1).swipes.activeIndex, 0);

  const book = orch.assembleBook(meta.workId);
  assert.equal(book.chaptersCompleted, 3);
  assert.ok(fs.existsSync(book.outPath));
  const md = fs.readFileSync(book.outPath, 'utf8');
  assert.ok(md.includes('铁门外的潮位纸带') && md.includes('油纸里的旧坐标'));

  // CLI 参数安全：--key 绝不泄露到 work 的 topic 里
  const cliOut = execFileSync(process.execPath, [
    path.join(ROOT, 'bin', 'yuai.js'),
    'generate', '--pack', 'demo', '--mock', '--key', 'SECRET_TEST_KEY_12345', '--topic', '纯净点题'
  ], { cwd: ROOT, encoding: 'utf8' });
  const matchId = cliOut.match(/创建作品:\s*(\S+)/);
  assert.ok(matchId);
  const createdWorkId = matchId[1];
  const createdMeta = JSON.parse(fs.readFileSync(path.join(cfg.worksDir, createdWorkId, 'meta.json'), 'utf8'));
  assert.equal(createdMeta.topic, '纯净点题');
  assert.equal(createdMeta.topic.includes('SECRET_TEST_KEY_12345'), false);

  // CLI --resume-at 续跑不会丢失第 1 章
  execFileSync(process.execPath, [
    path.join(ROOT, 'bin', 'yuai.js'),
    'generate', '--pack', 'demo', '--mock', '--work', createdWorkId, '--resume-at', '1'
  ], { cwd: ROOT, encoding: 'utf8' });
  const assembledCliBook = fs.readFileSync(path.join(cfg.worksDir, createdWorkId, '作品.md'), 'utf8');
  assert.ok(assembledCliBook.includes('第 1 幕') && assembledCliBook.includes('第 3 幕'));

  // 清理测试生成的临时工作目录
  fs.rmSync(tmpWorks, { recursive: true, force: true });
  fs.rmSync(path.join(cfg.worksDir, createdWorkId), { recursive: true, force: true });
  // 还原 works/index.json
  const idxFile = path.join(cfg.worksDir, 'index.json');
  if (fs.existsSync(idxFile)) {
    const arr = JSON.parse(fs.readFileSync(idxFile, 'utf8')).filter((x) => x.workId !== createdWorkId);
    fs.writeFileSync(idxFile, JSON.stringify(arr, null, 2) + '\n', 'utf8');
  }
});

test('Quality diagnostics meta-leak detection & WorkStore savePlan/deleteWork', () => {
  const diag = diagnoseProse('林沉走过甲板，这也是大纲里说好明天要换新锁的地方。');
  assert.equal(diag.hasMetaLeak, true);
  assert.ok(diag.metaLeakSamples.includes('大纲里说好'));

  const tmp = makeTmpDir();
  const store = new WorkStore(tmp);
  const meta = store.createWork({ packId: 'demo', topic: '原始标题' });
  const saved = store.savePlan(meta.workId, { title: '', series: '雾港纪事' });
  assert.equal(saved.title, '原始标题');

  const del = store.deleteWork(meta.workId);
  assert.equal(del.deleted, true);
  assert.equal(store.listWorks().some((w) => w.workId === meta.workId), false);
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('HTTP Studio integration: workflow, SSE stream, manual edit, swipe, ST import, export & delete', async () => {
  resetRuntimeConn();
  const tmpRoot = makeTmpDir('yuai-http-');
  fs.cpSync(path.join(ROOT, 'config.example.json'), path.join(tmpRoot, 'config.example.json'));
  fs.cpSync(path.join(ROOT, 'presets'), path.join(tmpRoot, 'presets'), { recursive: true });
  fs.cpSync(path.join(ROOT, 'packs', 'demo'), path.join(tmpRoot, 'packs', 'demo'), { recursive: true });
  fs.cpSync(path.join(ROOT, 'web'), path.join(tmpRoot, 'web'), { recursive: true });

  const { server } = createAppServer({ rootDir: tmpRoot, mockDefault: true });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  const base = `http://127.0.0.1:${addr.port}`;

  try {
    // 静态页面与构建产物 web/dist 托管校验
    const homeResp = await fetch(`${base}/`);
    assert.equal(homeResp.status, 200);
    const homeHtml = await homeResp.text();
    assert.ok(homeHtml.includes('<title>YuAI</title>'));
    const assetMatch = homeHtml.match(/\/assets\/[^"']+\.(?:js|css)/g) || [];
    assert.ok(assetMatch.length >= 2, 'should reference built JS & CSS assets');
    for (const assetPath of assetMatch) {
      const aResp = await fetch(`${base}${assetPath}`);
      assert.equal(aResp.status, 200);
    }

    const statusRes = await (await fetch(`${base}/api/status`)).json();
    assert.equal(statusRes.success, true);
    assert.equal(statusRes.data.provider, 'gemini-native');

    const prevKey = process.env.GEMINI_API_KEY;
    delete process.env.GEMINI_API_KEY;
    const modelsNoKey = await (await fetch(`${base}/api/models`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({})
    })).json();
    if (prevKey !== undefined) process.env.GEMINI_API_KEY = prevKey;
    assert.equal(modelsNoKey.success, false);
    assert.match(modelsNoKey.error, /API Key/);

    const workRes = await (await fetch(`${base}/api/works`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ packId: 'demo', topic: '海港灯塔测试', series: '雾港纪事' })
    })).json();
    const workId = workRes.data.workId;
    assert.ok(workId);

    const planRes = await (await fetch(`${base}/api/works/${encodeURIComponent(workId)}/plan`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mock: true })
    })).json();
    assert.equal(planRes.success, true);

    // PUT plan 持久化内联修改
    const editedPlan = { ...planRes.data.plan, title: '修订策划标题' };
    const putPlan = await (await fetch(`${base}/api/works/${encodeURIComponent(workId)}/plan`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ plan: editedPlan })
    })).json();
    assert.equal(putPlan.success, true);
    assert.equal(putPlan.data.title, '修订策划标题');

    const outRes = await (await fetch(`${base}/api/works/${encodeURIComponent(workId)}/outline`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mock: true })
    })).json();
    assert.equal(outRes.data.outline.chapters.length, 3);

    // PUT outline
    outRes.data.outline.chapters[0].title = '修订后的第一章';
    const putOut = await (await fetch(`${base}/api/works/${encodeURIComponent(workId)}/outline`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ outline: outRes.data.outline })
    })).json();
    assert.equal(putOut.success, true);

    // SSE draft
    const sseResp = await fetch(`${base}/api/works/${encodeURIComponent(workId)}/chapters/0/draft?stream=1`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mock: true, stream: true })
    });
    const sseText = await sseResp.text();
    assert.ok(sseText.includes('event: chunk') && sseText.includes('event: done'));

    // Manual edit
    const editRes = await (await fetch(`${base}/api/works/${encodeURIComponent(workId)}/chapters/0`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ prose: '手动修订的正文第一段。\n\n海雾慢慢散开。' })
    })).json();
    assert.equal(editRes.data.meta.model, 'manual-edit');
    assert.equal(editRes.data.swipes.versions.length, 2);

    // Polish + Swipe back
    const polRes = await (await fetch(`${base}/api/works/${encodeURIComponent(workId)}/chapters/0/polish`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mock: true })
    })).json();
    assert.equal(polRes.data.swipes.versions.length, 3);

    // Book download
    const dlResp = await fetch(`${base}/api/works/${encodeURIComponent(workId)}/book?download=1&assemble=1`);
    const dlText = await dlResp.text();
    assert.ok(dlText.includes('修订后的第一章'));

    // Import ST preset endpoint
    const impRes = await (await fetch(`${base}/api/presets/import`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'mini-st',
        rawPreset: {
          temperature: 0.9,
          prompts: [{ identifier: 'r1', name: 'Rule1', role: 'system', enabled: true, content: '保持小说质感。' }],
          prompt_order: [{ character_id: 100001, order: [{ identifier: 'r1', enabled: true }] }]
        }
      })
    })).json();
    assert.equal(impRes.data.report.scaffoldAttached, true);

    // Delete work
    const delRes = await (await fetch(`${base}/api/works/${encodeURIComponent(workId)}`, { method: 'DELETE' })).json();
    assert.equal(delRes.data.deleted, true);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('Launcher config persistence, .env.local key save/delete, port detection, and custom startServer', async () => {
  resetRuntimeConn();
  const tmpRoot = makeTmpDir('yuai-launcher-');
  fs.cpSync(path.join(ROOT, 'config.example.json'), path.join(tmpRoot, 'config.example.json'));
  fs.cpSync(path.join(ROOT, 'presets'), path.join(tmpRoot, 'presets'), { recursive: true });
  fs.cpSync(path.join(ROOT, 'packs', 'demo'), path.join(tmpRoot, 'packs', 'demo'), { recursive: true });

  const prevEnv = process.env.GEMINI_API_KEY;
  delete process.env.GEMINI_API_KEY;

  try {
    // 1. saveLocalConfig 必须剥离任何 apiKey 字段
    saveLocalConfig(tmpRoot, {
      port: 44555,
      host: '127.0.0.1',
      mockDefault: true,
      transport: { apiKey: 'SHOULD_NOT_BE_WRITTEN', safetyThreshold: 'BLOCK_NONE' }
    });
    const localJsonText = fs.readFileSync(path.join(tmpRoot, 'config.local.json'), 'utf8');
    assert.equal(localJsonText.includes('SHOULD_NOT_BE_WRITTEN'), false);
    const loaded = loadConfig(tmpRoot);
    assert.equal(loaded.port, 44555);
    assert.equal(loaded.mockDefault, true);
    assert.equal(loaded.transport.safetyThreshold, 'BLOCK_NONE');

    // 2. .env.local Key 写入、遮罩读取与彻底删除
    saveLocalApiKey(tmpRoot, 'DUMMY_KEY_TEST_123456');
    const pubWithKey = getPublicConn(tmpRoot);
    assert.equal(pubWithKey.keyConfigured, true);
    assert.equal(pubWithKey.apiKeySource, 'local-file');
    assert.equal(pubWithKey.apiKeyMasked, maskSecret('DUMMY_KEY_TEST_123456'));

    const delKeyRes = deleteLocalApiKey(tmpRoot);
    assert.equal(delKeyRes.deleted, true);
    assert.equal(fs.existsSync(path.join(tmpRoot, '.env.local')), false);
    assert.equal(getPublicConn(tmpRoot).keyConfigured, false);

    resetLocalConfig(tmpRoot);
    assert.equal(fs.existsSync(path.join(tmpRoot, 'config.local.json')), false);

    // 3. 端口占用检测与顺延查找
    const blocker = net.createServer();
    await new Promise((r) => blocker.listen(0, '127.0.0.1', r));
    const busyPort = blocker.address().port;
    try {
      assert.equal(await isPortAvailable(busyPort, '127.0.0.1'), false);
      const nextFree = await findAvailablePort(busyPort, '127.0.0.1', 10);
      assert.ok(nextFree && nextFree !== busyPort);
    } finally {
      await new Promise((r) => blocker.close(r));
    }

    // 4. startServer 尊重 mockDefault 与自定义端口
    const started = await startServer({ rootDir: tmpRoot, host: '127.0.0.1', port: 0, mockDefault: true });
    try {
      const st = await (await fetch(`${started.url}/api/status`)).json();
      assert.equal(st.data.mockDefault, true);
    } finally {
      await new Promise((r) => started.server.close(r));
    }

    // 5. launcher CLI --help 正常退出，且 Windows 启动YuAI.bat 必须严格 CRLF 并可由 cmd.exe 执行
    const helpOut = execFileSync(process.execPath, [path.join(ROOT, 'bin', 'launcher.js'), '--help'], { encoding: 'utf8' });
    assert.ok(helpOut.includes('YuAI v2 前置启动器'));

    const batPath = path.join(ROOT, '启动YuAI.bat');
    const batRaw = fs.readFileSync(batPath, 'utf8');
    assert.ok(batRaw.includes('\r\n'));
    assert.equal(/(?<!\r)\n/.test(batRaw), false);
    if (process.platform === 'win32') {
      const batOut = execFileSync('cmd.exe', ['/c', batPath, '--help'], { encoding: 'utf8' });
      assert.ok(batOut.includes('前置启动器'));
    }
  } finally {
    if (prevEnv !== undefined) process.env.GEMINI_API_KEY = prevEnv;
    else delete process.env.GEMINI_API_KEY;
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('Whole-work selector, compact/locked memory formatters, explicit cache payload, and StreamingChapterParser', () => {
  // 1. selectWholeWorks 保持完整作品阅读顺序并遵守排除正则与容量上限
  const synIdx = new CorpusIndex({
    packConfig: { exemplarSeriesPriority: ['主线系列'], exemplarExcludePattern: '屏蔽作品' },
    treeIndex: {
      scenes: [
        { nodeId: 's1', order: 2, series: '主线系列', workTitle: '作品一', arcTitle: '下', charCount: 40 },
        { nodeId: 's0', order: 1, series: '主线系列', workTitle: '作品一', arcTitle: '上', charCount: 40 },
        { nodeId: 's2', order: 3, series: '杂项', workTitle: '屏蔽作品', arcTitle: '全', charCount: 50 },
        { nodeId: 's3', order: 4, series: '支线', workTitle: '作品二', arcTitle: '全', charCount: 40 }
      ]
    },
    scenesMap: {
      s0: '第一段上篇内容。'.repeat(40),
      s1: '第二段下篇内容。'.repeat(40),
      s2: '禁忌文本不应被选中。'.repeat(40),
      s3: '支线完整内容。'.repeat(40)
    }
  });

  const whole = synIdx.selectWholeWorks({ series: '原创', maxChars: 2500 });
  assert.ok(whole.works.length >= 1);
  assert.equal(whole.works[0].workTitle, '作品一');
  assert.ok(whole.works[0].text.indexOf('第一段上篇') < whole.works[0].text.indexOf('第二段下篇'));
  assert.equal(whole.works.some((w) => w.workTitle === '屏蔽作品'), false);

  // 2. formatMemoryForPrompt compact & formatLockedOverridesForPrompt
  const mem = {
    worldAnchor: { date: '第一夜', time: '22:00', location: '灯塔', activeCast: ['林沉'] },
    characters: [
      { name: '林沉', physical: '灰工装', personality: '寡言', status: '值守', locked: true },
      { name: '苏澄', physical: '雨衣', personality: '冷静', status: '离线', locked: false }
    ],
    relationships: [
      { from: '林沉', to: '苏澄', relation: '搭档', attitude: '戒备', locked: false },
      { from: '旁人A', to: '旁人B', relation: '无关', attitude: '中立', locked: false }
    ],
    openThreads: [
      { id: 't1', summary: '未解暗门', status: 'open', locked: true },
      { id: 't2', summary: '已完结线索', status: 'resolved', locked: false }
    ],
    chronicle: [
      { chapter: 1, event: 'e1' }, { chapter: 2, event: 'e2' }, { chapter: 3, event: 'e3' }, { chapter: 4, event: 'e4' }
    ],
    items: [{ name: '扳手', owner: '林沉', location: '腰间', note: '', locked: false }]
  };
  const compactText = formatMemoryForPrompt(mem, { compact: true });
  assert.equal(compactText.includes('旁人A -> 旁人B'), false);
  assert.equal(compactText.includes('已完结线索'), false);
  assert.equal(compactText.includes('第1章: e1'), false);
  assert.equal(compactText.includes('第4章: e4'), true);

  const lockedText = formatLockedOverridesForPrompt(mem);
  assert.ok(lockedText.includes('林沉'));
  assert.ok(lockedText.includes('未解暗门'));
  assert.equal(lockedText.includes('苏澄'), false);

  // 2b. applyMemoryDiff 兼容模型别名字段（type/desc/summary/string chronicle）
  const aliased = applyMemoryDiff(null, {
    relationshipsUpsert: [{ from: '甲', to: '乙', type: '主仆', stance: '克制信任' }],
    openThreadsUpsert: [{ id: 'th1', desc: '旧表线索' }],
    chronicleAdd: ['第一章：甲乙碰头']
  });
  assert.equal(aliased.relationships[0].relation, '主仆');
  assert.equal(aliased.relationships[0].attitude, '克制信任');
  assert.equal(aliased.openThreads[0].summary, '旧表线索');
  assert.equal(aliased.openThreads[0].status, 'open');
  assert.equal(aliased.chronicle[0].event, '第一章：甲乙碰头');

  // 3. buildGeminiPayload 与 explicit cachedContentName
  const cachedPayload = buildGeminiPayload([
    { role: 'system', content: '很长的系统前缀' },
    { role: 'user', content: '写一章' }
  ], { cachedContentName: 'cachedContents/abc123' });
  assert.equal(cachedPayload.cachedContent, 'cachedContents/abc123');
  assert.equal(cachedPayload.systemInstruction, undefined);
  assert.equal(cachedPayload.contents[0].parts[0].text, '写一章');

  // 4. StreamingChapterParser 逐章即时触发 + parseArcBatchOutput 剥离 <state_patch>
  const completed = [];
  const parser = new StreamingChapterParser({ onChapterComplete: (item) => completed.push(item) });
  parser.push('<chapter idx="1" title="A">第一章正文。');
  assert.equal(completed.length, 0);
  parser.push('</chapter>\n<chapter idx="2" title="B">第二章');
  assert.equal(completed.length, 1);
  assert.equal(completed[0].chapterIdx, 0);
  parser.push('正文。</chapter>\n<state_patch>{"chronicleAdd":[{"chapter":1,"event":"ok"}]}</state_patch>');
  assert.equal(completed.length, 2);

  const parsedBatch = parseArcBatchOutput(parser.getBuffer());
  assert.equal(parsedBatch.chapters.length, 2);
  assert.ok(parsedBatch.statePatchRaw.includes('chronicleAdd'));
  assert.ok(UPLOAD_BUDGETS.standard.maxCorpusChars > UPLOAD_BUDGETS.compact.maxCorpusChars);
});

test('Dual billing modes (per-request E2E & mid-stream partial rescue + per-token trimming & span-polish) and HTTP routes', async () => {
  resetRuntimeConn();
  const tmpRoot = makeTmpDir('yuai-billing-');
  fs.cpSync(path.join(ROOT, 'config.example.json'), path.join(tmpRoot, 'config.example.json'));
  fs.cpSync(path.join(ROOT, 'presets'), path.join(tmpRoot, 'presets'), { recursive: true });
  fs.cpSync(path.join(ROOT, 'packs', 'demo'), path.join(tmpRoot, 'packs', 'demo'), { recursive: true });

  try {
    // 1. per-request 全书蓝图 + 按幕连写：3章短篇只需 2 次调用，0 独立 memory 请求
    const cfgReq = loadConfig(tmpRoot);
    cfgReq.billingMode = 'per-request';
    cfgReq.uploadBudget = 'standard';
    const wsReq = new WorkStore(cfgReq.worksDir);
    const tReq = new LLMTransport(cfgReq, { mock: true });
    const orchReq = new YuAIOrchestrator({ config: cfgReq, transport: tReq, workStore: wsReq });

    const wMeta = orchReq.createWork({ packId: 'demo', topic: '按次连写测试', series: '雾港纪事', lengthTier: '短篇' });
    const bp = await orchReq.runBlueprint(wMeta.workId);
    assert.equal(bp.outline.chapters.length, 3);
    assert.equal(bp.arcBatches.length, 1);

    const streamedSaved = [];
    const batchRes = await orchReq.draftArcBatch(wMeta.workId, bp.arcBatches[0], {
      onChapterSaved: (ev) => streamedSaved.push(ev.chapterIndex)
    });
    assert.deepEqual(batchRes.savedIndices, [0, 1, 2]);
    assert.deepEqual(streamedSaved, [0, 1, 2]);

    const reqCalls = tReq.telemetry.list(20);
    assert.equal(reqCalls.length, 2);
    assert.equal(reqCalls.some((c) => c.stage === 'memory'), false);
    const workSaved = wsReq.getWork(wMeta.workId);
    assert.equal(workSaved.meta.chaptersCompleted, 3);
    assert.ok(workSaved.memory.chronicle.length >= 3);

    // 2. 模拟按幕连写中途在第1章之后断流：已闭环第1章必须保留入库！
    const wPartial = orchReq.createWork({ packId: 'demo', topic: '断流保底测试', series: '雾港纪事' });
    wsReq.savePlan(wPartial.workId, bp.plan);
    wsReq.saveOutline(wPartial.workId, { chapters: bp.outline.chapters.slice(0, 2) });
    const failingTransport = new LLMTransport(cfgReq, { mock: true });
    failingTransport.chat = async (msgs, opts = {}) => {
      if (opts.onChunk) {
        opts.onChunk('<chapter idx="1" title="甲">已完整写完的第一章正文内容，达到保存长度。</chapter>\n<chapter idx="2">残缺', false);
      }
      const err = new Error('模拟中途断流');
      err.partialText = '<chapter idx="1" title="甲">已完整写完的第一章正文内容，达到保存长度。</chapter>';
      throw err;
    };
    const orchFail = new YuAIOrchestrator({ config: cfgReq, transport: failingTransport, workStore: wsReq });
    await assert.rejects(() => orchFail.draftArcBatch(wPartial.workId, [0, 1], { _isRescue: true }), /模拟中途断流/);
    const ch0OnDisk = wsReq.loadChapter(wPartial.workId, 0);
    assert.ok(ch0OnDisk.prose.includes('已完整写完的第一章正文内容'));

    // 3. per-token 模式：检索命中截断 <= 1400、紧凑记忆与局部段落 Span Polish + 零命中跳过
    const cfgTok = loadConfig(tmpRoot);
    cfgTok.billingMode = 'per-token';
    const wsTok = new WorkStore(cfgTok.worksDir);
    let capturedDraftUserMsg = '';
    const tTok = new LLMTransport(cfgTok, { mock: true });
    const origChat = tTok.chat.bind(tTok);
    tTok.chat = async (msgs, opts = {}) => {
      if (opts.stage === 'draft') {
        capturedDraftUserMsg = msgs.filter((m) => m.role === 'user').map((m) => m.content).join('\n');
      }
      return origChat(msgs, opts);
    };
    const orchTok = new YuAIOrchestrator({ config: cfgTok, transport: tTok, workStore: wsTok });
    const wTok = orchTok.createWork({ packId: 'demo', topic: '按量模式测试', series: '雾港纪事' });
    wsTok.savePlan(wTok.workId, bp.plan);
    wsTok.saveOutline(wTok.workId, { chapters: bp.outline.chapters.slice(0, 2) });
    await orchTok.draftChapter(wTok.workId, 0, { stream: true });
    assert.ok(capturedDraftUserMsg.length > 0);

    // 写入带一条命中 anti-slop 的段落，验证 spanPolish 只替换命中段并跳过零命中章节
    orchTok.saveManualChapter(wTok.workId, 0, '第一段完全正常。\n\n他仿佛失去知觉，站在原地。\n\n第三段也完全正常。');
    const spRes = await orchTok.polishChapter(wTok.workId, 0);
    assert.equal(spRes.spanPolish, true);
    assert.equal(spRes.replacedCount, 1);
    assert.ok(spRes.prose.includes('他的指节搭在冰凉的铁栏上收紧了几分'));
    assert.ok(spRes.prose.includes('第一段完全正常。'));

    const beforeSkipCalls = tTok.telemetry.list(50).length;
    const spSkip = await orchTok.polishChapter(wTok.workId, 0);
    assert.equal(spSkip.skipped, true);
    assert.equal(tTok.telemetry.list(50).length, beforeSkipCalls);

    // 4. HTTP 集成验证 /api/settings billingMode 回显、/api/works/:id/blueprint 与 /api/works/:id/arc-batch SSE
    const started = await startServer({ rootDir: tmpRoot, host: '127.0.0.1', port: 0, mockDefault: true });
    try {
      await fetch(`${started.url}/api/settings`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ billingMode: 'per-request', uploadBudget: 'deep' })
      });
      const stJson = await (await fetch(`${started.url}/api/status`)).json();
      assert.equal(stJson.data.billingMode, 'per-request');
      assert.equal(stJson.data.uploadBudget, 'deep');

      const cw = await (await fetch(`${started.url}/api/works`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ packId: 'demo', topic: 'HTTP按次流测试', series: '雾港纪事' })
      })).json();
      const wid = cw.data.workId;

      const bpHttp = await (await fetch(`${started.url}/api/works/${encodeURIComponent(wid)}/blueprint`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mock: true, billingMode: 'per-request' })
      })).json();
      assert.equal(bpHttp.success, true);
      assert.equal(bpHttp.data.outline.chapters.length, 3);

      const abSse = await fetch(`${started.url}/api/works/${encodeURIComponent(wid)}/arc-batch?stream=1`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mock: true, stream: true, chapterIndices: [0, 1, 2], billingMode: 'per-request' })
      });
      const abText = await abSse.text();
      assert.ok(abText.includes('event: chapter_saved'));
      assert.ok(abText.includes('event: done'));

      // 5. 档位快照 & 无密钥导出导入 HTTP 集成
      const snapPost = await (await fetch(`${started.url}/api/profiles`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: '4N测试档',
          settings: { proseModel: 'pg-gemini-4-neon', billingMode: 'per-request', apiKey: 'LEAK_FORBIDDEN' }
        })
      })).json();
      assert.equal(snapPost.success, true);
      assert.equal(JSON.stringify(snapPost.data).includes('LEAK_FORBIDDEN'), false);

      const expJson = await (await fetch(`${started.url}/api/settings/export`)).json();
      assert.equal(expJson.success, true);
      assert.equal(expJson.data.transport.apiKey, undefined);
      assert.equal(expJson.data.profiles.aux.apiKey, undefined);
      assert.equal(expJson.data.profiles.aux.auxApiKey, undefined);

      const impJson = await (await fetch(`${started.url}/api/settings/import`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          config: { billingMode: 'per-token', uploadBudget: 'compact', transport: { apiKey: 'MUST_STRIP' } }
        })
      })).json();
      assert.equal(impJson.success, true);
      assert.equal(impJson.data.billingMode, 'per-token');

      const profList = await (await fetch(`${started.url}/api/profiles`)).json();
      const firstId = profList.data[0].id;
      const profDel = await (await fetch(`${started.url}/api/profiles/${encodeURIComponent(firstId)}`, { method: 'DELETE' })).json();
      assert.equal(profDel.data.deleted, true);
    } finally {
      await new Promise((r) => started.server.close(r));
    }
  } finally {
    resetRuntimeConn();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('Model guardrails, aux independent endpoint/key, topic-ranked whole works, and HTTP-200 MAX_TOKENS continuation', async () => {
  resetRuntimeConn();
  const tmpRoot = makeTmpDir('yuai-eng-');
  fs.cpSync(path.join(ROOT, 'config.example.json'), path.join(tmpRoot, 'config.example.json'));
  fs.cpSync(path.join(ROOT, 'presets'), path.join(tmpRoot, 'presets'), { recursive: true });
  fs.cpSync(path.join(ROOT, 'packs', 'demo'), path.join(tmpRoot, 'packs', 'demo'), { recursive: true });

  try {
    // 1. normalizeModelParams: 4N / 4H 拦截 MINIMAL -> low，Flash 保留 minimal，maxOutputTokens 限幅
    const p4n = normalizeModelParams('pg-gemini-4-neon', { thinkingLevel: 'minimal', maxOutputTokens: 999999 });
    assert.equal(p4n.thinkingLevel, 'low');
    assert.equal(p4n.maxOutputTokens, 65536);

    const p4h = normalizeModelParams('pg-gemini-4-hydrogen', { thinkingLevel: 'MINIMAL', maxOutputTokens: 100 });
    assert.equal(p4h.thinkingLevel, 'low');
    assert.equal(p4h.maxOutputTokens, 256);

    const pFlash = normalizeModelParams('pg-gemini-3.8-flash', { thinkingLevel: 'minimal' });
    assert.equal(pFlash.thinkingLevel, 'minimal');

    // 2. Aux 独立端点 / 密钥隔离与无密钥导出
    setRuntimeConn({
      provider: 'gemini-native',
      baseUrl: 'https://main.example.com/v1beta',
      apiKey: 'MAIN_SECRET_KEY',
      auxProvider: 'openai-compat',
      auxBaseUrl: 'https://aux.example.com/v1',
      auxApiKey: 'AUX_SECRET_KEY'
    });
    const cfg = loadConfig(tmpRoot);
    const tAux = new LLMTransport(cfg, { mock: true });
    const auxCfg = tAux._profileConfig('aux');
    const proseCfg = tAux._profileConfig('prose');
    assert.equal(proseCfg.baseUrl, 'https://main.example.com/v1beta');
    assert.equal(auxCfg.provider, 'openai-compat');
    assert.equal(auxCfg.baseUrl, 'https://aux.example.com/v1');
    assert.equal(auxCfg.apiKey, 'AUX_SECRET_KEY');

    const exported = exportPortableConfig(tmpRoot);
    const expStr = JSON.stringify(exported);
    assert.equal(expStr.includes('MAIN_SECRET_KEY'), false);
    assert.equal(expStr.includes('AUX_SECRET_KEY'), false);
    const snap = saveProfileSnapshot(tmpRoot, { name: '独立Aux快照', settings: { auxBaseUrl: 'https://aux.example.com/v1', auxApiKey: 'DROP_ME' } });
    assert.equal(JSON.stringify(snap).includes('DROP_ME'), false);
    assert.equal(listSavedProfiles(tmpRoot).length, 1);
    deleteProfileSnapshot(tmpRoot, snap.saved.id);
    importPortableConfig(tmpRoot, { uploadBudget: 'deep', profiles: { aux: { apiKey: 'IGNORED' } } });
    assert.equal(getPublicConn(tmpRoot).uploadBudget, 'deep');

    // 3. selectWholeWorks topic 相关度排序 + maxWorks + alwaysApplyExclude
    const synIdx = new CorpusIndex({
      packConfig: { exemplarExcludePattern: '外传高敏' },
      treeIndex: {
        scenes: [
          { nodeId: 'a1', order: 1, series: '系列甲', workTitle: '早春日常', arcTitle: '1', charCount: 40 },
          { nodeId: 'a2', order: 2, series: '系列甲', workTitle: '灯塔底舱夜巡', arcTitle: '1', charCount: 40 },
          { nodeId: 'a3', order: 3, series: '系列甲', workTitle: '外传高敏篇', arcTitle: '1', charCount: 40 }
        ]
      },
      scenesMap: {
        a1: '庭院阳光很暖，桌上有茶杯。',
        a2: '防波堤底舱与黄铜扳手的冷风夜巡。',
        a3: '外传高敏不应出现在启用排除时。'
      }
    });
    const ranked = synIdx.selectWholeWorks({
      series: '系列甲',
      topic: '防波堤底舱黄铜扳手夜巡',
      maxChars: 5000,
      maxWorks: 1,
      alwaysApplyExclude: true
    });
    assert.equal(ranked.works.length, 1);
    assert.equal(ranked.works[0].workTitle, '灯塔底舱夜巡');

    // 4. draftArcBatch HTTP-200 MAX_TOKENS 断章自动续写（保底已闭合第1章 + 补全半截第2章）+ Telemetry TTFT/thoughtRatio
    resetRuntimeConn();
    const cfgMax = loadConfig(tmpRoot);
    const wsMax = new WorkStore(cfgMax.worksDir);
    const tMax = new LLMTransport(cfgMax, { mock: true });
    let batchCalls = 0;
    const origChat = tMax.chat.bind(tMax);
    tMax.chat = async (msgs, opts = {}) => {
      if (opts.stage === 'arc-batch') {
        batchCalls += 1;
        const partialTxt = '<chapter idx="1" title="一">第一章完整正文内容，逻辑严密。</chapter>\n<chapter idx="2" title="二">第二章被截断在半路，突然风声停在';
        if (opts.onChunk) opts.onChunk(partialTxt, false);
        tMax.telemetry.record({
          traffic: 'prose', stage: 'arc-batch', provider: 'mock', model: 'mock',
          promptTokens: 500, thoughtTokens: 100, completionTokens: 300, ttftMs: 42, finishReason: 'MAX_TOKENS', latencyMs: 500, ok: true
        });
        return { text: partialTxt, thoughts: '', usage: { promptTokens: 500, thoughtTokens: 100, completionTokens: 300 }, finishReason: 'MAX_TOKENS', ttftMs: 42 };
      }
      if (opts.stage === 'arc-batch-rescue') {
        batchCalls += 1;
        const tailTxt = '铁门缝隙前，苏澄推开了门。</chapter>\n<state_patch>{"chronicleAdd":[{"chapter":2,"event":"完成续写"}]}</state_patch>';
        return { text: tailTxt, thoughts: '', usage: { promptTokens: 200, thoughtTokens: 20, completionTokens: 80 }, finishReason: 'STOP', ttftMs: 15 };
      }
      return origChat(msgs, opts);
    };

    const orchMax = new YuAIOrchestrator({ config: cfgMax, transport: tMax, workStore: wsMax });
    const wMax = orchMax.createWork({ packId: 'demo', topic: '抗截断测试', series: '雾港纪事' });
    const bpMock = await orchMax.runBlueprint(wMax.workId);
    wsMax.saveOutline(wMax.workId, { chapters: bpMock.outline.chapters.slice(0, 2) });
    const arcRes = await orchMax.draftArcBatch(wMax.workId, [0, 1], { stream: true });
    assert.equal(batchCalls, 2);
    assert.equal(arcRes.rescued, true);
    assert.deepEqual(arcRes.savedIndices, [0, 1]);
    assert.ok(wsMax.loadChapter(wMax.workId, 1).prose.includes('第二章被截断在半路'));
    assert.ok(wsMax.loadChapter(wMax.workId, 1).prose.includes('苏澄推开了门'));

    const latestTel = tMax.telemetry.list(10).find((e) => e.finishReason === 'MAX_TOKENS');
    assert.ok(latestTel);
    assert.equal(latestTel.ttftMs, 42);
    assert.equal(latestTel.thoughtRatio, 0.25);
  } finally {
    resetRuntimeConn();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('Release bundler stages clean open-core and portable full editions without touching source', () => {
  const tmpStage = makeTmpDir('yuai-stage-');
  const tmpRepo = makeTmpDir('yuai-fakerepo-');
  try {
    // 1. 直接对当前仓库打包 open-core 验证洁净度
    const ocRoot = stageRelease({ rootDir: ROOT, stageDir: path.join(tmpStage, 'oc'), mode: 'open-core' });
    assert.equal(fs.existsSync(path.join(ocRoot, 'web', 'dist', 'index.html')), true);
    assert.equal(fs.existsSync(path.join(ocRoot, 'web-src', 'package.json')), true);
    assert.equal(fs.existsSync(path.join(ocRoot, 'web-src', 'node_modules')), false);
    assert.equal(fs.existsSync(path.join(ocRoot, '.git')), false);
    assert.equal(fs.existsSync(path.join(ocRoot, 'ab-out')), false);
    assert.equal(fs.existsSync(path.join(ocRoot, '.env.local')), false);
    const ocPacks = fs.readdirSync(path.join(ocRoot, 'packs'));
    assert.deepEqual(ocPacks, ['demo']);
    const ocCfg = JSON.parse(fs.readFileSync(path.join(ocRoot, 'config.example.json'), 'utf8'));
    assert.equal(ocCfg.defaultPack, 'demo');

    // 2. 用合成仓库测试 mode='full' 自动收拢外置语料并切换 defaultPack，且不动源目录
    fs.cpSync(path.join(ROOT, 'package.json'), path.join(tmpRepo, 'package.json'));
    fs.cpSync(path.join(ROOT, 'config.example.json'), path.join(tmpRepo, 'config.example.json'));
    fs.cpSync(path.join(ROOT, 'packs', 'demo'), path.join(tmpRepo, 'packs', 'demo'), { recursive: true });
    fs.mkdirSync(path.join(tmpRepo, 'external-corpus'), { recursive: true });
    fs.writeFileSync(path.join(tmpRepo, 'external-corpus', 'story1.txt'), '雾夜里的旧灯塔正微弱闪烁。'.repeat(5), 'utf8');
    fs.mkdirSync(path.join(tmpRepo, 'packs', 'custom'), { recursive: true });
    fs.writeFileSync(path.join(tmpRepo, 'packs', 'custom', 'pack.json'), JSON.stringify({
      id: 'custom',
      name: '合成作者包',
      corpusDir: '../../external-corpus'
    }), 'utf8');

    const fullRoot = stageRelease({ rootDir: tmpRepo, stageDir: path.join(tmpStage, 'full'), mode: 'full', fullPack: 'custom' });
    const stagedPackJson = JSON.parse(fs.readFileSync(path.join(fullRoot, 'packs', 'custom', 'pack.json'), 'utf8'));
    assert.equal(stagedPackJson.corpusDir, 'corpus');
    assert.equal(fs.existsSync(path.join(fullRoot, 'packs', 'custom', 'corpus', 'story1.txt')), true);
    const fullCfg = JSON.parse(fs.readFileSync(path.join(fullRoot, 'config.example.json'), 'utf8'));
    assert.equal(fullCfg.defaultPack, 'custom');
    // 确认源目录未被改写
    const origPackJson = JSON.parse(fs.readFileSync(path.join(tmpRepo, 'packs', 'custom', 'pack.json'), 'utf8'));
    assert.equal(origPackJson.corpusDir, '../../external-corpus');
  } finally {
    fs.rmSync(tmpStage, { recursive: true, force: true });
    fs.rmSync(tmpRepo, { recursive: true, force: true });
  }
});
