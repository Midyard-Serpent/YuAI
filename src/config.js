'use strict';

const fs = require('fs');
const path = require('path');

const DEFAULT_ROOT = path.resolve(__dirname, '..');

const BILLING_MODES = ['balanced', 'per-request', 'per-token'];

const UPLOAD_BUDGETS = {
  compact: { maxCorpusChars: 45000, maxTotalUploadChars: 75000 },
  standard: { maxCorpusChars: 120000, maxTotalUploadChars: 180000 },
  deep: { maxCorpusChars: 320000, maxTotalUploadChars: 480000 }
};

function normalizeBillingMode(val) {
  const s = String(val || '').trim().toLowerCase();
  return BILLING_MODES.includes(s) ? s : 'balanced';
}

function normalizeUploadBudget(val) {
  const s = String(val || '').trim().toLowerCase();
  return Object.prototype.hasOwnProperty.call(UPLOAD_BUDGETS, s) ? s : 'standard';
}

class ConfigError extends Error {
  constructor(message, file = '') {
    super(message);
    this.name = 'ConfigError';
    this.file = file;
  }
}

function isPlainObject(v) {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

function deepMerge(target, source) {
  const out = { ...(isPlainObject(target) ? target : {}) };
  if (!isPlainObject(source)) return out;
  for (const [k, v] of Object.entries(source)) {
    if (isPlainObject(v) && isPlainObject(out[k])) {
      out[k] = deepMerge(out[k], v);
    } else {
      out[k] = v;
    }
  }
  return out;
}

function readJsonStrict(filePath) {
  let raw;
  try {
    raw = fs.readFileSync(filePath, 'utf8');
  } catch (err) {
    throw new ConfigError(`读取配置文件失败: ${filePath} (${err.message})`, filePath);
  }
  try {
    return JSON.parse(raw);
  } catch (err) {
    throw new ConfigError(`配置文件 JSON 损坏: ${filePath} (${err.message})`, filePath);
  }
}

function atomicWriteText(filePath, content, mode = undefined) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 7)}`;
  fs.writeFileSync(tmp, content, { encoding: 'utf8', ...(mode ? { mode } : {}) });
  fs.renameSync(tmp, filePath);
}

function stripSecrets(obj) {
  if (Array.isArray(obj)) return obj.map(stripSecrets);
  if (!isPlainObject(obj)) return obj;
  const out = {};
  for (const [k, v] of Object.entries(obj)) {
    if (k === 'apiKey' || k === 'auxApiKey') continue;
    out[k] = stripSecrets(v);
  }
  return out;
}

function maskSecret(secret) {
  const s = String(secret || '').trim();
  if (!s) return '';
  if (s.length <= 8) return '***';
  return `${s.slice(0, 4)}***${s.slice(-4)}`;
}

function readLocalEnvKey(rootDir = DEFAULT_ROOT, keyEnv = 'GEMINI_API_KEY') {
  const envPath = path.join(path.resolve(rootDir), '.env.local');
  if (!fs.existsSync(envPath)) return '';
  const lines = fs.readFileSync(envPath, 'utf8').split(/\r?\n/);
  for (const raw of lines) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const k = line.slice(0, eq).trim();
    if (k !== keyEnv) continue;
    let v = line.slice(eq + 1).trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
      v = v.slice(1, -1);
    }
    return v;
  }
  return '';
}

function saveLocalApiKey(rootDir = DEFAULT_ROOT, apiKey = '', keyEnv = 'GEMINI_API_KEY') {
  const clean = String(apiKey || '').trim();
  if (!clean) {
    return deleteLocalApiKey(rootDir, keyEnv);
  }
  const root = path.resolve(rootDir);
  const envPath = path.join(root, '.env.local');
  const existing = fs.existsSync(envPath) ? fs.readFileSync(envPath, 'utf8').split(/\r?\n/) : [];
  const nextLines = [];
  let replaced = false;
  for (const raw of existing) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const eq = trimmed.indexOf('=');
    if (eq > 0 && trimmed.slice(0, eq).trim() === keyEnv) {
      if (!replaced) {
        nextLines.push(`${keyEnv}=${clean}`);
        replaced = true;
      }
      continue;
    }
    nextLines.push(raw);
  }
  if (!replaced) nextLines.push(`${keyEnv}=${clean}`);
  atomicWriteText(envPath, nextLines.join('\n') + '\n', 0o600);
  return { saved: true, envPath, masked: maskSecret(clean) };
}

function deleteLocalApiKey(rootDir = DEFAULT_ROOT, keyEnv = 'GEMINI_API_KEY') {
  const envPath = path.join(path.resolve(rootDir), '.env.local');
  if (!fs.existsSync(envPath)) return { deleted: false, existed: false };
  const lines = fs.readFileSync(envPath, 'utf8').split(/\r?\n/);
  const kept = lines.filter((raw) => {
    const trimmed = raw.trim();
    if (!trimmed) return false;
    const eq = trimmed.indexOf('=');
    if (eq > 0 && trimmed.slice(0, eq).trim() === keyEnv) return false;
    return true;
  });
  const hasEntries = kept.some((l) => !l.trim().startsWith('#'));
  if (!hasEntries) {
    fs.rmSync(envPath, { force: true });
    return { deleted: true, existed: true, fileRemoved: true };
  }
  atomicWriteText(envPath, kept.join('\n') + '\n', 0o600);
  return { deleted: true, existed: true, fileRemoved: false };
}

function saveLocalConfig(rootDir = DEFAULT_ROOT, patch = {}) {
  const root = path.resolve(rootDir);
  const localPath = path.join(root, 'config.local.json');
  const cur = fs.existsSync(localPath) ? readJsonStrict(localPath) : {};
  const merged = stripSecrets(deepMerge(cur, stripSecrets(patch)));
  atomicWriteText(localPath, JSON.stringify(merged, null, 2) + '\n');
  return loadConfig(root);
}

function resetLocalConfig(rootDir = DEFAULT_ROOT) {
  const localPath = path.join(path.resolve(rootDir), 'config.local.json');
  const existed = fs.existsSync(localPath);
  if (existed) fs.rmSync(localPath, { force: true });
  return { reset: true, existed };
}

// 仅存内存态运行时设置，API Key 绝不写入 config.local.json
const runtimeConn = {
  provider: null,
  baseUrl: null,
  apiKey: null,
  proseModel: null,
  auxModel: null,
  auxProvider: null,
  auxBaseUrl: null,
  auxApiKey: null,
  thinkingLevel: null,
  temperature: null,
  maxOutputTokens: null,
  billingMode: null,
  uploadBudget: null
};

function setRuntimeConn(patch = {}) {
  if (typeof patch.provider === 'string' && patch.provider.trim()) {
    runtimeConn.provider = patch.provider.trim();
  }
  if (typeof patch.baseUrl === 'string' && patch.baseUrl.trim()) {
    runtimeConn.baseUrl = patch.baseUrl.trim();
  }
  if (typeof patch.apiKey === 'string') {
    runtimeConn.apiKey = patch.apiKey.trim();
  }
  if (typeof patch.proseModel === 'string' && patch.proseModel.trim()) {
    runtimeConn.proseModel = patch.proseModel.trim();
  }
  if (typeof patch.auxModel === 'string' && patch.auxModel.trim()) {
    runtimeConn.auxModel = patch.auxModel.trim();
  }
  if (typeof patch.auxProvider === 'string') {
    runtimeConn.auxProvider = patch.auxProvider.trim() || null;
  }
  if (typeof patch.auxBaseUrl === 'string') {
    runtimeConn.auxBaseUrl = patch.auxBaseUrl.trim() || null;
  }
  if (typeof patch.auxApiKey === 'string' && patch.auxApiKey.trim()) {
    runtimeConn.auxApiKey = patch.auxApiKey.trim();
  }
  if (typeof patch.thinkingLevel === 'string' && patch.thinkingLevel.trim()) {
    runtimeConn.thinkingLevel = patch.thinkingLevel.trim();
  }
  if (patch.temperature !== undefined && patch.temperature !== null && patch.temperature !== '') {
    const t = Number(patch.temperature);
    if (!Number.isNaN(t)) runtimeConn.temperature = t;
  }
  if (patch.maxOutputTokens !== undefined && patch.maxOutputTokens !== null && patch.maxOutputTokens !== '') {
    const m = Number(patch.maxOutputTokens);
    if (!Number.isNaN(m)) runtimeConn.maxOutputTokens = m;
  }
  if (typeof patch.billingMode === 'string' && patch.billingMode.trim()) {
    runtimeConn.billingMode = normalizeBillingMode(patch.billingMode);
  }
  if (typeof patch.uploadBudget === 'string' && patch.uploadBudget.trim()) {
    runtimeConn.uploadBudget = normalizeUploadBudget(patch.uploadBudget);
  }
  return getPublicConn();
}

function resetRuntimeConn() {
  for (const k of Object.keys(runtimeConn)) runtimeConn[k] = null;
}

function loadConfig(rootDir = DEFAULT_ROOT) {
  const root = path.resolve(rootDir);
  const examplePath = path.join(root, 'config.example.json');
  const localPath = path.join(root, 'config.local.json');

  let cfg = fs.existsSync(examplePath) ? readJsonStrict(examplePath) : {};
  if (fs.existsSync(localPath)) {
    cfg = deepMerge(cfg, readJsonStrict(localPath));
  }

  cfg.transport = cfg.transport || {};
  cfg.profiles = cfg.profiles || {};
  cfg.profiles.prose = cfg.profiles.prose || {};
  cfg.profiles.aux = cfg.profiles.aux || {};

  const env = process.env;
  if (env.GEMINI_PROVIDER) cfg.transport.provider = env.GEMINI_PROVIDER;
  if (env.GEMINI_BASE_URL) cfg.transport.baseUrl = env.GEMINI_BASE_URL;
  if (env.GEMINI_MODEL) cfg.profiles.prose.model = env.GEMINI_MODEL;
  if (env.GEMINI_AUX_MODEL) cfg.profiles.aux.model = env.GEMINI_AUX_MODEL;
  if (env.GEMINI_AUX_PROVIDER) cfg.profiles.aux.provider = env.GEMINI_AUX_PROVIDER;
  if (env.GEMINI_AUX_BASE_URL) cfg.profiles.aux.baseUrl = env.GEMINI_AUX_BASE_URL;
  if (env.GEMINI_TEMPERATURE) cfg.profiles.prose.temperature = Number(env.GEMINI_TEMPERATURE);
  if (env.GEMINI_MAX_TOKENS) cfg.profiles.prose.maxOutputTokens = Number(env.GEMINI_MAX_TOKENS);
  if (env.YUAI_HOST) cfg.host = env.YUAI_HOST;
  if (env.YUAI_PORT) cfg.port = Number(env.YUAI_PORT);
  if (env.YUAI_MOCK !== undefined) cfg.mockDefault = env.YUAI_MOCK === '1' || env.YUAI_MOCK === 'true';
  if (env.YUAI_BILLING_MODE) cfg.billingMode = env.YUAI_BILLING_MODE;
  if (env.YUAI_UPLOAD_BUDGET) cfg.uploadBudget = env.YUAI_UPLOAD_BUDGET;

  if (runtimeConn.provider) cfg.transport.provider = runtimeConn.provider;
  if (runtimeConn.baseUrl) cfg.transport.baseUrl = runtimeConn.baseUrl;
  if (runtimeConn.proseModel) cfg.profiles.prose.model = runtimeConn.proseModel;
  if (runtimeConn.auxModel) cfg.profiles.aux.model = runtimeConn.auxModel;
  if (runtimeConn.auxProvider !== null) cfg.profiles.aux.provider = runtimeConn.auxProvider;
  if (runtimeConn.auxBaseUrl !== null) cfg.profiles.aux.baseUrl = runtimeConn.auxBaseUrl;
  if (runtimeConn.thinkingLevel) cfg.profiles.prose.thinkingLevel = runtimeConn.thinkingLevel;
  if (runtimeConn.temperature !== null) cfg.profiles.prose.temperature = runtimeConn.temperature;
  if (runtimeConn.maxOutputTokens !== null) cfg.profiles.prose.maxOutputTokens = runtimeConn.maxOutputTokens;
  if (runtimeConn.billingMode) cfg.billingMode = runtimeConn.billingMode;
  if (runtimeConn.uploadBudget) cfg.uploadBudget = runtimeConn.uploadBudget;

  const keyEnv = cfg.transport.apiKeyEnv || 'GEMINI_API_KEY';
  const localKey = readLocalEnvKey(root, keyEnv);
  if (runtimeConn.apiKey) {
    cfg.transport.apiKey = runtimeConn.apiKey;
    cfg.transport.apiKeySource = 'runtime';
  } else if (env[keyEnv]) {
    cfg.transport.apiKey = env[keyEnv];
    cfg.transport.apiKeySource = 'env';
  } else if (localKey) {
    cfg.transport.apiKey = localKey;
    cfg.transport.apiKeySource = 'local-file';
  } else {
    cfg.transport.apiKey = '';
    cfg.transport.apiKeySource = 'none';
  }

  cfg.profiles.aux.provider = cfg.profiles.aux.provider || '';
  cfg.profiles.aux.baseUrl = cfg.profiles.aux.baseUrl || '';
  const auxKeyEnv = cfg.profiles.aux.apiKeyEnv || 'GEMINI_AUX_API_KEY';
  const localAuxKey = readLocalEnvKey(root, auxKeyEnv);
  if (runtimeConn.auxApiKey) {
    cfg.profiles.aux.apiKey = runtimeConn.auxApiKey;
    cfg.profiles.aux.apiKeySource = 'runtime';
  } else if (env[auxKeyEnv]) {
    cfg.profiles.aux.apiKey = env[auxKeyEnv];
    cfg.profiles.aux.apiKeySource = 'env';
  } else if (localAuxKey) {
    cfg.profiles.aux.apiKey = localAuxKey;
    cfg.profiles.aux.apiKeySource = 'local-file';
  } else {
    cfg.profiles.aux.apiKey = cfg.transport.apiKey || '';
    cfg.profiles.aux.apiKeySource = cfg.transport.apiKey ? 'inherited' : 'none';
  }
  cfg.savedProfiles = Array.isArray(cfg.savedProfiles) ? cfg.savedProfiles : [];

  const resolveRel = (p, fallback) => {
    const val = p || fallback;
    return path.isAbsolute(val) ? val : path.resolve(root, val);
  };

  cfg.rootDir = root;
  cfg.worksDir = resolveRel(cfg.worksDir, 'works');
  cfg.packsDir = resolveRel(cfg.packsDir, 'packs');
  cfg.logsDir = resolveRel(cfg.logsDir, 'logs');
  cfg.defaultPresetPath = resolveRel(cfg.defaultPreset, 'presets/gemini-fiction-v2.json');
  cfg.defaultPack = cfg.defaultPack || 'demo';
  cfg.host = cfg.host || '127.0.0.1';
  cfg.port = Number(cfg.port || 43230);
  cfg.autoOpenBrowser = cfg.autoOpenBrowser !== false;
  cfg.mockDefault = Boolean(cfg.mockDefault);
  cfg.billingMode = normalizeBillingMode(cfg.billingMode);
  cfg.uploadBudget = normalizeUploadBudget(cfg.uploadBudget);
  cfg._runtimeOverrides = {
    thinkingLevel: runtimeConn.thinkingLevel || null,
    temperature: runtimeConn.temperature !== null ? runtimeConn.temperature : null,
    maxOutputTokens: runtimeConn.maxOutputTokens !== null ? runtimeConn.maxOutputTokens : null
  };

  return cfg;
}

function getRuntimeConn(rootDir = DEFAULT_ROOT) {
  const cfg = loadConfig(rootDir);
  return {
    provider: cfg.transport.provider || 'gemini-native',
    baseUrl: cfg.transport.baseUrl || '',
    apiKey: cfg.transport.apiKey || '',
    apiKeySource: cfg.transport.apiKeySource || 'none',
    proseModel: cfg.profiles.prose.model || '',
    auxModel: cfg.profiles.aux.model || '',
    auxProvider: cfg.profiles.aux.provider || '',
    auxBaseUrl: cfg.profiles.aux.baseUrl || '',
    auxApiKey: cfg.profiles.aux.apiKey || '',
    auxApiKeySource: cfg.profiles.aux.apiKeySource || 'none',
    thinkingLevel: cfg.profiles.prose.thinkingLevel || 'medium',
    temperature: cfg.profiles.prose.temperature ?? 1.0,
    maxOutputTokens: cfg.profiles.prose.maxOutputTokens ?? 32768,
    safetyThreshold: cfg.transport.safetyThreshold || 'OFF',
    timeoutMs: Number(cfg.transport.timeoutMs || 300000),
    host: cfg.host,
    port: cfg.port,
    autoOpenBrowser: cfg.autoOpenBrowser,
    mockDefault: cfg.mockDefault,
    billingMode: cfg.billingMode,
    uploadBudget: cfg.uploadBudget,
    savedProfiles: cfg.savedProfiles || []
  };
}

function getPublicConn(rootDir = DEFAULT_ROOT) {
  const c = getRuntimeConn(rootDir);
  return {
    provider: c.provider,
    baseUrl: c.baseUrl,
    keyConfigured: Boolean(c.apiKey),
    apiKeySource: c.apiKeySource,
    apiKeyMasked: maskSecret(c.apiKey),
    proseModel: c.proseModel,
    auxModel: c.auxModel,
    auxProvider: c.auxProvider,
    auxBaseUrl: c.auxBaseUrl,
    auxKeyConfigured: Boolean(c.auxApiKey),
    auxApiKeySource: c.auxApiKeySource,
    auxApiKeyMasked: maskSecret(c.auxApiKey),
    thinkingLevel: c.thinkingLevel,
    temperature: c.temperature,
    maxOutputTokens: c.maxOutputTokens,
    safetyThreshold: c.safetyThreshold,
    timeoutMs: c.timeoutMs,
    host: c.host,
    port: c.port,
    autoOpenBrowser: c.autoOpenBrowser,
    mockDefault: c.mockDefault,
    billingMode: c.billingMode,
    uploadBudget: c.uploadBudget,
    savedProfiles: stripSecrets(c.savedProfiles || [])
  };
}

function listSavedProfiles(rootDir = DEFAULT_ROOT) {
  const cfg = loadConfig(rootDir);
  return stripSecrets(Array.isArray(cfg.savedProfiles) ? cfg.savedProfiles : []);
}

function saveProfileSnapshot(rootDir = DEFAULT_ROOT, { id = '', name = '', settings = {} } = {}) {
  const cleanName = String(name || '').trim() || '自定义档位';
  const cleanId = String(id || '').trim() || `prof_${Date.now()}`;
  const cleanSettings = stripSecrets(isPlainObject(settings) ? settings : {});
  const curList = listSavedProfiles(rootDir);
  const entry = {
    id: cleanId,
    name: cleanName,
    updatedAt: new Date().toISOString(),
    settings: cleanSettings
  };
  const nextList = curList.filter((p) => p && p.id !== cleanId);
  nextList.unshift(entry);
  saveLocalConfig(rootDir, { savedProfiles: nextList.slice(0, 20) });
  return { saved: entry, profiles: listSavedProfiles(rootDir) };
}

function deleteProfileSnapshot(rootDir = DEFAULT_ROOT, id) {
  const cleanId = String(id || '').trim();
  const curList = listSavedProfiles(rootDir);
  const nextList = curList.filter((p) => p && p.id !== cleanId);
  saveLocalConfig(rootDir, { savedProfiles: nextList });
  return { deleted: nextList.length < curList.length, profiles: nextList };
}

function exportPortableConfig(rootDir = DEFAULT_ROOT) {
  const cfg = loadConfig(rootDir);
  const relPreset = path.relative(path.resolve(rootDir), cfg.defaultPresetPath).replace(/\\/g, '/');
  return stripSecrets({
    version: 1,
    exportedAt: new Date().toISOString(),
    transport: {
      provider: cfg.transport.provider,
      baseUrl: cfg.transport.baseUrl,
      apiKeyEnv: cfg.transport.apiKeyEnv || 'GEMINI_API_KEY',
      timeoutMs: cfg.transport.timeoutMs,
      safetyThreshold: cfg.transport.safetyThreshold
    },
    profiles: {
      prose: {
        model: cfg.profiles.prose.model,
        temperature: cfg.profiles.prose.temperature,
        topP: cfg.profiles.prose.topP,
        topK: cfg.profiles.prose.topK,
        maxOutputTokens: cfg.profiles.prose.maxOutputTokens,
        thinkingLevel: cfg.profiles.prose.thinkingLevel
      },
      aux: {
        provider: cfg.profiles.aux.provider || '',
        baseUrl: cfg.profiles.aux.baseUrl || '',
        apiKeyEnv: cfg.profiles.aux.apiKeyEnv || 'GEMINI_AUX_API_KEY',
        model: cfg.profiles.aux.model,
        temperature: cfg.profiles.aux.temperature,
        topP: cfg.profiles.aux.topP,
        maxOutputTokens: cfg.profiles.aux.maxOutputTokens,
        thinkingLevel: cfg.profiles.aux.thinkingLevel
      }
    },
    billingMode: cfg.billingMode,
    uploadBudget: cfg.uploadBudget,
    defaultPack: cfg.defaultPack,
    defaultPreset: relPreset,
    host: cfg.host,
    port: cfg.port,
    autoOpenBrowser: cfg.autoOpenBrowser,
    mockDefault: cfg.mockDefault,
    savedProfiles: cfg.savedProfiles || []
  });
}

function importPortableConfig(rootDir = DEFAULT_ROOT, rawObj = {}) {
  if (!isPlainObject(rawObj)) {
    throw new ConfigError('导入的配置必须是 JSON 对象');
  }
  const safe = stripSecrets(rawObj);
  const patch = {};
  if (isPlainObject(safe.transport)) patch.transport = safe.transport;
  if (isPlainObject(safe.profiles)) patch.profiles = safe.profiles;
  if (safe.billingMode) patch.billingMode = normalizeBillingMode(safe.billingMode);
  if (safe.uploadBudget) patch.uploadBudget = normalizeUploadBudget(safe.uploadBudget);
  if (typeof safe.defaultPack === 'string' && safe.defaultPack.trim()) patch.defaultPack = safe.defaultPack.trim();
  if (typeof safe.defaultPreset === 'string' && safe.defaultPreset.trim()) patch.defaultPreset = safe.defaultPreset.trim();
  if (typeof safe.host === 'string' && safe.host.trim()) patch.host = safe.host.trim();
  if (safe.port !== undefined && Number.isInteger(Number(safe.port))) patch.port = Number(safe.port);
  if (safe.autoOpenBrowser !== undefined) patch.autoOpenBrowser = Boolean(safe.autoOpenBrowser);
  if (safe.mockDefault !== undefined) patch.mockDefault = Boolean(safe.mockDefault);
  if (Array.isArray(safe.savedProfiles)) patch.savedProfiles = safe.savedProfiles;

  saveLocalConfig(rootDir, patch);
  const rtSync = {};
  if (patch.transport && patch.transport.provider) rtSync.provider = patch.transport.provider;
  if (patch.transport && patch.transport.baseUrl) rtSync.baseUrl = patch.transport.baseUrl;
  if (patch.profiles && patch.profiles.prose) {
    if (patch.profiles.prose.model) rtSync.proseModel = patch.profiles.prose.model;
    if (patch.profiles.prose.thinkingLevel) rtSync.thinkingLevel = patch.profiles.prose.thinkingLevel;
    if (patch.profiles.prose.temperature !== undefined) rtSync.temperature = patch.profiles.prose.temperature;
    if (patch.profiles.prose.maxOutputTokens !== undefined) rtSync.maxOutputTokens = patch.profiles.prose.maxOutputTokens;
  }
  if (patch.profiles && patch.profiles.aux) {
    if (patch.profiles.aux.model) rtSync.auxModel = patch.profiles.aux.model;
    if (patch.profiles.aux.provider !== undefined) rtSync.auxProvider = patch.profiles.aux.provider;
    if (patch.profiles.aux.baseUrl !== undefined) rtSync.auxBaseUrl = patch.profiles.aux.baseUrl;
  }
  if (patch.billingMode) rtSync.billingMode = patch.billingMode;
  if (patch.uploadBudget) rtSync.uploadBudget = patch.uploadBudget;
  if (Object.keys(rtSync).length > 0) setRuntimeConn(rtSync);
  return getPublicConn(rootDir);
}

module.exports = {
  ConfigError,
  DEFAULT_ROOT,
  BILLING_MODES,
  UPLOAD_BUDGETS,
  normalizeBillingMode,
  normalizeUploadBudget,
  loadConfig,
  getRuntimeConn,
  setRuntimeConn,
  resetRuntimeConn,
  getPublicConn,
  saveLocalConfig,
  resetLocalConfig,
  readLocalEnvKey,
  saveLocalApiKey,
  deleteLocalApiKey,
  maskSecret,
  listSavedProfiles,
  saveProfileSnapshot,
  deleteProfileSnapshot,
  exportPortableConfig,
  importPortableConfig
};
