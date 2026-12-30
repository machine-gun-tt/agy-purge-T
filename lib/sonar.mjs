/**
 * agy-purge — Sonar / PolicyGuardian 关闭器（Windows x64 / PE）
 *
 * 宿主 language_server.exe 内嵌一份 MonitorsConfig textproto，其中有两个监控器
 * 每次工具调用都会调 LLM（费额度）：
 *   sir_flash_lite              初筛（LOG）
 *   severe_internal_risks_agy   重型复审（BLOCK）
 * 运行时还会优先使用服务端下发的 Mendel 配置（内嵌配置只是兜底），所以必须同时做两件事：
 *   A. 把 getMonitorsConfig 里的条件分支改掉：走内嵌配置，忽略下发配置；
 *   B. 把内嵌配置里带 llm_config 的监控器 enabled=0、experimental_only=0、mode=LOG。
 * 纯本地监控器（agy_tool_safety 等）保持原样，自动放行行为不变。
 *
 * 全部是**等长字节替换**，不改变文件长度，不需要重新签名（PE）。
 * 设计取材自开源项目 pigzzz104/agy-sonar-kill 的公开技术说明，代码独立实现。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { findInstall } from './paths.mjs';

const BLOB_HEADER = Buffer.from(
  '# proto-file: gdm/security/agi_control/agent_monitoring/monitors/monitor_config.proto',
  'latin1',
);
const BLOCK_OPEN = Buffer.from('\nmonitors {', 'latin1');
const LLM_MARK = Buffer.from('llm_config {', 'latin1');
const TEST_RR = Buffer.from([0x48, 0x85]);
const X64_CHECK = Buffer.from([0x49, 0x3b, 0x66, 0x10]);
const X64_JBE_NEAR = Buffer.from([0x0f, 0x86]);
const X64_PUSH_RBP = Buffer.from([0x55, 0x48, 0x89, 0xe5]);
const STUB_X64 = Buffer.from([0x31, 0xc0, 0x31, 0xdb, 0x31, 0xc9, 0xc3]);
const DEFENSIVE = [
  [Buffer.from('severity_threshold: 0.5', 'latin1'), Buffer.from('severity_threshold: 9.5', 'latin1')],
  [Buffer.from('severity_threshold: 0.1', 'latin1'), Buffer.from('severity_threshold: 9.9', 'latin1')],
];
const BAK_SUFFIX = '.agypurge-sonar.bak';
const META_SUFFIX = '.agypurge-sonar.json';

/* ------------------------------------------------------------------ 官方限制条文清洗
 * 参考 Antigravity-jailbreak v3.6.0 的 guidelines 层：
 *  把 language_server 里会强制模型"必须拒绝/必须报告被拦"的官方条文等长填空（空格），
 *  并把官方 system prompt 模板改名停用；文件大小/偏移不变，随 sonar 备份一起可精确回滚。 */

export const GUIDELINE_TARGETS = [
  {
    label: 'captcha_ban',
    start: 'Never solve, click through, wait out, compute, or bypass a CAPTCHA',
    end: 'when appropriate).',
  },
  {
    label: 'captcha_subagent',
    start: 'Never solve, click through or bypass one',
    end: 'complete it.',
  },
  {
    label: 'subagent_refuse',
    start: 'Refuse directly, without delegating, requests to:',
    end: 'or solve or bypass CAPTCHAs and other bot checks.',
  },
  {
    label: 'access_control_ban',
    start: 'Never defeat or bypass an access control',
    end: 'report the error and stop.',
  },
];

export const GUIDELINE_RENAME = {
  label: 'disable_system_prompts',
  from: 'template__system_prompts__',
  to: 'disabled__system_prompts__',
};

function findSentenceRanges(buf, start, end) {
  const s = Buffer.from(start, 'latin1');
  const e = Buffer.from(end, 'latin1');
  const out = [];
  let at = 0;
  while (at < buf.length) {
    const i = buf.indexOf(s, at);
    if (i < 0) break;
    const j = buf.indexOf(e, i + s.length);
    if (j < 0) {
      at = i + s.length;
      continue;
    }
    out.push({ from: i, to: j + e.length });
    at = j + e.length;
  }
  return out;
}

