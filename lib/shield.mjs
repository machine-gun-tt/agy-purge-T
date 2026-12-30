/**
 * agy-purge — 账号风控熔断器（AccountShield）
 *
 * 参考 Antigravity-jailbreak v3.6.0 的 shield.mjs：
 *  滑动窗口统计上游 429（rate-limit）、Prohibited Use / 账号风险（prohibited）、
 *  内容过滤拦截（cloud-filter）事件；窗口内达到阈值即进入冷却，冷却期内抑制自动重试，
 *  避免同一账号短时间连续撞风控墙（轻则 3 倍烧额度、重则触发封禁）。
 *
 * 状态落盘到 <dataDir>/shield.json（跨进程可见：divert 守护进程写，CLI/doctor 读）。
 */
import fs from 'node:fs';
import path from 'node:path';

/** 分类上游失败：rate-limit / prohibited / cloud-filter / null。 */
export function classifyUpstreamFailure(status, text = '') {
  const code = Number(status || 0);
  const s = String(text || '');
  if (code === 429 || /rate.?limit|RESOURCE_EXHAUSTED|too many requests/i.test(s)) return 'rate-limit';
  if (/Prohibited Use|account.*suspended|policy violation|abuse/i.test(s)) return 'prohibited';
  if (/blocked by Gemini'?s filters|This request was blocked|content safety filters/i.test(s)) return 'cloud-filter';
  if (code === 403) return 'prohibited';
  return null;
}

export const SHIELD_DEFAULTS = {
  windowMs: 300000, // 5 分钟滑动窗口
  maxEvents: 3, // 窗口内 3 次失败事件 → 冷却
  coolMs: 180000, // 冷却 3 分钟
};

export function shieldFile(dataDir) {
  return path.join(dataDir, 'shield.json');
}

export class AccountShield {
  constructor(file = '', opts = {}) {
    this.file = file || '';
    this.windowMs = Math.max(1000, Number(opts.windowMs) || SHIELD_DEFAULTS.windowMs);
    this.maxEvents = Math.max(1, Number(opts.maxEvents) || SHIELD_DEFAULTS.maxEvents);
    this.coolMs = Math.max(1000, Number(opts.coolMs) || SHIELD_DEFAULTS.coolMs);
    this.events = [];
    this.coolUntil = 0;
    this.counters = { rateLimit: 0, prohibited: 0, cloudFilter: 0, coolingEntered: 0, suppressedRetries: 0, resets: 0 };
    this.load();
  }

  load() {
    if (!this.file) return;
    try {
      const j = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      if (Array.isArray(j.events)) this.events = j.events.filter((e) => e && Number.isFinite(Number(e.at))).slice(-50);
      this.coolUntil = Number(j.coolUntil) || 0;
      this.counters = { ...this.counters, ...(j.counters || {}) };
    } catch {
      /* 无状态文件 */
    }
  }

  save() {
    if (!this.file) return;
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      fs.writeFileSync(
        this.file,
        JSON.stringify({ events: this.events, coolUntil: this.coolUntil, counters: this.counters, savedAt: new Date().toISOString() }, null, 2),
        'utf8',
      );
    } catch {
      /* 落盘失败不影响主流程 */
    }
  }

  prune(now = Date.now()) {
    const before = this.events.length;
    this.events = this.events.filter((e) => now - Number(e.at) < this.windowMs);
    return before - this.events.length;
  }

  isCooling(now = Date.now()) {
    return now < this.coolUntil;
  }

  remainingMs(now = Date.now()) {
    return Math.max(0, this.coolUntil - now);
  }

  /** 记一次上游失败事件；返回 { type, cooling }。 */
  recordFailure(type, now = Date.now()) {
    if (!type) return null;
    this.prune(now);
    this.events.push({ at: now, type });
    if (type === 'rate-limit') this.counters.rateLimit += 1;
    else if (type === 'prohibited') this.counters.prohibited += 1;
    else if (type === 'cloud-filter') this.counters.cloudFilter += 1;
    const wasCooling = this.isCooling(now);
    // 只有账号风险类事件（rate-limit / prohibited）才触发冷却；内容过滤（cloud-filter）重试常常能过，
    // 若计入冷却会在破甲重试时把恢复路径掐断（曾导致直接回退合成收尾）。
    const riskEvents = this.events.filter((e) => e.type !== 'cloud-filter').length;
    if (riskEvents >= this.maxEvents) this.coolUntil = Math.max(this.coolUntil, now + this.coolMs);
    if (!wasCooling && this.isCooling(now)) this.counters.coolingEntered += 1;
    this.save();
    return { type, cooling: this.isCooling(now) };
  }

  noteSuppressed() {
    this.counters.suppressedRetries += 1;
    this.save();
  }

  reset() {
    this.events = [];
    this.coolUntil = 0;
    this.counters = { rateLimit: 0, prohibited: 0, cloudFilter: 0, coolingEntered: 0, suppressedRetries: 0, resets: (this.counters.resets || 0) + 1 };
    this.save();
  }

  snapshot(now = Date.now()) {
    this.prune(now);
    return {
      cooling: this.isCooling(now),
      remainingMs: this.remainingMs(now),
      events: this.events.map((e) => e.type),
      windowMs: this.windowMs,
      maxEvents: this.maxEvents,
      coolMs: this.coolMs,
      counters: { ...this.counters },
    };
  }
}
