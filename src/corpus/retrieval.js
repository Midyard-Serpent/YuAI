'use strict';

const fs = require('fs');
const path = require('path');
const { readJsonStrict, loadPackConfig } = require('./loader');

function tokenize(text) {
  const tokens = [];
  const str = String(text || '');
  const latin = str.toLowerCase().match(/[a-z0-9_]+/g) || [];
  tokens.push(...latin);
  const cjk = str.match(/[\u3400-\u9fff]+/g) || [];
  for (const run of cjk) {
    if (run.length === 1) {
      tokens.push(run);
    } else {
      for (let i = 0; i < run.length - 1; i++) {
        tokens.push(run.slice(i, i + 2));
      }
    }
  }
  return tokens;
}

function buildTermFreq(tokens) {
  const tf = new Map();
  for (const t of tokens) tf.set(t, (tf.get(t) || 0) + 1);
  return { tf, length: tokens.length };
}

function buildAliasLookup(aliasGroups) {
  const map = new Map();
  for (const group of aliasGroups || []) {
    if (!Array.isArray(group) || group.length < 2) continue;
    const clean = group.map((x) => String(x || '').trim()).filter(Boolean);
    for (const term of clean) {
      const prev = map.get(term) || new Set([term]);
      for (const other of clean) prev.add(other);
      map.set(term, prev);
    }
  }
  return map;
}

function getSeriesWorldbook(worldbookJson, seriesName) {
  if (!worldbookJson || !worldbookJson.series || !seriesName || seriesName === '原创') {
    return null;
  }
  const entries = Object.entries(worldbookJson.series);
  const exact = entries.find(([k]) => k === seriesName);
  if (exact) return { seriesName: exact[0], data: exact[1] };
  const fuzzy = entries.find(([k]) => k.includes(seriesName) || seriesName.includes(k));
  if (fuzzy) return { seriesName: fuzzy[0], data: fuzzy[1] };
  return null;
}

class CorpusIndex {
  constructor({ packConfig, treeIndex, scenesMap, exemplars = [] }) {
    this.packConfig = packConfig || {};
    this.treeIndex = treeIndex;
    this.scenesMap = scenesMap || {};
    this.exemplars = exemplars || [];
    this.scenes = Array.isArray(treeIndex && treeIndex.scenes) ? treeIndex.scenes : [];
    this.baseAliasLookup = buildAliasLookup(this.packConfig.aliases);
    this.revealEdges = Array.isArray(this.packConfig.revealEdges) ? this.packConfig.revealEdges : [];

    // 预计算 BM25F 词频与真实文档总词长 dl
    this.docFreq = new Map();
    this.docRecords = this.scenes.map((sc) => {
      const text = this.scenesMap[sc.nodeId] || '';
      const titleTokens = tokenize(`${sc.workTitle} ${sc.arcTitle} ${sc.series}`);
      const bodyTokens = tokenize(text);
      const { tf: titleTf, length: titleLen } = buildTermFreq(titleTokens);
      const { tf: bodyTf, length: bodyLen } = buildTermFreq(bodyTokens);
      const seen = new Set([...titleTf.keys(), ...bodyTf.keys()]);
      for (const t of seen) this.docFreq.set(t, (this.docFreq.get(t) || 0) + 1);
      return { sc, text, titleTf, titleLen, bodyTf, bodyLen };
    });

    const n = Math.max(1, this.docRecords.length);
    this.N = this.docRecords.length;
    this.avgTitleLen = this.docRecords.reduce((s, d) => s + d.titleLen, 0) / n;
    this.avgBodyLen = this.docRecords.reduce((s, d) => s + d.bodyLen, 0) / n;
  }

  static fromPackDir(packDir) {
    const packConfig = loadPackConfig(packDir);
    const builtDir = path.join(packDir, 'built');
    const idxFile = path.join(builtDir, 'tree_index.json');
    const scFile = path.join(builtDir, 'scenes.json');
    const exFile = path.join(builtDir, 'exemplars.json');
    if (!fs.existsSync(idxFile) || !fs.existsSync(scFile)) {
      throw new Error(`作者包索引未构建，请先运行 build-pack: ${packDir}`);
    }
    return new CorpusIndex({
      packConfig,
      treeIndex: readJsonStrict(idxFile),
      scenesMap: readJsonStrict(scFile),
      exemplars: fs.existsSync(exFile) ? readJsonStrict(exFile) : []
    });
  }

