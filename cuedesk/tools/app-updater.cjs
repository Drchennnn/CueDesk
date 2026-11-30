'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync, spawn } = require('node:child_process');

const DEFAULT_REPO = 'Drchennnn/CueDesk';

function parseTagVersion(tag) {
  const raw = String(tag || '').trim().replace(/^v/i, '');
  const match = raw.match(/^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?/);
  if (!match) return null;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] || '',
    raw: `${match[1]}.${match[2]}.${match[3]}${match[4] ? `-${match[4]}` : ''}`
  };
}

function compareSemver(a, b) {
  const pa = typeof a === 'string' ? parseTagVersion(a) : a;
  const pb = typeof b === 'string' ? parseTagVersion(b) : b;
  if (!pa && !pb) return 0;
  if (!pa) return -1;
  if (!pb) return 1;
  for (const key of ['major', 'minor', 'patch']) {
    if (pa[key] !== pb[key]) return pa[key] > pb[key] ? 1 : -1;
  }
  if (!pa.prerelease && pb.prerelease) return 1;
  if (pa.prerelease && !pb.prerelease) return -1;
  if (pa.prerelease === pb.prerelease) return 0;
  return pa.prerelease > pb.prerelease ? 1 : -1;
}

function normalizeSha256Hex(raw) {
  const clean = String(raw || '').trim().replace(/^sha256:/i, '');
  return /^[0-9a-f]{64}$/i.test(clean) ? clean.toLowerCase() : '';
}

function extractSha256FromText(text, assetName = '') {
  const lines = String(text || '').split(/\r?\n/).map(s => s.trim()).filter(Boolean);
  const baseName = path.basename(String(assetName || '')).toLowerCase();
  if (baseName) {
    for (const line of lines) {
      const m = line.match(/^([0-9a-f]{64})\s+\*?(.+)$/i);
      if (m && path.basename(m[2].trim()).toLowerCase() === baseName) {
        return m[1].toLowerCase();
      }
    }
  }
  for (const line of lines) {
    const m = line.match(/^([0-9a-f]{64})(?:\s+.*)?$/i);
    if (m) return m[1].toLowerCase();
  }
  return '';
}

function selectWindowsAsset(assets = []) {
  const list = Array.isArray(assets) ? assets.filter(a => a && typeof a.name === 'string' && a.browser_download_url) : [];
  const excluded = (name) => /eyecontact|meetingcopilot/i.test(name);
  const zipCandidates = list.filter(a => /\.zip$/i.test(a.name) && !excluded(a.name));
  const picked =
    zipCandidates.find(a => /cuedesk/i.test(a.name) && !/debug|symbol|pdb/i.test(a.name)) ||
    zipCandidates.find(a => /win|portable|x64|amd64/i.test(a.name)) ||
    zipCandidates[0] ||
    null;
  if (!picked) return null;

  let sha256 = normalizeSha256Hex(picked.digest);
  const sidecar =
    list.find(a => a.name.toLowerCase() === `${picked.name.toLowerCase()}.sha256`) ||
    list.find(a => /sha256sums?(\.txt)?$/i.test(a.name)) ||
    null;

  return {
    name: picked.name,
    url: picked.browser_download_url,
    size: Number(picked.size || 0),
    sha256,
    sha256Url: sidecar ? sidecar.browser_download_url : ''
  };
}

function assertAllowedDownloadUrl(rawUrl) {
  let u;
  try {
    u = new URL(String(rawUrl || ''));
  } catch {
    throw new Error('更新包下载地址格式无效');
  }
  if (u.protocol === 'https:') return u.toString();
  if (u.protocol === 'http:' && (u.hostname === '127.0.0.1' || u.hostname === 'localhost')) {
    return u.toString();
  }
  throw new Error(`不安全的更新包协议：${u.protocol}`);
}

function resolveExtractedRoot(dir) {
  const root = path.resolve(String(dir || ''));
  const hasCueDeskLayout = (candidate) =>
    fs.existsSync(path.join(candidate, 'app', 'CueDesk.exe')) &&
    fs.existsSync(path.join(candidate, 'app', 'resources', 'app.asar'));

  if (hasCueDeskLayout(root)) return root;
  const entries = fs.readdirSync(root, { withFileTypes: true }).filter(e => e.isDirectory());
  for (const entry of entries) {
    const candidate = path.join(root, entry.name);
    if (hasCueDeskLayout(candidate)) return candidate;
  }
  throw new Error('解压后的更新包结构不完整（缺少 app/CueDesk.exe 或 app.asar）');
}