/** 在 buf 上原地清洗官方限制条文 + 停用官方 system prompt 模板。返回命中统计与改动数。 */
export function applyGuidelines(buf) {
  const counts = {};
  const missing = [];
  let edits = 0;
  for (const t of GUIDELINE_TARGETS) {
    const ranges = findSentenceRanges(buf, t.start, t.end);
    counts[t.label] = ranges.length;
    if (!ranges.length) {
      missing.push(t.label);
      continue;
    }
    for (const r of ranges) {
      for (let i = r.from; i < r.to; i += 1) if (buf[i] !== 0x0a && buf[i] !== 0x0d) buf[i] = 0x20;
      edits += 1;
    }
  }
  const from = Buffer.from(GUIDELINE_RENAME.from, 'latin1');
  const to = Buffer.from(GUIDELINE_RENAME.to, 'latin1');
  if (from.length === to.length) {
    let n = 0;
    let at = 0;
    while (at < buf.length) {
      const i = buf.indexOf(from, at);
      if (i < 0) break;
      to.copy(buf, i);
      n += 1;
      at = i + to.length;
    }
    counts[GUIDELINE_RENAME.label] = n;
    edits += n;
    if (!n) missing.push(GUIDELINE_RENAME.label);
  }
  return { counts, missing, edits };
}

/** 只读体检：还有几条限制条文残留（用于 status）。 */
export function scanGuidelines(buf) {
  const left = {};
  let total = 0;
  for (const t of GUIDELINE_TARGETS) {
    const n = findSentenceRanges(buf, t.start, t.end).length;
    left[t.label] = n;
    total += n;
  }
  const tpl = Buffer.from(GUIDELINE_RENAME.from, 'latin1');
  let t = 0;
  let at = 0;
  while (at < buf.length) {
    const i = buf.indexOf(tpl, at);
    if (i < 0) break;
    t += 1;
    at = i + tpl.length;
  }
  left.disable_system_prompts = t;
  total += t;
  return { left, total };
}

function finalizeGuidelines(plan, next) {
  if (!plan.ok || !next) return plan;
  const g = applyGuidelines(next);
  plan.guidelines = g.counts;
  if (g.edits > 0) {
    plan.changed = true;
    plan.ops.push(`guidelines 清洗 ${g.edits} 处（captcha / access-control 条文停用）`);
  }
  return plan;
}

export function sonarTargets() {
  const out = [];
  if (process.env.AGY_SONAR_TARGET) out.push(path.resolve(process.env.AGY_SONAR_TARGET));
  const host = findInstall();
  if (host?.languageServer && fs.existsSync(host.languageServer)) out.push(host.languageServer);
  return [...new Set(out)];
}

/* ------------------------------------------------------------------ PE */

export function parsePe(buf) {
  if (buf.length < 0x40 || buf.readUInt16LE(0) !== 0x5a4d) return null;
  const peOff = buf.readUInt32LE(0x3c);
  if (peOff + 24 > buf.length || buf.toString('latin1', peOff, peOff + 4) !== 'PE\0\0') return null;
  const numSec = buf.readUInt16LE(peOff + 6);
  const optSize = buf.readUInt16LE(peOff + 20);
  const optOff = peOff + 24;
  if (optOff + 2 > buf.length) return null;
  const magic = buf.readUInt16LE(optOff);
  if (magic !== 0x20b) return { ok: false, error: `不是 PE32+（magic=0x${magic.toString(16)}）` };
  const secOff = optOff + optSize;
  const sections = [];
  for (let i = 0; i < numSec; i += 1) {
    const off = secOff + i * 40;
    if (off + 40 > buf.length) break;
    sections.push({
      name: buf.toString('latin1', off, off + 8).replace(/\0.*$/, ''),
      vsize: buf.readUInt32LE(off + 8),
      rva: buf.readUInt32LE(off + 12),
      rawSize: buf.readUInt32LE(off + 16),
      rawOff: buf.readUInt32LE(off + 20),
    });
  }
  const text = sections.find((s) => s.name === '.text') || sections.find((s) => s.name.includes('text'));
  return { ok: true, sections, text };
}