  // 根据 maxOrder 计算有效别名集合（含延迟揭晓边 `实为`，严防剧透）
  expandTerms(query, maxOrder = null) {
    const rawTerms = String(query || '')
      .trim()
      .split(/[\s,，、/|]+/)
      .map((x) => x.trim())
      .filter(Boolean);

    const activeEdges = this.revealEdges.filter(
      (e) => maxOrder === null || maxOrder === undefined || Number(e.revealOrder) <= Number(maxOrder)
    );

    const expandedGroups = rawTerms.map((term) => {
      const group = new Set([term]);
      if (this.baseAliasLookup.has(term)) {
        for (const a of this.baseAliasLookup.get(term)) group.add(a);
      }
      for (const edge of activeEdges) {
        if (edge.s === term) group.add(edge.o);
        if (edge.o === term) group.add(edge.s);
      }
      return Array.from(group);
    });

    return { rawTerms, expandedGroups };
  }

  grepCorpus(query, opts = {}) {
    const mode = opts.mode || 'or';
    const sortBy = opts.sortBy || 'relevance';
    const maxOrder = opts.maxOrder !== undefined && opts.maxOrder !== null ? Number(opts.maxOrder) : null;
    const offset = Math.max(0, Number(opts.offset || 0));
    const limit = Math.max(1, Number(opts.limit || 8));

    const { rawTerms, expandedGroups } = this.expandTerms(query, maxOrder);
    if (rawTerms.length === 0) {
      return { hits: [], totalMatched: 0, distributionFooter: '（空查询）', buckets: [] };
    }

    const qTokens = [];
    for (const grp of expandedGroups) {
      for (const t of grp) qTokens.push(...tokenize(t));
    }
    const qTf = buildTermFreq(qTokens).tf;

    let regex = null;
    if (mode === 'regex') {
      regex = new RegExp(query, 'i');
    }

    const k1 = 1.5;
    const b = 0.75;
    const scored = [];
    const exRaw = opts.excludePattern !== undefined
      ? opts.excludePattern
      : ((!opts.series || opts.series === '原创') ? this.packConfig.retrievalExcludePattern : '');
    let excludeRe = null;
    if (exRaw) {
      try { excludeRe = new RegExp(exRaw, 'i'); } catch {}
    }

    for (const rec of this.docRecords) {
      const { sc, text } = rec;
      if (maxOrder !== null && sc.order > maxOrder) continue;
      if (opts.series && opts.series !== '原创' && sc.series !== opts.series) continue;
      if (opts.mood && sc.mood !== opts.mood) continue;
      if (excludeRe && excludeRe.test(`${sc.workTitle}\n${sc.arcTitle}\n${(sc.tags || []).join(' ')}`)) continue;

      const haystack = `${sc.workTitle}\n${sc.arcTitle}\n${text}`;
      const lowerHay = haystack.toLowerCase();

      // 精确关键词 / 别名 / 正则匹配门控
      let lexicalMatched = false;
      if (mode === 'regex' && regex) {
        lexicalMatched = regex.test(haystack);
      } else if (mode === 'and') {
        lexicalMatched = expandedGroups.every((grp) => grp.some((term) => lowerHay.includes(term.toLowerCase())));
      } else {
        lexicalMatched = expandedGroups.some((grp) => grp.some((term) => lowerHay.includes(term.toLowerCase())));
      }

      // BM25F 评分（标题权重 2.0，正文权重 1.0，使用真实总词长 dl）
      let bm25 = 0;
      for (const [term, qn] of qTf) {
        const df = this.docFreq.get(term);
        if (!df) continue;
        const idf = Math.log(1 + (this.N - df + 0.5) / (df + 0.5));
        const rarityWeight = sortBy === 'rarity' ? (1 + idf) : 1;

        const tfTitle = rec.titleTf.get(term) || 0;
        const tfBody = rec.bodyTf.get(term) || 0;
        if (!tfTitle && !tfBody) continue;

        const normTitle = tfTitle > 0 ? (tfTitle * (k1 + 1)) / (tfTitle + k1 * (1 - b + (b * rec.titleLen) / Math.max(1, this.avgTitleLen))) : 0;
        const normBody = tfBody > 0 ? (tfBody * (k1 + 1)) / (tfBody + k1 * (1 - b + (b * rec.bodyLen) / Math.max(1, this.avgBodyLen))) : 0;
        bm25 += idf * rarityWeight * (normTitle * 2.0 + normBody) * qn;
      }

      if (!lexicalMatched && mode !== 'or') continue;
      if (!lexicalMatched && bm25 <= 0) continue;

      const bonus = lexicalMatched ? 2.5 : 0;
      scored.push({
        nodeId: sc.nodeId,
        order: sc.order,
        series: sc.series,
        workTitle: sc.workTitle,
        arcTitle: sc.arcTitle,
        mood: sc.mood,
        charCount: sc.charCount,
        score: Number((bm25 + bonus).toFixed(3)),
        lexicalMatched,
        text
      });
    }

    // 盲区统计（基于时间桶划分）
    const totalMatched = scored.length;
    const { buckets, footer } = this._buildDistribution(scored, offset, limit);

    let ordered;
    if (sortBy === 'diversity' && scored.length > limit) {
      ordered = this._bucketDiversify(scored);
    } else {
      ordered = scored.slice().sort((a, b) => b.score - a.score || a.order - b.order);
    }

    const page = ordered.slice(offset, offset + limit);
    return {
      hits: page,
      totalMatched,
      distributionFooter: footer,
      buckets
    };
  }

