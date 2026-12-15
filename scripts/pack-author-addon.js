#!/usr/bin/env node
'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const FORBIDDEN_SEGMENTS = new Set([
  '.git',
  'node_modules',
  '.vite',
  'ab-out',
  'works',
  'logs',
  '.env',
  '.env.local',
  'config.local.json',
  '.pack-backups'
]);

const VALID_PACK_ID_RE = /^[A-Za-z0-9._-]+$/;

function parseArgs(argv) {
  const args = { _: [] };
  const valueFlags = new Set(['--pack', '--pack-dir', '--out-dir', '--format', '--version']);
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--help' || a === '-h') args.help = true;
    else if (a === '--no-built') args.noBuilt = true;
    else if (valueFlags.has(a)) {
      const k = a.replace(/^-+/, '');
      args[k] = argv[++i] || '';
    } else if (!a.startsWith('-')) {
      args._.push(a);
    }
  }
  return args;
}

function validatePackId(packId) {
  const id = String(packId || '').trim();
  if (!id || id === '.' || id === '..' || !VALID_PACK_ID_RE.test(id)) {
    throw new Error(`非法作者包 ID: "${packId}"（仅允许字母、数字、点、下划线、连字符）`);
  }
  return id;
}

function copyFiltered(src, dest, { includeBuilt = true } = {}) {
  const base = path.basename(src);
  if (FORBIDDEN_SEGMENTS.has(base)) return 0;
  if (!includeBuilt && base === 'built') return 0;

  const st = fs.statSync(src);
  if (st.isDirectory()) {
    fs.mkdirSync(dest, { recursive: true });
    let count = 0;
    for (const ent of fs.readdirSync(src, { withFileTypes: true })) {
      if (FORBIDDEN_SEGMENTS.has(ent.name)) continue;
      if (!includeBuilt && ent.name === 'built') continue;
      count += copyFiltered(path.join(src, ent.name), path.join(dest, ent.name), { includeBuilt });
    }
    return count;
  }

  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.copyFileSync(src, dest);
  return 1;
}

function countFilesRecursive(dir) {
  let count = 0;
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) count += countFilesRecursive(full);
    else count++;
  }
  return count;
}

function createZipFromDir(srcDir, zipPath) {
  fs.mkdirSync(path.dirname(zipPath), { recursive: true });
  if (fs.existsSync(zipPath)) fs.rmSync(zipPath, { force: true });

  if (process.platform === 'win32') {
    const ps = [
      'Add-Type -AssemblyName System.IO.Compression.FileSystem;',
      `$src = '${path.resolve(srcDir).replace(/'/g, "''")}';`,
      `$dst = '${path.resolve(zipPath).replace(/'/g, "''")}';`,
      '[System.IO.Compression.ZipFile]::CreateFromDirectory($src, $dst, [System.IO.Compression.CompressionLevel]::Optimal, $false, [System.Text.Encoding]::UTF8)'
    ].join(' ');
    const encoded = Buffer.from(ps, 'utf16le').toString('base64');
    execFileSync('powershell', ['-NoProfile', '-EncodedCommand', encoded], { stdio: 'inherit' });
  } else {
    execFileSync('zip', ['-qr', path.resolve(zipPath), '.'], { cwd: srcDir, stdio: 'inherit' });
  }
}

function sha256File(filePath) {
  const hash = crypto.createHash('sha256');
  hash.update(fs.readFileSync(filePath));
  return hash.digest('hex');
}