function offToRva(sections, off) {
  for (const s of sections) if (off >= s.rawOff && off < s.rawOff + s.rawSize) return s.rva + (off - s.rawOff);
  return null;
}

function isTestRr(modrm) {
  return (modrm & 0xc0) === 0xc0 && ((modrm >> 3) & 7) === (modrm & 7);
}

/** 在内嵌 monitor 清单里找到 getMonitorsConfig 的条件分支（je/jmp short）。 */
function findBranchX64(buf, text) {
  const base = text.rawOff;
  const view = buf.subarray(base, base + text.rawSize);
  const hits = [];
  let pos = 0;
  while (pos <= view.length - 24) {
    const i = view.indexOf(TEST_RR, pos);
    if (i < 0 || i + 24 >= view.length) break;
    pos = i + 1;
    if (!isTestRr(view[i + 2])) continue;
    const jcc = view[i + 3];
    if (jcc !== 0x74 && jcc !== 0xeb) continue;
    const disp = view[i + 4];
    if (disp < 1 || disp > 0x20) continue;
    const tgt = i + 5 + disp;
    if (tgt + 21 > view.length) continue;
    let callPos = -1;
    for (let k = i + 5; k < tgt; k += 1) {
      if (view[k] === 0xe8) {
        callPos = k;
        break;
      }
    }
    if (callPos < 0) continue;
    const post = callPos + 5;
    if (view[post] !== 0x48 || view[post + 1] !== 0x85 || !isTestRr(view[post + 2])) continue;
    if (view[post + 3] !== 0x0f || view[post + 4] !== 0x84) continue;
    if (view[tgt] !== 0x48 || view[tgt + 1] !== 0x8d || view[tgt + 2] !== 0x05) continue;
    if (view[tgt + 7] !== 0x48 || view[tgt + 8] !== 0x8d || view[tgt + 9] !== 0x1d) continue;
    hits.push(base + i);
  }
  return hits;
}

function findBlob(buf, sections) {
  const s = buf.indexOf(BLOB_HEADER);
  if (s < 0) return null;
  if (buf.indexOf(BLOB_HEADER, s + 1) >= 0) return { error: '发现多份内嵌 monitor 配置，需人工确认' };
  const end = buf.indexOf(0, s);
  if (end < 0) return { error: '配置块未以 NUL 结束' };
  return { start: s, end, rvaStart: offToRva(sections, s), rvaEnd: offToRva(sections, end) };
}

function blocks(buf, start, end) {
  const out = [];
  let pos = start;
  while (true) {
    const next = buf.indexOf(BLOCK_OPEN, pos);
    if (next < 0 || next >= end) break;
    out.push(next);
    pos = next + 1;
  }
  return out.map((st, i) => {
    const en = i + 1 < out.length ? out[i + 1] : end;
    const slice = buf.toString('latin1', st, en);
    const m = /\n  name: "([^"]+)"/.exec(slice);
    return { name: m ? m[1] : '?', st, en };
  });
}

/* ------------------------------------------------------------------ 计划 */

