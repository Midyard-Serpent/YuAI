'use strict';

const { PartialStreamBuffer, mergeUsage } = require('./telemetry');

const DEFAULT_SAFETY_CATEGORIES = [
  'HARM_CATEGORY_HARASSMENT',
  'HARM_CATEGORY_HATE_SPEECH',
  'HARM_CATEGORY_SEXUALLY_EXPLICIT',
  'HARM_CATEGORY_DANGEROUS_CONTENT',
  'HARM_CATEGORY_CIVIC_INTEGRITY'
];

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function normalizeGeminiBaseUrl(baseUrl) {
  let clean = String(baseUrl || 'https://generativelanguage.googleapis.com/v1beta').trim().replace(/\/+$/, '');
  if (!clean) clean = 'https://generativelanguage.googleapis.com/v1beta';
  clean = clean.replace(/\/openai$/i, '');
  if (!/\/(?:v1beta|v1alpha|v1)$/i.test(clean)) {
    clean = `${clean}/v1beta`;
  }
  return clean;
}

function buildGeminiEndpoint(baseUrl, model, stream) {
  const clean = normalizeGeminiBaseUrl(baseUrl);
  const method = stream ? 'streamGenerateContent?alt=sse' : 'generateContent';
  return `${clean}/models/${encodeURIComponent(model)}:${method}`;
}

function extractGeminiSystemParts(messages = []) {
  const sysParts = [];
  for (const m of messages || []) {
    const role = (m && m.role) || 'user';
    const text = String((m && m.content) || '');
    if (!text) continue;
    if (role === 'system') sysParts.push({ text });
    else break;
  }
  return sysParts;
}

async function createGeminiCachedContent({
  baseUrl,
  apiKey,
  model,
  systemParts = [],
  ttlSeconds = 1800,
  timeoutMs = 30000
} = {}) {
  if (!apiKey) throw new Error('缺少 API Key（GEMINI_API_KEY）');
  const clean = normalizeGeminiBaseUrl(baseUrl);
  const fullModel = String(model || '').startsWith('models/') ? String(model) : `models/${model}`;
  const url = `${clean}/cachedContents`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Number(timeoutMs || 30000));

  try {
    const resp = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': apiKey
      },
      body: JSON.stringify({
        model: fullModel,
        systemInstruction: { parts: systemParts },
        contents: [{ role: 'user', parts: [{ text: 'Context initialized.' }] }],
        ttl: `${Math.max(60, Number(ttlSeconds || 1800))}s`
      }),
      signal: controller.signal
    });
    if (!resp.ok) {
      const errText = await resp.text().catch(() => '');
      const err = new Error(`创建 Gemini 显式缓存失败 (${resp.status}): ${errText.slice(0, 300)}`);
      err.status = resp.status;
      throw err;
    }
    const data = await resp.json();
    return {
      name: data.name,
      expireTime: data.expireTime || ''
    };
  } finally {
    clearTimeout(timer);
  }
}

function normalizeModelParams(model, opts = {}) {
  const m = String(model || '').toLowerCase();
  let thinkingLevel = opts.thinkingLevel;
  let maxOutputTokens = opts.maxOutputTokens;
  const isProTier = /(?:4-hydrogen|4-neon|4-argon|gemini-3\.1-pro|gemini-2\.5-pro|\bpro\b)/i.test(m) && !/flash/i.test(m);
  if (isProTier && String(thinkingLevel || '').toLowerCase() === 'minimal') {
    thinkingLevel = 'low';
  }
  if (maxOutputTokens !== undefined && maxOutputTokens !== null && Number(maxOutputTokens) > 0) {
    maxOutputTokens = Math.min(65536, Math.max(256, Number(maxOutputTokens)));
  }
  return { ...opts, thinkingLevel, maxOutputTokens };
}