function stageAuthorPack({
  rootDir = path.resolve(__dirname, '..'),
  packId = '',
  packDir = '',
  stageDir,
  includeBuilt = true,
  version = ''
} = {}) {
  if (!stageDir) throw new Error('stageAuthorPack 必须提供 stageDir');

  const resolvedRoot = path.resolve(rootDir);
  const srcPackDir = packDir
    ? path.resolve(packDir)
    : path.join(resolvedRoot, 'packs', validatePackId(packId));

  const srcPackJsonPath = path.join(srcPackDir, 'pack.json');
  if (!fs.existsSync(srcPackJsonPath)) {
    throw new Error(`找不到作者包配置文件: ${srcPackJsonPath}`);
  }

  let packMeta;
  try {
    packMeta = JSON.parse(fs.readFileSync(srcPackJsonPath, 'utf8'));
  } catch (err) {
    throw new Error(`pack.json 解析失败 (${srcPackJsonPath}): ${err.message}`);
  }

  const id = validatePackId(packId || packMeta.id || path.basename(srcPackDir));
  const pkgPath = path.join(resolvedRoot, 'package.json');
  const pkgVer = fs.existsSync(pkgPath)
    ? (JSON.parse(fs.readFileSync(pkgPath, 'utf8')).version || '0.2.0-alpha.1')
    : '0.2.0-alpha.1';
  const ver = version || pkgVer;

  const rawCorpus = packMeta.corpusDir || 'corpus';
  const resolvedCorpus = path.isAbsolute(rawCorpus)
    ? rawCorpus
    : path.resolve(srcPackDir, rawCorpus);
  if (!fs.existsSync(resolvedCorpus)) {
    throw new Error(`作者包语料目录不存在: ${resolvedCorpus}`);
  }

  const resolvedStageDir = path.resolve(stageDir);
  fs.rmSync(resolvedStageDir, { recursive: true, force: true });
  fs.mkdirSync(resolvedStageDir, { recursive: true });

  const stagedPackDir = path.join(resolvedStageDir, id);
  copyFiltered(srcPackDir, stagedPackDir, { includeBuilt });

  const defaultStagedCorpus = path.join(stagedPackDir, 'corpus');
  const srcInsideCorpus = path.resolve(path.join(srcPackDir, 'corpus'));
  if (path.resolve(resolvedCorpus) !== srcInsideCorpus || !fs.existsSync(defaultStagedCorpus)) {
    copyFiltered(resolvedCorpus, defaultStagedCorpus, { includeBuilt });
  }

  // 仅改写暂存目录里的 pack.json，保持源目录不变
  const nextPackMeta = { ...packMeta, id, corpusDir: 'corpus' };
  fs.writeFileSync(
    path.join(stagedPackDir, 'pack.json'),
    JSON.stringify(nextPackMeta, null, 2) + '\n',
    'utf8'
  );

  const fileCount = countFilesRecursive(stagedPackDir);
  const meta = {
    packId: id,
    name: packMeta.name || id,
    description: packMeta.description || '',
    version: ver,
    createdAt: new Date().toISOString(),
    fileCount
  };
  fs.writeFileSync(
    path.join(resolvedStageDir, 'addon-meta.json'),
    JSON.stringify(meta, null, 2) + '\n',
    'utf8'
  );

  return { packId: id, stagedDir: resolvedStageDir, stagedPackDir, meta };
}

