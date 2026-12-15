'use strict';

const { PartialStreamBuffer, mergeUsage } = require('./telemetry');

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function buildOpenAIEndpoint(baseUrl) {
  const clean = String(baseUrl || '').replace(/\/+$/, '');
  if (clean.endsWith('/chat/completions')) return clean;
  if (clean.endsWith('/v1beta')) return `${clean}/openai/chat/completions`;
  return `${clean}/chat/completions`;
}

function buildOpenAIPayload(messages, opts = {}) {
  const body = {
    model: opts.model,
    messages: (messages || []).map((m) => ({ role: m.role, content: String(m.content || '') }))
  };
  if (opts.temperature !== undefined && opts.temperature !== null) body.temperature = Number(opts.temperature);
  if (opts.topP !== undefined && opts.topP !== null) body.top_p = Number(opts.topP);
  if (opts.maxOutputTokens !== undefined && opts.maxOutputTokens !== null && Number(opts.maxOutputTokens) > 0) {
    body.max_tokens = Number(opts.maxOutputTokens);
  }
  if (opts.json) {
    body.response_format = { type: 'json_object' };
  }
  if (opts.stream) {
    body.stream = true;
    body.stream_options = { include_usage: true };
  }
  if (opts.thinkingLevel && !['auto', 'preset', 'off'].includes(String(opts.thinkingLevel).toLowerCase())) {
    body.reasoning_effort = String(opts.thinkingLevel).toLowerCase();
  }
  return body;
}

function inspectOpenAISoftError(rawText, parsed = null) {
  const trimmed = String(rawText || '').trim();
  if (/^blockReason:\s*(PROHIBITED_CONTENT|SAFETY|BLOCKLIST|RECITATION)\b/i.test(trimmed)) {
    return `PROHIBITED / 代理返回拦截文本: ${trimmed.slice(0, 180)}`;
  }
  if (/^<!doctype html|^<html/i.test(trimmed)) {
    return `HTTP 200 上游返回 HTML 错误页: ${trimmed.slice(0, 180)}`;
  }
  if (parsed && parsed.error) {
    const msg = typeof parsed.error === 'string' ? parsed.error : (parsed.error.message || JSON.stringify(parsed.error));
    return `HTTP 200 上游软错误: ${msg}`;
  }
  if (parsed && parsed.choices && parsed.choices[0]) {
    const c = parsed.choices[0];
    const msgText = String((c.message && c.message.content) || '');
    if (/^blockReason:\s*(PROHIBITED_CONTENT|SAFETY|BLOCKLIST|RECITATION)\b/i.test(msgText.trim())) {
      return `PROHIBITED / 代理返回拦截文本: ${msgText.trim().slice(0, 180)}`;
    }
  }
  return null;
}

function extractOpenAIUsage(data) {
  const u = data && data.usage;
  if (!u) return {};
  return {
    promptTokens: Number(u.prompt_tokens || 0),
    cachedTokens: Number((u.prompt_tokens_details && u.prompt_tokens_details.cached_tokens) || 0),
    thoughtTokens: Number((u.completion_tokens_details && u.completion_tokens_details.reasoning_tokens) || 0),
    completionTokens: Number(u.completion_tokens || 0)
  };
}

