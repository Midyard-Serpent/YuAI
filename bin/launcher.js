#!/usr/bin/env node
'use strict';

const readline = require('readline/promises');
const path = require('path');
const {
  DEFAULT_ROOT,
  loadConfig,
  getPublicConn,
  setRuntimeConn,
  resetRuntimeConn,
  saveLocalConfig,
  resetLocalConfig,
  saveLocalApiKey,
  deleteLocalApiKey
} = require('../src/config');
const { buildPackTree } = require('../src/corpus/tree-builder');
const { startServer } = require('../src/server/http-server');
const {
  checkNodeVersion,
  isPortAvailable,
  findAvailablePort,
  getLanIps,
  listPacks,
  listPresets,
  fetchEndpointModels,
  probeConnection,
  openBrowser
} = require('../src/launcher/preflight');

function parseArgs(argv) {
  const args = { quick: false, help: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--quick' || a === '-q') args.quick = true;
    else if (a === '--help' || a === '-h') args.help = true;
    else if (a === '--mock') args.mock = true;
    else if (a === '--no-browser') args.noBrowser = true;
    else if (a === '--port' && argv[i + 1]) args.port = Number(argv[++i]);
    else if (a === '--host' && argv[i + 1]) args.host = String(argv[++i]);
  }
  return args;
}

function printHelp() {
  console.log(`YuAI v2 前置启动器 (Launcher)

用法:
  node bin/launcher.js                  打开交互式配置与启动菜单
  node bin/launcher.js --quick          跳过菜单，按已保存配置直接体检并启动
  node bin/launcher.js --quick --port 43231 --host 0.0.0.0 --mock --no-browser
`);
}

function sourceLabel(src) {
  if (src === 'runtime') return '本次内存临时';
  if (src === 'env') return '环境变量';
  if (src === 'local-file') return '本机 .env.local';
  return '未配置';
}

async function renderDashboard(rootDir) {
  const cfg = loadConfig(rootDir);
  const pub = getPublicConn(rootDir);
  const nodeChk = checkNodeVersion(20);
  const portFree = await isPortAvailable(pub.port, pub.host);
  const packs = listPacks(cfg.packsDir);
  const curPack = packs.find((p) => p.id === cfg.defaultPack);
  const relPreset = path.relative(rootDir, cfg.defaultPresetPath).replace(/\\/g, '/');

  console.log('\n============================================================');
  console.log('  YuAI v2 · 前置配置与启动工作台');
  console.log('============================================================');
  console.log(`  运行环境   : Node ${nodeChk.current} ${nodeChk.ok ? '(OK)' : `(建议 >= ${nodeChk.minMajor})`}`);
  console.log(`  通信地址   : http://${pub.host}:${pub.port} [${portFree ? '端口空闲' : '端口已被占用!'}]`);
  console.log(`  自动开网页 : ${pub.autoOpenBrowser ? '是' : '否'}   | 默认模式 : ${pub.mockDefault ? '离线 Mock 试跑' : '在线真实请求'}`);
  console.log(`  接口协议   : ${pub.provider}  | Base URL : ${pub.baseUrl}`);
  console.log(`  正文/辅助  : ${pub.proseModel}  /  ${pub.auxModel}`);
  console.log(`  思考/安全  : thinking=${pub.thinkingLevel}  | safety=${pub.safetyThreshold}  | 超时=${Math.round(pub.timeoutMs / 1000)}s`);
  console.log(`  计费优化   : billingMode=${pub.billingMode}  | uploadBudget=${pub.uploadBudget}`);
  console.log(`  API Key    : ${pub.keyConfigured ? `${pub.apiKeyMasked} (${sourceLabel(pub.apiKeySource)})` : '未配置 (在线模式需配置)'}`);
  console.log(`  默认作者包 : ${cfg.defaultPack} (${curPack ? (curPack.built ? '已建索引' : '未建索引') : '未找到'})`);
  console.log(`  默认预设   : ${relPreset}`);
  console.log(`  作品目录   : ${cfg.worksDir}`);
  console.log('------------------------------------------------------------');
  console.log('  [1] 启动工作台        [2] 修改通信端口与网络');
  console.log('  [3] 修改接口与模型    [4] 配置 / 删除 API Key');
  console.log('  [5] 作者包/预设/目录  [6] 切换 在线 / Mock 模式');
  console.log('  [7] 一键测试接口连通  [8] 恢复默认配置');
  console.log('  [0] 退出');
  console.log('============================================================');
}