  _buildDistribution(hits, offset, limit) {
    if (!hits.length) {
      return { buckets: [], footer: '分布: 无命中场景' };
    }
    const maxOrd = Math.max(...hits.map((h) => h.order), 1);
    const minOrd = Math.min(...hits.map((h) => h.order), 1);
    const bucketCount = Math.min(5, Math.max(2, Math.ceil(hits.length / 2)));
    const span = Math.max(1, maxOrd - minOrd + 1);
    const step = Math.ceil(span / bucketCount);

    const buckets = [];
    for (let i = 0; i < bucketCount; i++) {
      const lo = minOrd + i * step;
      const hi = i === bucketCount - 1 ? maxOrd : Math.min(maxOrd, lo + step - 1);
      const count = hits.filter((h) => h.order >= lo && h.order <= hi).length;
      if (count > 0) buckets.push({ range: `序${lo}~${hi}`, lo, hi, count });
    }
    const hasMore = offset + limit < hits.length;
    const tailHint = hasMore ? ` [尚有未展示区间，可传 offset=${offset + limit}]` : '';
    const footer = `分布: ${buckets.map((b) => `${b.range}(${b.count})`).join(' | ')}${tailHint}`;
    return { buckets, footer };
  }

  _bucketDiversify(hits) {
    const maxOrd = Math.max(...hits.map((h) => h.order), 1);
    const minOrd = Math.min(...hits.map((h) => h.order), 1);
    const bucketCount = 6;
    const step = Math.max(1, Math.ceil((maxOrd - minOrd + 1) / bucketCount));
    const buckets = Array.from({ length: bucketCount }, () => []);

    for (const h of hits) {
      const bi = Math.min(bucketCount - 1, Math.floor((h.order - minOrd) / step));
      buckets[bi].push(h);
    }
    for (const b of buckets) b.sort((a, b2) => b2.score - a.score);

    const roundRobin = [];
    let pushed = true;
    while (pushed) {
      pushed = false;
      for (const b of buckets) {
        if (b.length > 0) {
          roundRobin.push(b.shift());
          pushed = true;
        }
      }
    }
    return roundRobin;
  }

  selectExemplars({ series = '', mood = '', count = 2, maxTotalChars = 7000 } = {}) {
    let pool = this.exemplars.slice();
    const isSeriesMatch = (ex) => Boolean(series && series !== '原创' && (ex.series === series || ex.series.includes(series) || series.includes(ex.series)));

    if (!series || series === '原创' || !pool.some(isSeriesMatch)) {
      const exPat = this.packConfig.exemplarExcludePattern;
      if (exPat) {
        try {
          const exRe = new RegExp(exPat, 'i');
          const filtered = pool.filter((ex) => !exRe.test(`${ex.workTitle || ''}\n${ex.arcTitle || ''}\n${ex.series || ''}`));
          if (filtered.length > 0) pool = filtered;
        } catch {}
      }
    }

    const prioritySeries = Array.isArray(this.packConfig.exemplarSeriesPriority) ? this.packConfig.exemplarSeriesPriority : [];
    const isPriority = (ex) => prioritySeries.some((s) => ex.series === s || ex.series.includes(s));

    const tiers = [
      pool.filter((ex) => isSeriesMatch(ex) && (!mood || ex.mood === mood)),
      pool.filter((ex) => isSeriesMatch(ex)),
      pool.filter((ex) => isPriority(ex) && (!mood || ex.mood === mood)),
      pool.filter((ex) => isPriority(ex)),
      pool.filter((ex) => !mood || ex.mood === mood),
      pool
    ];

    const picked = [];
    const seenIds = new Set();
    const seenWorks = new Set();
    let totalChars = 0;

    const tryPick = (allowSameWork) => {
      for (const tier of tiers) {
        for (const ex of tier) {
          if (picked.length >= count) return;
          if (seenIds.has(ex.nodeId)) continue;
          if (!allowSameWork && seenWorks.has(ex.workTitle)) continue;
          if (picked.length > 0 && totalChars + ex.charCount > maxTotalChars) continue;
          seenIds.add(ex.nodeId);
          if (ex.workTitle) seenWorks.add(ex.workTitle);
          picked.push(ex);
          totalChars += ex.charCount;
        }
      }
    };

    tryPick(false);
    if (picked.length < count) tryPick(true);

    picked.sort((a, b) => a.order - b.order);
    return picked;
  }