async function consumeOpenAISse(resp, { onChunk, buffer }) {
  const reader = resp.body.getReader();
  const decoder = new TextDecoder('utf-8');
  let carry = '';
  let usage = {};

  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    carry += decoder.decode(value, { stream: true });
    const lines = carry.split(/\r?\n/);
    carry = lines.pop() || '';

    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line || line.startsWith(':')) continue;
      if (/^<!doctype html|^<html/i.test(line)) {
        throw new Error(`HTTP 200 流式上游返回 HTML 错误页: ${line.slice(0, 160)}`);
      }
      if (line.startsWith('{') && line.includes('"error"')) {
        let obj = null;
        try { obj = JSON.parse(line); } catch {}
        const soft = inspectOpenAISoftError(line, obj);
        if (soft) throw new Error(soft);
      }
      if (!line.startsWith('data:')) continue;
      const payload = line.slice(5).trim();
      if (!payload || payload === '[DONE]') continue;

      let obj;
      try {
        obj = JSON.parse(payload);
      } catch {
        continue;
      }
      const soft = inspectOpenAISoftError(payload, obj);
      if (soft) throw new Error(soft);

      const u = extractOpenAIUsage(obj);
      if (u.promptTokens || u.completionTokens || u.cachedTokens || u.thoughtTokens) {
        usage = mergeUsage(usage, u);
      }

      const choice = obj.choices && obj.choices[0];
      if (!choice) continue;
      if (['content_filter', 'SAFETY', 'PROHIBITED_CONTENT'].includes(choice.finish_reason) && !buffer.hasPartial()) {
        throw new Error(`PROHIBITED / 输出被拦截: ${choice.finish_reason}`);
      }
      const delta = choice.delta || {};
      const thoughtDelta = delta.reasoning_content || delta.reasoning || '';
      const textDelta = delta.content || '';
      if (thoughtDelta) {
        buffer.append(thoughtDelta, true);
        if (onChunk) onChunk(thoughtDelta, true);
      }
      if (textDelta) {
        buffer.append(textDelta, false);
        if (onChunk) onChunk(textDelta, false);
      }
    }
  }

  return usage;
}

async function callOpenAICompat(messages, opts = {}) {
  const apiKey = opts.apiKey;
  if (!apiKey) throw new Error('缺少 API Key（GEMINI_API_KEY）');

  const url = buildOpenAIEndpoint(opts.baseUrl);
  const payload = buildOpenAIPayload(messages, opts);
  const timeoutMs = Number(opts.timeoutMs || 300000);
  const maxAttempts = Number(opts.maxAttempts || 4);

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const buffer = new PartialStreamBuffer();

    try {
      const resp = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey}`
        },
        body: JSON.stringify(payload),
        signal: controller.signal
      });

      if (!resp.ok) {
        const errText = await resp.text().catch(() => '');
        clearTimeout(timer);
        if ((resp.status === 429 || resp.status >= 500) && attempt < maxAttempts) {
          const wait = resp.status === 429 ? 12000 + Math.floor(Math.random() * 4000) : attempt * 4000;
          await sleep(wait);
          continue;
        }
        throw new Error(`OpenAI 兼容接口返回 ${resp.status}: ${errText.slice(0, 500)}`);
      }

      if (opts.stream && resp.body) {
        const usage = await consumeOpenAISse(resp, { onChunk: opts.onChunk, buffer });
        clearTimeout(timer);
        if (!buffer.text.trim()) {
          throw new Error('OpenAI 兼容流式响应正文为空');
        }
        const streamSoft = inspectOpenAISoftError(buffer.text, null);
        if (streamSoft) throw new Error(streamSoft);
        return { text: buffer.text, thoughts: buffer.thoughts, usage, rescuedChars: 0 };
      }

      const rawText = await resp.text();
      clearTimeout(timer);
      let data = null;
      try {
        data = JSON.parse(rawText);
      } catch {
        const soft = inspectOpenAISoftError(rawText, null);
        throw new Error(soft || `返回非 JSON 响应: ${rawText.slice(0, 240)}`);
      }
      const soft = inspectOpenAISoftError(rawText, data);
      if (soft) throw new Error(soft);

      const msg = data && data.choices && data.choices[0] && data.choices[0].message;
      const content = msg && msg.content;
      if (typeof content !== 'string' || !content.trim()) {
        throw new Error(`响应缺少 choices[0].message.content: ${rawText.slice(0, 300)}`);
      }
      return {
        text: content,
        thoughts: (msg && (msg.reasoning_content || msg.reasoning)) || '',
        usage: extractOpenAIUsage(data),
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
      const retryable = !/PROHIBITED|SAFETY|缺少 API Key/i.test(msg)
        && attempt < maxAttempts
        && /abort|network|fetch|429|5\d\d|ECONN|ETIMEDOUT|流式响应正文为空|缺少 choices\[0\]\.message\.content/i.test(msg);
      if (retryable) {
        await sleep(attempt * 3000);
        continue;
      }
      throw err;
    }
  }
  throw new Error('OpenAI 兼容请求多次重试后失败');
}

module.exports = {
  buildOpenAIEndpoint,
  buildOpenAIPayload,
  inspectOpenAISoftError,
  callOpenAICompat
};