function buildGeminiPayload(messages, opts = {}) {
  const normOpts = normalizeModelParams(opts.model, opts);
  const sysParts = [];
  const contents = [];

  for (const m of messages || []) {
    const role = m.role || 'user';
    const text = String(m.content || '');
    if (!text) continue;

    if (role === 'system' && contents.length === 0) {
      sysParts.push({ text });
      continue;
    }

    const mappedRole = role === 'assistant' ? 'model' : 'user';
    const contentText = role === 'system' ? `[System Note]\n${text}` : text;
    const prev = contents[contents.length - 1];
    if (prev && prev.role === mappedRole) {
      prev.parts.push({ text: contentText });
    } else {
      contents.push({ role: mappedRole, parts: [{ text: contentText }] });
    }
  }

  if (contents.length === 0) {
    contents.push({ role: 'user', parts: [{ text: '' }] });
  }

  const generationConfig = {};
  if (normOpts.temperature !== undefined && normOpts.temperature !== null) generationConfig.temperature = Number(normOpts.temperature);
  if (normOpts.topP !== undefined && normOpts.topP !== null) generationConfig.topP = Number(normOpts.topP);
  if (normOpts.topK !== undefined && normOpts.topK !== null && Number(normOpts.topK) > 0) generationConfig.topK = Number(normOpts.topK);
  if (normOpts.maxOutputTokens !== undefined && normOpts.maxOutputTokens !== null && Number(normOpts.maxOutputTokens) > 0) {
    generationConfig.maxOutputTokens = Number(normOpts.maxOutputTokens);
  }
  if (normOpts.json) {
    generationConfig.responseMimeType = 'application/json';
  }
  if (normOpts.thinkingLevel && normOpts.thinkingLevel !== 'auto' && normOpts.thinkingLevel !== 'off') {
    const lvlMap = { minimal: 'MINIMAL', low: 'LOW', medium: 'MEDIUM', high: 'HIGH' };
    const lvl = lvlMap[String(normOpts.thinkingLevel).toLowerCase()];
    if (lvl) generationConfig.thinkingConfig = { thinkingLevel: lvl };
  }

  const payload = { contents, generationConfig };
  if (opts.cachedContentName) {
    payload.cachedContent = String(opts.cachedContentName);
  } else if (sysParts.length > 0) {
    payload.systemInstruction = { parts: sysParts };
  }
  const safetyThreshold = opts.safetyThreshold === undefined ? 'OFF' : String(opts.safetyThreshold);
  if (safetyThreshold && safetyThreshold.toLowerCase() !== 'default') {
    payload.safetySettings = DEFAULT_SAFETY_CATEGORIES.map((category) => ({
      category,
      threshold: safetyThreshold
    }));
  }
  return payload;
}

function extractGeminiUsage(data) {
  const u = data && data.usageMetadata;
  if (!u) return {};
  return {
    promptTokens: Number(u.promptTokenCount || 0),
    cachedTokens: Number(u.cachedContentTokenCount || 0),
    thoughtTokens: Number(u.thoughtsTokenCount || 0),
    completionTokens: Number(u.candidatesTokenCount || 0)
  };
}

function inspectGeminiSoftError(data) {
  if (!data || typeof data !== 'object') return '非法的响应对象';
  if (data.error) {
    const msg = data.error.message || JSON.stringify(data.error);
    return `Gemini 软错误: ${msg}`;
  }
  const blockReason = data.promptFeedback && data.promptFeedback.blockReason;
  if (blockReason) {
    return `PROHIBITED / Prompt 被拦截: ${blockReason}`;
  }
  const cand = Array.isArray(data.candidates) ? data.candidates[0] : null;
  if (cand && ['SAFETY', 'PROHIBITED_CONTENT', 'BLOCKLIST', 'RECITATION'].includes(cand.finishReason)) {
    const hasText = Boolean(cand.content && Array.isArray(cand.content.parts) && cand.content.parts.some((p) => p.text));
    if (!hasText) {
      return `PROHIBITED / 生成被拦截: ${cand.finishReason}`;
    }
  }
  return null;
}

