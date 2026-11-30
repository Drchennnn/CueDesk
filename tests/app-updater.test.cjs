'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');

const {
  parseTagVersion,
  compareSemver,
  selectWindowsAsset,
  extractSha256FromText,
  resolveExtractedRoot,
  buildApplyScript,
  createAppUpdater
} = require('../cuedesk/tools/app-updater.cjs');

function tmpDir(t, prefix = 'mc-upd-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('SemVer tag parsing and comparison work across multi-digit versions and prereleases', () => {
  assert.equal(parseTagVersion('v1.0.10').raw, '1.0.10');
  assert.equal(compareSemver('v1.0.10', '1.0.2'), 1);
  assert.equal(compareSemver('v1.0.2', '1.0.2'), 0);
  assert.equal(compareSemver('1.0.2', '1.0.3'), -1);
  assert.equal(compareSemver('1.0.2', '1.0.2-beta.1'), 1);
});

test('selectWindowsAsset prefers CueDesk zip and extracts sha256 digest or sidecar', () => {
  const asset = selectWindowsAsset([
    { name: 'EyeContact.zip', browser_download_url: 'https://github.com/a/b/EyeContact.zip', size: 10 },
    { name: 'CueDesk-v1.0.3.zip', browser_download_url: 'https://github.com/a/b/CueDesk-v1.0.3.zip', size: 2048, digest: 'sha256:' + 'a'.repeat(64) }
  ]);
  assert.equal(asset.name, 'CueDesk-v1.0.3.zip');
  assert.equal(asset.sha256, 'a'.repeat(64));

  const assetSidecar = selectWindowsAsset([
    { name: 'CueDesk.zip', browser_download_url: 'https://github.com/a/b/CueDesk.zip', size: 1000 },
    { name: 'CueDesk.zip.sha256', browser_download_url: 'https://github.com/a/b/CueDesk.zip.sha256', size: 80 }
  ]);
  assert.equal(assetSidecar.sha256Url, 'https://github.com/a/b/CueDesk.zip.sha256');
  assert.equal(extractSha256FromText(`${'b'.repeat(64)}  CueDesk.zip\n`, 'CueDesk.zip'), 'b'.repeat(64));
});