async function ask(rl, prompt, defaultVal = '') {
  const suffix = defaultVal !== '' ? ` [当前: ${defaultVal}]` : '';
  const ans = await rl.question(`${prompt}${suffix}: `);
  const trimmed = ans.trim();
  return trimmed === '' ? String(defaultVal) : trimmed;
}

async function configureNetwork(rl, rootDir) {
  const pub = getPublicConn(rootDir);
  console.log('\n--- 修改通信端口与网络 ---');
  const rawPort = await ask(rl, '输入通信端口 (1-65535)', pub.port);
  const port = Number(rawPort);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    console.log('端口格式无效，未修改。');
    return;
  }

  console.log('监听地址选择: 1) 127.0.0.1 (仅本机安全访问)  2) 0.0.0.0 (允许局域网访问)');
  const hostChoice = await ask(rl, '选择监听地址 (1/2 或直接输入 IP)', pub.host === '0.0.0.0' ? '2' : '1');
  let host = pub.host;
  if (hostChoice === '1') host = '127.0.0.1';
  else if (hostChoice === '2') host = '0.0.0.0';
  else if (hostChoice) host = hostChoice;

  const free = await isPortAvailable(port, host);
  let finalPort = port;
  if (!free) {
    const nextPort = await findAvailablePort(port + 1, host);
    console.log(`提示: 端口 ${port} 当前已被占用。`);
    if (nextPort) {
      const useNext = await ask(rl, `是否改用空闲端口 ${nextPort}? (y/n)`, 'y');
      if (useNext.toLowerCase() === 'y') finalPort = nextPort;
    }
  }

  const openAns = await ask(rl, '启动后自动打开浏览器? (y/n)', pub.autoOpenBrowser ? 'y' : 'n');
  const autoOpenBrowser = openAns.toLowerCase() === 'y';

  saveLocalConfig(rootDir, { host, port: finalPort, autoOpenBrowser });
  console.log(`已保存至 config.local.json → http://${host}:${finalPort} (自动开浏览器=${autoOpenBrowser})`);
}