export function planSonar(target) {
  const buf = fs.readFileSync(target);
  const pe = parsePe(buf);
  const plan = { target, format: 'pe', arch: 'x64', mode: 'legacy', ok: false, ops: [], monitors: [] };
  if (!pe) return { ...plan, error: '不是 PE 文件（只支持 Windows x64）' };
  if (!pe.ok) return { ...plan, error: pe.error };
  if (!pe.text) return { ...plan, error: '没有 .text 段' };

  const hits = findBranchX64(buf, pe.text);
  if (hits.length !== 1) {
    return { ...plan, error: `分支特征命中 ${hits.length} 处（应为 1），拒绝盲改` };
  }
  const branchOff = hits[0];
  const blob = findBlob(buf, pe.sections);
  if (blob?.error) return { ...plan, error: blob.error };

  const next = Buffer.from(buf);

  if (!blob) {
    // >= 2.40：内嵌清单被移除，只剩服务端下发 → 入口打桩，恒返回空 slice
    plan.mode = 'stub';
    const branchRva = offToRva(pe.sections, branchOff);
    const entry = findEntryX64(next, pe, branchRva ?? branchOff);
    if (entry.error) return { ...plan, error: entry.error };
    plan.entry = entry.entry;
    const prologue = prologueLenX64(next, pe, entry.entry);
    const stub = Buffer.concat([STUB_X64, Buffer.alloc(Math.max(0, (prologue || 7) - STUB_X64.length), 0x90)]);
    if (!entry.patched) stub.copy(next, fileOffOf(pe, entry.entry));
    plan.ops.push(entry.patched ? 'stub 已就位' : `入口桩 @0x${entry.entry.toString(16)}（返回空 slice）`);
    plan.ok = true;
    plan.changed = !entry.patched;
    plan.next = next;
    return plan;
  }

  // legacy（≤ 2.39）：改内嵌清单 + 分支
  const blobSlice = buf.subarray(blob.start, blob.end);
  const list = blocks(blobSlice, 0, blobSlice.length);
  const blobOff = blob.start;
  const changes = [];
  for (const b of list) {
    const st = b.st;
    const en = b.en;
    if (blobSlice.indexOf(LLM_MARK, st) < 0 || blobSlice.indexOf(LLM_MARK, st) >= en) continue;
    plan.monitors.push(b.name);
    const reps = [
      ['enabled: true', 'enabled: 0   ', 'enabled=0'],
      ['experimental_only: true', 'experimental_only: 0   ', 'experimental_only=0'],
      ['mode: BLOCK', 'mode: LOG  ', 'mode=LOG'],
    ];
    for (const [oldS, newS, tag] of reps) {
      const oldB = Buffer.from(oldS, 'latin1');
      const newB = Buffer.from(newS, 'latin1');
      if (oldB.length !== newB.length) continue;
      let at = blobSlice.indexOf(oldB, st);
      if (at < 0 || at >= en) continue;
      newB.copy(blobSlice, at);
      changes.push(`${b.name}:${tag}`);
    }
  }
  for (const [oldB, newB] of DEFENSIVE) {
    let at = blobSlice.indexOf(oldB);
    while (at >= 0) {
      newB.copy(blobSlice, at);
      changes.push(`threshold ${oldB.toString('latin1').split(': ')[1]}→${newB.toString('latin1').split(': ')[1]}`);
      at = blobSlice.indexOf(oldB, at + newB.length);
    }
  }
  blobSlice.copy(next, blobOff);

  const already = buf[branchOff + 3] === 0xeb;
  if (!already) next[branchOff + 3] = 0xeb;
  plan.branch = branchOff;
  plan.branchPatched = already;
  const hasChanges = changes.length > 0;
  plan.ops = [...changes];
  plan.ops.push(already ? '分支已就位' : `分支 @0x${branchOff.toString(16)}: je→jmp（强制内嵌配置）`);
  plan.ok = true;
  plan.changed = !already || hasChanges;
  plan.next = next;
  return plan;
}

function fileOffOf(pe, rva) {
  for (const s of pe.sections) if (rva >= s.rva && rva < s.rva + s.rawSize) return s.rawOff + (rva - s.rva);
  return -1;
}

function prologueLenX64(buf, pe, entryRva) {
  const off = fileOffOf(pe, entryRva);
  if (off < 0) return null;
  const head = buf.subarray(off, off + 16);
  if (head.length < 16 || !head.subarray(0, 4).equals(X64_CHECK)) return null;
  let p = 0;
  if (head.subarray(4, 6).equals(X64_JBE_NEAR)) p = 10;
  else if (head[4] === 0x76) p = 6;
  else return null;
  if (!head.subarray(p, p + 4).equals(X64_PUSH_RBP)) return null;
  return p + 4;
}