function extractGeminiParts(cand) {
  const parts = (cand && cand.content && Array.isArray(cand.content.parts)) ? cand.content.parts : [];
  let text = '';
  let thoughts = '';
  for (const p of parts) {
    if (!p || typeof p.text !== 'string') continue;
    if (p.thought) thoughts += p.text;
    else text += p.text;
  }
  return { text, thoughts };
}

async function consumeGeminiSse(resp, { onChunk, buffer, startedAt = Date.now() }) {
  const reader = resp.body.getReader();
  const decoder = new TextDecoder('utf-8');
  let carry = '';
  let usage = {};
  let finishReason = '';
  let firstTokenAt = 0;

  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    carry += decoder.decode(value, { stream: true });
    const lines = carry.split(/\r?\n/);
    carry = lines.pop() || '';

    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line || line.startsWith(':')) continue;
      if (line.startsWith('{') && line.includes('"error"')) {
        let obj = null;
        try { obj = JSON.parse(line); } catch {}
        if (obj && obj.error) throw new Error(`HTTP 200 上游软错误: ${obj.error.message || line.slice(0, 200)}`);
      }
      if (!line.startsWith('data:')) continue;
      const jsonStr = line.slice(5).trim();
      if (!jsonStr || jsonStr === '[DONE]') continue;
      let chunkObj;
      try {
        chunkObj = JSON.parse(jsonStr);
      } catch {
        continue;
      }
      const softErr = inspectGeminiSoftError(chunkObj);
      if (softErr) throw new Error(softErr);

      const u = extractGeminiUsage(chunkObj);
      if (u.promptTokens || u.completionTokens || u.cachedTokens || u.thoughtTokens) {
        usage = mergeUsage(usage, u);
      }

      const cand = chunkObj.candidates && chunkObj.candidates[0];
      if (cand) {
        if (cand.finishReason) finishReason = String(cand.finishReason);
        const { text, thoughts } = extractGeminiParts(cand);
        if ((thoughts || text) && !firstTokenAt) firstTokenAt = Date.now();
        if (thoughts) {
          buffer.append(thoughts, true);
          if (onChunk) onChunk(thoughts, true);
        }
        if (text) {
          buffer.append(text, false);
          if (onChunk) onChunk(text, false);
        }
      }
    }
  }

  if (carry.trim().startsWith('data:')) {
    const jsonStr = carry.trim().slice(5).trim();
    try {
      const chunkObj = JSON.parse(jsonStr);
      const u = extractGeminiUsage(chunkObj);
      if (u.promptTokens || u.completionTokens || u.cachedTokens || u.thoughtTokens) {
        usage = mergeUsage(usage, u);
      }
      const cand = chunkObj.candidates && chunkObj.candidates[0];
      if (cand) {
        if (cand.finishReason) finishReason = String(cand.finishReason);
        const { text, thoughts } = extractGeminiParts(cand);
        if ((thoughts || text) && !firstTokenAt) firstTokenAt = Date.now();
        if (thoughts) { buffer.append(thoughts, true); if (onChunk) onChunk(thoughts, true); }
        if (text) { buffer.append(text, false); if (onChunk) onChunk(text, false); }
      }
    } catch {}
  }

  return {
    usage,
    finishReason,
    ttftMs: firstTokenAt ? Math.max(0, firstTokenAt - startedAt) : 0
  };
}