function renderInstallerJs({ mode, meta, expectedZipSha256 = '' }) {
  const cfg = {
    mode,
    packId: meta.packId,
    packName: meta.name || meta.packId,
    version: meta.version || '0.2.0-alpha.1',
    expectedZipSha256
  };

  return `'use strict';
(async function () {
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const readline = require('readline');
const { execFileSync } = require('child_process');

const ADDON_CFG = ${JSON.stringify(cfg)};
const JS_MARKER = '::===YUAI_' + 'ADDON_INSTALLER_JS===';
const B64_MARKER = '::===YUAI_' + 'ADDON_PAYLOAD_ZIP_B64===';

function parseInstallArgs(argv) {
  const opts = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--') continue;
    else if (a === '--target' || a === '-t') opts.target = argv[++i] || '';
    else if (a === '--dry-run') opts.dryRun = true;
    else if (a === '--keep-default') opts.keepDefault = true;
    else if (a === '--no-build') opts.noBuild = true;
    else if (a === '--no-backup') opts.noBackup = true;
    else if (a === '--uninstall') opts.uninstall = true;
    else if (a === '--no-pause') opts.noPause = true;
    else if (a === '--help' || a === '-h') opts.help = true;
    else if (!a.startsWith('-')) opts._.push(a);
  }
  if (!opts.target && opts._.length > 0) opts.target = opts._[0];
  return opts;
}

function printInstallHelp() {
  console.log([
    'YuAI 作者包便携安装器 - ' + ADDON_CFG.packName + ' (' + ADDON_CFG.packId + ')',
    '',
    '用法:',
    '  直接双击运行（支持把 YuAI 目录拖到脚本上，或放到 YuAI 根目录/同级目录运行）',
    '  --target <dir>   指定 YuAI v2 根目录（或包含 yuai-v2 子目录的上级目录）',
    '  --dry-run        预演安装计划，不写入任何文件',
    '  --keep-default   安装后保持 config.local.json 原有 defaultPack 不变',
    '  --no-build       安装后跳过自动构建语料索引',
    '  --no-backup      覆盖已有同名作者包时不备份到 .pack-backups',
    '  --uninstall      从目标目录卸载该作者包（默认会备份并恢复 defaultPack）',
    '  --no-pause       执行结束不等待回车（自动化/脚本调用推荐）',
    '  --help, -h       显示帮助'
  ].join('\\n'));
}

function isYuaiRoot(dir) {
  if (!dir || !fs.existsSync(dir)) return false;
  return (
    fs.existsSync(path.join(dir, 'bin', 'yuai.js')) &&
    fs.existsSync(path.join(dir, 'src', 'corpus', 'loader.js'))
  );
}

function resolveExplicitTarget(rawPath) {
  const cleaned = String(rawPath || '').trim().replace(/^["']|["']$/g, '');
  if (!cleaned) return '';
  const abs = path.resolve(cleaned);
  if (isYuaiRoot(abs)) return abs;
  const sub = path.join(abs, 'yuai-v2');
  if (isYuaiRoot(sub)) return sub;
  return '';
}

function autoDetectTarget(baseDir) {
  const candidates = [
    baseDir,
    path.join(baseDir, 'yuai-v2'),
    path.resolve(baseDir, '..'),
    path.resolve(baseDir, '..', 'yuai-v2')
  ];
  for (const c of candidates) {
    if (isYuaiRoot(c)) return path.resolve(c);
  }
  try {
    const subs = [];
    for (const ent of fs.readdirSync(baseDir, { withFileTypes: true })) {
      if (!ent.isDirectory()) continue;
      const full = path.join(baseDir, ent.name);
      if (isYuaiRoot(full)) subs.push(full);
    }
    if (subs.length === 1) return path.resolve(subs[0]);
  } catch (_) {}
  return '';
}

function askLine(promptText) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    rl.question(promptText, (ans) => {
      rl.close();
      resolve(ans);
    });
  });
}

function copyDirRecursive(src, dest) {
  const st = fs.statSync(src);
  if (st.isDirectory()) {
    fs.mkdirSync(dest, { recursive: true });
    for (const ent of fs.readdirSync(src, { withFileTypes: true })) {
      copyDirRecursive(path.join(src, ent.name), path.join(dest, ent.name));
    }
  } else {
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(src, dest);
  }
}

function extractZip(zipPath, destDir) {
  fs.mkdirSync(destDir, { recursive: true });
  if (process.platform === 'win32') {
    const ps = [
      'Add-Type -AssemblyName System.IO.Compression.FileSystem;',
      "$z = '" + path.resolve(zipPath).replace(/'/g, "''") + "';",
      "$d = '" + path.resolve(destDir).replace(/'/g, "''") + "';",
      '[System.IO.Compression.ZipFile]::ExtractToDirectory($z, $d, [System.Text.Encoding]::UTF8)'
    ].join(' ');
    const encoded = Buffer.from(ps, 'utf16le').toString('base64');
    execFileSync('powershell', ['-NoProfile', '-EncodedCommand', encoded], { stdio: 'inherit' });
  } else {
    execFileSync('unzip', ['-qo', path.resolve(zipPath), '-d', path.resolve(destDir)], { stdio: 'inherit' });
  }
}

function timestampTag() {
  return new Date().toISOString().replace(/[:.]/g, '-');
}

function readLocalConfig(cfgPath) {
  if (!fs.existsSync(cfgPath)) return {};
  const raw = fs.readFileSync(cfgPath, 'utf8').trim();
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('配置文件根节点必须是 JSON 对象');
    }
    return parsed;
  } catch (err) {
    throw new Error('config.local.json 解析失败，已中止以免覆盖原有配置: ' + err.message);
  }
}

async function preparePayloadDir(baseDir, tmpRoot) {
  if (ADDON_CFG.mode === 'zip') {
    const payloadDir = path.join(baseDir, 'payload');
    if (!fs.existsSync(payloadDir)) {
      throw new Error('找不到随包载荷目录: ' + payloadDir);
    }
    return payloadDir;
  }

  const batPath = process.env.YUAI_BAT_SELF || process.argv[1];
  if (!batPath || !fs.existsSync(batPath)) {
    throw new Error('无法定位自解压脚本路径，请直接运行 .bat 文件');
  }
  const text = fs.readFileSync(batPath, 'utf8');
  const idx = text.indexOf(B64_MARKER);
  if (idx < 0) {
    throw new Error('自解压载荷标记缺失，文件可能已损坏');
  }
  const b64 = text.slice(idx + B64_MARKER.length).replace(/\\s+/g, '');
  if (!b64) {
    throw new Error('自解压载荷为空，文件可能已损坏');
  }
  const buf = Buffer.from(b64, 'base64');
  const actualSha = crypto.createHash('sha256').update(buf).digest('hex');
  if (ADDON_CFG.expectedZipSha256 && actualSha !== ADDON_CFG.expectedZipSha256) {
    throw new Error('载荷 SHA-256 校验失败，预期 ' + ADDON_CFG.expectedZipSha256 + '，实际 ' + actualSha);
  }
  const zipPath = path.join(tmpRoot, 'payload.zip');
  const extractDir = path.join(tmpRoot, 'payload');
  fs.writeFileSync(zipPath, buf);
  extractZip(zipPath, extractDir);
  return extractDir;
}

const argvStart = ADDON_CFG.mode === 'zip' ? 2 : 1;
const args = parseInstallArgs(process.argv.slice(argvStart));
const noPause = Boolean(args.noPause || process.env.YUAI_NO_PAUSE === '1' || !process.stdin.isTTY);
let exitCode = 0;
let tmpRoot = '';

try {
  if (args.help) {
    printInstallHelp();
    process.exitCode = 0;
    return;
  }

  const baseDir = ADDON_CFG.mode === 'zip'
    ? __dirname
    : path.dirname(path.resolve(process.env.YUAI_BAT_SELF || process.cwd()));

  let targetRoot = '';
  if (args.target) {
    targetRoot = resolveExplicitTarget(args.target);
    if (!targetRoot) {
      throw new Error('指定目录不是有效的 YuAI v2 根目录: ' + args.target);
    }
  } else {
    targetRoot = autoDetectTarget(baseDir);
    if (!targetRoot && process.stdin.isTTY && !noPause) {
      console.log('未自动检测到 YuAI v2 根目录（缺少 bin/yuai.js）。');
      const input = await askLine('请拖入或粘贴 YuAI v2 文件夹路径后按回车: ');
      targetRoot = resolveExplicitTarget(input);
    }
    if (!targetRoot) {
      throw new Error('未找到有效的 YuAI v2 根目录。请将安装包放到 yuai-v2 目录旁，或使用 --target "<yuai-v2目录>" 指定。');
    }
  }

  const packId = ADDON_CFG.packId;
  const targetPacksDir = path.join(targetRoot, 'packs');
  const targetPackDir = path.join(targetPacksDir, packId);
  const cfgLocalPath = path.join(targetRoot, 'config.local.json');

  console.log('==============================================');
  console.log('YuAI 作者包便携安装器');
  console.log('作者包: ' + ADDON_CFG.packName + ' (' + packId + ') v' + ADDON_CFG.version);
  console.log('目标目录: ' + targetRoot);
  console.log('==============================================');

  if (args.uninstall) {
    const exists = fs.existsSync(targetPackDir);
    if (args.dryRun) {
      console.log('[预演] 卸载模式: ' + (exists ? ('将移除 ' + targetPackDir) : '目标包不存在，无需移除'));
      return;
    }
    if (exists) {
      if (!args.noBackup) {
        const bkDir = path.join(targetRoot, '.pack-backups', packId + '-uninstall-' + timestampTag());
        copyDirRecursive(targetPackDir, bkDir);
        console.log('[备份] 已备份至: ' + bkDir);
      }
      fs.rmSync(targetPackDir, { recursive: true, force: true });
      console.log('[完成] 已移除作者包目录: ' + targetPackDir);
    } else {
      console.log('[提示] 未发现已安装的作者包目录: ' + targetPackDir);
    }
    if (fs.existsSync(cfgLocalPath)) {
      const curCfg = readLocalConfig(cfgLocalPath);
      if (curCfg.defaultPack === packId) {
        curCfg.defaultPack = 'demo';
        fs.writeFileSync(cfgLocalPath, JSON.stringify(curCfg, null, 2) + '\\n', 'utf8');
        console.log('[配置] 已将 config.local.json 的 defaultPack 恢复为 "demo"');
      }
    }
    return;
  }

  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'yuai-addon-'));
  const payloadDir = await preparePayloadDir(baseDir, tmpRoot);
  const srcPackDir = path.join(payloadDir, packId);
  const srcPackJson = path.join(srcPackDir, 'pack.json');
  if (!fs.existsSync(srcPackJson)) {
    throw new Error('载荷缺少 pack.json: ' + srcPackJson);
  }
  const packMeta = JSON.parse(fs.readFileSync(srcPackJson, 'utf8'));

  if (args.dryRun) {
    console.log('[预演] 校验通过: ' + (packMeta.name || packId));
    console.log('[预演] 将安装至: ' + targetPackDir);
    if (fs.existsSync(targetPackDir) && !args.noBackup) {
      console.log('[预演] 将先备份现有目录到 .pack-backups/');
    }
    console.log('[预演] config.local.json defaultPack: ' + (args.keepDefault ? '保持不变' : ('设为 ' + packId)));
    console.log('[预演] 索引构建: ' + (args.noBuild ? '跳过' : '安装后执行 build-pack'));
    return;
  }

  if (fs.existsSync(targetPackDir)) {
    if (!args.noBackup) {
      const bkDir = path.join(targetRoot, '.pack-backups', packId + '-' + timestampTag());
      copyDirRecursive(targetPackDir, bkDir);
      console.log('[备份] 已备份旧作者包至: ' + bkDir);
    }
    fs.rmSync(targetPackDir, { recursive: true, force: true });
  }

  fs.mkdirSync(targetPacksDir, { recursive: true });
  copyDirRecursive(srcPackDir, targetPackDir);
  const installedPackJsonPath = path.join(targetPackDir, 'pack.json');
  const installedPackMeta = JSON.parse(fs.readFileSync(installedPackJsonPath, 'utf8'));
  installedPackMeta.corpusDir = 'corpus';
  fs.writeFileSync(installedPackJsonPath, JSON.stringify(installedPackMeta, null, 2) + '\\n', 'utf8');
  console.log('[安装] 已释放作者包至: ' + targetPackDir);

  if (!args.keepDefault) {
    const curCfg = readLocalConfig(cfgLocalPath);
    curCfg.defaultPack = packId;
    fs.writeFileSync(cfgLocalPath, JSON.stringify(curCfg, null, 2) + '\\n', 'utf8');
    console.log('[配置] 已更新 config.local.json -> defaultPack = "' + packId + '"（其余设置已保留）');
  } else {
    console.log('[配置] 已按 --keep-default 保留原 defaultPack');
  }

  if (!args.noBuild) {
    console.log('[索引] 正在校验并构建语料索引...');
    const out = execFileSync(
      process.execPath,
      [path.join(targetRoot, 'bin', 'yuai.js'), 'build-pack', '--pack', packId],
      { cwd: targetRoot, encoding: 'utf8' }
    );
    try {
      const stats = JSON.parse(out.trim());
      console.log('[索引] 构建完成: 作品 ' + (stats.works ?? stats.workCount ?? '?') + ' 篇，总字数 ' + (stats.totalChars ?? '?') + '，系列数 ' + (stats.series ?? stats.seriesCount ?? '?'));
    } catch (_) {
      if (out && out.trim()) console.log(out.trim());
    }
  } else {
    console.log('[索引] 已按 --no-build 跳过（首次启动时仍会自动构建）');
  }

  console.log('\\n[成功] 作者包已安装完成，现在可以启动 YuAI 并选择 "' + packId + '" 使用。');
} catch (err) {
  exitCode = 1;
  console.error('\\n[失败] ' + (err && err.message ? err.message : String(err)));
} finally {
  if (tmpRoot && fs.existsSync(tmpRoot)) {
    try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch (_) {}
  }
  if (!noPause && process.stdin.isTTY && !args.help) {
    try {
      await askLine('\\n按回车键退出...');
    } catch (_) {}
  }
  process.exit(exitCode);
}
})();
`;
}

