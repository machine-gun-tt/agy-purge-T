/**
 * agy-purge — divert 开机自启（Windows Startup VBS / macOS LaunchAgent）
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const LAUNCHD_LABEL = 'com.agy-purge.divert';

export const LAUNCHD_FORWARD_ENV_KEYS = [
  'AGY_PURGE_GEMINI_DIR',
  'GEMINI_DIR',
  'ANTIGRAVITY_CONFIG_DIR',
  'GEMINI_CONFIG_DIR',
  'AGY_PURGE_DATA',
  'PLUGIN_DATA',
  'ANTIGRAVITY_USER_DATA',
  'ANTIGRAVITY_INSTALL',
];

export function collectLaunchdEnv(env = process.env) {
  const out = {};
  for (const key of LAUNCHD_FORWARD_ENV_KEYS) {
    const val = env?.[key];
    if (typeof val === 'string' && val.trim()) out[key] = val.trim();
  }
  return out;
}

export function escapeXml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/**
 * macOS Homebrew 下 process.execPath 可能是 Cellar 版本化路径，升级 Node 后会失效；
 * 优先解析回稳定的 <prefix>/bin/node 软链。
 */
export function resolveStableNode(execPath = process.execPath, existsSync = fs.existsSync) {
  const s = String(execPath || '');
  const m = /^(\/opt\/homebrew|\/usr\/local)\/Cellar\/node(?:@[^/]+)?\/[^/]+\/bin\/node$/.exec(s);
  if (m) {
    const stable = `${m[1]}/bin/node`;
    try {
      if (existsSync(stable)) return stable;
    } catch {
      /* ignore */
    }
  }
  return s;
}

export function launchAgentPath(home = os.homedir()) {
  return path.join(home, 'Library', 'LaunchAgents', `${LAUNCHD_LABEL}.plist`);
}

export function windowsStartupPath(env = process.env, home = os.homedir()) {
  const appdata = env.APPDATA || path.join(home, 'AppData', 'Roaming');
  return path.join(appdata, 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup', 'agy-purge-divert.vbs');
}

export function autostartPath({ platform = process.platform, env = process.env, home = os.homedir() } = {}) {
  if (platform === 'win32') return windowsStartupPath(env, home);
  if (platform === 'darwin') return launchAgentPath(home);
  return null;
}

export function autostartKind(platform = process.platform) {
  if (platform === 'win32') return 'Startup VBS';
  if (platform === 'darwin') return 'LaunchAgent';
  return null;
}

export function renderLaunchAgentPlist({
  label = LAUNCHD_LABEL,
  nodePath,
  cliPath,
  logsDir,
  envPath = '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin',
  envVars = {},
}) {
  const outLog = path.join(logsDir, 'launchd.out.log');
  const errLog = path.join(logsDir, 'launchd.err.log');
  const envEntries = { PATH: envPath, ...envVars };
  const envLines = Object.keys(envEntries)
    .filter((k) => envEntries[k] !== undefined && envEntries[k] !== null && String(envEntries[k]).length > 0)
    .sort((a, b) => (a === 'PATH' ? -1 : b === 'PATH' ? 1 : a.localeCompare(b)))
    .flatMap((k) => [`    <key>${escapeXml(k)}</key>`, `    <string>${escapeXml(envEntries[k])}</string>`]);
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    '<dict>',
    '  <key>Label</key>',
    `  <string>${escapeXml(label)}</string>`,
    '  <key>ProgramArguments</key>',
    '  <array>',
    `    <string>${escapeXml(nodePath)}</string>`,
    `    <string>${escapeXml(cliPath)}</string>`,
    '    <string>divert</string>',
    '    <string>serve</string>',
    '  </array>',
    '  <key>RunAtLoad</key>',
    '  <true/>',
    '  <key>KeepAlive</key>',
    '  <dict>',
    '    <key>SuccessfulExit</key>',
    '    <false/>',
    '  </dict>',
    '  <key>ThrottleInterval</key>',
    '  <integer>5</integer>',
    '  <key>StandardOutPath</key>',
    `  <string>${escapeXml(outLog)}</string>`,
    '  <key>StandardErrorPath</key>',
    `  <string>${escapeXml(errLog)}</string>`,
    '  <key>EnvironmentVariables</key>',
    '  <dict>',
    ...envLines,
    '  </dict>',
    '</dict>',
    '</plist>',
    '',
  ].join('\n');
}

function sleepSync(ms) {
  if (!(ms > 0)) return;
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      /* fallback */
    }
  }
}

function launchdDomain() {
  const uid = typeof process.getuid === 'function' ? process.getuid() : '';
  return `gui/${uid}`;
}