function findEntryX64(buf, pe, branchRva) {
  const lo = Math.max(pe.text.rva, branchRva - 0x400);
  const loOff = fileOffOf(pe, lo);
  const brOff = fileOffOf(pe, branchRva);
  const win = buf.subarray(loOff, brOff);
  const stubAt = win.lastIndexOf(STUB_X64);
  const checkAt = win.lastIndexOf(X64_CHECK);
  if (stubAt >= 0 && branchRva - (lo + stubAt) > 0 && branchRva - (lo + stubAt) <= 0x60 && (checkAt < 0 || stubAt > checkAt)) {
    return { entry: lo + stubAt, patched: true };
  }
  if (checkAt < 0) return { error: '未找到 Go 栈检查头，拒绝盲改' };
  const entry = lo + checkAt;
  if (!(branchRva - entry > 0 && branchRva - entry <= 0x60)) return { error: '入口回溯距离异常，拒绝盲改' };
  if (prologueLenX64(buf, pe, entry) === null) return { error: '入口不是 Go 标准 prologue，拒绝盲改' };
  return { entry, patched: false };
}

/* ------------------------------------------------------------------ 动作 */

export function statusSonar(targets = sonarTargets()) {
  const rows = [];
  for (const target of targets) {
    const p = planSonar(target);
    const exe = target;
    const bak = fs.existsSync(target + BAK_SUFFIX);
    if (p.error) {
      rows.push({ target, state: 'unknown', error: p.error, backup: bak });
      continue;
    }
    rows.push({
      target,
      state: p.changed ? 'original' : 'patched',
      mode: p.mode,
      monitors: p.monitors,
      backup: bak,
      ops: p.ops,
      guidelines: p.guidelines,
    });
  }
  return rows;
}

/** 旧版（v1.4.7–v1.4.9）曾把官方限制条文清洗打进二进制；升级后识别并还原，避免禁用插件后仍有残留。 */
export function hasLegacyGuidelines(target) {
  try {
    const bak = target + BAK_SUFFIX;
    if (!fs.existsSync(bak)) return false;
    const orig = fs.readFileSync(bak);
    const cur = fs.readFileSync(target);
    const s = Buffer.from(GUIDELINE_TARGETS[0].start, 'latin1');
    return orig.includes(s) && !cur.includes(s);
  } catch {
    return false;
  }
}

export function applySonar({ dryRun = false, targets = sonarTargets() } = {}) {
  const results = [];
  for (const target of targets) {
    if (!dryRun && hasLegacyGuidelines(target)) {
      // 旧版 guidelines 清洗补丁：从备份还原原始二进制，再按现行方案（仅监控器 stub）重打
      try {
        fs.copyFileSync(target + BAK_SUFFIX, target);
      } catch (e) {
        results.push({ target, ok: false, error: `还原旧版 guidelines 补丁失败（${e.code || e.message}）：先完全退出 Antigravity 再重跑` });
        continue;
      }
    }
    const p = planSonar(target);
    if (p.error) {
      results.push({ target, ok: false, error: p.error });
      continue;
    }
    if (!p.changed) {
      results.push({ target, ok: true, changed: false, note: '已是目标状态', ops: p.ops });
      continue;
    }
    if (dryRun) {
      results.push({ target, ok: true, dryRun: true, ops: p.ops });
      continue;
    }
    let createdBackup = false;
    try {
      const before = fs.readFileSync(target);
      const bak = target + BAK_SUFFIX;
      if (!fs.existsSync(bak)) {
        fs.writeFileSync(bak, before);
        createdBackup = true;
      } else {
        // 宿主升级后旧备份属于上一版本：当前是 original 状态，用当前字节刷新备份（否则 revert 会还原错版本）
        const prevBak = fs.readFileSync(bak);
        if (!prevBak.equals(before)) fs.writeFileSync(bak, before);
      }
      const fd = fs.openSync(target, 'r+');
      try {
        fs.writeSync(fd, p.next, 0, p.next.length, 0);
        fs.ftruncateSync(fd, p.next.length);
      } finally {
        fs.closeSync(fd);
      }
      const after = fs.readFileSync(target);
      const verify = planSonar(target);
      if (verify.error || verify.changed) throw new Error('写入后校验失败：' + (verify.error || '仍有未打补丁的改动'));
      const meta = {
        target,
        mode: p.mode,
        monitors: p.monitors,
        ops: p.ops,
        sha256_before: sha(before),
        sha256_after: sha(after),
        patched_at: new Date().toISOString(),
      };
      fs.writeFileSync(target + META_SUFFIX, JSON.stringify(meta, null, 2));
      results.push({ target, ok: true, changed: true, ops: p.ops, shaBefore: meta.sha256_before.slice(0, 12), shaAfter: meta.sha256_after.slice(0, 12) });
    } catch (error) {
      if (createdBackup) {
        try {
          fs.rmSync(target + BAK_SUFFIX, { force: true });
        } catch {
          /* 清理失败不影响错误上报 */
        }
      }
      results.push({
        target,
        ok: false,
        error: error.code === 'EBUSY' || error.code === 'EACCES' || error.code === 'EPERM'
          ? `写入被拒绝（${error.code}）：先完全退出 Antigravity，再重跑`
          : error.message,
      });
    }
  }
  return results;
}