function toCrlf(text) {
  return String(text || '').replace(/\r?\n/g, '\r\n');
}

function buildSelfExtractingBat({ payloadZipPath, outBatPath, meta }) {
  const zipBuf = fs.readFileSync(payloadZipPath);
  const zipSha = crypto.createHash('sha256').update(zipBuf).digest('hex');
  const b64Wrapped = zipBuf.toString('base64').replace(/.{1,120}/g, '$&\n').trimEnd();

  const header = [
    '@echo off',
    'chcp 65001 >nul',
    'setlocal EnableExtensions',
    'where node >nul 2>nul',
    'if errorlevel 1 goto :no_node',
    'set "YUAI_BAT_SELF=%~f0"',
    'node -e "const fs=require(\'fs\'),s=fs.readFileSync(process.env.YUAI_BAT_SELF,\'utf8\'),a=\'::===YUAI_\'+\'ADDON_INSTALLER_JS===\',b=\'::===YUAI_\'+\'ADDON_PAYLOAD_ZIP_B64===\',i=s.indexOf(a),j=s.indexOf(b);if(i<0||j<0)throw new Error(\'Corrupt bat payload\');eval(s.slice(i+a.length,j));" -- %*',
    'if errorlevel 1 goto :install_err',
    'exit /b 0',
    ':no_node',
    'echo [ERROR] Node.js 20+ not found in PATH. Please install Node.js first.',
    'if "%YUAI_NO_PAUSE%"=="1" exit /b 1',
    'pause',
    'exit /b 1',
    ':install_err',
    'exit /b 1'
  ].join('\n');

  const installerJs = renderInstallerJs({ mode: 'bat', meta, expectedZipSha256: zipSha });
  const content = [
    header,
    '::===YUAI_ADDON_INSTALLER_JS===',
    installerJs.trimEnd(),
    '::===YUAI_ADDON_PAYLOAD_ZIP_B64===',
    b64Wrapped,
    ''
  ].join('\n');

  fs.mkdirSync(path.dirname(outBatPath), { recursive: true });
  fs.writeFileSync(outBatPath, toCrlf(content), 'utf8');
  return { outBatPath, sha256: sha256File(outBatPath), sizeBytes: fs.statSync(outBatPath).size };
}

