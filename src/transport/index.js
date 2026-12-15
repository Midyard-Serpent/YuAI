'use strict';

const { TelemetryRing } = require('./telemetry');
const { callGeminiNative, extractGeminiSystemParts, createGeminiCachedContent } = require('./gemini-native');
const { callOpenAICompat } = require('./openai-compat');

// 正确配对提取首个完整的 JSON 对象或数组，正确跳过字符串字面量内的括号
function extractBalancedJSON(text, openChar, closeChar) {
  const s = String(text || '');
  let start = -1;
  let depth = 0;
  let inString = false;
  let escape = false;

  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (inString) {
      if (escape) {
        escape = false;
      } else if (ch === '\\') {
        escape = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === openChar) {
      if (depth === 0) start = i;
      depth += 1;
    } else if (ch === closeChar && depth > 0) {
      depth -= 1;
      if (depth === 0 && start >= 0) {
        return s.slice(start, i + 1);
      }
    }
  }
  return null;
}

function parseJSONSafe(raw) {
  const t = String(raw || '').trim();
  if (!t) throw new Error('模型返回为空，无法解析 JSON');

  const candidates = [];
  const fenceMatches = t.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi);
  for (const m of fenceMatches) {
    if (m[1]) candidates.push(m[1].trim());
  }
  candidates.push(t);

  const obj = extractBalancedJSON(t, '{', '}');
  if (obj) candidates.push(obj);
  const arr = extractBalancedJSON(t, '[', ']');
  if (arr) candidates.push(arr);

  for (const c of candidates) {
    try {
      return JSON.parse(c);
    } catch {
      // 尝试下一个候选
    }
  }
  throw new Error(`JSON 解析失败: ${t.slice(0, 200)}`);
}

function resolveProvider(provider, baseUrl) {
  const p = String(provider || 'auto').toLowerCase();
  if (p === 'gemini-native' || p === 'gemini') return 'gemini-native';
  if (p === 'openai-compat' || p === 'openai') return 'openai-compat';
  const u = String(baseUrl || '').toLowerCase();
  if ((u.includes('generativelanguage.googleapis.com') || /\/v1beta(?:\/|$)/.test(u)) && !u.includes('/openai')) {
    return 'gemini-native';
  }
  return 'openai-compat';
}

class LLMTransport {
  constructor(cfg = {}, opts = {}) {
    this.cfg = cfg;
    this.mock = Boolean(opts.mock);
    this.telemetry = opts.telemetry || new TelemetryRing({
      logFile: opts.logFile || null
    });
    this._explicitCaches = new Map();
    this._cacheUnsupported = new Set();
  }

  hasKey() {
    return Boolean(this.cfg && this.cfg.transport && this.cfg.transport.apiKey);
  }

  _profileConfig(traffic, overrides = {}) {
    const baseTransport = (this.cfg && this.cfg.transport) || {};
    const profiles = (this.cfg && this.cfg.profiles) || {};
    const isAux = traffic === 'aux';
    const prof = isAux ? (profiles.aux || profiles.prose || {}) : (profiles.prose || {});

    const fallbackProvider = (isAux && prof.provider) ? prof.provider : (baseTransport.provider || 'gemini-native');
    const fallbackBaseUrl = (isAux && prof.baseUrl) ? prof.baseUrl : (baseTransport.baseUrl || 'https://generativelanguage.googleapis.com/v1beta');
    const fallbackApiKey = (isAux && prof.apiKey) ? prof.apiKey : (baseTransport.apiKey || '');

    return {
      provider: overrides.provider || fallbackProvider,
      baseUrl: overrides.baseUrl || fallbackBaseUrl,
      apiKey: overrides.apiKey !== undefined ? overrides.apiKey : fallbackApiKey,
      timeoutMs: overrides.timeoutMs || baseTransport.timeoutMs || 300000,
      model: overrides.model || prof.model || 'gemini-3.1-pro-preview',
      temperature: overrides.temperature !== undefined ? overrides.temperature : prof.temperature,
      topP: overrides.topP !== undefined ? overrides.topP : prof.topP,
      topK: overrides.topK !== undefined ? overrides.topK : prof.topK,
      maxOutputTokens: overrides.maxOutputTokens !== undefined ? overrides.maxOutputTokens : prof.maxOutputTokens,
      thinkingLevel: overrides.thinkingLevel || prof.thinkingLevel || 'medium',
      safetyThreshold: overrides.safetyThreshold !== undefined ? overrides.safetyThreshold : (baseTransport.safetyThreshold || 'OFF')
    };
  }

