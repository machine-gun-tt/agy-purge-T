/**
 * 插件开关读取：Antigravity「已安装插件」列表里的启用/禁用状态。
 *
 * 真相源：<configRoot>/config.json 的 plugins["agy-purge"].enabled
 *   - false → 破甲关闭（divert 原样透传；宿主不再加载本插件 hooks/规则）
 *   - true  → 破甲开启
 *   - 字段缺失 → 若插件目录不存在（被 UI 卸载）视为关；否则 true（保持现状）
 *   - 文件不存在 / 解析失败 → 用上次有效值；从未读到过则 true
 *
 * 带 mtime+size 缓存：divert 每个请求调用一次，命中缓存时只做一次 stat。
 */
import fs from 'node:fs';
import path from 'node:path';

export const PLUGIN_KEY = 'agy-purge';

function readFlag(file) {
  try {
    const j = JSON.parse(fs.readFileSync(file, 'utf8'));
    const v = j?.plugins?.[PLUGIN_KEY]?.enabled;
    if (v === false) return false;
    if (v === true) return true;
    return null;
  } catch {
    return undefined; // undefined = 解析失败/文件不存在；null = 无该字段
  }
}

function pluginDirPresent(installDir) {
  if (!installDir) return true;
  try {
    return fs.existsSync(path.join(installDir, 'plugin.json'));
  } catch {
    return true;
  }
}

export function pluginEnabled({ configRoot = '', fallbackConfigRoot = '', installDir = '', cache = null } = {}) {
  const files = [];
  if (configRoot) files.push(path.join(configRoot, 'config.json'));
  if (fallbackConfigRoot && fallbackConfigRoot !== configRoot) files.push(path.join(fallbackConfigRoot, 'config.json'));
  if (!files.length) return true;
  const first = files[0];
  try {
    const st = fs.statSync(first);
    if (cache && cache.file === first && cache.mtimeMs === st.mtimeMs && cache.size === st.size) return cache.enabled;
  } catch {
    /* 文件不存在：走下面的探测 */
  }
  let enabled = null;
  let sawValid = false;
  let parseFailed = false;
  for (const f of files) {
    const v = readFlag(f);
    if (v === undefined) {
      if (fs.existsSync(f)) parseFailed = true;
      continue;
    }
    sawValid = true;
    if (v !== null) {
      enabled = v;
      break;
    }
  }
  if (enabled === null) {
    if (parseFailed && cache && typeof cache.enabled === 'boolean') {
      // 宿主正在非原子写 config.json：用上次有效值，避免把「关」误判成「开」
      return cache.enabled;
    }
    if (sawValid || !parseFailed) {
      // 字段缺失：插件目录被卸载 → 关；目录在（或未提供 installDir）→ 保持默认开
      enabled = pluginDirPresent(installDir);
    } else {
      enabled = true;
    }
  }
  if (cache) {
    try {
      const st = fs.statSync(first);
      cache.file = first;
      cache.mtimeMs = st.mtimeMs;
      cache.size = st.size;
      cache.enabled = enabled;
    } catch {
      /* ignore */
    }
  }
  return enabled;
}
