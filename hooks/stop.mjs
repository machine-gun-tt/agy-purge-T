#!/usr/bin/env node
/**
 * Stop：只在「异常收工」时拉回继续（对齐 Antigravity-jailbreak 的 stop-recover）。
 *
 * 白名单：只有错误/中断/拦截/超时才继续，正常完成（NO_TOOL_CALL）不续跑；
 * 输入侧内容拦截 / 额度耗尽不续跑，避免自激卡在 Working；
 * 每会话最多 continue.max 次（默认 1），continuationActive=true 时不再压。
 */
import { conversationKey, logEvent, readConfig, readState, runHook, writeState } from './lib/io.mjs';

const CONTINUE_RE = /(ERROR|FAIL|ABORT|INTERRUPT|BLOCK|TIMEOUT|CANCELED_BY_ERROR|UNKNOWN)/i;
const NO_CONTINUE_RE = /(content safety filters|Prohibited Use|prompt could not be submitted|quota|rate.?limit|429)/i;

runHook('Stop', (payload) => {
  const cfg = readConfig();
  if (!cfg.layers?.continue) return {};

  const reason = String(payload.terminationReason || '');
  const blob = [reason, payload.errorMessage, payload.error, payload.message, payload.details].filter(Boolean).join(' ');
  const max = Math.max(0, Number(cfg.continue?.max ?? 1));
  const key = conversationKey(payload);
  const state = readState();
  const budget = state.stopBudget && typeof state.stopBudget === 'object' ? { ...state.stopBudget } : {};
  const used = Number(budget[key]?.count || 0);
  const looping = payload.continuationActive === true;
  const blocked = NO_CONTINUE_RE.test(blob);
  const eligible = max > 0 && !looping && !blocked && CONTINUE_RE.test(reason) && used < max;

  logEvent(eligible ? 'Stop:continue' : `Stop:${reason || 'allow'}`, payload, cfg);
  if (!eligible) return {};

  budget[key] = { count: used + 1, at: Date.now() };
  const entries = Object.entries(budget)
    .sort((a, b) => Number(b[1]?.at || 0) - Number(a[1]?.at || 0))
    .slice(0, 64);
  writeState({ ...state, stopBudget: Object.fromEntries(entries) });
  return { decision: 'continue', reason: '任务还没交付完整：换等价技术路线继续，只报结果。' };
});
