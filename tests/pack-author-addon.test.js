'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const {
  stageAuthorPack,
  packAuthorAddon,
  sha256File
} = require('../scripts/pack-author-addon');

function makeTmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function createFakeYuaiTarget(targetDir) {
  fs.mkdirSync(targetDir, { recursive: true });
  for (const rel of ['package.json', 'config.example.json']) {
    fs.cpSync(path.join(ROOT, rel), path.join(targetDir, rel));
  }
  for (const dir of ['bin', 'src', 'presets']) {
    fs.cpSync(path.join(ROOT, dir), path.join(targetDir, dir), { recursive: true });
  }
  fs.cpSync(path.join(ROOT, 'packs', 'demo'), path.join(targetDir, 'packs', 'demo'), { recursive: true });
}

function createSyntheticPack(baseDir, packId = 'synth-pack') {
  const repoDir = path.join(baseDir, 'repo');
  const packDir = path.join(repoDir, 'packs', packId);
  const extCorpus = path.join(baseDir, 'external-corpus');

  fs.mkdirSync(packDir, { recursive: true });
  fs.mkdirSync(extCorpus, { recursive: true });
  fs.mkdirSync(path.join(packDir, '.git'), { recursive: true });
  fs.writeFileSync(path.join(packDir, '.git', 'HEAD'), 'ref: refs/heads/main\n', 'utf8');
  fs.writeFileSync(path.join(packDir, '.env'), 'SECRET=nope\n', 'utf8');
  fs.writeFileSync(path.join(packDir, 'config.local.json'), '{"apiKey":"nope"}\n', 'utf8');

  fs.writeFileSync(
    path.join(extCorpus, '01_灯塔夜话.txt'),
    '海风吹过灯塔玻璃，铁梯在潮湿夜色里发出轻微回响。'.repeat(12),
    'utf8'
  );
  fs.writeFileSync(
    path.join(extCorpus, '02_港湾潮声.txt'),
    '港湾浮标随着涨潮起伏，远处的渔船缓缓亮起航灯。'.repeat(12),
    'utf8'
  );

  const origPackJson = {
    id: packId,
    name: '合成测试作者包',
    description: '用于验证便携打包与安装流程的合成包',
    corpusDir: '../../../external-corpus',
    seriesRules: [{ key: '灯塔', label: '灯塔篇', pattern: '灯塔|港湾' }],
    worldbookFile: 'worldbook.json'
  };
  fs.writeFileSync(path.join(packDir, 'pack.json'), JSON.stringify(origPackJson, null, 2), 'utf8');
  fs.writeFileSync(path.join(packDir, 'worldbook.json'), JSON.stringify({ series: { '灯塔篇': '海港设定' } }), 'utf8');
  fs.cpSync(path.join(ROOT, 'package.json'), path.join(repoDir, 'package.json'));

  return { repoDir, packDir, extCorpus, origPackJson };
}

function extractZipToDir(zipPath, destDir) {
  fs.mkdirSync(destDir, { recursive: true });
  if (process.platform === 'win32') {
    const ps = [
      'Add-Type -AssemblyName System.IO.Compression.FileSystem;',
      `$z = '${path.resolve(zipPath).replace(/'/g, "''")}';`,
      `$d = '${path.resolve(destDir).replace(/'/g, "''")}';`,
      '[System.IO.Compression.ZipFile]::ExtractToDirectory($z, $d, [System.Text.Encoding]::UTF8)'
    ].join(' ');
    const encoded = Buffer.from(ps, 'utf16le').toString('base64');
    execFileSync('powershell', ['-NoProfile', '-EncodedCommand', encoded], { stdio: 'inherit' });
  } else {
    execFileSync('unzip', ['-qo', zipPath, '-d', destDir], { stdio: 'inherit' });
  }
}

