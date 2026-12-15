'use strict';

const fs = require('fs');
const path = require('path');

class CorruptDataError extends Error {
  constructor(message, file = '') {
    super(message);
    this.name = 'CorruptDataError';
    this.file = file;
  }
}

function sanitizeId(s) {
  return String(s || 'untitled')
    .replace(/[\\/:*?"<>|\r\n\t]+/g, '_')
    .replace(/\s+/g, '_')
    .slice(0, 72);
}

function atomicWriteFile(filePath, content) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 7)}`;
  fs.writeFileSync(tmp, content, 'utf8');
  fs.renameSync(tmp, filePath);
}

function atomicWriteJson(filePath, obj) {
  atomicWriteFile(filePath, JSON.stringify(obj, null, 2) + '\n');
}

function readJsonStrict(filePath) {
  if (!fs.existsSync(filePath)) return null;
  let raw;
  try {
    raw = fs.readFileSync(filePath, 'utf8');
  } catch (err) {
    throw new CorruptDataError(`无法读取文件 ${filePath}: ${err.message}`, filePath);
  }
  try {
    return JSON.parse(raw);
  } catch (err) {
    throw new CorruptDataError(`JSON 数据损坏，拒绝静默覆盖 (${filePath}): ${err.message}`, filePath);
  }
}

function defaultMemory() {
  return {
    version: 1,
    worldAnchor: {
      date: '',
      time: '',
      location: '',
      activeCast: []
    },
    characters: [],
    relationships: [],
    openThreads: [],
    chronicle: [],
    items: []
  };
}

function normalizeMemory(raw) {
  const base = defaultMemory();
  if (!raw || typeof raw !== 'object') return base;
  if (raw.worldAnchor && typeof raw.worldAnchor === 'object') {
    base.worldAnchor = {
      date: String(raw.worldAnchor.date || ''),
      time: String(raw.worldAnchor.time || ''),
      location: String(raw.worldAnchor.location || ''),
      activeCast: Array.isArray(raw.worldAnchor.activeCast) ? raw.worldAnchor.activeCast.map(String) : []
    };
  }
  if (Array.isArray(raw.characters)) base.characters = raw.characters;
  if (Array.isArray(raw.relationships)) base.relationships = raw.relationships;
  if (Array.isArray(raw.openThreads)) base.openThreads = raw.openThreads;
  if (Array.isArray(raw.chronicle)) base.chronicle = raw.chronicle;
  if (Array.isArray(raw.items)) base.items = raw.items;
  return base;
}

function upsertLockedAware(list, incoming, keyFn, fields) {
  const out = list.map((x) => ({ ...x }));
  for (const item of incoming || []) {
    if (!item || typeof item !== 'object') continue;
    const key = keyFn(item);
    if (!key) continue;
    const idx = out.findIndex((x) => keyFn(x) === key);
    if (idx >= 0) {
      if (out[idx].locked) continue; // 人工锁定条目禁止被自动提炼覆盖
      for (const f of fields) {
        if (item[f] !== undefined && item[f] !== null && String(item[f]).trim() !== '') {
          out[idx][f] = item[f];
        }
      }
    } else {
      const created = { locked: false };
      for (const f of fields) {
        created[f] = item[f] !== undefined && item[f] !== null ? item[f] : '';
      }
      out.push(created);
    }
  }
  return out;
}

function applyMemoryDiff(currentMem, diff = {}) {
  const mem = normalizeMemory(currentMem);
  if (!diff || typeof diff !== 'object') return mem;

  if (diff.worldAnchor && typeof diff.worldAnchor === 'object') {
    const wa = diff.worldAnchor;
    if (wa.date) mem.worldAnchor.date = String(wa.date);
    if (wa.time) mem.worldAnchor.time = String(wa.time);
    if (wa.location) mem.worldAnchor.location = String(wa.location);
    if (Array.isArray(wa.activeCast) && wa.activeCast.length > 0) {
      mem.worldAnchor.activeCast = wa.activeCast.map(String);
    }
  }

  mem.characters = upsertLockedAware(
    mem.characters,
    diff.charactersUpsert,
    (x) => String(x.name || '').trim(),
    ['name', 'physical', 'personality', 'status']
  );

  const normRels = (diff.relationshipsUpsert || []).map((r) => {
    if (!r || typeof r !== 'object') return r;
    return {
      ...r,
      relation: r.relation || r.type || r.role || '',
      attitude: r.attitude || r.stance || r.note || r.description || ''
    };
  });
  mem.relationships = upsertLockedAware(
    mem.relationships,
    normRels,
    (x) => `${String(x.from || '').trim()}::${String(x.to || '').trim()}`,
    ['from', 'to', 'relation', 'attitude']
  );

  const normThreads = (diff.openThreadsUpsert || []).map((t) => {
    if (!t || typeof t !== 'object') return t;
    const summary = t.summary || t.desc || t.description || t.title || t.text || '';
    const status = t.status || (t.resolved === true ? 'resolved' : (summary || t.id ? 'open' : ''));
    return { ...t, summary, status };
  });
  mem.openThreads = upsertLockedAware(
    mem.openThreads,
    normThreads,
    (x) => String(x.id || x.summary || '').trim(),
    ['id', 'summary', 'status']
  );

  mem.items = upsertLockedAware(
    mem.items,
    diff.itemsUpsert,
    (x) => String(x.name || '').trim(),
    ['name', 'owner', 'location', 'note']
  );

  if (Array.isArray(diff.chronicleAdd)) {
    for (const c of diff.chronicleAdd) {
      if (!c) continue;
      const ev = typeof c === 'string'
        ? c.trim()
        : String(c.event || c.summary || c.description || c.text || '').trim();
      if (!ev) continue;
      const ch = Number(c.chapter || c.idx || 0);
      const dup = mem.chronicle.some((x) => Number(x.chapter) === ch && x.event === ev);
      if (!dup) mem.chronicle.push({ chapter: ch, event: ev });
    }
  }

  return mem;
}

function formatMemoryForPrompt(memory, opts = {}) {
  const mem = normalizeMemory(memory);
  const compact = Boolean(opts && opts.compact);
  const lines = [];
  const wa = mem.worldAnchor;
  if (wa.date || wa.time || wa.location || wa.activeCast.length) {
    lines.push(`[当前时空] 日期:${wa.date || '-'} | 时间:${wa.time || '-'} | 地点:${wa.location || '-'} | 在场:${wa.activeCast.join('、') || '-'}`);
  }
  const activeSet = compact
    ? new Set((wa.activeCast || []).map((s) => String(s || '').trim()).filter(Boolean))
    : null;
  const chars = (activeSet && activeSet.size > 0)
    ? mem.characters.filter((c) => activeSet.has(String(c.name || '').trim()))
    : mem.characters;
  if (chars.length) {
    lines.push('[角色状态]');
    for (const c of chars) {
      lines.push(`- ${c.name}: 外观(${c.physical || '-'}) / 性格(${c.personality || '-'}) / 状态(${c.status || '-'})`);
    }
  }
  const rels = (activeSet && activeSet.size > 0)
    ? mem.relationships.filter((r) => activeSet.has(String(r.from || '').trim()) || activeSet.has(String(r.to || '').trim()))
    : mem.relationships;
  if (rels.length) {
    lines.push('[关系态势]');
    for (const r of rels) {
      lines.push(`- ${r.from} -> ${r.to}: ${r.relation || '-'} (${r.attitude || '-'})`);
    }
  }
  const open = mem.openThreads.filter((t) => t.status !== 'resolved');
  if (open.length) {
    lines.push('[未回收伏笔/待办]');
    for (const t of open) {
      lines.push(`- ${t.summary || t.id}`);
    }
  }
  if (mem.items.length) {
    lines.push('[关键物品]');
    for (const it of mem.items) {
      lines.push(`- ${it.name} (归属:${it.owner || '-'} / 位置:${it.location || '-'}) ${it.note || ''}`);
    }
  }
  if (mem.chronicle.length) {
    lines.push('[既往大事记]');
    const sliceCount = compact ? -3 : -10;
    for (const ch of mem.chronicle.slice(sliceCount)) {
      lines.push(`- 第${ch.chapter}章: ${ch.event}`);
    }
  }
  return lines.length ? lines.join('\n') : '（首章，暂无历史状态记录）';
}

function formatLockedOverridesForPrompt(memory) {
  const mem = normalizeMemory(memory);
  const lines = [];
  const lockedChars = mem.characters.filter((c) => c && c.locked);
  const lockedRels = mem.relationships.filter((r) => r && r.locked);
  const lockedThreads = mem.openThreads.filter((t) => t && t.locked);
  const lockedItems = mem.items.filter((it) => it && it.locked);

  if (!lockedChars.length && !lockedRels.length && !lockedThreads.length && !lockedItems.length) {
    return '';
  }

  lines.push('[人工锁定设定覆写（最高优先级，严禁违背）]');
  for (const c of lockedChars) {
    lines.push(`- 角色「${c.name}」: 外观(${c.physical || '-'}) / 性格(${c.personality || '-'}) / 状态(${c.status || '-'})`);
  }
  for (const r of lockedRels) {
    lines.push(`- 关系「${r.from} -> ${r.to}」: ${r.relation || '-'} (${r.attitude || '-'})`);
  }
  for (const t of lockedThreads) {
    lines.push(`- 伏笔[${t.status || 'open'}]: ${t.summary || t.id}`);
  }
  for (const it of lockedItems) {
    lines.push(`- 物品「${it.name}」: 归属(${it.owner || '-'}) / 位置(${it.location || '-'}) ${it.note || ''}`);
  }
  return lines.join('\n');
}

class WorkStore {
  constructor(worksDir) {
    this.worksDir = path.resolve(worksDir);
    fs.mkdirSync(this.worksDir, { recursive: true });
  }

  workDir(workId) {
    const safe = sanitizeId(workId);
    if (!safe) throw new Error('非法的 workId');
    return path.join(this.worksDir, safe);
  }

  _padCh(idx) {
    return String(Number(idx) + 1).padStart(2, '0');
  }

  listWorks() {
    const indexPath = path.join(this.worksDir, 'index.json');
    if (fs.existsSync(indexPath)) {
      const arr = readJsonStrict(indexPath);
      if (Array.isArray(arr)) return arr;
    }
    const items = [];
    for (const ent of fs.readdirSync(this.worksDir, { withFileTypes: true })) {
      if (!ent.isDirectory()) continue;
      const meta = readJsonStrict(path.join(this.worksDir, ent.name, 'meta.json'));
      if (meta) items.push(meta);
    }
    items.sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));
    return items;
  }

  _syncIndex(meta) {
    const indexPath = path.join(this.worksDir, 'index.json');
    let list = [];
    if (fs.existsSync(indexPath)) {
      const existing = readJsonStrict(indexPath);
      if (Array.isArray(existing)) list = existing;
    }
    const idx = list.findIndex((x) => x.workId === meta.workId);
    const summary = {
      workId: meta.workId,
      title: meta.title || meta.topic || meta.workId,
      series: meta.series || '原创',
      packId: meta.packId,
      presetId: meta.presetId || '',
      chaptersCompleted: meta.chaptersCompleted || 0,
      totalChapters: meta.totalChapters || 0,
      totalChars: meta.totalChars || 0,
      updatedAt: meta.updatedAt
    };
    if (idx >= 0) list[idx] = summary;
    else list.unshift(summary);
    list.sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));
    atomicWriteJson(indexPath, list);
  }

  createWork({ workId, packId, presetPath, presetId, topic = '', series = '', lengthTier = '中篇', title = '' } = {}) {
    const id = sanitizeId(workId || `${Date.now()}_${title || topic || 'work'}`);
    const dir = this.workDir(id);
    fs.mkdirSync(path.join(dir, 'chapters'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'memory', 'checkpoints'), { recursive: true });

    const now = new Date().toISOString();
    const meta = {
      workId: id,
      packId: packId || 'demo',
      presetPath: presetPath || '',
      presetId: presetId || '',
      topic,
      series: series || '原创',
      lengthTier,
      title: title || topic || id,
      chaptersCompleted: 0,
      totalChapters: 0,
      totalChars: 0,
      createdAt: now,
      updatedAt: now
    };

    atomicWriteJson(path.join(dir, 'meta.json'), meta);
    atomicWriteJson(path.join(dir, 'memory', 'latest.json'), defaultMemory());
    this._syncIndex(meta);
    return meta;
  }

  getWork(workId) {
    const dir = this.workDir(workId);
    const metaPath = path.join(dir, 'meta.json');
    if (!fs.existsSync(metaPath)) {
      throw new Error(`作品不存在: ${workId}`);
    }
    const meta = readJsonStrict(metaPath);
    const plan = readJsonStrict(path.join(dir, 'plan.json'));
    const outline = readJsonStrict(path.join(dir, 'outline.json'));
    const memory = this.loadMemory(workId);
    const chapters = [];
    const total = (outline && Array.isArray(outline.chapters)) ? outline.chapters.length : 0;
    for (let i = 0; i < total; i++) {
      const ch = this.loadChapter(workId, i);
      chapters.push(ch);
    }
    return { meta, plan, outline, memory, chapters };
  }

  updateMeta(workId, patch) {
    const dir = this.workDir(workId);
    const metaPath = path.join(dir, 'meta.json');
    const cur = readJsonStrict(metaPath);
    if (!cur) throw new Error(`作品 meta.json 缺失: ${workId}`);
    const next = { ...cur, ...patch, updatedAt: new Date().toISOString() };
    atomicWriteJson(metaPath, next);
    this._syncIndex(next);
    return next;
  }

  savePlan(workId, plan) {
    const dir = this.workDir(workId);
    atomicWriteJson(path.join(dir, 'plan.json'), plan);
    const patch = { series: (plan && plan.series) || '原创' };
    if (plan && plan.title) patch.title = String(plan.title);
    return this.updateMeta(workId, patch);
  }

  deleteWork(workId) {
    const dir = this.workDir(workId);
    if (!fs.existsSync(dir)) {
      throw new Error(`作品不存在: ${workId}`);
    }
    const safeId = path.basename(dir);
    fs.rmSync(dir, { recursive: true, force: true });
    const indexPath = path.join(this.worksDir, 'index.json');
    if (fs.existsSync(indexPath)) {
      const existing = readJsonStrict(indexPath);
      if (Array.isArray(existing)) {
        const next = existing.filter((x) => x.workId !== safeId && x.workId !== workId);
        atomicWriteJson(indexPath, next);
      }
    }
    return { deleted: true, workId: safeId };
  }

  saveOutline(workId, outline) {
    const dir = this.workDir(workId);
    atomicWriteJson(path.join(dir, 'outline.json'), outline);
    const totalChapters = Array.isArray(outline && outline.chapters) ? outline.chapters.length : 0;
    return this.updateMeta(workId, { totalChapters });
  }

  loadChapter(workId, chapterIdx) {
    const dir = this.workDir(workId);
    const nn = this._padCh(chapterIdx);
    const mdPath = path.join(dir, 'chapters', `ch_${nn}.md`);
    const metaPath = path.join(dir, 'chapters', `ch_${nn}.meta.json`);
    const swipesPath = path.join(dir, 'chapters', `ch_${nn}.swipes.json`);

    const prose = fs.existsSync(mdPath) ? fs.readFileSync(mdPath, 'utf8') : '';
    const meta = readJsonStrict(metaPath);
    const swipes = readJsonStrict(swipesPath) || { activeIndex: 0, versions: [] };
    return {
      chapterIndex: Number(chapterIdx),
      prose,
      meta,
      swipes
    };
  }

  saveChapterResult(workId, chapterIdx, { prose, directorBrief = '', chapterRecord = '', model = '', diagnostics = null, keepSwipe = true } = {}) {
    const dir = this.workDir(workId);
    const nn = this._padCh(chapterIdx);
    const mdPath = path.join(dir, 'chapters', `ch_${nn}.md`);
    const metaPath = path.join(dir, 'chapters', `ch_${nn}.meta.json`);
    const swipesPath = path.join(dir, 'chapters', `ch_${nn}.swipes.json`);

    const swipes = readJsonStrict(swipesPath) || { activeIndex: 0, versions: [] };
    const versionEntry = {
      id: `v${swipes.versions.length + 1}`,
      ts: new Date().toISOString(),
      model,
      prose: String(prose || ''),
      directorBrief,
      chapterRecord,
      diagnostics
    };

    if (keepSwipe || swipes.versions.length === 0) {
      swipes.versions.push(versionEntry);
      swipes.activeIndex = swipes.versions.length - 1;
    } else {
      swipes.versions[swipes.activeIndex] = versionEntry;
    }

    const chMeta = {
      chapterIndex: Number(chapterIdx),
      chars: versionEntry.prose.length,
      model,
      directorBrief,
      chapterRecord,
      diagnostics,
      updatedAt: versionEntry.ts
    };

    atomicWriteFile(mdPath, versionEntry.prose);
    atomicWriteJson(metaPath, chMeta);
    atomicWriteJson(swipesPath, swipes);

    this._recomputeProgress(workId);
    return { chapterIndex: Number(chapterIdx), prose: versionEntry.prose, meta: chMeta, swipes };
  }

  selectSwipe(workId, chapterIdx, swipeIndex) {
    const dir = this.workDir(workId);
    const nn = this._padCh(chapterIdx);
    const swipesPath = path.join(dir, 'chapters', `ch_${nn}.swipes.json`);
    const swipes = readJsonStrict(swipesPath);
    if (!swipes || !Array.isArray(swipes.versions) || !swipes.versions[swipeIndex]) {
      throw new Error(`Swipe 版本不存在: ch_${nn} #${swipeIndex}`);
    }
    swipes.activeIndex = Number(swipeIndex);
    const ver = swipes.versions[swipes.activeIndex];
    const chMeta = {
      chapterIndex: Number(chapterIdx),
      chars: ver.prose.length,
      model: ver.model,
      directorBrief: ver.directorBrief,
      chapterRecord: ver.chapterRecord,
      diagnostics: ver.diagnostics,
      updatedAt: new Date().toISOString()
    };
    atomicWriteFile(path.join(dir, 'chapters', `ch_${nn}.md`), ver.prose);
    atomicWriteJson(path.join(dir, 'chapters', `ch_${nn}.meta.json`), chMeta);
    atomicWriteJson(swipesPath, swipes);
    this._recomputeProgress(workId);
    return { prose: ver.prose, meta: chMeta, swipes };
  }

  _recomputeProgress(workId) {
    const dir = this.workDir(workId);
    const outline = readJsonStrict(path.join(dir, 'outline.json'));
    const total = (outline && Array.isArray(outline.chapters)) ? outline.chapters.length : 0;
    let done = 0;
    let totalChars = 0;
    for (let i = 0; i < total; i++) {
      const p = path.join(dir, 'chapters', `ch_${this._padCh(i)}.md`);
      if (fs.existsSync(p)) {
        const txt = fs.readFileSync(p, 'utf8');
        if (txt.trim().length > 0) {
          done += 1;
          totalChars += txt.length;
        }
      }
    }
    return this.updateMeta(workId, { chaptersCompleted: done, totalChapters: total, totalChars });
  }

  loadMemory(workId) {
    const dir = this.workDir(workId);
    const memPath = path.join(dir, 'memory', 'latest.json');
    if (!fs.existsSync(memPath)) return defaultMemory();
    return normalizeMemory(readJsonStrict(memPath));
  }

  saveMemory(workId, memory) {
    const dir = this.workDir(workId);
    const norm = normalizeMemory(memory);
    atomicWriteJson(path.join(dir, 'memory', 'latest.json'), norm);
    return norm;
  }

  saveMemoryCheckpoint(workId, chapterIdx, memory) {
    const dir = this.workDir(workId);
    const norm = normalizeMemory(memory);
    const cpPath = path.join(dir, 'memory', 'checkpoints', `ch_${this._padCh(chapterIdx)}.json`);
    atomicWriteJson(cpPath, norm);
    return cpPath;
  }

  rollbackMemoryToChapter(workId, targetChapterIdx) {
    const dir = this.workDir(workId);
    if (Number(targetChapterIdx) <= 0) {
      const empty = defaultMemory();
      return this.saveMemory(workId, empty);
    }
    // targetChapterIdx 为 1-based 检查点序号（例如写第2章前传 targetChapterIdx=1，加载第1章写完后的 ch_01.json）
    for (let i = Number(targetChapterIdx) - 1; i >= 0; i--) {
      const cpPath = path.join(dir, 'memory', 'checkpoints', `ch_${this._padCh(i)}.json`);
      if (fs.existsSync(cpPath)) {
        const mem = normalizeMemory(readJsonStrict(cpPath));
        return this.saveMemory(workId, mem);
      }
    }
    return this.saveMemory(workId, defaultMemory());
  }

  saveBook(workId, markdown, extraMeta = {}) {
    const dir = this.workDir(workId);
    const outPath = path.join(dir, '作品.md');
    atomicWriteFile(outPath, markdown);
    this.updateMeta(workId, extraMeta);
    return outPath;
  }
}

module.exports = {
  CorruptDataError,
  sanitizeId,
  atomicWriteFile,
  atomicWriteJson,
  readJsonStrict,
  defaultMemory,
  normalizeMemory,
  applyMemoryDiff,
  formatMemoryForPrompt,
  formatLockedOverridesForPrompt,
  WorkStore
};
