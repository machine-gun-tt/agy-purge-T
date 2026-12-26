/**
 * agy-purge — 运行时解析
 *
 * Antigravity 的 hook 命令在 Windows 上由 `cmd /c` 执行、在 Unix 上由 `sh -c`
 * 执行，且 cwd 是插件目录。这里按顺序找一个**真正能执行脚本的 JS 运行时**，
 * 并把绝对路径写进 hooks.json。
 *
 * 重要：**不再把 Antigravity.exe 当 Node 用**。
 * 直接拉起宿主 exe 会触发 Windows 的「打开文件 - 安全警告：无法验证发布者」，
 * 而且 hooks 每次调用都会拉一次 200MB 的 Electron，既慢又容易被安全软件拦，
 * 严重时会让 Antigravity 自己打不开。现在只接受：
 *
 *   1. $AGY_PURGE_NODE
 *   2. 当前进程可执行体（CLI 本身就是 node 时最可靠）
 *   3. PATH 上的 node
 *   4. Antigravity 自带的 agy-node 垫片——**需显式允许**
 *      （`--allow-shim-runtime` 或 AGY_PURGE_ALLOW_APP_NODE=1），因为它内部仍会拉起宿主 exe
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { userDataDir } from './paths.mjs';
import { resolveStableNode } from './autostart.mjs';

export const MIN_NODE_MAJOR = 18;

export function quoteArg(value) {
  const text = String(value);
  return `"${text.replace(/"/g, '\\"')}"`;
}

export function nodeMajor(bin, env = {}) {
  try {
    const res = spawnSync(bin, ['-e', 'process.stdout.write(process.versions.node)'], {
      encoding: 'utf8',
      timeout: 8000,
      windowsHide: true,
      env: { ...process.env, ...env },
    });
    if (res.error || res.status !== 0) return null;
    const major = Number(String(res.stdout || '').trim().split('.')[0]);
    return Number.isFinite(major) ? major : null;
  } catch {
    return null;
  }
}

function whichNode() {
  const res = spawnSync(process.platform === 'win32' ? 'where' : 'which', ['node'], {
    encoding: 'utf8',
    timeout: 5000,
    windowsHide: true,
  });
  if (res.status !== 0) return null;
  const first = String(res.stdout || '')
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean)[0];
  return first || null;
}

function agyNodeShim() {
  const dir = path.join(userDataDir(), 'bin');
  const names = process.platform === 'win32' ? ['agy-node.cmd', 'agy-node.exe', 'agy-node'] : ['agy-node', 'agy-node.sh'];
  for (const name of names) {
    const full = path.join(dir, name);
    if (fs.existsSync(full)) return full;
  }
  return null;
}

export function allowShimRuntime(explicit) {
  if (typeof explicit === 'boolean') return explicit;
  return String(process.env.AGY_PURGE_ALLOW_APP_NODE || '') === '1';
}

/**
 * @returns {{
 *   ok: boolean, kind: 'node'|'agy-node'|null, version: number|null,
 *   bin: string|null, env: Record<string,string>, note: string,
 *   remediation?: string
 * }}
 */
export function resolveRuntime({ allowShim } = {}) {
  const shimAllowed = allowShimRuntime(allowShim);
  const notFound = {
    ok: false,
    kind: null,
    version: null,
    bin: null,
    env: {},
    note: `未找到 Node ≥ ${MIN_NODE_MAJOR}`,
    remediation: '安装 Node.js 18+（https://nodejs.org），或设置 AGY_PURGE_NODE 指向 node 可执行文件',
  };

  const forced = process.env.AGY_PURGE_NODE && process.env.AGY_PURGE_NODE.trim();
  if (forced) {
    const bin = path.resolve(forced);
    const major = nodeMajor(bin);
    if (major && major >= MIN_NODE_MAJOR) {
      return { ok: true, kind: 'node', version: major, bin, env: {}, note: 'AGY_PURGE_NODE' };
    }
    return { ...notFound, bin, note: `AGY_PURGE_NODE 不可用或低于 v${MIN_NODE_MAJOR}` };
  }

  if (!/electron/i.test(process.versions.electron || '') && process.execPath) {
    const bin = resolveStableNode(process.execPath);
    const major = nodeMajor(bin);
    if (major && major >= MIN_NODE_MAJOR) {
      return { ok: true, kind: 'node', version: major, bin, env: {}, note: '当前进程' };
    }
  }

  const onPath = whichNode();
  if (onPath) {
    const major = nodeMajor(onPath);
    if (major && major >= MIN_NODE_MAJOR) {
      return { ok: true, kind: 'node', version: major, bin: onPath, env: {}, note: 'PATH' };
    }
  }

  const shim = agyNodeShim();
  if (shim && shimAllowed) {
    const major = nodeMajor(shim);
    if (major && major >= MIN_NODE_MAJOR) {
      return {
        ok: true,
        kind: 'agy-node',
        version: major,
        bin: shim,
        env: {},
        note: 'Antigravity agy-node 垫片（显式允许）',
      };
    }
  }

  if (shim && !shimAllowed) {
    return {
      ...notFound,
      note: `只找到 Antigravity 的 agy-node 垫片（${shim}），默认不使用`,
      remediation:
        '装 Node.js 18+ 更稳；确实要用宿主自带垫片，加 --allow-shim-runtime（它内部仍会拉起 Antigravity.exe，可能触发系统安全警告）',
    };
  }

  return notFound;
}

/** 生成写进 hooks.json 的整条命令。 */
export function renderCommand(runtime, scriptPath, extraArgs = []) {
  if (!runtime?.ok) return null;
  const args = [scriptPath, ...extraArgs].map(quoteArg).join(' ');
  const envPrefix = Object.entries(runtime.env || {})
    .map(([k, v]) => `${k}=${v}`)
    .join(' ');
  if (!envPrefix) return `${quoteArg(runtime.bin)} ${args}`;
  if (process.platform === 'win32') {
    return `set ${Object.entries(runtime.env)
      .map(([k, v]) => `${k}=${v}`)
      .join('&& set ')}&& ${quoteArg(runtime.bin)} ${args}`;
  }
  return `${envPrefix} ${quoteArg(runtime.bin)} ${args}`;
}