function buildPortableZip({ stagedPackDir, outZipPath, meta }) {
  const zipWorkDir = fs.mkdtempSync(path.join(path.dirname(path.resolve(outZipPath)), '.zip-work-'));
  try {
    const payloadDest = path.join(zipWorkDir, 'payload');
    copyFiltered(stagedPackDir, payloadDest, { includeBuilt: true });

    const installerJs = renderInstallerJs({ mode: 'zip', meta });
    fs.writeFileSync(path.join(zipWorkDir, 'install-pack.js'), installerJs, 'utf8');

    const batWrapper = [
      '@echo off',
      'chcp 65001 >nul',
      'setlocal EnableExtensions',
      'where node >nul 2>nul',
      'if errorlevel 1 goto :no_node',
      'node "%~dp0install-pack.js" %*',
      'if errorlevel 1 exit /b 1',
      'exit /b 0',
      ':no_node',
      'echo [ERROR] Node.js 20+ not found in PATH. Please install Node.js first.',
      'if "%YUAI_NO_PAUSE%"=="1" exit /b 1',
      'pause',
      'exit /b 1',
      ''
    ].join('\n');
    fs.writeFileSync(path.join(zipWorkDir, '安装作者包.bat'), toCrlf(batWrapper), 'utf8');

    const readme = [
      `YuAI 便携作者包：${meta.name} (${meta.packId})`,
      `版本：${meta.version}`,
      '',
      '安装方法：',
      '1. 将本压缩包解压后的文件夹放到 YuAI v2 根目录（或同级目录），双击「安装作者包.bat」。',
      '2. 也可以直接把 yuai-v2 文件夹拖到「安装作者包.bat」图标上运行。',
      '3. 命令行参数：安装作者包.bat --target "<yuai-v2目录>" [--dry-run] [--keep-default] [--no-build] [--uninstall]',
      ''
    ].join('\n');
    fs.writeFileSync(path.join(zipWorkDir, 'README-安装说明.txt'), toCrlf(readme), 'utf8');

    createZipFromDir(zipWorkDir, outZipPath);
    return { outZipPath, sha256: sha256File(outZipPath), sizeBytes: fs.statSync(outZipPath).size };
  } finally {
    fs.rmSync(zipWorkDir, { recursive: true, force: true });
  }
}

