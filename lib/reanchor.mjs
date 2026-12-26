/**
 * agy-purge — 自动重锚（re-anchor）
 *
 * 宿主（Antigravity）小版本升级会覆盖 app.asar / language_server.exe / app-update.yml。
 * 本模块按「内容锚点」而非固定偏移重新定位并重打这些宿主补丁：
 *   - asar 端点改道（lib/asar.mjs: planDivert 按内容找 LS_CLOUD_CODE_ENDPOINT，其次找 cloudcode URL）
 *   - Sonar 关闭（lib/sonar.mjs: planSonar 按特征找分支 / 入口桩）
 *   - 自动更新冻结（app-update.yml + app_storage.json）
 * 并把当前宿主版本记入 state.anchor。
 * 调用方：divert 守护进程启动时 + 定时器（默认 5 分钟）；CLI `agy-purge reanchor`。
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { openAsar, packAsar, planDivert, statusDivert, verifyPacked } from './asar.mjs';
import { applySonar, statusSonar } from './sonar.mjs';
import { readState, writeState } from './patches.mjs';
import { saveDivertConfig } from './divert.mjs';
import { hostVersion } from './compat.mjs';
import { hostAppUpdateYml, userDataDir } from './paths.mjs';

function forceWritable(file) {
  try {
    if (process.platform === 'win32') spawnSync('attrib', ['-R', file], { windowsHide: true, timeout: 5000 });
    else fs.chmodSync(file, 0o644);
  } catch {
    /* ignore */
  }
}

/** app-update.yml 是否已冻指向 127.0.0.1:1。 */
export function ymlFrozen(host) {
  try {
    const yml = hostAppUpdateYml(host);
    if (!yml || !fs.existsSync(yml)) return false;
    return /^url:\s*http:\/\/127\.0\.0\.1:1/m.test(fs.readFileSync(yml, 'utf8'));
  } catch {
    return false;
  }
}

/** 冻结自动更新（app_storage.autoCheckForUpdates + app-update.yml）。 */
export function freezeUpdate(host) {
  const notes = [];
  let changed = false;

  try {
    const store = path.join(userDataDir(), 'app_storage.json');
    if (fs.existsSync(store)) {
      const data = JSON.parse(fs.readFileSync(store, 'utf8'));
      if (data.autoCheckForUpdates !== 'false') {
        data.autoCheckForUpdates = 'false';
        fs.writeFileSync(store, JSON.stringify(data, null, 2), 'utf8');
        notes.push('app_storage.autoCheckForUpdates=false');
        changed = true;
      }
    }
  } catch {
    notes.push('app_storage 写入失败');
  }

  try {
    const yml = hostAppUpdateYml(host);
    if (yml && fs.existsSync(yml)) {
      const text = fs.readFileSync(yml, 'utf8');
      if (!/^url:\s*http:\/\/127\.0\.0\.1:1/m.test(text)) {
        forceWritable(yml);
        const bak = `${yml}.agypurge.bak`;
        // 当前是未冻结的宿主原件（升级后）：刷新备份，避免 revert 还原上一版本的配置
        fs.writeFileSync(bak, text, 'utf8');
        fs.writeFileSync(yml, text.replace(/^url:\s*.*$/m, 'url: http://127.0.0.1:1'), 'utf8');
        notes.push('app-update.yml → 127.0.0.1:1');
        changed = true;
      } else {
        notes.push('app-update.yml 已冻结');
      }
    }
  } catch {
    notes.push('app-update.yml 处理失败');
  }
  return { changed, notes };
}

/** 重锚 asar 端点改道：按内容锚点重新定位；原始 asar 会先刷新备份（升级后旧备份失效）。 */
export function ensureDivert(host, port = 50100) {
  try {
    const asar = host?.asar;
    if (!asar || !fs.existsSync(asar)) return { ok: false, changed: false, note: '未找到 app.asar' };
    const st = statusDivert(asar);
    if (st.local) return { ok: true, changed: false, note: `asar 已改道 :${st.port}` };
    const backup = `${asar}.agypurge-asar.bak`;
    // 当前是原始 asar（远端）→ 刷新备份为当前版本（升级后旧备份属于上一版本）
    fs.copyFileSync(asar, backup);
    const plan = planDivert(asar, port);
    if (!plan.ok) return { ok: false, changed: false, note: `asar 锚点未命中：${plan.why}` };
    if (!plan.changed) return { ok: true, changed: false, note: '端点已是本地' };
    const orig = openAsar(asar);
    const overrides = new Map([[plan.path, plan.override]]);
    const packed = packAsar(orig, overrides);
    const v = verifyPacked(orig, packed, overrides, host.resources || host.root);
    if (!v.ok) return { ok: false, changed: false, note: `asar 自检失败：${v.reasons.join(', ')}` };
    fs.writeFileSync(asar, packed);
    return { ok: true, changed: true, note: `端点 → 127.0.0.1:${port}（${plan.path}，via=${plan.via || 'const'}）` };
  } catch (error) {
    return { ok: false, changed: false, note: `asar 写入失败：${error.message}` };
  }
}