test('createAppUpdater checks local mock GitHub Releases API, verifies SHA-256 zip download, extracts cleanly, and builds data-preserving apply script', async (t) => {
  const dir = tmpDir(t);
  const portableRoot = path.join(dir, 'CueDesk');
  const userDataDir = path.join(portableRoot, 'data');
  fs.mkdirSync(path.join(portableRoot, 'app', 'resources'), { recursive: true });
  fs.mkdirSync(userDataDir, { recursive: true });
  fs.writeFileSync(path.join(portableRoot, 'app', 'CueDesk.exe'), 'old-exe');
  fs.writeFileSync(path.join(portableRoot, 'app', 'resources', 'app.asar'), 'old-asar');
  fs.writeFileSync(path.join(portableRoot, 'release-manifest.json'), JSON.stringify({
    name: 'CueDesk',
    version: '1.0.2',
    release_date: '2026-11-30',
    repo: 'Drchennnn/CueDesk'
  }));

  // Create valid CueDesk update zip on disk via PowerShell Compress-Archive
  const srcZipTree = path.join(dir, 'src-pkg', 'CueDesk');
  fs.mkdirSync(path.join(srcZipTree, 'app', 'resources'), { recursive: true });
  fs.writeFileSync(path.join(srcZipTree, 'app', 'CueDesk.exe'), 'new-exe');
  fs.writeFileSync(path.join(srcZipTree, 'app', 'resources', 'app.asar'), 'new-asar');
  const validZip = path.join(dir, 'CueDesk-v1.0.3.zip');
  execFileSync('powershell.exe', [
    '-NoProfile', '-Command',
    `Compress-Archive -Path '${srcZipTree}' -DestinationPath '${validZip}' -Force`
  ], { windowsHide: true });
  const zipBuf = fs.readFileSync(validZip);
  const goodSha = crypto.createHash('sha256').update(zipBuf).digest('hex');

  let mode = 'available';
  let serveBadHash = false;
  let port = 0;
  const server = http.createServer((req, res) => {
    if (req.url === '/repos/Drchennnn/CueDesk/releases/latest') {
      if (mode === 'up-to-date') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ tag_name: 'v1.0.2', html_url: `http://127.0.0.1:${port}/releases/v1.0.2`, body: 'same', assets: [] }));
        return;
      }
      if (mode === 'rate-limit') {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ message: 'API rate limit exceeded' }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        tag_name: 'v1.0.3',
        html_url: `http://127.0.0.1:${port}/Drchennnn/CueDesk/releases/tag/v1.0.3`,
        body: '修复透明与更新功能',
        assets: [
          { name: 'CueDesk-v1.0.3.zip', browser_download_url: `http://127.0.0.1:${port}/dl/CueDesk-v1.0.3.zip`, size: zipBuf.length },
          { name: 'CueDesk-v1.0.3.zip.sha256', browser_download_url: `http://127.0.0.1:${port}/dl/CueDesk-v1.0.3.zip.sha256`, size: 90 }
        ]
      }));
      return;
    }
    if (req.url === '/Drchennnn/CueDesk/releases/latest') {
      res.writeHead(302, { Location: `http://127.0.0.1:${port}/Drchennnn/CueDesk/releases/tag/v1.0.5` });
      res.end();
      return;
    }
    if (req.url === '/Drchennnn/CueDesk/releases/tag/v1.0.5') {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end('ok');
      return;
    }
    if (req.url === '/dl/CueDesk-v1.0.3.zip') {
      res.writeHead(200, { 'Content-Type': 'application/zip', 'Content-Length': String(zipBuf.length) });
      res.end(zipBuf);
      return;
    }
    if (req.url === '/dl/CueDesk-v1.0.3.zip.sha256') {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end(`${serveBadHash ? 'f'.repeat(64) : goodSha}  CueDesk-v1.0.3.zip\n`);
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  port = server.address().port;
  t.after(() => server.close());

  const progressEvents = [];
  const updater = createAppUpdater({
    portableRoot,
    userDataDir,
    apiBase: `http://127.0.0.1:${port}`,
    webBase: `http://127.0.0.1:${port}`,
    onProgress: (p) => progressEvents.push(p)
  });

  const info = updater.getVersionInfo();
  assert.equal(info.version, '1.0.2');
  assert.equal(info.releaseDate, '2026-11-30');
  assert.equal(info.repo, 'Drchennnn/CueDesk');

  mode = 'up-to-date';
  assert.equal((await updater.checkForUpdates()).status, 'up-to-date');

  mode = 'rate-limit';
  const rl = await updater.checkForUpdates();
  assert.equal(rl.status, 'update-available');
  assert.equal(rl.latestVersion, '1.0.5');

  mode = 'available';
  const avail = await updater.checkForUpdates();
  assert.equal(avail.status, 'update-available');
  assert.equal(avail.latestVersion, '1.0.3');

  // Corrupt SHA-256 sidecar must reject cleanly
  serveBadHash = true;
  await assert.rejects(() => updater.downloadUpdate(), /SHA-256 校验失败/);

  // Valid SHA-256 passes download + verification + zip extraction + structure validation
  serveBadHash = false;
  const dl = await updater.downloadUpdate();
  assert.equal(dl.ok, true);
  assert.equal(dl.version, '1.0.3');
  assert.equal(resolveExtractedRoot(path.dirname(dl.stagingRoot)), dl.stagingRoot);
  assert.equal(progressEvents.at(-1).phase, 'ready');

  const script = buildApplyScript({ pid: 1234, stagingRoot: dl.stagingRoot, portableRoot, zipPath: path.join(userDataDir, 'updates', 'CueDesk-v1.0.3.zip') });
  assert.ok(script.includes('/XD data logs updates'));
  assert.ok(script.includes('ELECTRON_RUN_AS_NODE'));
});
