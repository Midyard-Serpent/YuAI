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
  'config.local.json'
]);

function parseArgs(argv) {
  const args = { _: [] };
  const flags = new Set(['--out-dir', '--version', '--full-pack', '--only']);
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--help' || a === '-h') args.help = true;
    else if (flags.has(a)) {
      const k = a.replace(/^-+/, '');
      args[k] = argv[++i] || '';
    } else if (!a.startsWith('-')) {
      args._.push(a);
    }
  }
  return args;
}

function copyFiltered(src, dest) {
  const base = path.basename(src);
  if (FORBIDDEN_SEGMENTS.has(base)) return;
  const st = fs.statSync(src);
  if (st.isDirectory()) {
    fs.mkdirSync(dest, { recursive: true });
    for (const ent of fs.readdirSync(src, { withFileTypes: true })) {
      if (FORBIDDEN_SEGMENTS.has(ent.name)) continue;
      copyFiltered(path.join(src, ent.name), path.join(dest, ent.name));
    }
  } else {
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    if (/\.(?:bat|cmd)$/i.test(src)) {
      const text = fs.readFileSync(src, 'utf8').replace(/\r?\n/g, '\r\n');
      fs.writeFileSync(dest, text, 'utf8');
    } else {
      fs.copyFileSync(src, dest);
    }
  }
}

function verifyStagedTree(stagedRoot, { mode, fullPack } = {}) {
  const walk = (dir) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      if (FORBIDDEN_SEGMENTS.has(ent.name)) {
        throw new Error(`打包校验失败，发现禁止包含的路径项: ${path.join(dir, ent.name)}`);
      }
      if (ent.isDirectory()) walk(path.join(dir, ent.name));
    }
  };
  walk(stagedRoot);

  const packsDir = path.join(stagedRoot, 'packs');
  const packEntries = fs.existsSync(packsDir)
    ? fs.readdirSync(packsDir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name)
    : [];

  if (mode === 'open-core') {
    const extra = packEntries.filter((n) => n !== 'demo');
    if (extra.length > 0) {
      throw new Error(`开源版校验失败，发现非 demo 作者包: ${extra.join(', ')}`);
    }
  } else if (mode === 'full' && fullPack && !packEntries.includes(fullPack)) {
    throw new Error(`全量版校验失败，缺少目标作者包: ${fullPack}`);
  }
}

function stageRelease({ rootDir, stageDir, mode = 'open-core', fullPack = '' } = {}) {
  const root = path.resolve(rootDir);
  const pkgPath = path.join(root, 'package.json');
  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
  const targetDirName = pkg.name || 'yuai-v2';
  const stagedRoot = path.join(path.resolve(stageDir), targetDirName);

  fs.rmSync(stagedRoot, { recursive: true, force: true });
  fs.mkdirSync(stagedRoot, { recursive: true });

  const rootFiles = ['package.json', 'README.md', 'config.example.json', '.gitignore', '.gitattributes', '启动YuAI.bat'];
  for (const f of rootFiles) {
    const src = path.join(root, f);
    if (fs.existsSync(src)) copyFiltered(src, path.join(stagedRoot, f));
  }

  const dirs = ['bin', 'src', 'docs', 'tests', 'scripts', 'web-src'];
  for (const d of dirs) {
    const src = path.join(root, d);
    if (fs.existsSync(src)) copyFiltered(src, path.join(stagedRoot, d));
  }

  // web 仅收录运行时页面与构建产物 web/dist
  const webIndex = path.join(root, 'web', 'index.html');
  if (fs.existsSync(webIndex)) copyFiltered(webIndex, path.join(stagedRoot, 'web', 'index.html'));
  const webDist = path.join(root, 'web', 'dist');
  if (fs.existsSync(webDist)) copyFiltered(webDist, path.join(stagedRoot, 'web', 'dist'));

  // 预设默认只收敛内置原生预设，不带本地导入的社区预设
  const nativePreset = path.join(root, 'presets', 'gemini-fiction-v2.json');
  if (fs.existsSync(nativePreset)) {
    copyFiltered(nativePreset, path.join(stagedRoot, 'presets', 'gemini-fiction-v2.json'));
  }

  // 默认示例包始终携带
  const demoPack = path.join(root, 'packs', 'demo');
  if (fs.existsSync(demoPack)) {
    copyFiltered(demoPack, path.join(stagedRoot, 'packs', 'demo'));
  }

  if (mode === 'full' && fullPack) {
    const srcPackDir = path.join(root, 'packs', fullPack);
    if (!fs.existsSync(path.join(srcPackDir, 'pack.json'))) {
      throw new Error(`找不到要打入全量版的作者包: ${srcPackDir}`);
    }
    const stagedPackDir = path.join(stagedRoot, 'packs', fullPack);
    copyFiltered(srcPackDir, stagedPackDir);

    const stagedPackJsonPath = path.join(stagedPackDir, 'pack.json');
    const packMeta = JSON.parse(fs.readFileSync(stagedPackJsonPath, 'utf8'));
    const rawCorpus = packMeta.corpusDir || 'corpus';
    const resolvedCorpus = path.isAbsolute(rawCorpus)
      ? rawCorpus
      : path.resolve(srcPackDir, rawCorpus);

    if (fs.existsSync(resolvedCorpus)) {
      const stagedCorpusDir = path.join(stagedPackDir, 'corpus');
      if (path.resolve(resolvedCorpus) !== path.resolve(path.join(srcPackDir, 'corpus'))) {
        copyFiltered(resolvedCorpus, stagedCorpusDir);
      }
      packMeta.corpusDir = 'corpus';
      fs.writeFileSync(stagedPackJsonPath, JSON.stringify(packMeta, null, 2) + '\n', 'utf8');
    }

    const stagedCfgPath = path.join(stagedRoot, 'config.example.json');
    if (fs.existsSync(stagedCfgPath)) {
      const cfg = JSON.parse(fs.readFileSync(stagedCfgPath, 'utf8'));
      cfg.defaultPack = fullPack;
      fs.writeFileSync(stagedCfgPath, JSON.stringify(cfg, null, 2) + '\n', 'utf8');
    }
  }

  verifyStagedTree(stagedRoot, { mode, fullPack });
  return stagedRoot;
}