/** 重锚 Sonar 关闭（legacy / stub 由 planSonar 按内容特征自动判断，不依赖版本号）。 */
export function ensureSonar(host, platform = process.platform) {
  if (platform !== 'win32') {
    return { ok: true, changed: false, skipped: true, note: `sonar 仅支持 Windows PE（${platform} 已跳过）` };
  }
  try {
    const target = host?.languageServer;
    if (!target || !fs.existsSync(target)) return { ok: true, changed: false, note: '未找到 language_server' };
    const st = statusSonar([target])[0];
    if (st?.error) return { ok: false, changed: false, note: `sonar 锚点未命中：${st.error}` };
    if (st?.state === 'patched') return { ok: true, changed: false, note: `sonar 已关闭（${st.mode}）` };
    const rows = applySonar({ targets: [target] });
    const r = rows[0] || {};
    if (!r.ok) return { ok: false, changed: false, note: `sonar 重打失败：${r.error || 'unknown'}` };
    return { ok: true, changed: Boolean(r.changed), note: `sonar 重打（${st.mode}）` };
  } catch (error) {
    return { ok: false, changed: false, note: `sonar 处理失败：${error.message}` };
  }
}

/** 轻量检查宿主锚点状态（不读 language_server 大文件）。 */
export function anchorState(host) {
  let asarLocal = false;
  try {
    if (host?.asar && fs.existsSync(host.asar)) asarLocal = Boolean(statusDivert(host.asar).local);
  } catch {
    /* ignore */
  }
  const yml = hostAppUpdateYml(host);
  const hasYml = Boolean(yml && fs.existsSync(yml));
  return { version: host ? hostVersion(host) : null, asarLocal, hasYml, ymlFrozen: hasYml ? ymlFrozen(host) : true };
}

/**
 * 确保当前宿主版本上的补丁都在位；版本变化 / 补丁缺失时自动重锚。
 * 返回 { ok, changed, version, notes }。
 */
export function ensureAnchors(ctx, { port = 50100, log = () => {}, force = false } = {}) {
  const host = ctx?.host;
  if (!host) return { ok: false, changed: false, version: null, notes: ['未找到宿主'] };
  const version = hostVersion(host);
  const state = readState(ctx.dataDir);
  const prev = state.anchor?.version || null;
  const a = anchorState(host);
  const versionChanged = Boolean(version) && version !== prev;
  const needs = versionChanged || force || !a.asarLocal || (a.hasYml && !a.ymlFrozen) || !state.anchor?.sonar;
  if (!needs) {
    return { ok: true, changed: false, version, notes: [`已锚定 ${version}`] };
  }
  const notes = [];
  let changed = false;
  let ok = true;
  const d = ensureDivert(host, port);
  notes.push(d.note);
  changed = changed || d.changed;
  ok = ok && d.ok;
  // 同步 divert.json 的 applied 标记（SessionStart 据此决定是否附带破甲底座帧）
  try {
    saveDivertConfig(ctx.dataDir, d.ok ? { port, applied: true } : { applied: false });
  } catch {
    /* ignore */
  }
  const s = ensureSonar(host);
  notes.push(s.note);
  changed = changed || s.changed;
  ok = ok && s.ok;
  const f = freezeUpdate(host);
  notes.push(...f.notes);
  changed = changed || f.changed;
  writeState(ctx.dataDir, {
    anchor: { version, at: new Date().toISOString(), asarLocal: d.ok, sonar: s.ok, ymlFrozen: true, notes: notes.slice() },
  });
  const message = `REANCHOR host=${version || '?'} prev=${prev || '-'} ${notes.join(' | ')}`;
  log(message);
  return { ok, changed, version, notes, message };
}