async function configureEndpointAndModels(rl, rootDir) {
  const pub = getPublicConn(rootDir);
  console.log('\n--- 修改接口与模型 ---');
  console.log('协议选择: 1) gemini-native (推荐，/v1beta)  2) openai-compat (/v1)  3) auto');
  const pMap = { '1': 'gemini-native', '2': 'openai-compat', '3': 'auto' };
  const pCur = pub.provider === 'openai-compat' ? '2' : (pub.provider === 'auto' ? '3' : '1');
  const pAns = await ask(rl, '选择协议 (1/2/3)', pCur);
  const provider = pMap[pAns] || pub.provider;

  const baseUrl = await ask(rl, '接口地址 Base URL (Gemini 原生填裸域名可自动补全 /v1beta)', pub.baseUrl);

  let fetchedModels = [];
  if (pub.keyConfigured) {
    const wantFetch = await ask(rl, '是否从该端点实时拉取可用模型列表? (y/n)', 'n');
    if (wantFetch.toLowerCase() === 'y') {
      try {
        console.log('正在拉取模型列表…');
        fetchedModels = await fetchEndpointModels({ baseUrl, provider, apiKey: loadConfig(rootDir).transport.apiKey });
        console.log(`共获取 ${fetchedModels.length} 个模型：`);
        fetchedModels.forEach((m, i) => console.log(`  [${i + 1}] ${m}`));
      } catch (err) {
        console.log(`拉取失败（仍可手动输入）: ${err.message}`);
      }
    }
  }

  const pickModel = async (label, cur) => {
    const ans = await ask(rl, `${label} (输入模型名${fetchedModels.length ? '或上方编号' : ''})`, cur);
    if (fetchedModels.length && /^\d+$/.test(ans)) {
      const idx = Number(ans) - 1;
      if (fetchedModels[idx]) return fetchedModels[idx];
    }
    return ans;
  };

  const proseModel = await pickModel('正文模型 (Prose Model)', pub.proseModel);
  const auxModel = await pickModel('辅助模型 (Aux Model)', pub.auxModel);
  const thinkingLevel = await ask(rl, '思考深度 thinkingLevel (low/medium/high/auto)', pub.thinkingLevel);
  const billingMode = await ask(rl, '计费优化策略 billingMode (balanced/per-request/per-token)', pub.billingMode);
  const uploadBudget = await ask(rl, '按次上传容量档位 uploadBudget (compact/standard/deep)', pub.uploadBudget);
  const safetyThreshold = await ask(rl, '原生安全阈值 safetyThreshold (OFF/BLOCK_NONE/BLOCK_ONLY_HIGH/default)', pub.safetyThreshold);
  const timeoutSec = Number(await ask(rl, '单次请求超时 (秒)', Math.round(pub.timeoutMs / 1000)));
  const timeoutMs = Number.isFinite(timeoutSec) && timeoutSec >= 10 ? timeoutSec * 1000 : pub.timeoutMs;

  saveLocalConfig(rootDir, {
    billingMode,
    uploadBudget,
    transport: { provider, baseUrl, safetyThreshold, timeoutMs },
    profiles: {
      prose: { model: proseModel, thinkingLevel },
      aux: { model: auxModel }
    }
  });
  console.log('接口与模型设置已保存至 config.local.json。');
}

async function configureApiKey(rl, rootDir) {
  const cfg = loadConfig(rootDir);
  const keyEnv = (cfg.transport && cfg.transport.apiKeyEnv) || 'GEMINI_API_KEY';
  const pub = getPublicConn(rootDir);

  console.log('\n--- 配置 / 删除 API Key ---');
  console.log(`当前状态: ${pub.keyConfigured ? `${pub.apiKeyMasked} (${sourceLabel(pub.apiKeySource)})` : '未配置'}`);
  console.log('  [1] 仅本次启动有效（只存内存，退出后消失）');
  console.log('  [2] 记住到本机私有文件 (.env.local，已加入 .gitignore)');
  console.log('  [3] 删除本机 .env.local 中保存的 API Key（同时清空内存 Key）');
  console.log('  [0] 返回');
  const choice = await rl.question('请选择 [0-3]: ');

  if (choice.trim() === '1') {
    const k = (await rl.question('请粘贴 API Key (不会写入磁盘): ')).trim();
    if (k) {
      setRuntimeConn({ apiKey: k });
      console.log('已写入本次运行内存。');
    }
  } else if (choice.trim() === '2') {
    const k = (await rl.question('请粘贴要保存的 API Key: ')).trim();
    if (k) {
      const res = saveLocalApiKey(rootDir, k, keyEnv);
      setRuntimeConn({ apiKey: k });
      console.log(`已保存至本机 .env.local (${res.masked})，绝不会进入 Git 跟踪。`);
    }
  } else if (choice.trim() === '3') {
    const res = deleteLocalApiKey(rootDir, keyEnv);
    resetRuntimeConn();
    if (process.env[keyEnv]) delete process.env[keyEnv];
    console.log(res.existed ? '已删除 .env.local 中的 API Key 并清空当前会话缓存。' : '.env.local 中本无保存的 Key，已清空当前会话缓存。');
  }
}