function packAuthorAddon({
  rootDir = path.resolve(__dirname, '..'),
  packId = '',
  packDir = '',
  outDir = '',
  format = 'both',
  version = '',
  includeBuilt = true
} = {}) {
  const fmt = String(format || 'both').toLowerCase();
  if (!['both', 'bat', 'zip'].includes(fmt)) {
    throw new Error(`不支持的 --format: ${format}（可选 both | bat | zip）`);
  }

  const resolvedRoot = path.resolve(rootDir);
  const pkgPath = path.join(resolvedRoot, 'package.json');
  const pkg = fs.existsSync(pkgPath) ? JSON.parse(fs.readFileSync(pkgPath, 'utf8')) : {};
  const ver = version || pkg.version || '0.2.0-alpha.1';

  const stageTmp = fs.mkdtempSync(path.join(require('os').tmpdir(), 'yuai-addon-stage-'));
  try {
    const stageContentDir = path.join(stageTmp, 'stage');
    const { packId: id, stagedDir, meta } = stageAuthorPack({
      rootDir: resolvedRoot,
      packId,
      packDir,
      stageDir: stageContentDir,
      includeBuilt,
      version: ver
    });

    const targetOutDir = outDir
      ? path.resolve(outDir)
      : path.resolve(resolvedRoot, '..', 'releases', 'author-packs', id);
    fs.mkdirSync(targetOutDir, { recursive: true });

    const outputs = [];

    if (fmt === 'bat' || fmt === 'both') {
      const payloadZipPath = path.join(stageTmp, 'payload.zip');
      createZipFromDir(stagedDir, payloadZipPath);
      const outBatPath = path.join(targetOutDir, `安装作者包-${id}.bat`);
      const batRes = buildSelfExtractingBat({ payloadZipPath, outBatPath, meta });
      outputs.push({ kind: 'bat', fileName: path.basename(outBatPath), ...batRes });
    }

    if (fmt === 'zip' || fmt === 'both') {
      const zipName = `yuai-pack-${id}-${ver}.zip`;
      const outZipPath = path.join(targetOutDir, zipName);
      const zipRes = buildPortableZip({ stagedPackDir: stagedDir, outZipPath, meta });
      outputs.push({ kind: 'zip', fileName: zipName, ...zipRes });
    }

    const sumLines = outputs.map((o) => `${o.sha256}  ${o.fileName}`);
    const shaSumsPath = path.join(targetOutDir, 'SHA256SUMS.txt');
    fs.writeFileSync(shaSumsPath, sumLines.join('\n') + '\n', 'utf8');

    return { packId: id, meta, outDir: targetOutDir, outputs, shaSumsPath };
  } finally {
    fs.rmSync(stageTmp, { recursive: true, force: true });
  }
}