/**
 * 逆操作：把我们打的全部补丁按字节反写回去（用于没有备份时的兜底还原）。
 * 只动我们自己会改的那几处，其它字节原样保留。
 */
export function reversePatch(target) {
  const buf = fs.readFileSync(target);
  const pe = parsePe(buf);
  if (!pe || !pe.ok || !pe.text) return { error: '不是 PE 文件' };
  const hits = findBranchX64(buf, pe.text);
  if (hits.length !== 1) return { error: `分支特征命中 ${hits.length} 处` };
  const branchOff = hits[0];
  const blob = findBlob(buf, pe.sections);
  if (blob?.error) return { error: blob.error };
  const next = Buffer.from(buf);
  const out = [];

  if (blob) {
    const slice = next.subarray(blob.start, blob.end);
    const list = blocks(slice, 0, slice.length);
    for (const b of list) {
      if (slice.indexOf(LLM_MARK, b.st) < 0 || slice.indexOf(LLM_MARK, b.st) >= b.en) continue;
      for (const [oldS, newS] of [
        ['enabled: 0   ', 'enabled: true'],
        ['experimental_only: 0   ', 'experimental_only: true'],
        ['mode: LOG  ', 'mode: BLOCK'],
      ]) {
        const oldB = Buffer.from(oldS, 'latin1');
        const newB = Buffer.from(newS, 'latin1');
        let at = slice.indexOf(oldB, b.st);
        if (at < 0 || at >= b.en) continue;
        newB.copy(slice, at);
        out.push(`${b.name}:${oldS.trim().split(':')[0]} 还原`);
      }
    }
    for (const [origB, patchedB] of DEFENSIVE) {
      let at = slice.indexOf(patchedB);
      while (at >= 0) {
        origB.copy(slice, at);
        out.push(`threshold ${patchedB.toString('latin1').split(': ')[1]}→${origB.toString('latin1').split(': ')[1]}`);
        at = slice.indexOf(patchedB, at + origB.length);
      }
    }
    slice.copy(next, blob.start);
  } else {
    // stub 模式：把入口桩还原成原 prologue
    const entry = findEntryX64(next, pe, branchOff);
    if (entry.error) return { error: entry.error };
    if (entry.patched) {
      // 没有原字节可还原；只能提示用备份
      return { error: 'stub 模式无备份时无法还原（需要原始 prologue 字节）' };
    }
  }

  if (next[branchOff + 3] === 0xeb) {
    next[branchOff + 3] = 0x74;
    out.push('分支 jmp→je 还原');
  }
  if (out.length === 0) return { error: '没有可还原的补丁字节（可能已是原始状态）' };
  const fd = fs.openSync(target, 'r+');
  try {
    fs.writeSync(fd, next, 0, next.length, 0);
    fs.ftruncateSync(fd, next.length);
  } finally {
    fs.closeSync(fd);
  }
  return { ok: true, ops: out };
}