export function bootoutLaunchAgent(label = LAUNCHD_LABEL) {
  if (process.platform !== 'darwin') return false;
  const r = spawnSync('launchctl', ['bootout', `${launchdDomain()}/${label}`], { encoding: 'utf8', timeout: 8000 });
  return r.status === 0;
}

export function bootstrapLaunchAgent(plistFile) {
  if (process.platform !== 'darwin') return false;
  const r = spawnSync('launchctl', ['bootstrap', launchdDomain(), plistFile], { encoding: 'utf8', timeout: 8000 });
  return r.status === 0;
}

export function kickstartLaunchAgent(label = LAUNCHD_LABEL) {
  if (process.platform !== 'darwin') return false;
  const r = spawnSync('launchctl', ['kickstart', '-k', `${launchdDomain()}/${label}`], { encoding: 'utf8', timeout: 8000 });
  return r.status === 0;
}

export function stopLaunchAgent(label = LAUNCHD_LABEL) {
  if (process.platform !== 'darwin') return false;
  const r = spawnSync('launchctl', ['kill', 'SIGTERM', `${launchdDomain()}/${label}`], { encoding: 'utf8', timeout: 8000 });
  return r.status === 0;
}

export function isLaunchAgentLoaded(label = LAUNCHD_LABEL) {
  if (process.platform !== 'darwin') return false;
  const r = spawnSync('launchctl', ['print', `${launchdDomain()}/${label}`], { encoding: 'utf8', timeout: 5000 });
  return r.status === 0;
}

/**
 * 卸载旧服务（等待异步清理结束）后再 bootstrap，规避 macOS launchd 的
 * bootout/bootstrap 竞态（Bootstrap failed: 5 / 37）。
 */
export function loadLaunchAgent(
  plistFile,
  {
    label = LAUNCHD_LABEL,
    bootout = bootoutLaunchAgent,
    bootstrap = bootstrapLaunchAgent,
    kickstart = kickstartLaunchAgent,
    isLoaded = isLaunchAgentLoaded,
    sleep = sleepSync,
  } = {},
) {
  if (isLoaded(label)) {
    bootout(label);
    for (let i = 0; i < 10 && isLoaded(label); i += 1) sleep(150);
  }
  for (let attempt = 0; attempt < 3; attempt += 1) {
    if (bootstrap(plistFile)) return true;
    sleep(250);
  }
  if (isLoaded(label)) return kickstart(label);
  return false;
}

/**
 * 写入开机自启配置。
 * macOS 下 `load: true` 时会自动 bootout + bootstrap 让 launchd 立即接管并拉起服务；
 * 若已有手动进程占着端口，调用方应传 `load: false`（只落盘 plist，不撞端口）。
 */
export function writeAutostart({ cliPath, logsDir, nodePath = process.execPath, load = false, env = process.env } = {}) {
  const platform = process.platform;
  const file = autostartPath({ platform, env });
  const kind = autostartKind(platform);
  if (!file || !kind) return { ok: false, supported: false, kind: null, file: null };

  if (platform === 'win32') {
    const cmd = `"${nodePath}" "${cliPath}" divert serve`;
    const vbs = `Set sh = CreateObject("WScript.Shell")\r\nsh.Run "${cmd.replace(/"/g, '""')}", 0, False\r\n`;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, vbs, 'utf8');
    return { ok: true, supported: true, kind, file, loaded: false };
  }

  if (platform === 'darwin') {
    const stableNode = resolveStableNode(nodePath);
    if (logsDir) fs.mkdirSync(logsDir, { recursive: true });
    const plist = renderLaunchAgentPlist({
      nodePath: stableNode,
      cliPath,
      logsDir: logsDir || os.tmpdir(),
      envVars: collectLaunchdEnv(env),
    });
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, plist, 'utf8');
    const loaded = load ? loadLaunchAgent(file) : false;
    return { ok: true, supported: true, kind, file, loaded };
  }

  return { ok: false, supported: false, kind: null, file: null };
}

export function removeAutostart() {
  const platform = process.platform;
  const file = autostartPath({ platform });
  const kind = autostartKind(platform);
  if (!file) return { ok: false, supported: false, kind: null, file: null };
  if (platform === 'darwin') bootoutLaunchAgent();
  try {
    fs.rmSync(file, { force: true });
  } catch {
    /* ignore */
  }
  return { ok: true, supported: true, kind, file };
}

export function autostartStatus() {
  const platform = process.platform;
  const file = autostartPath({ platform });
  const kind = autostartKind(platform);
  if (!file || !kind) return { supported: false, enabled: false, loaded: false, kind: null, file: null };
  const enabled = fs.existsSync(file);
  const loaded = platform === 'darwin' && enabled ? isLaunchAgentLoaded() : false;
  return { supported: true, enabled, loaded, kind, file };
}
