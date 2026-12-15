'use strict';

const fs = require('fs');
const path = require('path');
const { stripWebNoise, splitParagraphs, detectForewordEnd } = require('./cleaner');

function sanitizeSlug(s) {
  return String(s || '')
    .replace(/[\\/:*?"<>|\r\n\t]+/g, '_')
    .replace(/\s+/g, '_')
    .slice(0, 80);
}

function readJsonStrict(filePath) {
  const raw = fs.readFileSync(filePath, 'utf8');
  try {
    return JSON.parse(raw);
  } catch (err) {
    throw new Error(`JSON 解析损坏: ${filePath} (${err.message})`);
  }
}

function loadPackConfig(packDir) {
  const cfgPath = path.join(packDir, 'pack.json');
  if (!fs.existsSync(cfgPath)) {
    throw new Error(`作者包缺少 pack.json: ${cfgPath}`);
  }
  const cfg = readJsonStrict(cfgPath);
  const resolveOpt = (rel) => (rel ? (path.isAbsolute(rel) ? rel : path.resolve(packDir, rel)) : null);
  return {
    ...cfg,
    packDir,
    corpusDirResolved: resolveOpt(cfg.corpusDir || 'corpus'),
    worldbookPath: resolveOpt(cfg.worldbookFile || ''),
    antiSlopPath: resolveOpt(cfg.antiSlopFile || '')
  };
}

function compileSeriesRules(packConfig) {
  const rules = Array.isArray(packConfig && packConfig.seriesRules) ? packConfig.seriesRules : [];
  return rules.map((r) => ({
    key: r.key,
    label: r.label || r.key,
    re: new RegExp(r.pattern || r.key)
  }));
}

function detectSeries(title, compiledRules) {
  const t = String(title || '');
  for (const r of compiledRules) {
    if (r.re.test(t)) return r.label;
  }
  return '单篇';
}

function parseMarkdownFrontmatter(text) {
  const m = String(text || '').match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/);
  if (!m) return { meta: {}, body: text };
  const meta = {};
  for (const line of m[1].split(/\r?\n/)) {
    const kv = line.match(/^([A-Za-z0-9_]+)\s*:\s*(.+)$/);
    if (!kv) continue;
    const k = kv[1];
    let v = kv[2].trim();
    if (v.startsWith('[') && v.endsWith(']')) {
      meta[k] = v.slice(1, -1).split(/[,，]/).map((x) => x.trim().replace(/^['"]|['"]$/g, '')).filter(Boolean);
    } else {
      meta[k] = v.replace(/^['"]|['"]$/g, '');
    }
  }
  return { meta, body: m[2] };
}

function collectPlainTextFiles(dir, out = []) {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      // 跳过包含 meta.json + 正文.txt 的旧版作品目录，避免重复读取
      if (fs.existsSync(path.join(full, 'meta.json')) && fs.existsSync(path.join(full, '正文.txt'))) {
        continue;
      }
      collectPlainTextFiles(full, out);
    } else if (/\.(txt|md)$/i.test(ent.name)) {
      if (/^readme\.md$/i.test(ent.name)) continue;
      out.push(full);
    }
  }
  return out;
}

function loadCorpusWorks(corpusDir, packConfig = {}) {
  if (!fs.existsSync(corpusDir)) {
    throw new Error(`语料目录不存在: ${corpusDir}`);
  }
  const rules = compileSeriesRules(packConfig);
  const works = [];
  let seq = 0;

  // 1) 兼容 <subdir>/meta.json + 正文.txt
  for (const ent of fs.readdirSync(corpusDir, { withFileTypes: true })) {
    if (!ent.isDirectory()) continue;
    const metaPath = path.join(corpusDir, ent.name, 'meta.json');
    const txtPath = path.join(corpusDir, ent.name, '正文.txt');
    if (!fs.existsSync(metaPath) || !fs.existsSync(txtPath)) continue;
    const meta = readJsonStrict(metaPath);
    const title = meta.title || ent.name;
    if (/^【(告知|公告|通知|声明)/.test(title)) continue;

    const raw = fs.readFileSync(txtPath, 'utf8');
    const cleaned = stripWebNoise(raw);
    const allParas = splitParagraphs(cleaned);
    const fwEnd = detectForewordEnd(allParas);
    const bodyParas = allParas.slice(fwEnd);
    const bodyText = bodyParas.join('\n\n');
    if (bodyText.length < 50) continue;

    works.push({
      id: sanitizeSlug(meta.tid ? `${meta.tid}_${title}` : title),
      tid: meta.tid || String(++seq),
      title,
      series: detectSeries(title, rules),
      tags: Array.from(new Set(meta.tags || [])),
      sourceFormat: 'legacy-dir',
      forewordCount: fwEnd,
      forewordText: allParas.slice(0, fwEnd).join('\n'),
      paragraphs: bodyParas,
      text: bodyText,
      charCount: bodyText.replace(/\s+/g, '').length
    });
  }

  // 2) 原生支持纯 .txt / .md 文件（递归）
  const plainFiles = collectPlainTextFiles(corpusDir).sort();
  for (const file of plainFiles) {
    const raw = fs.readFileSync(file, 'utf8');
    const { meta, body } = file.toLowerCase().endsWith('.md')
      ? parseMarkdownFrontmatter(raw)
      : { meta: {}, body: raw };
    const baseTitle = path.basename(file, path.extname(file)).replace(/^\d+[_-]/, '');
    const title = meta.title || baseTitle;
    if (/^【(告知|公告|通知|声明)/.test(title)) continue;

    const cleaned = stripWebNoise(body);
    const allParas = splitParagraphs(cleaned);
    const fwEnd = detectForewordEnd(allParas);
    const bodyParas = allParas.slice(fwEnd);
    const bodyText = bodyParas.join('\n\n');
    if (bodyText.length < 50) continue;

    works.push({
      id: sanitizeSlug(title),
      tid: String(++seq),
      title,
      series: meta.series || detectSeries(title, rules),
      tags: Array.isArray(meta.tags) ? meta.tags : [],
      sourceFormat: path.extname(file).slice(1).toLowerCase(),
      forewordCount: fwEnd,
      forewordText: allParas.slice(0, fwEnd).join('\n'),
      paragraphs: bodyParas,
      text: bodyText,
      charCount: bodyText.replace(/\s+/g, '').length
    });
  }

  return works;
}

module.exports = {
  sanitizeSlug,
  readJsonStrict,
  loadPackConfig,
  compileSeriesRules,
  detectSeries,
  loadCorpusWorks
};