async function configureProjectAndPaths(rl, rootDir) {
  const cfg = loadConfig(rootDir);
  const packs = listPacks(cfg.packsDir);
  const presets = listPresets(rootDir);

  console.log('\n--- 作者包、预设与目录 ---');
  console.log('可用作者包:');
  packs.forEach((p, i) => console.log(`  [${i + 1}] ${p.id} — ${p.name} (${p.built ? '已建索引' : '未建索引'})`));
  let defaultPack = cfg.defaultPack;
  if (packs.length > 0) {
    const pAns = await ask(rl, '选择默认作者包 (输入编号或 ID)', cfg.defaultPack);
    if (/^\d+$/.test(pAns) && packs[Number(pAns) - 1]) defaultPack = packs[Number(pAns) - 1].id;
    else if (pAns) defaultPack = pAns;
  }

  console.log('\n可用预设:');
  presets.forEach((p, i) => console.log(`  [${i + 1}] ${p.path} — ${p.name}`));
  const curRelPreset = path.relative(rootDir, cfg.defaultPresetPath).replace(/\\/g, '/');
  let defaultPreset = curRelPreset;
  if (presets.length > 0) {
    const prAns = await ask(rl, '选择默认预设 (输入编号或相对路径)', curRelPreset);
    if (/^\d+$/.test(prAns) && presets[Number(prAns) - 1]) defaultPreset = presets[Number(prAns) - 1].path;
    else if (prAns) defaultPreset = prAns;
  }

  const worksDir = await ask(rl, '作品存储目录 (worksDir，支持相对或绝对路径)', cfg.worksDir);
  const packsDir = await ask(rl, '作者包目录 (packsDir)', cfg.packsDir);
  const logsDir = await ask(rl, '遥测日志目录 (logsDir)', cfg.logsDir);

  const nextCfg = saveLocalConfig(rootDir, {
    defaultPack,
    defaultPreset,
    worksDir,
    packsDir,
    logsDir
  });

  const pickedPack = listPacks(nextCfg.packsDir).find((p) => p.id === nextCfg.defaultPack);
  if (pickedPack && !pickedPack.built) {
    const bAns = await ask(rl, `作者包 ${pickedPack.id} 尚未构建索引，是否立即构建? (y/n)`, 'y');
    if (bAns.toLowerCase() === 'y') {
      const res = buildPackTree(path.join(nextCfg.packsDir, pickedPack.id));
      console.log(`构建完成: ${res.stats.works} 篇 / ${res.stats.scenes} 场景 / ${res.stats.totalChars} 字`);
    }
  }
  console.log('作者包与目录配置已保存至 config.local.json。');
}

async function runConnectionTest(rootDir) {
  const pub = getPublicConn(rootDir);
  if (!pub.keyConfigured) {
    console.log('\n尚未配置 API Key，请先在菜单 [4] 配置后再测。');
    return;
  }
  console.log(`\n正在测试连通 (${pub.provider} | ${pub.baseUrl} | ${pub.proseModel})…`);
  try {
    const res = await probeConnection({ rootDir, model: pub.proseModel });
    console.log(`连通成功 (${res.latencyMs}ms): ${res.sample}`);
  } catch (err) {
    console.log(`连通失败: ${err.message}`);
  }
}