function sha256File(filePath) {
  const hash = crypto.createHash('sha256');
  const fd = fs.openSync(filePath, 'r');
  try {
    const buf = Buffer.allocUnsafe(65536);
    let read = 0;
    while ((read = fs.readSync(fd, buf, 0, buf.length, null)) > 0) {
      hash.update(buf.subarray(0, read));
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest('hex');
}

function escapePsSingle(value) {
  return String(value || '').replace(/'/g, "''");
}

function buildApplyScript({ pid, stagingRoot, portableRoot, zipPath = '' }) {
  const pPid = Number(pid) || 0;
  const src = escapePsSingle(path.resolve(stagingRoot));
  const dst = escapePsSingle(path.resolve(portableRoot));
  const zip = zipPath ? escapePsSingle(path.resolve(zipPath)) : '';
  return [
    '$ErrorActionPreference = "Stop"',
    `$targetPid = ${pPid}`,
    `$src = '${src}'`,
    `$dst = '${dst}'`,
    `$zip = '${zip}'`,
    '$deadline = (Get-Date).AddSeconds(20)',
    'while ((Get-Date) -lt $deadline) {',
    '  $stillByPid = $false',
    '  if ($targetPid -gt 0) {',
    '    try { $null = Get-Process -Id $targetPid -ErrorAction Stop; $stillByPid = $true } catch {}',
    '  }',
    '  $stillInDir = Get-Process CueDesk -ErrorAction SilentlyContinue | Where-Object { $_.Path -and $_.Path.StartsWith($dst, [System.StringComparison]::OrdinalIgnoreCase) }',
    '  if (-not $stillByPid -and -not $stillInDir) { break }',
    '  Start-Sleep -Milliseconds 300',
    '}',
    '& robocopy $src $dst /E /XD data logs updates /NFL /NDL /NJH /NJS /R:4 /W:1 | Out-Null',
    'if ($LASTEXITCODE -ge 8) { throw "robocopy failed with exit code $LASTEXITCODE" }',
    'try { Remove-Item $src -Recurse -Force -ErrorAction SilentlyContinue } catch {}',
    'if ($zip) { try { Remove-Item $zip -Force -ErrorAction SilentlyContinue } catch {} }',
    '$env:ELECTRON_RUN_AS_NODE = $null',
    '$launcher = Join-Path $dst "CueDesk.exe"',
    'if (-not (Test-Path $launcher)) { $launcher = Join-Path $dst "app\\CueDesk.exe" }',
    'if (Test-Path $launcher) { Start-Process -FilePath $launcher -WorkingDirectory $dst }',
    ''
  ].join('\r\n');
}

function createAppUpdater({
  portableRoot,
  userDataDir,
  currentVersion = '1.0.2',
  releaseDate = '',
  repo = DEFAULT_REPO,
  apiBase = 'https://api.github.com',
  webBase = 'https://github.com',
  onProgress = () => {},
  quitAndInstall = () => {},
  fetchImpl = globalThis.fetch,
  execFileImpl = execFileSync
} = {}) {
  const rootDir = path.resolve(String(portableRoot || process.cwd()));
  const updatesDir = path.join(path.resolve(String(userDataDir || rootDir)), 'updates');
  let lastCheck = null;
  let lastProgress = { phase: 'idle', percent: 0, downloadedBytes: 0, totalBytes: 0, message: '' };
  let readyUpdate = null;

  function emitProgress(next) {
    lastProgress = { ...lastProgress, ...next };
    try { onProgress({ ...lastProgress }); } catch {}
    return lastProgress;
  }

  function getVersionInfo() {
    let manifest = null;
    try {
      const mPath = path.join(rootDir, 'release-manifest.json');
      if (fs.existsSync(mPath)) {
        manifest = JSON.parse(fs.readFileSync(mPath, 'utf8').replace(/^\uFEFF/, ''));
      }
    } catch {}
    return {
      name: manifest?.name || 'CueDesk',
      version: String(manifest?.version || currentVersion || '1.0.2'),
      releaseDate: String(manifest?.release_date || releaseDate || ''),
      repo: String(manifest?.repo || repo || DEFAULT_REPO),
      portableRoot: rootDir
    };
  }

  function getState() {
    return {
      versionInfo: getVersionInfo(),
      checkResult: lastCheck,
      progress: lastProgress,
      readyUpdate: readyUpdate ? { version: readyUpdate.version, stagingRoot: readyUpdate.stagingRoot } : null
    };
  }

  async function checkForUpdates() {
    const info = getVersionInfo();
    const apiUrl = `${String(apiBase).replace(/\/+$/, '')}/repos/${info.repo}/releases/latest`;
    const webLatestUrl = `${String(webBase).replace(/\/+$/, '')}/${info.repo}/releases/latest`;
    const checkedAt = Date.now();
    try {
      const res = await fetchImpl(apiUrl, {
        headers: {
          'User-Agent': `CueDesk/${info.version}`,
          Accept: 'application/vnd.github+json'
        },
        signal: AbortSignal.timeout(12000)
      });

      if (res.status === 404) {
        lastCheck = {
          currentVersion: info.version,
          releaseDate: info.releaseDate,
          repo: info.repo,
          status: 'up-to-date',
          latestVersion: info.version,
          publishedAt: '',
          releaseUrl: `${String(webBase).replace(/\/+$/, '')}/${info.repo}/releases`,
          releaseNotes: '',
          asset: null,
          checkedAt,
          error: ''
        };
        return lastCheck;
      }

      if (res.status === 403 || res.status === 429) {
        const redir = await fetchImpl(webLatestUrl, {
          redirect: 'follow',
          headers: { 'User-Agent': `CueDesk/${info.version}` },
          signal: AbortSignal.timeout(12000)
        });
        const tagMatch = String(redir.url || '').match(/\/releases\/tag\/([^/?#]+)/i);
        if (tagMatch) {
          const parsed = parseTagVersion(decodeURIComponent(tagMatch[1]));
          const latestVersion = parsed ? parsed.raw : info.version;
          const hasUpdate = parsed ? compareSemver(parsed, info.version) > 0 : false;
          lastCheck = {
            currentVersion: info.version,
            releaseDate: info.releaseDate,
            repo: info.repo,
            status: hasUpdate ? 'update-available' : 'up-to-date',
            latestVersion,
            publishedAt: '',
            releaseUrl: redir.url || webLatestUrl,
            releaseNotes: 'GitHub API 请求达到频率限制，已通过 Release 标签检测版本；请前往发布页下载或稍后再试。',
            asset: null,
            checkedAt,
            error: ''
          };
          return lastCheck;
        }
      }

      if (!res.ok) {
        throw new Error(`GitHub Releases 查询失败 (HTTP ${res.status})`);
      }

      const data = await res.json();
      const parsed = parseTagVersion(data.tag_name || data.name || '');
      const latestVersion = parsed ? parsed.raw : String(data.tag_name || info.version).replace(/^v/i, '');
      const hasUpdate = parsed ? compareSemver(parsed, info.version) > 0 : false;
      const asset = selectWindowsAsset(data.assets);
      lastCheck = {
        currentVersion: info.version,
        releaseDate: info.releaseDate,
        repo: info.repo,
        status: hasUpdate ? 'update-available' : 'up-to-date',
        latestVersion,
        publishedAt: String(data.published_at || ''),
        releaseUrl: String(data.html_url || webLatestUrl),
        releaseNotes: String(data.body || ''),
        asset,
        checkedAt,
        error: ''
      };
      return lastCheck;
    } catch (err) {
      lastCheck = {
        currentVersion: info.version,
        releaseDate: info.releaseDate,
        repo: info.repo,
        status: 'error',
        latestVersion: '',
        publishedAt: '',
        releaseUrl: `${String(webBase).replace(/\/+$/, '')}/${info.repo}/releases`,
        releaseNotes: '',
        asset: null,
        checkedAt,
        error: err?.message || '检查更新失败，请检查网络连接'
      };
      return lastCheck;
    }
  }

  async function downloadUpdate(overrideAsset = null) {
    const asset = overrideAsset || lastCheck?.asset;
    if (!asset || !asset.url) {
      throw new Error('当前发布未提供可直接下载的 Windows 便携压缩包');
    }
    const targetVersion = String(overrideAsset?.version || lastCheck?.latestVersion || 'latest').replace(/[^0-9A-Za-z.-]/g, '');
    const safeUrl = assertAllowedDownloadUrl(asset.url);

    fs.mkdirSync(updatesDir, { recursive: true });
    const zipPath = path.join(updatesDir, `CueDesk-v${targetVersion}.zip`);
    const partPath = `${zipPath}.part`;
    const extractDir = path.join(updatesDir, `staging-v${targetVersion}`);
    fs.rmSync(partPath, { force: true });
    fs.rmSync(extractDir, { recursive: true, force: true });
    readyUpdate = null;

    emitProgress({ phase: 'downloading', percent: 0, downloadedBytes: 0, totalBytes: Number(asset.size || 0), message: '正在下载更新包…' });

    try {
      const res = await fetchImpl(safeUrl, {
        headers: { 'User-Agent': `CueDesk/${getVersionInfo().version}` },
        signal: AbortSignal.timeout(120000)
      });
      if (!res.ok || !res.body) {
        throw new Error(`下载更新包失败 (HTTP ${res.status})`);
      }

      const headerLen = Number(res.headers.get('content-length') || 0);
      const totalBytes = headerLen > 0 ? headerLen : Number(asset.size || 0);
      let downloadedBytes = 0;

      const out = fs.createWriteStream(partPath);
      const reader = res.body.getReader();
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value && value.length) {
            downloadedBytes += value.length;
            await new Promise((resolve, reject) => {
              if (!out.write(Buffer.from(value), (e) => (e ? reject(e) : resolve()))) {
                out.once('drain', resolve);
              }
            });
            const percent = totalBytes > 0 ? Math.min(99, Math.round((downloadedBytes / totalBytes) * 100)) : 0;
            emitProgress({ phase: 'downloading', percent, downloadedBytes, totalBytes, message: '正在下载更新包…' });
          }
        }
        await new Promise((resolve, reject) => out.end((e) => (e ? reject(e) : resolve())));
      } catch (err) {
        out.destroy();
        throw err;
      }

      fs.renameSync(partPath, zipPath);

      let expectedSha = normalizeSha256Hex(asset.sha256);
      if (!expectedSha && asset.sha256Url) {
        emitProgress({ phase: 'verifying', percent: 99, downloadedBytes, totalBytes, message: '正在获取 SHA-256 校验信息…' });
        const shaUrl = assertAllowedDownloadUrl(asset.sha256Url);
        const shaRes = await fetchImpl(shaUrl, { signal: AbortSignal.timeout(15000) });
        if (!shaRes.ok) throw new Error(`获取校验文件失败 (HTTP ${shaRes.status})`);
        expectedSha = extractSha256FromText(await shaRes.text(), asset.name);
        if (!expectedSha) throw new Error('校验文件中未包含有效 SHA-256 摘要');
      }

      if (expectedSha) {
        emitProgress({ phase: 'verifying', percent: 99, downloadedBytes, totalBytes, message: '正在校验更新包完整性…' });
        const actualSha = sha256File(zipPath);
        if (actualSha !== expectedSha) {
          fs.rmSync(zipPath, { force: true });
          throw new Error(`更新包 SHA-256 校验失败（期望 ${expectedSha.slice(0, 12)}，实际 ${actualSha.slice(0, 12)}）`);
        }
      }

      emitProgress({ phase: 'extracting', percent: 99, downloadedBytes, totalBytes, message: '正在解压并验证文件结构…' });
      fs.mkdirSync(extractDir, { recursive: true });
      execFileImpl(
        'powershell.exe',
        [
          '-NoProfile',
          '-ExecutionPolicy',
          'Bypass',
          '-Command',
          `Expand-Archive -LiteralPath '${escapePsSingle(zipPath)}' -DestinationPath '${escapePsSingle(extractDir)}' -Force`
        ],
        { windowsHide: true, encoding: 'utf8' }
      );

      const stagingRoot = resolveExtractedRoot(extractDir);
      readyUpdate = { version: targetVersion, stagingRoot, zipPath };
      emitProgress({ phase: 'ready', percent: 100, downloadedBytes, totalBytes, message: `v${targetVersion} 已准备就绪，重启即可完成更新` });
      return { ok: true, version: targetVersion, stagingRoot };
    } catch (err) {
      fs.rmSync(partPath, { force: true });
      emitProgress({ phase: 'error', percent: 0, message: err?.message || '下载更新失败' });
      throw err;
    }
  }

  function applyUpdate() {
    if (!readyUpdate || !fs.existsSync(readyUpdate.stagingRoot)) {
      throw new Error('没有已就绪的更新包，请先下载更新');
    }
    if (!fs.existsSync(path.join(rootDir, 'app', 'CueDesk.exe'))) {
      throw new Error('当前安装目录不支持原地覆盖更新，请使用发布页手动覆盖');
    }
    fs.mkdirSync(updatesDir, { recursive: true });
    const scriptPath = path.join(updatesDir, 'apply-update.ps1');
    const scriptBody = buildApplyScript({
      pid: process.pid,
      stagingRoot: readyUpdate.stagingRoot,
      portableRoot: rootDir,
      zipPath: readyUpdate.zipPath
    });
    fs.writeFileSync(scriptPath, '\uFEFF' + scriptBody, 'utf8');

    const child = spawn(
      'powershell.exe',
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-File', scriptPath],
      { detached: true, stdio: 'ignore', windowsHide: true }
    );
    child.unref();

    emitProgress({ phase: 'applying', percent: 100, message: '正在退出并安装更新…' });
    setTimeout(() => {
      try { quitAndInstall(); } catch {}
    }, 150);
    return { ok: true, restarting: true, version: readyUpdate.version };
  }

  return {
    getVersionInfo,
    getState,
    checkForUpdates,
    downloadUpdate,
    applyUpdate
  };
}

module.exports = {
  DEFAULT_REPO,
  parseTagVersion,
  compareSemver,
  normalizeSha256Hex,
  extractSha256FromText,
  selectWindowsAsset,
  assertAllowedDownloadUrl,
  resolveExtractedRoot,
  buildApplyScript,
  createAppUpdater
};
