'use strict';

const fs = require('fs');
const path = require('path');
const { CHAPTER_HEADING_RE } = require('./cleaner');
const { loadPackConfig, loadCorpusWorks } = require('./loader');

const STANDALONE_BRACKET_RE = /^【[^】]{2,32}】$/;

function isArcHeading(line) {
  const s = String(line || '').trim();
  if (!s || s.length > 60) return false;
  return CHAPTER_HEADING_RE.test(s) || STANDALONE_BRACKET_RE.test(s);
}

function splitWorkIntoArcs(work, virtualArcMaxChars = 25000) {
  const paras = work.paragraphs || [];
  const arcs = [];
  let curTitle = work.title;
  let buf = [];

  const flushArc = () => {
    if (buf.length === 0) return;
    arcs.push({ title: curTitle, paragraphs: buf });
    buf = [];
  };

  for (const p of paras) {
    if (isArcHeading(p)) {
      if (buf.length > 0) flushArc();
      curTitle = p.replace(/^#+\s*/, '').trim();
      continue;
    }
    buf.push(p);
  }
  flushArc();

  // 若全书无章节标题且篇幅较长，则按虚拟卷段拆分，防止 L1 退化为单一巨桶
  if (arcs.length === 1 && work.charCount > virtualArcMaxChars) {
    const virtual = [];
    let part = [];
    let partChars = 0;
    let partIdx = 1;
    for (const p of arcs[0].paragraphs) {
      part.push(p);
      partChars += p.length;
      if (partChars >= virtualArcMaxChars) {
        virtual.push({ title: `${work.title} · 卷段${partIdx++}`, paragraphs: part });
        part = [];
        partChars = 0;
      }
    }
    if (part.length > 0) {
      virtual.push({ title: `${work.title} · 卷段${partIdx}`, paragraphs: part });
    }
    return virtual;
  }

  return arcs;
}

function splitArcIntoScenes(paragraphs, minChars = 2500, maxChars = 4200) {
  const list = Array.isArray(paragraphs) ? paragraphs : [];
  if (list.length === 0) return [];

  const scenes = [];
  let buf = [];
  let len = 0;

  for (const p of list) {
    // 若单个段落本身超长，也允许直接成段而不在句子中间硬切
    if (buf.length > 0 && len + p.length > maxChars && len >= minChars) {
      scenes.push(buf.join('\n\n'));
      buf = [p];
      len = p.length;
      continue;
    }
    buf.push(p);
    len += p.length;
    if (len >= maxChars) {
      scenes.push(buf.join('\n\n'));
      buf = [];
      len = 0;
    }
  }
  if (buf.length > 0) {
    const tailText = buf.join('\n\n');
    // 若尾段过短且已有前一个场景，合并到最后一个场景以保完整连续性
    if (scenes.length > 0 && tailText.length < 700 && (scenes[scenes.length - 1].length + tailText.length) <= 5200) {
      scenes[scenes.length - 1] += '\n\n' + tailText;
    } else {
      scenes.push(tailText);
    }
  }
  return scenes;
}

function computeDialogueRatio(text) {
  const total = text.replace(/\s+/g, '').length;
  if (!total) return 0;
  const quotes = text.match(/[「“『][^」”』]*[」”』]/gs) || [];
  let qLen = 0;
  for (const q of quotes) qLen += q.replace(/\s+/g, '').length;
  return Number((qLen / total).toFixed(3));
}

function classifySceneMood(text, dialogueRatio) {
  const sents = String(text || '').split(/[。！？!?…]+/).map((s) => s.trim()).filter((s) => s.length > 1);
  const shortRatio = sents.length ? sents.filter((s) => s.length <= 10).length / sents.length : 0;
  const exclaimRatio = (String(text || '').match(/[！？!?]/g) || []).length / Math.max(1, sents.length);

  if (dialogueRatio >= 0.28) return 'dialog';
  if (shortRatio >= 0.34 || exclaimRatio >= 0.25) return 'hot';
  if (dialogueRatio >= 0.14) return 'warm';
  return 'cold';
}

function buildExemplars(sceneMetaList, scenesMap, maxPerSeriesMood = 2) {
  const groups = new Map();
  for (const sc of sceneMetaList) {
    if (sc.isForeword || sc.charCount < 500) continue;
    const key = `${sc.series}::${sc.mood}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(sc);
  }

  const picked = [];
  for (const list of groups.values()) {
    // 优选长度落在 1500~3800 字的完整连贯场景，按适中长度与对话均衡排序
    const ranked = list.slice().sort((a, b) => {
      const scoreA = Math.abs(a.charCount - 2600);
      const scoreB = Math.abs(b.charCount - 2600);
      return scoreA - scoreB;
    });
    for (const sc of ranked.slice(0, maxPerSeriesMood)) {
      picked.push({
        nodeId: sc.nodeId,
        series: sc.series,
        workTitle: sc.workTitle,
        arcTitle: sc.arcTitle,
        mood: sc.mood,
        order: sc.order,
        charCount: sc.charCount,
        dialogueRatio: sc.dialogueRatio,
        text: scenesMap[sc.nodeId]
      });
    }
  }
  picked.sort((a, b) => a.order - b.order);
  return picked;
}

function buildPackTree(packDir, opts = {}) {
  const packConfig = opts.packConfig || loadPackConfig(packDir);
  const works = loadCorpusWorks(packConfig.corpusDirResolved, packConfig);

  const seriesMap = new Map();
  const scenesMap = {};
  const sceneIndex = [];
  let globalOrder = 0;
  let totalArcs = 0;
  let totalForewordsStripped = 0;

  for (const w of works) {
    if (w.forewordCount > 0) totalForewordsStripped += 1;
    if (!seriesMap.has(w.series)) {
      seriesMap.set(w.series, { series: w.series, works: [] });
    }
    const arcs = splitWorkIntoArcs(w);
    const arcNodes = [];

    for (let ai = 0; ai < arcs.length; ai++) {
      const arc = arcs[ai];
      totalArcs += 1;
      const arcId = `${w.id}#a${ai + 1}`;
      const rawScenes = splitArcIntoScenes(arc.paragraphs);
      const sceneIds = [];

      for (let si = 0; si < rawScenes.length; si++) {
        globalOrder += 1;
        const nodeId = `sc_${String(globalOrder).padStart(4, '0')}`;
        const text = rawScenes[si];
        const charCount = text.replace(/\s+/g, '').length;
        const dialogueRatio = computeDialogueRatio(text);
        const mood = classifySceneMood(text, dialogueRatio);

        scenesMap[nodeId] = text;
        sceneIds.push(nodeId);
        sceneIndex.push({
          nodeId,
          order: globalOrder,
          workId: w.id,
          workTitle: w.title,
          arcId,
          arcTitle: arc.title,
          series: w.series,
          tags: w.tags,
          isForeword: false,
          charCount,
          dialogueRatio,
          mood,
          preview: text.replace(/\s+/g, ' ').slice(0, 120)
        });
      }

      arcNodes.push({
        arcId,
        title: arc.title,
        sceneCount: sceneIds.length,
        sceneIds
      });
    }

    seriesMap.get(w.series).works.push({
      workId: w.id,
      title: w.title,
      tags: w.tags,
      charCount: w.charCount,
      arcCount: arcNodes.length,
      arcs: arcNodes
    });
  }

  const treeIndex = {
    version: 2,
    packId: packConfig.id,
    builtAt: new Date().toISOString(),
    seriesTree: Array.from(seriesMap.values()),
    scenes: sceneIndex
  };

  const exemplars = buildExemplars(sceneIndex, scenesMap);
  const moodCounts = {};
  for (const s of sceneIndex) moodCounts[s.mood] = (moodCounts[s.mood] || 0) + 1;

  const stats = {
    packId: packConfig.id,
    works: works.length,
    series: seriesMap.size,
    arcs: totalArcs,
    scenes: sceneIndex.length,
    totalChars: sceneIndex.reduce((sum, s) => sum + s.charCount, 0),
    forewordsStrippedWorks: totalForewordsStripped,
    exemplarsCount: exemplars.length,
    moodCounts,
    builtAt: treeIndex.builtAt
  };

  const builtDir = path.join(packDir, 'built');
  fs.mkdirSync(builtDir, { recursive: true });
  fs.writeFileSync(path.join(builtDir, 'tree_index.json'), JSON.stringify(treeIndex, null, 2), 'utf8');
  fs.writeFileSync(path.join(builtDir, 'scenes.json'), JSON.stringify(scenesMap), 'utf8');
  fs.writeFileSync(path.join(builtDir, 'exemplars.json'), JSON.stringify(exemplars, null, 2), 'utf8');
  fs.writeFileSync(path.join(builtDir, 'stats.json'), JSON.stringify(stats, null, 2), 'utf8');

  return { treeIndex, scenesMap, exemplars, stats, builtDir };
}

module.exports = {
  isArcHeading,
  splitWorkIntoArcs,
  splitArcIntoScenes,
  classifySceneMood,
  buildPackTree
};
