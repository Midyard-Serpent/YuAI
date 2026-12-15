'use strict';

const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { loadConfig } = require('../config');
const { loadPackConfig } = require('../corpus/loader');
const { LLMTransport, resolveProvider } = require('../transport');
const { normalizeGeminiBaseUrl } = require('../transport/gemini-native');

function checkNodeVersion(minMajor = 20) {
  const current = process.versions.node || '0.0.0';
  const major = Number(current.split('.')[0] || 0);
  return { ok: major >= minMajor, current, minMajor };
}

function isPortAvailable(port, host = '127.0.0.1') {
  const p = Number(port);
  if (!Number.isInteger(p) || p < 1 || p > 65535) return Promise.resolve(false);
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.unref();
    srv.once('error', () => resolve(false));
    srv.once('listening', () => srv.close(() => resolve(true)));
    srv.listen(p, host);
  });
}

async function findAvailablePort(startPort, host = '127.0.0.1', maxScan = 25) {
  const base = Math.max(1024, Math.min(65535, Number(startPort || 43230)));
  for (let i = 0; i <= maxScan; i++) {
    const cand = base + i;
    if (cand > 65535) break;
    if (await isPortAvailable(cand, host)) return cand;
  }
  return null;
}

function getLanIps() {
  const ifs = os.networkInterfaces();
  const ips = [];
  for (const list of Object.values(ifs)) {
    for (const addr of list || []) {
      if (addr && addr.family === 'IPv4' && !addr.internal) {
        ips.push(addr.address);
      }
    }
  }
  return ips;
}

function listPacks(packsDir) {
  if (!packsDir || !fs.existsSync(packsDir)) return [];
  const out = [];
  for (const ent of fs.readdirSync(packsDir, { withFileTypes: true })) {
    if (!ent.isDirectory()) continue;
    const pDir = path.join(packsDir, ent.name);
    if (!fs.existsSync(path.join(pDir, 'pack.json'))) continue;
    try {
      const cfg = loadPackConfig(pDir);
      const built = fs.existsSync(path.join(pDir, 'built', 'tree_index.json'));
      out.push({ id: cfg.id || ent.name, name: cfg.name || ent.name, built });
    } catch {
      out.push({ id: ent.name, name: ent.name, built: false });
    }
  }
  return out;
}

function listPresets(rootDir) {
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

async function fetchEndpointModels({ baseUrl, provider = 'gemini-native', apiKey = '', timeoutMs = 15000 } = {}) {
  if (!apiKey) throw new Error('尚未配置 API Key，无法拉取模型列表');
  const effProvider = resolveProvider(provider, baseUrl);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    let url;
    const headers = {};
    if (effProvider === 'gemini-native') {
      url = `${normalizeGeminiBaseUrl(baseUrl)}/models`;
      headers['x-goog-api-key'] = apiKey;
    } else {
      const clean = String(baseUrl || '').replace(/\/+$/, '');
      url = `${clean}/models`;
      headers.Authorization = `Bearer ${apiKey}`;
    }

    const resp = await fetch(url, { headers, signal: controller.signal });
    if (!resp.ok) {
      const txt = await resp.text().catch(() => '');
      throw new Error(`HTTP ${resp.status}: ${txt.slice(0, 200)}`);
    }
    const data = await resp.json();
    const rawList = Array.isArray(data.models) ? data.models : (Array.isArray(data.data) ? data.data : []);
    const ids = rawList
      .map((m) => String(m.name || m.id || '').replace(/^models\//, '').trim())
      .filter(Boolean);
    return Array.from(new Set(ids)).sort();
  } finally {
    clearTimeout(timer);
  }
}

async function probeConnection({ rootDir, baseUrl, provider, apiKey, model } = {}) {
  const cfg = loadConfig(rootDir);
  const transport = new LLMTransport(cfg, { mock: false });
  const t0 = Date.now();
  const res = await transport.chat([{ role: 'user', content: '请只回复 OK' }], {
    traffic: 'aux',
    stage: 'launcher-ping',
    provider: provider || cfg.transport.provider,
    baseUrl: baseUrl || cfg.transport.baseUrl,
    apiKey: apiKey !== undefined ? apiKey : cfg.transport.apiKey,
    model: model || cfg.profiles.aux.model || cfg.profiles.prose.model,
    thinkingLevel: 'low',
    maxOutputTokens: 1024,
    temperature: 0,
    maxAttempts: 1
  });
  return {
    ok: true,
    latencyMs: Date.now() - t0,
    sample: String(res.text || '').trim().slice(0, 60)
  };
}

function openBrowser(url) {
  try {
    let child;
    if (process.platform === 'win32') {
      child = spawn('cmd', ['/c', 'start', '', url], { detached: true, stdio: 'ignore', windowsHide: true });
    } else if (process.platform === 'darwin') {
      child = spawn('open', [url], { detached: true, stdio: 'ignore' });
    } else {
      child = spawn('xdg-open', [url], { detached: true, stdio: 'ignore' });
    }
    child.unref();
    return true;
  } catch {
    return false;
  }
}

module.exports = {
  checkNodeVersion,
  isPortAvailable,
  findAvailablePort,
  getLanIps,
  listPacks,
  listPresets,
  fetchEndpointModels,
  probeConnection,
  openBrowser
};
