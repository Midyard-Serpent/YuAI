'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const { URL } = require('url');
const {
  DEFAULT_ROOT,
  loadConfig,
  setRuntimeConn,
  getPublicConn,
  listSavedProfiles,
  saveProfileSnapshot,
  deleteProfileSnapshot,
  exportPortableConfig,
  importPortableConfig
} = require('../config');
const { LLMTransport } = require('../transport');
const { WorkStore } = require('../memory/store');
const { YuAIOrchestrator } = require('../engine/orchestrator');
const { importSillyTavernPreset } = require('../prompt/st-importer');
const { fetchEndpointModels } = require('../launcher/preflight');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.json': 'application/json; charset=utf-8',
  '.woff2': 'font/woff2'
};

function serveStaticFromDist(res, distDir, reqPath) {
  const rootAbs = path.resolve(distDir);
  if (!fs.existsSync(path.join(rootAbs, 'index.html'))) return false;
  const rel = reqPath === '/' ? 'index.html' : reqPath.replace(/^\/+/, '');
  const resolved = path.resolve(rootAbs, rel);
  if (resolved !== rootAbs && !resolved.startsWith(rootAbs + path.sep)) return false;
  if (!fs.existsSync(resolved) || fs.statSync(resolved).isDirectory()) return false;
  const ext = path.extname(resolved).toLowerCase();
  const buf = fs.readFileSync(resolved);
  res.writeHead(200, {
    'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
    'Content-Length': buf.length
  });
  res.end(buf);
  return true;
}

const MAX_BODY = 10 * 1024 * 1024;

function sendJson(res, status, payload) {
  const data = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(data)
  });
  res.end(data);
}

function sendHtml(res, filePath) {
  if (!fs.existsSync(filePath)) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('web/index.html not found');
    return;
  }
  const buf = fs.readFileSync(filePath);
  res.writeHead(200, {
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Length': buf.length
  });
  res.end(buf);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) {
        reject(new Error('请求体超过 10MB 限制'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error('请求体不是合法 JSON'));
      }
    });
    req.on('error', reject);
  });
}

function writeSse(res, event, data) {
  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

function listPresetFiles(rootDir) {
  const dir = path.join(rootDir, 'presets');
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir)
    .filter((f) => f.endsWith('.json'))
    .map((f) => {
      const full = path.join(dir, f);
      let name = f;
      try {
        const parsed = JSON.parse(fs.readFileSync(full, 'utf8'));
        if (parsed.name) name = parsed.name;
      } catch {}
      return { id: f, name, path: `presets/${f}` };
    });
}

async function handleStreamOrJsonAction(req, res, reqUrl, runnerFn) {
  const body = await readJsonBody(req);
  const wantStream = reqUrl.searchParams.get('stream') === '1' || body.stream === true;
  if (!wantStream) {
    const result = await runnerFn(body, { stream: false });
    return sendJson(res, 200, { success: true, data: result });
  }
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive'
  });
  try {
    const result = await runnerFn(body, {
      stream: true,
      onChunk: (delta, isThought) => writeSse(res, isThought ? 'thought' : 'chunk', { delta }),
      onChapterSaved: (ev) => writeSse(res, 'chapter_saved', ev)
    });
    writeSse(res, 'done', result);
  } catch (err) {
    writeSse(res, 'error', { error: err.message || String(err), rescuedChars: err.rescuedChars || 0 });
  }
  return res.end();
}