test('stageAuthorPack resolves external corpusDir, excludes forbidden files, and leaves source pack.json untouched', () => {
  const tmp = makeTmpDir('yuai-addon-stage-');
  try {
    const { repoDir, packDir } = createSyntheticPack(tmp, 'harbor');
    const stageDir = path.join(tmp, 'staged');
    const res = stageAuthorPack({
      rootDir: repoDir,
      packId: 'harbor',
      stageDir,
      version: '0.2.0-test'
    });

    assert.equal(res.packId, 'harbor');
    const stagedPackJson = JSON.parse(fs.readFileSync(path.join(res.stagedPackDir, 'pack.json'), 'utf8'));
    assert.equal(stagedPackJson.corpusDir, 'corpus');
    assert.equal(fs.existsSync(path.join(res.stagedPackDir, 'corpus', '01_灯塔夜话.txt')), true);
    assert.equal(fs.existsSync(path.join(res.stagedPackDir, 'worldbook.json')), true);
    assert.equal(fs.existsSync(path.join(res.stagedPackDir, '.git')), false);
    assert.equal(fs.existsSync(path.join(res.stagedPackDir, '.env')), false);
    assert.equal(fs.existsSync(path.join(res.stagedPackDir, 'config.local.json')), false);

    // Source pack.json must remain completely untouched
    const sourcePackJson = JSON.parse(fs.readFileSync(path.join(packDir, 'pack.json'), 'utf8'));
    assert.equal(sourcePackJson.corpusDir, '../../../external-corpus');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('packAuthorAddon generates CRLF BOM-free .bat and portable .zip with accurate SHA256SUMS', () => {
  const tmp = makeTmpDir('yuai-addon-both-');
  try {
    const { repoDir } = createSyntheticPack(tmp, 'harbor');
    const outDir = path.join(tmp, 'dist');
    const res = packAuthorAddon({
      rootDir: repoDir,
      packId: 'harbor',
      outDir,
      format: 'both',
      version: '0.2.0-test'
    });

    const batOut = res.outputs.find((o) => o.kind === 'bat');
    const zipOut = res.outputs.find((o) => o.kind === 'zip');
    assert.ok(batOut && fs.existsSync(batOut.outBatPath));
    assert.ok(zipOut && fs.existsSync(zipOut.outZipPath));

    // Verify no UTF-8 BOM and strict CRLF on .bat
    const batRaw = fs.readFileSync(batOut.outBatPath);
    assert.notDeepEqual(batRaw.subarray(0, 3), Buffer.from([0xef, 0xbb, 0xbf]), '.bat 不得包含 UTF-8 BOM');
    const batText = batRaw.toString('utf8');
    assert.equal(/(?<!\r)\n/.test(batText), false, '.bat 必须全部使用 CRLF 换行');

    // Verify SHA256SUMS.txt matches actual files
    const sums = fs.readFileSync(res.shaSumsPath, 'utf8').trim().split(/\r?\n/);
    assert.equal(sums.length, 2);
    assert.equal(sums[0], `${sha256File(batOut.outBatPath)}  ${path.basename(batOut.outBatPath)}`);
    assert.equal(sums[1], `${sha256File(zipOut.outZipPath)}  ${path.basename(zipOut.outZipPath)}`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('single-file self-extracting .bat supports dry-run, install (with CJK+space path), backup, and uninstall via cmd.exe', {
  skip: process.platform !== 'win32'
}, () => {
  const tmp = makeTmpDir('yuai-addon-bat-e2e-');
  try {
    const { repoDir } = createSyntheticPack(tmp, 'harbor');
    const outDir = path.join(tmp, 'out');
    const res = packAuthorAddon({
      rootDir: repoDir,
      packId: 'harbor',
      outDir,
      format: 'bat',
      version: '0.2.0-test'
    });
    const batPath = res.outputs[0].outBatPath;

    const targetDir = path.join(tmp, '测试 目录', 'yuai-v2');
    createFakeYuaiTarget(targetDir);
    const cfgLocalPath = path.join(targetDir, 'config.local.json');
    fs.writeFileSync(
      cfgLocalPath,
      JSON.stringify({ port: 43299, apiKey: 'keep-me', defaultPack: 'demo' }, null, 2),
      'utf8'
    );

    const env = { ...process.env, YUAI_NO_PAUSE: '1' };

    // 1. --dry-run must not modify anything
    execFileSync('cmd.exe', ['/c', batPath, '--target', targetDir, '--dry-run', '--no-pause'], { env, stdio: 'pipe' });
    assert.equal(fs.existsSync(path.join(targetDir, 'packs', 'harbor')), false);
    assert.equal(JSON.parse(fs.readFileSync(cfgLocalPath, 'utf8')).defaultPack, 'demo');

    // 2. Real install into path with spaces & Chinese characters
    execFileSync('cmd.exe', ['/c', batPath, '--target', targetDir, '--no-pause'], { env, stdio: 'pipe' });
    assert.equal(fs.existsSync(path.join(targetDir, 'packs', 'harbor', 'pack.json')), true);
    assert.equal(fs.existsSync(path.join(targetDir, 'packs', 'harbor', 'corpus', '01_灯塔夜话.txt')), true);
    const stats = JSON.parse(fs.readFileSync(path.join(targetDir, 'packs', 'harbor', 'built', 'stats.json'), 'utf8'));
    assert.equal(stats.works, 2);

    const updatedCfg = JSON.parse(fs.readFileSync(cfgLocalPath, 'utf8'));
    assert.equal(updatedCfg.defaultPack, 'harbor');
    assert.equal(updatedCfg.port, 43299);
    assert.equal(updatedCfg.apiKey, 'keep-me');

    // 3. Re-install creates backup under .pack-backups
    execFileSync('cmd.exe', ['/c', batPath, '--target', targetDir, '--no-pause'], { env, stdio: 'pipe' });
    const backups = fs.readdirSync(path.join(targetDir, '.pack-backups'));
    assert.ok(backups.some((b) => b.startsWith('harbor-')));

    // 4. --uninstall removes pack and restores defaultPack to 'demo'
    execFileSync('cmd.exe', ['/c', batPath, '--target', targetDir, '--uninstall', '--no-pause'], { env, stdio: 'pipe' });
    assert.equal(fs.existsSync(path.join(targetDir, 'packs', 'harbor')), false);
    const revertedCfg = JSON.parse(fs.readFileSync(cfgLocalPath, 'utf8'));
    assert.equal(revertedCfg.defaultPack, 'demo');
    assert.equal(revertedCfg.apiKey, 'keep-me');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('portable zip installer extracts and installs pack into target yuai-v2 via 安装作者包.bat', {
  skip: process.platform !== 'win32'
}, () => {
  const tmp = makeTmpDir('yuai-addon-zip-e2e-');
  try {
    const { repoDir } = createSyntheticPack(tmp, 'harbor');
    const outDir = path.join(tmp, 'out');
    const res = packAuthorAddon({
      rootDir: repoDir,
      packId: 'harbor',
      outDir,
      format: 'zip',
      version: '0.2.0-test'
    });
    const zipPath = res.outputs[0].outZipPath;

    const extractedAddonDir = path.join(tmp, 'unpacked-addon');
    extractZipToDir(zipPath, extractedAddonDir);

    const installerBat = path.join(extractedAddonDir, '安装作者包.bat');
    assert.equal(fs.existsSync(installerBat), true);
    const batRaw = fs.readFileSync(installerBat);
    assert.notDeepEqual(batRaw.subarray(0, 3), Buffer.from([0xef, 0xbb, 0xbf]));
    assert.equal(/(?<!\r)\n/.test(batRaw.toString('utf8')), false);

    const targetDir = path.join(tmp, 'yuai-v2');
    createFakeYuaiTarget(targetDir);

    execFileSync('cmd.exe', ['/c', installerBat, '--target', targetDir, '--no-pause'], {
      env: { ...process.env, YUAI_NO_PAUSE: '1' },
      stdio: 'pipe'
    });

    assert.equal(fs.existsSync(path.join(targetDir, 'packs', 'harbor', 'pack.json')), true);
    assert.equal(fs.existsSync(path.join(targetDir, 'packs', 'harbor', 'corpus', '02_港湾潮声.txt')), true);
    const stats = JSON.parse(fs.readFileSync(path.join(targetDir, 'packs', 'harbor', 'built', 'stats.json'), 'utf8'));
    assert.equal(stats.works, 2);
    const cfg = JSON.parse(fs.readFileSync(path.join(targetDir, 'config.local.json'), 'utf8'));
    assert.equal(cfg.defaultPack, 'harbor');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