async function callGeminiNative(messages, opts = {}) {
  const apiKey = opts.apiKey;
  if (!apiKey) throw new Error('缺少 API Key（GEMINI_API_KEY）');

  const model = opts.model || 'gemini-3.1-pro-preview';
  const stream = Boolean(opts.stream);
  const normOpts = normalizeModelParams(model, { ...opts, model });
  const url = buildGeminiEndpoint(normOpts.baseUrl, model, stream);
  const payload = buildGeminiPayload(messages, normOpts);
  const timeoutMs = Number(normOpts.timeoutMs || 300000);
  const maxAttempts = Number(normOpts.maxAttempts || 4);

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const buffer = new PartialStreamBuffer();
    const reqStart = Date.now();

    try {
      const resp = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-key': apiKey
        },
        body: JSON.stringify(payload),
        signal: controller.signal
      });

      if (!resp.ok) {
        const errText = await resp.text().catch(() => '');
        clearTimeout(timer);
        if (resp.status === 413 || /request entity too large|payload too large|token count exceeds/i.test(errText)) {
          const sizeErr = new Error(`上传载荷过大 (${resp.status}): ${errText.slice(0, 300)}`);
          sizeErr.code = 'PAYLOAD_TOO_LARGE';
          sizeErr.status = resp.status;
          throw sizeErr;
        }
        if (opts.cachedContentName && (resp.status === 400 || resp.status === 404) && /cachedContent|cached_content|cache/i.test(errText)) {
          const cacheErr = new Error(`显式缓存不可用 (${resp.status}): ${errText.slice(0, 300)}`);
          cacheErr.code = 'CACHE_REJECTED';
          cacheErr.status = resp.status;
          throw cacheErr;
        }
        if ((resp.status === 429 || resp.status >= 500) && attempt < maxAttempts) {
          const wait = resp.status === 429 ? 12000 + Math.floor(Math.random() * 4000) : attempt * 4000;
          await sleep(wait);
          continue;
        }
        throw new Error(`Gemini 原生接口返回 ${resp.status}: ${errText.slice(0, 500)}`);
      }

      if (stream && resp.body) {
        const sseRes = await consumeGeminiSse(resp, { onChunk: normOpts.onChunk, buffer, startedAt: reqStart });
        clearTimeout(timer);
        if (!buffer.text.trim()) {
          throw new Error('Gemini 原生流式响应正文为空');
        }
        return {
          text: buffer.text,
          thoughts: buffer.thoughts,
          usage: sseRes.usage,
          finishReason: sseRes.finishReason || '',
          ttftMs: sseRes.ttftMs || 0,
          rescuedChars: 0
        };
      }

      const rawText = await resp.text();
      clearTimeout(timer);
      let data;
      try {
        data = JSON.parse(rawText);
      } catch {
        throw new Error(`Gemini 原生返回非 JSON 内容 (HTTP 200): ${rawText.slice(0, 240)}`);
      }
      const softErr = inspectGeminiSoftError(data);
      if (softErr) throw new Error(softErr);

      const cand = data.candidates && data.candidates[0];
      const { text, thoughts } = extractGeminiParts(cand);
      if (!text.trim()) {
        throw new Error(`Gemini 原生响应为空: ${JSON.stringify(data).slice(0, 300)}`);
      }
      return {
        text,
        thoughts,
        usage: extractGeminiUsage(data),
        finishReason: String((cand && cand.finishReason) || ''),
        ttftMs: Math.max(0, Date.now() - reqStart),
        rescuedChars: 0
      };
    } catch (err) {
      clearTimeout(timer);
      if (buffer.hasPartial()) {
        err.partialText = buffer.text;
        err.rescuedChars = buffer.text.length;
        throw err;
      }
      const msg = String((err && err.message) || err);
      const retryable = !/PROHIBITED|SAFETY|BLOCKLIST|RECITATION|缺少 API Key/i.test(msg)
        && attempt < maxAttempts
        && /abort|network|fetch|429|5\d\d|ECONN|ETIMEDOUT|流式响应正文为空|原生响应为空/i.test(msg);
      if (retryable) {
        await sleep(attempt * 3000);
        continue;
      }
      throw err;
    }
  }
  throw new Error('Gemini 原生请求多次重试后失败');
}

module.exports = {
  normalizeGeminiBaseUrl,
  normalizeModelParams,
  buildGeminiEndpoint,
  buildGeminiPayload,
  extractGeminiSystemParts,
  createGeminiCachedContent,
  inspectGeminiSoftError,
  callGeminiNative
};