function createAppServer({ rootDir = DEFAULT_ROOT, mockDefault } = {}) {
  const cfg = loadConfig(rootDir);
  const effectiveMock = mockDefault !== undefined ? Boolean(mockDefault) : Boolean(cfg.mockDefault);
  const workStore = new WorkStore(cfg.worksDir);
  const transport = new LLMTransport(cfg, {
    mock: effectiveMock,
    logFile: effectiveMock ? null : path.join(cfg.logsDir, 'telemetry.jsonl')
  });
  const orch = new YuAIOrchestrator({ config: cfg, transport, workStore });
  const webDistDir = path.join(rootDir, 'web', 'dist');
  const webIndex = path.join(rootDir, 'web', 'index.html');

  const getOrch = (mockFlag) => {
    const freshCfg = loadConfig(rootDir);
    const useMock = mockFlag === undefined ? effectiveMock : Boolean(mockFlag);
    const t = new LLMTransport(freshCfg, {
      mock: useMock,
      telemetry: transport.telemetry
    });
    return {
      cfg: freshCfg,
      transport: t,
      orch: new YuAIOrchestrator({ config: freshCfg, transport: t, workStore })
    };
  };

  const server = http.createServer(async (req, res) => {
    const reqUrl = new URL(req.url, 'http://127.0.0.1');
    const p = reqUrl.pathname;
    const method = req.method || 'GET';

    try {
      if (method === 'GET' && !p.startsWith('/api/')) {
        if (serveStaticFromDist(res, webDistDir, p)) return;
        if (p === '/') return sendHtml(res, webIndex);
      }

      if (method === 'GET' && p === '/api/status') {
        const curCfg = loadConfig(rootDir);
        const pub = getPublicConn(rootDir);
        return sendJson(res, 200, {
          success: true,
          data: {
            online: true,
            version: '0.2.0-alpha.1',
            ...pub,
            mockDefault: effectiveMock,
            defaultPack: curCfg.defaultPack,
            defaultPreset: path.relative(rootDir, curCfg.defaultPresetPath).replace(/\\/g, '/'),
            worksCount: workStore.listWorks().length
          }
        });
      }

      if (method === 'GET' && p === '/api/settings') {
        return sendJson(res, 200, { success: true, data: getPublicConn(rootDir) });
      }

      if (method === 'POST' && p === '/api/settings') {
        const body = await readJsonBody(req);
        setRuntimeConn(body);
        return sendJson(res, 200, { success: true, data: getPublicConn(rootDir) });
      }

      if (method === 'GET' && p === '/api/settings/export') {
        return sendJson(res, 200, { success: true, data: exportPortableConfig(rootDir) });
      }

      if (method === 'POST' && p === '/api/settings/import') {
        const body = await readJsonBody(req);
        const rawCfg = (body && body.config && typeof body.config === 'object') ? body.config : body;
        const next = importPortableConfig(rootDir, rawCfg);
        return sendJson(res, 200, { success: true, data: next });
      }

      if (method === 'GET' && p === '/api/profiles') {
        return sendJson(res, 200, { success: true, data: listSavedProfiles(rootDir) });
      }

      if (method === 'POST' && p === '/api/profiles') {
        const body = await readJsonBody(req);
        const resSnap = saveProfileSnapshot(rootDir, body || {});
        return sendJson(res, 200, { success: true, data: resSnap });
      }

      const profDelMatch = p.match(/^\/api\/profiles\/([^/]+)$/);
      if (method === 'DELETE' && profDelMatch) {
        const resDel = deleteProfileSnapshot(rootDir, decodeURIComponent(profDelMatch[1]));
        return sendJson(res, 200, { success: true, data: resDel });
      }

      if (method === 'POST' && p === '/api/test-connection') {
        const body = await readJsonBody(req);
        const curCfg = loadConfig(rootDir);
        const billingMode = body.billingMode || curCfg.billingMode;
        const isMockTest = Boolean(body.mock) || effectiveMock;
        const t0 = Date.now();
        try {
          if (billingMode === 'per-request' && !body.deep && !isMockTest) {
            const models = await fetchEndpointModels({
              baseUrl: body.baseUrl || curCfg.transport.baseUrl,
              provider: body.provider || curCfg.transport.provider,
              apiKey: body.apiKey !== undefined && body.apiKey !== '' ? body.apiKey : curCfg.transport.apiKey
            });
            return sendJson(res, 200, {
              success: true,
              data: {
                ok: true,
                mode: 'models',
                latencyMs: Date.now() - t0,
                sample: `模型列表连通 (${models.length} 个模型，零推理消耗)`
              }
            });
          }
          const { transport: t } = getOrch(Boolean(body.mock));
          const r = await t.chat([{ role: 'user', content: '请只回复 OK' }], {
            traffic: 'aux',
            stage: 'ping',
            model: body.model || curCfg.profiles.aux.model,
            baseUrl: body.baseUrl || curCfg.transport.baseUrl,
            apiKey: body.apiKey !== undefined ? body.apiKey : curCfg.transport.apiKey,
            provider: body.provider || curCfg.transport.provider,
            thinkingLevel: 'low',
            maxOutputTokens: 1024,
            temperature: 0
          });
          return sendJson(res, 200, {
            success: true,
            data: { ok: true, mode: 'ping', latencyMs: Date.now() - t0, sample: String(r.text || '').slice(0, 60) }
          });
        } catch (err) {
          return sendJson(res, 200, {
            success: true,
            data: { ok: false, error: err.message || String(err) }
          });
        }
      }

      if (method === 'POST' && p === '/api/models') {
        const body = await readJsonBody(req);
        const curCfg = loadConfig(rootDir);
        const models = await fetchEndpointModels({
          baseUrl: body.baseUrl || curCfg.transport.baseUrl,
          provider: body.provider || curCfg.transport.provider,
          apiKey: body.apiKey !== undefined && body.apiKey !== '' ? body.apiKey : curCfg.transport.apiKey
        });
        return sendJson(res, 200, { success: true, data: { models } });
      }

      if (method === 'GET' && p === '/api/telemetry') {
        const limit = Number(reqUrl.searchParams.get('limit') || 30);
        return sendJson(res, 200, { success: true, data: transport.telemetry.list(limit) });
      }

      if (method === 'GET' && p === '/api/packs') {
        return sendJson(res, 200, { success: true, data: orch.listPacks() });
      }

      const buildMatch = p.match(/^\/api\/packs\/([^/]+)\/build$/);
      if (method === 'POST' && buildMatch) {
        const stats = orch.rebuildPack(decodeURIComponent(buildMatch[1]));
        return sendJson(res, 200, { success: true, data: stats });
      }

      const searchMatch = p.match(/^\/api\/packs\/([^/]+)\/search$/);
      if (method === 'GET' && searchMatch) {
        const packId = decodeURIComponent(searchMatch[1]);
        const q = reqUrl.searchParams.get('q') || '';
        const mode = reqUrl.searchParams.get('mode') || 'diversity';
        const maxOrderRaw = reqUrl.searchParams.get('maxOrder');
        const rt = orch.getPackRuntime(packId);
        const result = rt.index.grepCorpus(q, {
          sortBy: ['diversity', 'rarity', 'relevance'].includes(mode) ? mode : 'diversity',
          maxOrder: maxOrderRaw ? Number(maxOrderRaw) : null,
          limit: Number(reqUrl.searchParams.get('limit') || 8),
          offset: Number(reqUrl.searchParams.get('offset') || 0)
        });
        return sendJson(res, 200, { success: true, data: result });
      }

      if (method === 'GET' && p === '/api/presets') {
        return sendJson(res, 200, { success: true, data: listPresetFiles(rootDir) });
      }

      if (method === 'POST' && p === '/api/presets/import') {
        const body = await readJsonBody(req);
        const { preset, report } = importSillyTavernPreset(body.rawPreset, { sourceName: body.name || 'community' });
        let savedPath = '';
        if (body.save !== false) {
          const safeName = String(report.sourceName || 'imported').replace(/[\\/:*?"<>|\s]+/g, '_').slice(0, 50);
          savedPath = path.join(rootDir, 'presets', `${safeName}.v2.json`);
          fs.writeFileSync(savedPath, JSON.stringify(preset, null, 2) + '\n', 'utf8');
        }
        return sendJson(res, 200, { success: true, data: { report, savedPath, preset } });
      }

      if (method === 'GET' && p === '/api/works') {
        return sendJson(res, 200, { success: true, data: workStore.listWorks() });
      }

      if (method === 'POST' && p === '/api/works') {
        const body = await readJsonBody(req);
        const meta = orch.createWork(body);
        return sendJson(res, 200, { success: true, data: meta });
      }

      const workMatch = p.match(/^\/api\/works\/([^/]+)$/);
      if (method === 'GET' && workMatch) {
        const work = workStore.getWork(decodeURIComponent(workMatch[1]));
        return sendJson(res, 200, { success: true, data: work });
      }
      if (method === 'DELETE' && workMatch) {
        const deleted = workStore.deleteWork(decodeURIComponent(workMatch[1]));
        return sendJson(res, 200, { success: true, data: deleted });
      }

      const planMatch = p.match(/^\/api\/works\/([^/]+)\/plan$/);
      if (method === 'POST' && planMatch) {
        const body = await readJsonBody(req);
        const { orch: o } = getOrch(body.mock);
        const r = await o.runPlan(decodeURIComponent(planMatch[1]), body);
        return sendJson(res, 200, { success: true, data: r });
      }
      if (method === 'PUT' && planMatch) {
        const body = await readJsonBody(req);
        const meta = workStore.savePlan(decodeURIComponent(planMatch[1]), body.plan || body);
        return sendJson(res, 200, { success: true, data: meta });
      }

      const outlineMatch = p.match(/^\/api\/works\/([^/]+)\/outline$/);
      if (method === 'POST' && outlineMatch) {
        const body = await readJsonBody(req);
        const { orch: o } = getOrch(body.mock);
        const r = await o.runOutline(decodeURIComponent(outlineMatch[1]), body);
        return sendJson(res, 200, { success: true, data: r });
      }
      if (method === 'PUT' && outlineMatch) {
        const body = await readJsonBody(req);
        const meta = workStore.saveOutline(decodeURIComponent(outlineMatch[1]), body.outline || body);
        return sendJson(res, 200, { success: true, data: meta });
      }

      const blueprintMatch = p.match(/^\/api\/works\/([^/]+)\/blueprint$/);
      if (method === 'POST' && blueprintMatch) {
        const body = await readJsonBody(req);
        const { orch: o } = getOrch(body.mock);
        const r = await o.runBlueprint(decodeURIComponent(blueprintMatch[1]), body);
        return sendJson(res, 200, { success: true, data: r });
      }

      const arcBatchMatch = p.match(/^\/api\/works\/([^/]+)\/arc-batch$/);
      if (method === 'POST' && arcBatchMatch) {
        const workId = decodeURIComponent(arcBatchMatch[1]);
        return await handleStreamOrJsonAction(req, res, reqUrl, (body, streamOpts) => {
          const { orch: o } = getOrch(body.mock);
          const indices = Array.isArray(body.chapterIndices) ? body.chapterIndices : [];
          return o.draftArcBatch(workId, indices, { ...body, ...streamOpts });
        });
      }

      const draftMatch = p.match(/^\/api\/works\/([^/]+)\/chapters\/(\d+)\/draft$/);
      if (method === 'POST' && draftMatch) {
        const workId = decodeURIComponent(draftMatch[1]);
        const chIdx = Number(draftMatch[2]);
        return await handleStreamOrJsonAction(req, res, reqUrl, (body, streamOpts) => {
          const { orch: o } = getOrch(body.mock);
          return o.draftChapter(workId, chIdx, { ...body, ...streamOpts });
        });
      }

      const chapterEditMatch = p.match(/^\/api\/works\/([^/]+)\/chapters\/(\d+)$/);
      if (method === 'PUT' && chapterEditMatch) {
        const workId = decodeURIComponent(chapterEditMatch[1]);
        const chIdx = Number(chapterEditMatch[2]);
        const body = await readJsonBody(req);
        const saved = orch.saveManualChapter(workId, chIdx, body.prose);
        return sendJson(res, 200, { success: true, data: saved });
      }

      const polishMatch = p.match(/^\/api\/works\/([^/]+)\/chapters\/(\d+)\/polish$/);
      if (method === 'POST' && polishMatch) {
        const workId = decodeURIComponent(polishMatch[1]);
        const chIdx = Number(polishMatch[2]);
        return await handleStreamOrJsonAction(req, res, reqUrl, (body, streamOpts) => {
          const { orch: o } = getOrch(body.mock);
          return o.polishChapter(workId, chIdx, { ...body, ...streamOpts });
        });
      }

      const swipeMatch = p.match(/^\/api\/works\/([^/]+)\/chapters\/(\d+)\/swipe$/);
      if (method === 'POST' && swipeMatch) {
        const workId = decodeURIComponent(swipeMatch[1]);
        const chIdx = Number(swipeMatch[2]);
        const body = await readJsonBody(req);
        const result = workStore.selectSwipe(workId, chIdx, Number(body.swipeIndex || 0));
        return sendJson(res, 200, { success: true, data: result });
      }

      const assembleMatch = p.match(/^\/api\/works\/([^/]+)\/assemble$/);
      if (method === 'POST' && assembleMatch) {
        const result = orch.assembleBook(decodeURIComponent(assembleMatch[1]));
        return sendJson(res, 200, { success: true, data: result });
      }

      const bookMatch = p.match(/^\/api\/works\/([^/]+)\/book$/);
      if (method === 'GET' && bookMatch) {
        const workId = decodeURIComponent(bookMatch[1]);
        const dir = workStore.workDir(workId);
        const bookPath = path.join(dir, '作品.md');
        let assembled = null;
        if (!fs.existsSync(bookPath) || reqUrl.searchParams.get('assemble') === '1') {
          assembled = orch.assembleBook(workId);
        }
        const markdown = fs.readFileSync(bookPath, 'utf8');
        if (reqUrl.searchParams.get('download') === '1') {
          res.writeHead(200, {
            'Content-Type': 'text/markdown; charset=utf-8',
            'Content-Disposition': `attachment; filename="yuai-book.md"`,
            'Content-Length': Buffer.byteLength(markdown, 'utf8')
          });
          return res.end(markdown);
        }
        return sendJson(res, 200, {
          success: true,
          data: {
            outPath: bookPath,
            markdown,
            ...(assembled || {})
          }
        });
      }

      const memMatch = p.match(/^\/api\/works\/([^/]+)\/memory$/);
      if (method === 'GET' && memMatch) {
        return sendJson(res, 200, { success: true, data: workStore.loadMemory(decodeURIComponent(memMatch[1])) });
      }
      if (method === 'PUT' && memMatch) {
        const body = await readJsonBody(req);
        const saved = workStore.saveMemory(decodeURIComponent(memMatch[1]), body.memory || body);
        return sendJson(res, 200, { success: true, data: saved });
      }

      const rbMatch = p.match(/^\/api\/works\/([^/]+)\/memory\/rollback$/);
      if (method === 'POST' && rbMatch) {
        const body = await readJsonBody(req);
        const mem = workStore.rollbackMemoryToChapter(decodeURIComponent(rbMatch[1]), Number(body.chapterIndex || 0));
        return sendJson(res, 200, { success: true, data: mem });
      }

      sendJson(res, 404, { success: false, error: `未知接口: ${method} ${p}` });
    } catch (err) {
      sendJson(res, 500, { success: false, error: err.message || String(err) });
    }
  });

  return { server, workStore, orch, transport };
}

function startServer({ rootDir = DEFAULT_ROOT, host, port, mockDefault } = {}) {
  const cfg = loadConfig(rootDir);
  const effectiveHost = host || cfg.host || '127.0.0.1';
  const effectivePort = port !== undefined ? Number(port) : Number(cfg.port || 43230);
  const effectiveMock = mockDefault !== undefined ? Boolean(mockDefault) : Boolean(cfg.mockDefault);
  const { server } = createAppServer({ rootDir, mockDefault: effectiveMock });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(effectivePort, effectiveHost, () => {
      const addr = server.address();
      const actualPort = (addr && typeof addr === 'object') ? addr.port : effectivePort;
      const url = `http://${effectiveHost === '0.0.0.0' ? '127.0.0.1' : effectiveHost}:${actualPort}`;
      console.log(`YuAI v2 Studio 已启动 (${effectiveMock ? 'Mock 模式' : '在线模式'}): ${url} (监听 ${effectiveHost}:${actualPort})`);
      resolve({ server, host: effectiveHost, port: actualPort, url });
    });
  });
}

if (require.main === module) {
  const cfg = loadConfig(DEFAULT_ROOT);
  startServer({ rootDir: DEFAULT_ROOT, port: cfg.port });
}

module.exports = { createAppServer, startServer };
