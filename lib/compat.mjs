/**
 * agy-purge — 宿主版本兼容
 *
 * 最低支持版本：2.35.2。
 * 实测适配版本：2.35.2 / 2.42.0（列表见 TESTED_HOST_VERSIONS）。
 *  - ≥ MIN_HOST_VERSION：支持；高于实测版本的按"可能兼容"处理（doctor 给出 pass 但注明未实测）
 *  - < MIN_HOST_VERSION：不支持（doctor 为 fail）
 *
 * 宿主更新后（小版本）补丁会被覆盖：agy-purge 通过内容锚点重新定位（asar 端点 / Sonar 入口），
 * 由 `agy-purge reanchor` 或 divert 守护进程自动重锚（见 lib/reanchor.mjs）。
 *
 * 版本来源：宿主可执行文件的 FileVersion（Windows）/ Info.plist（macOS）。
 * 读不到时返回 null（unknown），不会阻断运行。
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const MIN_HOST_VERSION = '2.35.2';
export const TESTED_HOST_VERSIONS = ['2.35.2', '2.42.0'];

export function parseVersion(v) {
  const m = /^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?/.exec(String(v ?? '').trim());
  if (!m) return null;
  return [Number(m[1]), Number(m[2] || 0), Number(m[3] || 0)];
}

export function compareVersions(a, b) {
  const x = Array.isArray(a) ? a : parseVersion(a);
  const y = Array.isArray(b) ? b : parseVersion(b);
  if (!x || !y) return null;
  for (let i = 0; i < 3; i += 1) {
    if (x[i] !== y[i]) return x[i] > y[i] ? 1 : -1;
  }
  return 0;
}

/** 支持状态：ok / below / unknown */
export function supportStatus(version, minimum = MIN_HOST_VERSION) {
  const parsed = parseVersion(version);
  if (!parsed) return { status: 'unknown', version: null, minimum };
  const cmp = compareVersions(parsed, minimum);
  return {
    status: cmp === null ? 'unknown' : cmp >= 0 ? 'ok' : 'below',
    version: version ? String(version) : null,
    minimum,
  };
}

let versionCache = null;
const VERSION_CACHE_FILE = path.join(os.tmpdir(), 'agy-purge-host-version.json');

function readVersionCache(key) {
  try {
    const data = JSON.parse(fs.readFileSync(VERSION_CACHE_FILE, 'utf8'));
    if (data && data.key === key && typeof data.value === 'string') return data.value;
  } catch {
    /* 无缓存 */
  }
  return null;
}

function writeVersionCache(key, value) {
  try {
    fs.writeFileSync(VERSION_CACHE_FILE, JSON.stringify({ key, value }));
  } catch {
    /* 缓存失败不影响结果 */
  }
}

/** macOS 上优先读取 <host.root>/Info.plist（Contents/Info.plist），不存在时回退上一层。 */
export function resolveMacInfoPlist(root) {
  if (!root) return null;
  const direct = path.join(root, 'Info.plist');
  if (fs.existsSync(direct)) return path.resolve(direct);
  const parent = path.join(root, '..', 'Info.plist');
  if (fs.existsSync(parent)) return path.resolve(parent);
  return path.resolve(direct);
}

/** 读宿主版本（带进程内 + 临时文件缓存）。读不到返回 null。 */
export function hostVersion(host = null) {
  if (!host?.executable) return null;
  try {
    const stat = fs.statSync(host.executable);
    const key = `${host.executable}:${stat.size}:${stat.mtimeMs}`;
    if (versionCache && versionCache.key === key) return versionCache.value;
    const cached = readVersionCache(key);
    if (cached !== null) {
      versionCache = { key, value: cached };
      return cached;
    }
    let value = null;
    if (process.platform === 'win32') {
      const r = spawnSync(
        'powershell',
        ['-NoProfile', '-Command', `(Get-Item -LiteralPath '${host.executable.replace(/'/g, "''")}').VersionInfo.FileVersion`],
        { encoding: 'utf8', timeout: 8000, windowsHide: true },
      );
      const out = String(r.stdout || '').trim().split(/\s+/)[0];
      if (out) value = out;
    } else if (process.platform === 'darwin') {
      const plist = resolveMacInfoPlist(host.root);
      if (plist) {
        const r = spawnSync('defaults', ['read', plist, 'CFBundleShortVersionString'], { encoding: 'utf8', timeout: 8000 });
        const out = String(r.stdout || '').trim();
        if (out) value = out;
      }
    }
    if (value) writeVersionCache(key, value);
    versionCache = { key, value };
    return value;
  } catch {
    return null;
  }
}

/** doctor 用：给出版本与兼容结论。 */
export function hostCompat(host = null) {
  const version = host ? hostVersion(host) : null;
  return supportStatus(version, MIN_HOST_VERSION);
}
