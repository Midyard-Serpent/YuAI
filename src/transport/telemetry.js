'use strict';

const fs = require('fs');
const path = require('path');

class PartialStreamBuffer {
  constructor() {
    this.text = '';
    this.thoughts = '';
    this.chunks = 0;
  }

  append(delta, isThought = false) {
    if (!delta) return;
    this.chunks += 1;
    if (isThought) this.thoughts += delta;
    else this.text += delta;
  }

  hasPartial() {
    return this.text.trim().length > 0;
  }
}

class TelemetryRing {
  constructor({ maxEntries = 50, logFile = null } = {}) {
    this.maxEntries = maxEntries;
    this.logFile = logFile;
    this.entries = [];
    this._seq = 0;
  }

  record(item) {
    const promptTokens = Number(item.promptTokens || 0);
    const cachedTokens = Number(item.cachedTokens || 0);
    const thoughtTokens = Number(item.thoughtTokens || 0);
    const completionTokens = Number(item.completionTokens || 0);
    const cacheHitRate = promptTokens > 0 ? Number((cachedTokens / promptTokens).toFixed(4)) : 0;
    const totalOutTokens = thoughtTokens + completionTokens;
    const thoughtRatio = totalOutTokens > 0 ? Number((thoughtTokens / totalOutTokens).toFixed(4)) : 0;

    const entry = {
      id: `req-${Date.now().toString(36)}-${++this._seq}`,
      ts: new Date().toISOString(),
      traffic: item.traffic || 'prose',
      stage: item.stage || 'unknown',
      provider: item.provider || 'mock',
      model: item.model || '',
      billingMode: item.billingMode || '',
      prefixHash: item.prefixHash || '',
      promptTokens,
      cachedTokens,
      thoughtTokens,
      completionTokens,
      cacheHitRate,
      thoughtRatio,
      ttftMs: Math.max(0, Math.round(Number(item.ttftMs || 0))),
      latencyMs: Math.max(0, Math.round(Number(item.latencyMs || 0))),
      finishReason: String(item.finishReason || ''),
      ok: Boolean(item.ok),
      rescuedChars: Number(item.rescuedChars || 0),
      error: item.error ? String(item.error).slice(0, 240) : ''
    };

    this.entries.unshift(entry);
    if (this.entries.length > this.maxEntries) {
      this.entries.length = this.maxEntries;
    }

    if (this.logFile) {
      try {
        fs.mkdirSync(path.dirname(this.logFile), { recursive: true });
        fs.appendFileSync(this.logFile, JSON.stringify(entry) + '\n', 'utf8');
      } catch {
        // 遥测写日志失败不阻断主流程
      }
    }
    return entry;
  }

  list(limit = 50) {
    return this.entries.slice(0, limit);
  }
}

function mergeUsage(prev = {}, next = {}) {
  const out = {};
  for (const k of ['promptTokens', 'cachedTokens', 'thoughtTokens', 'completionTokens']) {
    out[k] = Math.max(Number(prev[k] || 0), Number(next[k] || 0));
  }
  return out;
}

module.exports = { TelemetryRing, PartialStreamBuffer, mergeUsage };