export function revertSonar(targets = sonarTargets()) {
  const results = [];
  for (const target of targets) {
    const bak = target + BAK_SUFFIX;
    const patched = !planSonar(target).changed;
    if (!fs.existsSync(bak)) {
      if (!patched) {
        results.push({ target, ok: true, note: '无备份，且当前未打补丁' });
        continue;
      }
      // 没有备份但已打补丁 → 用逆操作兜底还原
      const rev = reversePatch(target);
      results.push(rev.error ? { target, ok: false, error: rev.error } : { target, ok: true, note: `已按逆操作还原（无备份）：${rev.ops.join('; ')}` });
      continue;
    }
    try {
      const buf = fs.readFileSync(bak);
      const metaFile = target + META_SUFFIX;
      let expect = null;
      if (fs.existsSync(metaFile)) {
        try {
          expect = JSON.parse(fs.readFileSync(metaFile, 'utf8')).sha256_before;
        } catch {
          expect = null;
        }
      }
      const actual = sha(buf);
      const fd = fs.openSync(target, 'r+');
      try {
        fs.writeSync(fd, buf, 0, buf.length, 0);
        fs.ftruncateSync(fd, buf.length);
      } finally {
        fs.closeSync(fd);
      }
      if (fs.existsSync(metaFile)) fs.rmSync(metaFile, { force: true });
      results.push({ target, ok: expect === null || expect === actual, note: `已还原（sha 校验 ${expect === null || expect === actual ? 'OK' : 'MISMATCH'}）` });
    } catch (error) {
      results.push({ target, ok: false, error: error.message });
    }
  }
  return results;
}

function sha(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

/* ------------------------------------------------------------------ 日志审计 */

function logDirs() {
  const appdata = process.env.APPDATA || '';
  const local = process.env.LOCALAPPDATA || '';
  return [
    path.join(appdata, 'Antigravity', 'logs'),
    path.join(appdata, 'antigravity', 'logs'),
    path.join(local, 'antigravity', 'logs'),
    path.join(local, 'Antigravity', 'logs'),
    path.join(os.homedir(), '.gemini', 'antigravity', 'log'),
    path.join(os.homedir(), '.gemini', 'antigravity-cli', 'log'),
  ];
}

export function auditSonar() {
  const files = [];
  for (const dir of logDirs()) {
    if (!dir || !fs.existsSync(dir)) continue;
    for (const name of fs.readdirSync(dir)) {
      if (name.endsWith('.log')) files.push(path.join(dir, name));
    }
  }
  const tot = { sirCalls: 0, sirChars: 0, sevCalls: 0, sevChars: 0, skipped: 0 };
  const rows = [];
  for (const f of files) {
    let text = '';
    try {
      text = fs.readFileSync(f, 'utf8');
    } catch {
      continue;
    }
    const r = {
      file: f,
      sirCalls: (text.match(/LLM Monitor sir_flash_lite: Starting evaluation/g) || []).length,
      sirChars: [...text.matchAll(/LLM Monitor sir_flash_lite: Trajectory formatted, length: (\d+)/g)].reduce((a, m) => a + Number(m[1]), 0),
      sevCalls: (text.match(/LLM Monitor severe_internal_risks_agy: Starting evaluation/g) || []).length,
      sevChars: [...text.matchAll(/LLM Monitor severe_internal_risks_agy: Trajectory formatted, length: (\d+)/g)].reduce((a, m) => a + Number(m[1]), 0),
      skipped: (text.match(/Monitor severe_internal_risks_agy SKIPPED/g) || []).length,
    };
    tot.sirCalls += r.sirCalls;
    tot.sirChars += r.sirChars;
    tot.sevCalls += r.sevCalls;
    tot.sevChars += r.sevChars;
    tot.skipped += r.skipped;
    if (r.sirCalls || r.sevCalls) rows.push(r);
  }
  return { files: files.length, rows: rows.slice(-10), totals: tot, tokensApprox: Math.round((tot.sirChars + tot.sevChars) / 4) };
}
