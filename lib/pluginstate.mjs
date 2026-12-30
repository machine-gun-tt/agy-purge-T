/**
 * 插件开关读取：Antigravity「已安装插件」列表里的启用/禁用状态。
 *
 * 真相源：<configRoot>/config.json 的 plugins["agy-purge"].enabled
 *   - false → 破甲关闭（divert 原样透传；宿主不再加载本插件 hooks/规则）
 *   - true  → 破甲开启
 *   - 字段缺失 / 文件不存在 / 解析失败 → true（保持现状，不误关）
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
    return null;
  }
}

export function pluginEnabled({ configRoot = '', fallbackConfigRoot = '', cache = null } = {}) {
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
  let enabled = true;
  let found = false;
  for (const f of files) {
    const v = readFlag(f);
    if (v !== null) {
      enabled = v;
      found = true;
      break;
    }
  }
  if (found && cache) {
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