async function launchStudio({ rootDir, rl = null, overrides = {} } = {}) {
  const nodeChk = checkNodeVersion(20);
  if (!nodeChk.ok) {
    console.log(`[警告] 当前 Node 版本 ${nodeChk.current} 低于推荐的 >= ${nodeChk.minMajor}`);
  }

  let cfg = loadConfig(rootDir);
  let host = overrides.host || cfg.host || '127.0.0.1';
  let port = overrides.port !== undefined ? Number(overrides.port) : Number(cfg.port || 43230);
  const mockDefault = overrides.mock !== undefined ? Boolean(overrides.mock) : Boolean(cfg.mockDefault);
  const autoOpen = overrides.noBrowser ? false : Boolean(cfg.autoOpenBrowser);

  if (!(await isPortAvailable(port, host))) {
    const freePort = await findAvailablePort(port + 1, host);
    if (!freePort) {
      throw new Error(`端口 ${port} 已被占用，且未找到可用候选端口`);
    }
    if (rl) {
      const ans = await ask(rl, `端口 ${port} 已被占用，是否自动切换为空闲端口 ${freePort} 并继续? (y/n)`, 'y');
      if (ans.toLowerCase() !== 'y') return false;
      saveLocalConfig(rootDir, { port: freePort });
    } else {
      console.log(`[preflight] 端口 ${port} 已被占用，自动顺延至 ${freePort}`);
    }
    port = freePort;
  }

  const packs = listPacks(cfg.packsDir);
  const curPack = packs.find((p) => p.id === cfg.defaultPack);
  if (curPack && !curPack.built) {
    console.log(`[preflight] 检测到默认作者包 ${curPack.id} 尚未构建索引，正在自动构建…`);
    buildPackTree(path.join(cfg.packsDir, curPack.id));
  }

  const started = await startServer({ rootDir, host, port, mockDefault });
  if (host === '0.0.0.0') {
    const ips = getLanIps();
    if (ips.length > 0) {
      console.log(`局域网访问地址: ${ips.map((ip) => `http://${ip}:${started.port}`).join('  |  ')}`);
    }
  }
  if (autoOpen) {
    openBrowser(started.url);
  }
  console.log('按 Ctrl+C 可随时关闭工作台。');
  return true;
}

async function runLauncher(argv = process.argv.slice(2)) {
  const args = parseArgs(argv);
  if (args.help) {
    printHelp();
    return;
  }

  const rootDir = DEFAULT_ROOT;
  if (args.quick) {
    const launched = await launchStudio({ rootDir, overrides: args });
    if (!launched) process.exitCode = 1;
    return;
  }

  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    while (true) {
      await renderDashboard(rootDir);
      const sel = (await rl.question('请输入操作编号 [0-8]: ')).trim();

      if (sel === '0') {
        console.log('已退出前置启动器。');
        break;
      }
      if (sel === '1') {
        const started = await launchStudio({ rootDir, rl, overrides: args });
        if (started) {
          rl.close();
          return;
        }
      } else if (sel === '2') {
        await configureNetwork(rl, rootDir);
      } else if (sel === '3') {
        await configureEndpointAndModels(rl, rootDir);
      } else if (sel === '4') {
        await configureApiKey(rl, rootDir);
      } else if (sel === '5') {
        await configureProjectAndPaths(rl, rootDir);
      } else if (sel === '6') {
        const cur = getPublicConn(rootDir);
        const nextMock = !cur.mockDefault;
        saveLocalConfig(rootDir, { mockDefault: nextMock });
        console.log(`已切换默认运行模式 → ${nextMock ? '离线 Mock 试跑模式' : '在线真实请求模式'}`);
      } else if (sel === '7') {
        await runConnectionTest(rootDir);
      } else if (sel === '8') {
        const confirm = await ask(rl, '确认删除 config.local.json 并恢复默认配置? (y/n)', 'n');
        if (confirm.toLowerCase() === 'y') {
          resetLocalConfig(rootDir);
          const delKey = await ask(rl, '是否同时删除 .env.local 中保存的 API Key? (y/n)', 'n');
          if (delKey.toLowerCase() === 'y') {
            deleteLocalApiKey(rootDir);
            resetRuntimeConn();
          }
          console.log('已恢复默认配置。');
        }
      } else {
        console.log('无效编号，请输入 0~8。');
      }
    }
  } finally {
    try { rl.close(); } catch {}
  }
}

if (require.main === module) {
  runLauncher().catch((err) => {
    console.error('[launcher]', err.message || err);
    process.exit(1);
  });
}

module.exports = { runLauncher, launchStudio };