  async chat(messages, opts = {}) {
    const traffic = opts.traffic || 'prose';
    const stage = opts.stage || 'unknown';
    const pCfg = this._profileConfig(traffic, opts);
    const provider = this.mock ? 'mock' : resolveProvider(pCfg.provider, pCfg.baseUrl);
    const t0 = Date.now();

    try {
      let res;
      if (this.mock) {
        res = this._mockReply(messages, { stage, traffic, stream: opts.stream, onChunk: opts.onChunk });
      } else if (provider === 'gemini-native') {
        let cachedContentName = '';
        const capKey = `${pCfg.baseUrl}|${pCfg.model}`;
        const cacheKey = `${capKey}|${opts.prefixHash || 'noprefix'}`;
        if (opts.useExplicitCache && !this._cacheUnsupported.has(capKey)) {
          const sysParts = extractGeminiSystemParts(messages);
          const sysChars = sysParts.reduce((s, p) => s + p.text.length, 0);
          if (sysChars >= 8000) {
            const hit = this._explicitCaches.get(cacheKey);
            if (hit && hit.expireMs - Date.now() > 60000) {
              cachedContentName = hit.name;
            } else {
              try {
                const created = await createGeminiCachedContent({
                  baseUrl: pCfg.baseUrl,
                  apiKey: pCfg.apiKey,
                  model: pCfg.model,
                  systemParts: sysParts,
                  ttlSeconds: 1800
                });
                const expireMs = created.expireTime
                  ? new Date(created.expireTime).getTime()
                  : (Date.now() + 1800 * 1000);
                this._explicitCaches.set(cacheKey, { name: created.name, expireMs });
                cachedContentName = created.name;
              } catch (cacheErr) {
                if ([400, 403, 404, 501].includes(Number(cacheErr && cacheErr.status))) {
                  this._cacheUnsupported.add(capKey);
                }
              }
            }
          }
        }
        try {
          res = await callGeminiNative(messages, {
            ...pCfg,
            cachedContentName,
            json: Boolean(opts.json),
            stream: Boolean(opts.stream),
            onChunk: opts.onChunk
          });
        } catch (nativeErr) {
          if (cachedContentName && nativeErr && nativeErr.code === 'CACHE_REJECTED') {
            this._explicitCaches.delete(cacheKey);
            this._cacheUnsupported.add(capKey);
            res = await callGeminiNative(messages, {
              ...pCfg,
              json: Boolean(opts.json),
              stream: Boolean(opts.stream),
              onChunk: opts.onChunk
            });
          } else {
            throw nativeErr;
          }
        }
      } else {
        res = await callOpenAICompat(messages, { ...pCfg, json: Boolean(opts.json), stream: Boolean(opts.stream), onChunk: opts.onChunk });
      }

      const usage = res.usage || {};
      this.telemetry.record({
        traffic,
        stage,
        provider,
        model: pCfg.model,
        billingMode: (this.cfg && this.cfg.billingMode) || 'balanced',
        prefixHash: opts.prefixHash || '',
        promptTokens: usage.promptTokens || 0,
        cachedTokens: usage.cachedTokens || 0,
        thoughtTokens: usage.thoughtTokens || 0,
        completionTokens: usage.completionTokens || 0,
        ttftMs: res.ttftMs || 0,
        finishReason: res.finishReason || '',
        latencyMs: Date.now() - t0,
        ok: true,
        rescuedChars: res.rescuedChars || 0
      });

      return res;
    } catch (err) {
      this.telemetry.record({
        traffic,
        stage,
        provider,
        model: pCfg.model,
        billingMode: (this.cfg && this.cfg.billingMode) || 'balanced',
        prefixHash: opts.prefixHash || '',
        latencyMs: Date.now() - t0,
        ok: false,
        rescuedChars: err.rescuedChars || 0,
        error: err.message || String(err)
      });
      throw err;
    }
  }