function createZipFromDir(stageParentDir, zipPath) {
  fs.mkdirSync(path.dirname(zipPath), { recursive: true });
  if (fs.existsSync(zipPath)) fs.rmSync(zipPath, { force: true });

  if (process.platform === 'win32') {
    const ps = [
      'Add-Type -AssemblyName System.IO.Compression.FileSystem;',
      `$src = '${stageParentDir.replace(/'/g, "''")}';`,
      `$dst = '${zipPath.replace(/'/g, "''")}';`,
      '[System.IO.Compression.ZipFile]::CreateFromDirectory($src, $dst, [System.IO.Compression.CompressionLevel]::Optimal, $false, [System.Text.Encoding]::UTF8)'
    ].join(' ');
    const encoded = Buffer.from(ps, 'utf16le').toString('base64');
    execFileSync('powershell', ['-NoProfile', '-EncodedCommand', encoded], { stdio: 'inherit' });
  } else {
    execFileSync('zip', ['-qr', zipPath, '.'], { cwd: stageParentDir, stdio: 'inherit' });
  }
}

function sha256File(filePath) {
  const hash = crypto.createHash('sha256');
  hash.update(fs.readFileSync(filePath));
  return hash.digest('hex');
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log(`YuAI Release Bundler

用法:
  node scripts/pack-release.js [--out-dir <dir>] [--version <ver>] [--full-pack <packId>] [--only open-core|full]
`);
    return;
  }

  const rootDir = path.resolve(__dirname, '..');
  const pkg = JSON.parse(fs.readFileSync(path.join(rootDir, 'package.json'), 'utf8'));
  const version = args.version || pkg.version || '0.2.0-alpha.1';
  const fullPack = args['full-pack'] || '';
  const only = args.only || '';
  const outDir = args['out-dir']
    ? path.resolve(args['out-dir'])
    : path.resolve(rootDir, '..', 'releases', `v${version}`);

  fs.mkdirSync(outDir, { recursive: true });
  const tmpBase = fs.mkdtempSync(path.join(outDir, '.stage-'));
  const results = [];

  try {
    const targets = [];
    if (only !== 'full') targets.push({ mode: 'open-core', name: `${pkg.name}-${version}-open-core.zip` });
    if (only !== 'open-core' && fullPack) targets.push({ mode: 'full', name: `${pkg.name}-${version}-full-${fullPack}.zip` });

    if (only === 'full' && !fullPack) {
      throw new Error('指定 --only full 时必须提供 --full-pack <packId>');
    }

    for (const t of targets) {
      const stageParent = path.join(tmpBase, t.mode);
      stageRelease({ rootDir, stageDir: stageParent, mode: t.mode, fullPack });
      const zipPath = path.join(outDir, t.name);
      createZipFromDir(stageParent, zipPath);
      const stat = fs.statSync(zipPath);
      const sha256 = sha256File(zipPath);
      results.push({ mode: t.mode, fileName: t.name, zipPath, sizeBytes: stat.size, sha256 });
      console.log(`[pack-release] ${t.mode}: ${zipPath} (${(stat.size / 1024 / 1024).toFixed(2)} MB) sha256=${sha256}`);
    }

    const sumLines = results.map((r) => `${r.sha256}  ${r.fileName}`);
    fs.writeFileSync(path.join(outDir, 'SHA256SUMS.txt'), sumLines.join('\n') + '\n', 'utf8');
  } finally {
    fs.rmSync(tmpBase, { recursive: true, force: true });
  }
}

if (require.main === module) {
  main();
}

module.exports = {
  stageRelease,
  createZipFromDir,
  sha256File,
  verifyStagedTree
};