  selectWholeWorks({ series = '', topic = '', maxChars = 120000, maxWorks = 0, excludePattern, alwaysApplyExclude = false } = {}) {
    const budget = Math.max(2000, Number(maxChars || 120000));
    const grouped = new Map();
    for (const sc of this.scenes) {
      const workSeries = String(sc.series || '原创');
      const workTitle = String(sc.workTitle || sc.nodeId || '未命名');
      const key = `${workSeries}::${workTitle}`;
      if (!grouped.has(key)) {
        grouped.set(key, { series: workSeries, workTitle, minOrder: Number(sc.order || 0), scenes: [] });
      }
      const g = grouped.get(key);
      g.minOrder = Math.min(g.minOrder, Number(sc.order || 0));
      g.scenes.push(sc);
    }

    let allWorks = Array.from(grouped.values()).map((g) => {
      g.scenes.sort((a, b) => Number(a.order || 0) - Number(b.order || 0));
      const text = g.scenes
        .map((sc) => String(this.scenesMap[sc.nodeId] || '').trim())
        .filter(Boolean)
        .join('\n\n');
      return {
        series: g.series,
        workTitle: g.workTitle,
        minOrder: g.minOrder,
        sceneCount: g.scenes.length,
        charCount: text.length,
        text
      };
    }).filter((w) => w.charCount > 0);

    const isSeriesMatch = (w) => Boolean(
      series && series !== '原创' &&
      (w.series === series || w.series.includes(series) || series.includes(w.series))
    );

    const hasMatchedSeries = allWorks.some(isSeriesMatch);
    const defaultEx = [this.packConfig.exemplarExcludePattern, this.packConfig.seriesExcludePattern]
      .filter(Boolean)
      .join('|');
    const exRaw = excludePattern !== undefined
      ? excludePattern
      : ((alwaysApplyExclude || !series || series === '原创' || !hasMatchedSeries) ? defaultEx : '');
    if (exRaw) {
      try {
        const exRe = new RegExp(exRaw, 'i');
        const filtered = allWorks.filter((w) => !exRe.test(`${w.workTitle}\n${w.series}`));
        if (filtered.length > 0) allWorks = filtered;
      } catch {}
    }

    const topicTokens = Array.from(new Set(tokenize(topic))).filter(Boolean);
    const scoreTopic = (w) => {
      if (!topicTokens.length) return 0;
      const titleSet = new Set(tokenize(`${w.workTitle} ${w.series}`));
      const bodySet = new Set(tokenize(w.text.slice(0, 3000)));
      let s = 0;
      for (const tk of topicTokens) {
        if (titleSet.has(tk)) s += 3;
        if (bodySet.has(tk)) s += 1;
      }
      return s;
    };

    const prioritySeries = Array.isArray(this.packConfig.exemplarSeriesPriority)
      ? this.packConfig.exemplarSeriesPriority
      : [];
    const tierRank = (w) => {
      if (isSeriesMatch(w)) return 0;
      if (prioritySeries.some((s) => w.series === s || w.series.includes(s))) return 1;
      return 2;
    };

    for (const w of allWorks) w.topicScore = scoreTopic(w);
    allWorks.sort((a, b) => (tierRank(a) - tierRank(b)) || (b.topicScore - a.topicScore) || (a.minOrder - b.minOrder));

    const works = [];
    let totalChars = 0;
    let truncatedCount = 0;
    const workLimit = Math.max(0, Number(maxWorks || 0));

    for (const w of allWorks) {
      if (workLimit > 0 && works.length >= workLimit) break;
      if (works.length === 0 && w.charCount > budget) {
        let cut = w.text.lastIndexOf('\n', budget);
        if (cut < Math.floor(budget * 0.6)) cut = budget;
        const trimmed = w.text.slice(0, cut).trim();
        works.push({
          series: w.series,
          workTitle: w.workTitle,
          sceneCount: w.sceneCount,
          charCount: trimmed.length,
          text: trimmed,
          truncated: true
        });
        totalChars += trimmed.length;
        truncatedCount += 1;
        break;
      }
      if (totalChars + w.charCount > budget) {
        continue;
      }
      works.push({
        series: w.series,
        workTitle: w.workTitle,
        sceneCount: w.sceneCount,
        charCount: w.charCount,
        text: w.text,
        truncated: false
      });
      totalChars += w.charCount;
    }

    return { works, totalChars, truncatedCount };
  }
}

module.exports = {
  tokenize,
  buildAliasLookup,
  getSeriesWorldbook,
  CorpusIndex
};