  async chatJSON(messages, opts = {}) {
    const res = await this.chat(messages, { ...opts, json: true, stream: false });
    return {
      data: parseJSONSafe(res.text),
      raw: res.text,
      usage: res.usage
    };
  }

  _mockReply(messages, { stage, stream, onChunk }) {
    const all = (messages || []).map((m) => String(m.content || '')).join('\n');
    let text = '';

    if (stage === 'blueprint' || all.includes('全书一体化蓝图')) {
      text = JSON.stringify({
        plan: {
          title: '雾夜灯塔守望者',
          series: '雾港纪事',
          premise: '海雾封港之夜，守灯人林沉与气象观测员苏澄在除役拖船底舱找回二十年前被刻意封存的测绘胶片。',
          coreConflict: '二十年前浮标沉没真相的揭露需求与港务局持续封锁之间的拉锯',
          tags: ['海港', '悬疑', '守望', '旧档案'],
          targetLength: 7500,
          note: '按次一体化蓝图生成'
        },
        chapters: [
          {
            idx: 1,
            title: '铁门外的潮位纸带',
            scene: '雾港南角灯塔一楼至三楼机械室',
            pov: '第三人称贴身（林沉）',
            tone: '冷峻克制、试探',
            mood: 'cold',
            targetChars: 2400,
            opening: '九点一刻，塔外铁皮温度降到七度。',
            beats: [
              { t: '林沉闻声下楼，拦住持掉漆铝箱自称气象员的苏澄。', type: 'narr' },
              { t: '三楼机械室内，两人围绕昨夜缺失的备用日志与信号中断对谈。', type: 'dialog' },
              { t: '林沉点破白鸥号昨夜亮灯，两人约定退潮后同赴三号干船坞。', type: 'action' }
            ],
            hook: '他关掉辅助照明灯，拿起那把黄铜扳手：“干船坞的阀门锈死了，靠卡尺撬不开。”'
          },
          {
            idx: 2,
            title: '干船坞与断链',
            scene: '旧船厂三号干船坞及白鸥号甲板',
            pov: '第三人称贴身（林沉）',
            tone: '紧张压迫、暗流涌动',
            mood: 'warm',
            targetChars: 2500,
            opening: '凌晨四点半，退潮露出湿冷贝壳滩涂。',
            beats: [
              { t: '两人踩过滩涂抵达白鸥号，发现系缆桩铁环上有新鲜钢锯切痕。', type: 'action' },
              { t: '苏澄指出切口工整，说明已有第三方在涨潮前潜入。', type: 'dialog' },
              { t: '林沉拉紧湿绳梯先行攀上暗黑甲板，伸手拉苏澄上来。', type: 'emotion' }
            ],
            hook: '驾驶室后面的铁门并没有上锁，门轴卡在半开的位置，刚好能侧身挤过去。'
          },
          {
            idx: 3,
            title: '油纸里的旧坐标',
            scene: '白鸥号轮机底舱',
            pov: '第三人称贴身（林沉）',
            tone: '悬崖勒马、余韵绵长',
            mood: 'hot',
            targetChars: 2600,
            opening: '底舱积着干透的盐霜，铁壁在手电光下反出细碎白点。',
            beats: [
              { t: '翻检被撬开的轮机备品柜，苏澄从夹层摸出写着周伯收的铁皮烟盒。', type: 'narr' },
              { t: '阅读蓝墨水电报残片，甲板忽然传来金属刮擦声，林沉瞬间按灭手电。', type: 'action' },
              { t: '两人在黑暗中屏息十秒后决定改从尾舱检修口无声撤离。', type: 'dialog' }
            ],
            hook: '苏澄的指尖擦过他扣在铁盒上的手背：“走北侧防波堤，天亮前把底片冲出来。”'
          }
        ],
        initialMemory: {
          worldAnchor: { date: '第一夜', time: '21:15', location: '雾港南角灯塔', activeCast: ['林沉', '苏澄'] },
          charactersUpsert: [
            { name: '林沉', physical: '穿防水工装，腰别黄铜扳手', personality: '寡言克制', status: '灯塔值守中' },
            { name: '苏澄', physical: '穿灰雨衣，背掉漆铝制仪器箱', personality: '冷静敏锐', status: '冒夜造访南角灯塔' }
          ],
          openThreadsUpsert: [
            { id: 'thread-film', summary: '二十年前六号浮标下沉测绘胶片去向', status: 'open' }
          ]
        },
        arcBatches: [[1, 2, 3]]
      });
    } else if (stage === 'arc-batch' || all.includes('L4 本幕连写任务')) {
      const idxMatches = Array.from(all.matchAll(/"idx"\s*:\s*(\d+)/g)).map((m) => Number(m[1]));
      const chList = idxMatches.length ? Array.from(new Set(idxMatches)) : [1, 2];
      const parts = chList.map((n) => [
        `<chapter idx="${n}" title="第${n}章">`,
        `夜雾沉下来时，第 ${n} 章的铁壳屋顶正发出均匀的闷响。`,
        '',
        '林沉蹲在湿冷的水泥台阶边，掌心贴着粗重的系缆铁环试了试拉力，指节沾满带着海盐味的细砂。头顶防波堤方向传来遥远的雾笛声，长短交错，隔着浓白的空气显得格外低沉。他站起身拍掉手上的砂砾，顺手将黄铜扳手别回腰侧。',
        '',
        '“先别开强光。”苏澄压低声音说道，把铝制仪器箱往前递了半寸，“前面门轴上的机油还是湿的，不到两小时前有人推过这扇门。”',
        '',
        '林沉应了一声，只把手电调到最弱一档，让微弱的光晕顺着门缝贴地切进去。木框与铁皮交接处果真留着半道新鲜鞋印，泥浆边缘还没有完全风干。两人隔着半步站在暗处停了两秒，听见风穿过窄道时带出的细碎回响。',
        '</chapter>'
      ].join('\n'));
      parts.push('<state_patch>');
      parts.push(JSON.stringify({
        worldAnchor: { date: '第一夜', time: '凌晨', location: '三号干船坞 / 白鸥号', activeCast: ['林沉', '苏澄'] },
        chronicleAdd: chList.map((n) => ({ chapter: n, event: `林沉与苏澄完成第 ${n} 章现地勘验并推进关键线索。` }))
      }));
      parts.push('</state_patch>');
      text = parts.join('\n\n');
    } else if (stage === 'span-polish' || all.includes('[REWRITE P')) {
      const rwMatches = Array.from(all.matchAll(/\[REWRITE P(\d+)\]\s*([^\n]+)/g));
      const replacements = rwMatches.map((m) => ({
        index: Number(m[1]),
        text: String(m[2] || '').replace(/(?:他仿佛失去知觉|他不禁感到心里五味杂陈)/g, '他的指节搭在冰凉的铁栏上收紧了几分')
      }));
      text = JSON.stringify({ replacements });
    } else if (stage === 'plan' || all.includes('阶段任务：创作策划')) {
      text = JSON.stringify({
        title: '雾夜灯塔守望者',
        series: '雾港纪事',
        premise: '海雾封港之夜，守灯人林沉与气象观测员苏澄在除役拖船底舱找回二十年前被刻意封存的测绘胶片。',
        coreConflict: '二十年前浮标沉没真相的揭露需求与港务局持续封锁之间的拉锯',
        tags: ['海港', '悬疑', '守望', '旧档案'],
        targetLength: 7500,
        note: '冷峻写实与克制对话推进'
      });
    } else if (stage === 'outline' || all.includes('阶段任务：拟定分章大纲')) {
      text = JSON.stringify({
        chapters: [
          {
            idx: 1,
            title: '铁门外的潮位纸带',
            scene: '雾港南角灯塔一楼至三楼机械室',
            pov: '第三人称贴身（林沉）',
            tone: '冷峻克制、试探',
            mood: 'cold',
            targetChars: 2400,
            opening: '九点一刻，塔外铁皮温度降到七度。',
            beats: [
              { t: '林沉闻声下楼，拦住持掉漆铝箱自称气象员的苏澄。', type: 'narr' },
              { t: '三楼机械室内，两人围绕昨夜缺失的备用日志与信号中断对谈。', type: 'dialog' },
              { t: '林沉点破白鸥号昨夜亮灯，两人约定退潮后同赴三号干船坞。', type: 'action' }
            ],
            hook: '他关掉辅助照明灯，拿起那把黄铜扳手：“干船坞的阀门锈死了，靠卡尺撬不开。”'
          },
          {
            idx: 2,
            title: '干船坞与断链',
            scene: '旧船厂三号干船坞及白鸥号甲板',
            pov: '第三人称贴身（林沉）',
            tone: '紧张压迫、暗流涌动',
            mood: 'warm',
            targetChars: 2500,
            opening: '凌晨四点半，退潮露出湿冷贝壳滩涂。',
            beats: [
              { t: '两人踩过滩涂抵达白鸥号，发现系缆桩铁环上有新鲜钢锯切痕。', type: 'action' },
              { t: '苏澄指出切口工整，说明已有第三方在涨潮前潜入。', type: 'dialog' },
              { t: '林沉拉紧湿绳梯先行攀上暗黑甲板，伸手拉苏澄上来。', type: 'emotion' }
            ],
            hook: '驾驶室后面的铁门并没有上锁，门轴卡在半开的位置，刚好能侧身挤过去。'
          },
          {
            idx: 3,
            title: '油纸里的旧坐标',
            scene: '白鸥号轮机底舱',
            pov: '第三人称贴身（林沉）',
            tone: '悬崖勒马、余韵绵长',
            mood: 'hot',
            targetChars: 2600,
            opening: '底舱积着干透的盐霜，铁壁在手电光下反出细碎白点。',
            beats: [
              { t: '翻检被撬开的轮机备品柜，苏澄从夹层摸出写着周伯收的铁皮烟盒。', type: 'narr' },
              { t: '阅读蓝墨水电报残片，甲板忽然传来金属刮擦声，林沉瞬间按灭手电。', type: 'action' },
              { t: '两人在黑暗中屏息十秒后决定改从尾舱检修口无声撤离。', type: 'dialog' }
            ],
            hook: '苏澄的指尖擦过他扣在铁盒上的手背：“走北侧防波堤，天亮前把底片冲出来。”'
          }
        ]
      });
    } else if (stage === 'memory' || all.includes('阶段任务：增量更新记忆')) {
      text = JSON.stringify({
        worldAnchor: { date: '第一夜', time: '深夜至凌晨', location: '南角灯塔 / 三号干船坞', activeCast: ['林沉', '苏澄'] },
        charactersUpsert: [
          { name: '林沉', physical: '穿防水工装，随身携带黄铜扳手', personality: '寡言克制', status: '值守中，左袖沾有铁锈与海盐', locked: false },
          { name: '苏澄', physical: '穿灰雨衣，背掉漆铝制仪器箱', personality: '冷静敏锐', status: '实为周伯之女，寻得旧烟盒', locked: false }
        ],
        relationshipsUpsert: [
          { from: '林沉', to: '苏澄', relation: '合作试探', attitude: '保持戒备但同意同行' }
        ],
        openThreadsUpsert: [
          { id: 'thread-saw-mark', summary: '系缆桩出现新鲜切割痕迹，另有第三方夜访白鸥号', status: 'open' },
          { id: 'thread-film', summary: '二十年前六号浮标下沉测绘胶片待冲洗核验', status: 'open' }
        ],
        chronicleAdd: [
          { chapter: 1, event: '两人在灯塔与白鸥号完成碰头，取回周伯遗留的铁皮烟盒与电报。' }
        ],
        itemsUpsert: [
          { name: '周伯的铁皮烟盒', owner: '苏澄', location: '随身铝箱内', note: '内藏两卷油纸胶片与蓝墨水电报' }
        ]
      });
    } else if (stage === 'polish' || all.includes('阶段任务：局部润色')) {
      text = '海风顺着生锈的铆钉缝隙钻进塔室，桌面上的白瓷杯里浮着一层微凉的茶沫。林沉把黄铜扳手挪到台灯边缘，金属冷光映在褪色的刻度纸带上。“信号不是风吹断的。”他开口时声音不高，却把机械室的嗡鸣压低了几分。苏澄合上卡尺，目光停在纸带缺失的折角处，良久才轻声回道：“可值班表上，昨晚这里写着你的名字。”';
    } else {
      const chMatch = all.match(/连续起草第\s*(\d+)\s*章/) || all.match(/第\s*(\d+)\s*章/);
      const chNum = chMatch ? Number(chMatch[1]) : 1;
      text = [
        '<director_brief>',
        `角色感知边界：第 ${chNum} 章现场为林沉与苏澄；林沉仅能通过声音、铁门震颤与手电光圈判断外界动静，无法提前得知第三方来访者身份。`,
        '空间与动作链：两人从入口通道移至核心操作区，站位相距两步，动作以递物、蹲身检视与关灯压低声响自然过渡。',
        '</director_brief>',
        '',
        `夜雾沉下来时，第 ${chNum} 幕的铁壳屋顶正发出均匀的闷响。`,
        '',
        '林沉蹲在湿冷的水泥台阶边，掌心贴着粗重的系缆铁环试了试拉力，指节沾满带着海盐味的细砂。头顶防波堤方向传来遥远的雾笛声，长短交错，隔着浓白的空气显得格外低沉。他站起身拍掉手上的砂砾，顺手将黄铜扳手别回腰侧。',
        '',
        '“先别开强光。”苏澄压低声音说道，把铝制仪器箱往前递了半寸，“前面门轴上的机油还是湿的，不到两小时前有人推过这扇门。”',
        '',
        '林沉应了一声，只把手电调到最弱一档，让微弱的光晕顺着门缝贴地切进去。木框与铁皮交接处果真留着半道新鲜鞋印，泥浆边缘还没有完全风干。两人隔着半步站在暗处停了两秒，听见风穿过窄道时带出的细碎回响。',
        '',
        '苏澄率先侧身跨过门槛，鞋底稳稳落在格栅板上。“跟我来，”她回头看了一眼，“我们要找的东西应该还在最里头那只备品柜里。”',
        '',
        '<chapter_record>',
        `时间：第1夜；地点：第${chNum}章场景；关键行动：林沉与苏澄查验新鲜门痕并推进至核心区域；未决伏笔：不到两小时前曾有他人进入现场。`,
        '</chapter_record>'
      ].join('\n');
    }

    if (stream && onChunk) {
      const step = 48;
      for (let i = 0; i < text.length; i += step) {
        onChunk(text.slice(i, i + step), false);
      }
    }

    return {
      text,
      thoughts: '',
      usage: { promptTokens: 420, cachedTokens: 280, thoughtTokens: 0, completionTokens: Math.ceil(text.length / 2) },
      finishReason: 'STOP',
      ttftMs: 12,
      rescuedChars: 0
    };
  }
}

module.exports = {
  LLMTransport,
  parseJSONSafe,
  extractBalancedJSON,
  resolveProvider
};