function printHelp() {
  console.log(`YuAI 便携作者包打包工具

用法:
  node scripts/pack-author-addon.js --pack <packId> [选项]

选项:
  --pack <id>        packs/<id> 下的作者包 ID
  --pack-dir <dir>   直接指定源作者包目录（含 pack.json）
  --out-dir <dir>    输出目录（默认 ../releases/author-packs/<packId>）
  --format <fmt>     输出格式: both | bat | zip（默认 both）
  --version <ver>    版本号（默认读取 package.json）
  --no-built         不包含 built/ 预构建索引（目标端安装时会自动构建）
  --help, -h         显示帮助
`);
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    printHelp();
    return;
  }
  const packId = args.pack || args._[0] || '';
  if (!packId && !args['pack-dir']) {
    printHelp();
    throw new Error('请提供 --pack <packId> 或 --pack-dir <dir>');
  }

  const res = packAuthorAddon({
    rootDir: path.resolve(__dirname, '..'),
    packId,
    packDir: args['pack-dir'] || '',
    outDir: args['out-dir'] || '',
    format: args.format || 'both',
    version: args.version || '',
    includeBuilt: !args.noBuilt
  });

  for (const o of res.outputs) {
    const sizeMb = (o.sizeBytes / 1024 / 1024).toFixed(2);
    console.log(`[pack-author-addon] ${o.kind}: ${o.outBatPath || o.outZipPath} (${sizeMb} MB) sha256=${o.sha256}`);
  }
}

if (require.main === module) {
  try {
    main();
  } catch (err) {
    console.error(`[pack-author-addon] 错误: ${err.message}`);
    process.exit(1);
  }
}

module.exports = {
  stageAuthorPack,
  buildSelfExtractingBat,
  buildPortableZip,
  packAuthorAddon,
  createZipFromDir,
  sha256File
};
