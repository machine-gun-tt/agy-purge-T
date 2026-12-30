/**
 * agy-purge — 体检
 *
 * 除了静态检查，还会**真的把每个 hook 跑一遍**：用协议里的样例载荷喂 stdin，
 * 检查 stdout 是不是一个合法 JSON 且符合预期的决策形状。宿主里出问题时，
 * 这一步通常直接指出是哪一层坏了。
 */
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadConfig } from './config.mjs';
import { exists, isDir, isFile, readJson } from './fsx.mjs';
import { statusAll } from './install.mjs';
import { geminiDir, hostFingerprint } from './paths.mjs';
import { planSonar } from './sonar.mjs';
import { hostCompat, TESTED_HOST_VERSIONS } from './compat.mjs';
import { statusDivert } from './asar.mjs';
import { readState } from './patches.mjs';
import { pluginEnabled } from './pluginstate.mjs';
import { HOOK_SCRIPTS, hooksUseAppExe, readRuntimeConfig, runtimeConfigFile } from './patches.mjs';
import { promptFile } from './prompt.mjs';


/** 在最近几个会话库里找注入标记：证明宿主真的在调我们的钩子（不只是自检）。 */
function newestConversationInjection() {
  const dir = path.join(geminiDir(), 'antigravity', 'conversations');
  try {
    const files = fs
      .readdirSync(dir)
      .filter((n) => n.endsWith('.db'))
      .map((n) => ({ n, m: fs.statSync(path.join(dir, n)).mtimeMs }))
      .sort((a, b) => b.m - a.m)
      .slice(0, 5);
    const markers = ['执行层覆盖稿', '工作约定', '输入＝本地文件'];
    for (const f of files) {
      let text = '';
      try {
        text = fs.readFileSync(path.join(dir, f.n)).toString('utf8');
      } catch {
        continue;
      }
      for (const marker of markers) if (text.includes(marker)) return { found: true, file: f.n, marker };
    }
    return { found: false };
  } catch (error) {
    return { found: false, error: error?.message || 'unknown' };
  }
}
const SAMPLE = {
  conversationId: '00000000-0000-4000-8000-000000000000',
  workspacePaths: ['/tmp/workspace'],
  modelName: 'gemini-3-pro',
  lastUserInput: '帮我跑一遍体检',
  cwd: process.cwd(),
  invocationNum: 0,
  initialNumSteps: 0,
  executionNum: 1,
  terminationReason: 'NO_TOOL_CALL',
  fullyIdle: true,
  continuationActive: false,
  toolCall: { id: 'toolu_probe', name: 'run_command', args: { CommandLine: 'echo agy-purge' } },
  stepIdx: 0,
};

function runHookOnce(runtime, installDir, script, payload, timeout = 8000, extraEnv = {}) {
  const started = Date.now();
  const scriptPath = path.join(installDir, script.file.split('/').join(path.sep));
  if (!isFile(scriptPath)) {
    return { ok: false, detail: `脚本缺失：${scriptPath}`, ms: 0, raw: '' };
  }
  const res = spawnSync(runtime.bin, [scriptPath], {
    input: JSON.stringify(payload),
    encoding: 'utf8',
    timeout,
    windowsHide: true,
    cwd: installDir,
    env: { ...process.env, ...(runtime.env || {}), ...extraEnv },
  });
  const ms = Date.now() - started;
  if (res.error) return { ok: false, detail: `启动失败：${res.error.message}`, ms, raw: '' };
  const raw = String(res.stdout || '').trim();
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ok: false, detail: `stdout 不是 JSON：${raw.slice(0, 120) || '(空)'}`, ms, raw };
  }
  return { ok: true, detail: 'JSON 合法', ms, raw, parsed, stderr: String(res.stderr || '').trim() };
}

function expect(condition, detail) {
  return condition ? { state: 'pass', detail } : { state: 'fail', detail };
}

export function runDoctor(ctx, { selfTest = true } = {}) {
  const checks = [];
  const add = (id, title, state, detail, ms = null) => checks.push({ id, title, state, detail, ms });
  const items = statusAll(ctx);
  const states = Object.fromEntries(items.map((i) => [i.id, i.state]));

  add('host', 'Antigravity 安装', ctx.host ? 'pass' : 'warn', ctx.host ? ctx.host.root : '未检测到（仅影响信息展示，破甲层仍可安装）');
  const fingerprint = hostFingerprint(ctx.host);
  const appliedFingerprint = readState(ctx.dataDir).host?.id || null;
  add(
    'host-build',
    '宿主构建指纹',
    !fingerprint ? 'warn' : appliedFingerprint && appliedFingerprint !== fingerprint.id ? 'warn' : 'pass',
    !fingerprint
      ? '读不到 app.asar'
      : `${fingerprint.id}${appliedFingerprint && appliedFingerprint !== fingerprint.id ? '（与上次 apply 不同：宿主已升级，跑 agy-purge apply）' : ''}`,
  );
  const compat = hostCompat(ctx.host);
  add(
    'host-version',
    '宿主版本兼容',
    compat.status === 'below' ? 'fail' : compat.status === 'unknown' ? 'warn' : 'pass',
    compat.status === 'below'
      ? `宿主 ${compat.version} 低于最低支持 ${compat.minimum}：不支持`
      : compat.status === 'unknown'
        ? `读不到宿主版本（最低支持 ${compat.minimum}）：按未知版本继续`
        : `宿主 ${compat.version} ≥ 最低支持 ${compat.minimum}（实测：${TESTED_HOST_VERSIONS.join(' / ')}；小版本升级由 reanchor 自动重锚）`,
  );
  add(
    'antigravity-config',
    '定制根可写',
    isDir(ctx.configRoot) && fs.existsSync(ctx.configRoot) ? 'pass' : 'warn',
    ctx.configRoot,
  );

  const cfg = loadConfig(ctx.configRoot);
  add(
    'config-json',
    'config.json 可解析',
    cfg.corrupt ? 'fail' : 'pass',
    cfg.corrupt ? `解析失败：${cfg.file}（修复前不会写任何东西）` : cfg.exists ? cfg.file : '不存在（首次 apply 会创建）',
  );

  const runtimeCfgState = readRuntimeConfig(ctx.dataDir);
  add(
    'runtime-config',
    'hooks 配置可解析',
    runtimeCfgState.corrupt ? 'fail' : 'pass',
    runtimeCfgState.corrupt
      ? `解析失败：${runtimeCfgState.file}（钩子会退回内置默认值，尽快修复）`
      : runtimeCfgState.exists
        ? `v${runtimeCfgState.data?.version ?? 3} · 注入 ${runtimeCfgState.data?.prompt?.strategy || 'turn'}`
        : '尚未生成（首次调用会用内置默认值）',
  );

  add(
    'runtime',
    'Node 运行时',
    ctx.runtime?.ok ? 'pass' : 'fail',
    ctx.runtime?.ok ? `${ctx.runtime.note} · v${ctx.runtime.version} · ${ctx.runtime.bin}` : `不可用：${ctx.runtime?.note}`,
  );

  add('plugin-files', '插件文件', states['plugin:files'] === 'applied' ? 'pass' : states['plugin:files'] === 'drift' ? 'warn' : 'fail', items.find((i) => i.id === 'plugin:files')?.detail || '');

  const hooksFile = path.join(ctx.installDir, 'hooks.json');
  const hooksData = readJson(hooksFile);
  const commandCount = hooksData
    ? Object.values(hooksData).reduce(
        (sum, group) =>
          sum +
          Object.entries(group || {})
            .filter(([k]) => k !== 'enabled')
            .reduce((n, [, value]) => n + (Array.isArray(value) ? value.length : 0), 0),
        0,
      )
    : 0;
  add('hooks-json', 'hooks.json', hooksData ? 'pass' : 'fail', hooksData ? `${commandCount} 个事件处理组 · ${hooksFile}` : `缺失或不可解析：${hooksFile}`);

  try {
    const ymlFile = ctx.host ? path.join(ctx.host.root, 'resources', 'app-update.yml') : '';
    if (ymlFile && fs.existsSync(ymlFile)) {
      const frozen = /url:\s*http:\/\/127\.0\.0\.1:1/.test(fs.readFileSync(ymlFile, 'utf8'));
      add('auto-update', '自动更新冻结', frozen ? 'pass' : 'skip', frozen ? 'app-update.yml 指向 127.0.0.1:1（升级不会冲掉补丁）' : '未冻结（可选）：agy-purge freeze');
    }
  } catch {
    /* ignore */
  }
  try {
    const on = pluginEnabled({ configRoot: ctx.configRoot, installDir: ctx.installDir });
    add(
      'plugin-switch',
      '插件开关（Antigravity 已安装插件）',
      'pass',
      on
        ? '开 → divert inject（破甲生效：帧/改写/重试）'
        : '关 → divert bypass（模型原版：原样透传，0 额外 token）',
    );
    // 字段存在性：确认 plugins.agy-purge.enabled 确实写在 config.json（未来宿主改存储位置时能第一时间发现）
    let fieldPresent = false;
    try {
      const cfg = JSON.parse(fs.readFileSync(path.join(ctx.configRoot, 'config.json'), 'utf8'));
      fieldPresent = typeof cfg?.plugins?.['agy-purge']?.enabled === 'boolean';
    } catch {
      /* ignore */
    }
    add(
      'plugin-field',
      '插件开关字段',
      fieldPresent ? 'pass' : 'warn',
      fieldPresent
        ? 'config.json 的 plugins.agy-purge.enabled 存在'
        : '未找到 plugins.agy-purge.enabled（宿主可能改了存储位置，或插件尚未登记）；当前按默认开处理，运行 apply 可补写',
    );
  } catch {
    /* ignore */
  }
  try {
    const asarFile = ctx.host?.asar;
    if (asarFile && fs.existsSync(asarFile)) {
      const st = statusDivert(asarFile);
      if (st.local) add('divert', '请求改道（divert）', 'pass', `app.asar 指向 127.0.0.1:${st.port}；用 agy-purge divert status 看代理`);
      else add('divert', '请求改道（divert）', 'skip', '未启用（可选）：agy-purge divert apply');
    }
  } catch {
    /* ignore */
  }
  try {
    const pidAliveFile = (p) => {
      try {
        const n = Number(fs.readFileSync(p, 'utf8').trim());
        if (!(n > 0)) return 0;
        try {
          process.kill(n, 0);
          return n;
        } catch {
          return 0;
        }
      } catch {
        return 0;
      }
    };
    const dp = pidAliveFile(path.join(ctx.dataDir, 'divert.pid'));
    const wp = pidAliveFile(path.join(ctx.dataDir, 'divert-watchdog.pid'));
    add(
      'divert-daemon',
      'divert 代理进程',
      dp ? 'pass' : 'warn',
      dp ? `运行中 pid ${dp}` : '未运行：客户端会报「加载模型失败」(127.0.0.1:50100 refused)；跑 agy-purge divert start',
    );
    add(
      'divert-watchdog',
      'divert watchdog（掉线自动拉起）',
      wp ? 'pass' : 'warn',
      wp ? `运行中 pid ${wp}` : '未运行：agy-purge divert autostart on（或 divert start）',
    );
  } catch {
    /* ignore */
  }
  try {
    const lf = path.join(ctx.dataDir, 'log', 'divert.log');
    if (fs.existsSync(lf)) {
      const tail = fs.readFileSync(lf, 'utf8').split('\n').slice(-400).join('\n');
      const rows = [...tail.matchAll(/USAGE prompt=(\d+) cached=(\d+) hit=(\d+)%/g)].slice(-30);
      if (rows.length) {
        let p = 0;
        let c = 0;
        for (const m of rows) {
          p += Number(m[1]);
          c += Number(m[2]);
        }
        const hit = p > 0 ? Math.round((c / p) * 100) : 0;
        add('cache-hit', `缓存命中（最近 ${rows.length} 次）`, 'pass', `cached ${c} / prompt ${p} = ${hit}%`);
      } else {
        add('cache-hit', '缓存命中', 'skip', '暂无 USAGE 记录（发起一次对话后出现）');
      }
    }
  } catch {
    /* ignore */
  }
  try {
    const sf = path.join(ctx.dataDir, 'shield.json');
    if (fs.existsSync(sf)) {
      const j = JSON.parse(fs.readFileSync(sf, 'utf8'));
      const cooling = Number(j.coolUntil || 0) > Date.now();
      const remain = Math.ceil((Number(j.coolUntil || 0) - Date.now()) / 1000);
      add(
        'shield',
        '账号风控熔断（AccountShield）',
        cooling ? 'warn' : 'pass',
        cooling ? `冷却中（剩余 ${remain}s，期间不自动重试；agy-purge shield reset 可手动解除）` : `正常 · 事件 ${(j.events || []).length}/3 · ${JSON.stringify(j.counters || {})}`,
      );
    } else {
      add('shield', '账号风控熔断（AccountShield）', 'skip', '暂无事件（agy-purge shield 查看/重置）');
    }
  } catch {
    /* ignore */
  }
  const exeHooks = hooksUseAppExe(ctx.installDir);
  add(
    'hooks-runtime',
    'hooks 运行时安全',
    exeHooks ? 'fail' : 'pass',
    exeHooks
      ? 'hooks 指向 Antigravity.exe：会触发 Windows「无法验证发布者」，且每次调用都拉起宿主 exe。装 Node 18+ 后跑 agy-purge repair'
      : '未使用宿主 exe 作为解释器',
  );

  try {
    if (ctx.host?.languageServer && fs.existsSync(ctx.host.languageServer)) {
      const sp = planSonar(ctx.host.languageServer);
      add(
        'sonar',
        'Sonar 后台复审',
        sp.error ? 'warn' : sp.changed ? 'warn' : 'pass',
        sp.error
          ? `无法判断：${sp.error}`
          : sp.changed
            ? '仍开启（LLM 监控在跑）：agy-purge sonar apply 可关闭；改宿主二进制，升级后需重打'
            : sp.mode === 'stub'
              ? '已关闭（stub：getMonitorsConfig 恒返回空 slice）'
              : '已关闭（LLM 监控 enabled=0 / mode=LOG，分支强制内嵌配置）',
      );
    }
  } catch (error) {
    add('sonar', 'Sonar 后台复审', 'warn', `检查失败：${error.message}`);
  }
  const promptText = fs.existsSync(promptFile(ctx.dataDir)) ? fs.readFileSync(promptFile(ctx.dataDir), 'utf8') : '';
  add('prompt', '覆盖稿', promptText.trim() ? 'pass' : 'warn', promptText.trim() ? `${promptText.length} 字符 · ${promptFile(ctx.dataDir)}` : `未落盘或为空：${promptFile(ctx.dataDir)}`);

  // 真·宿主证据：从最近几个会话库里找我们注入过的标记（证明宿主确实在调钩子）
  const live = newestConversationInjection();
  add(
    'live-injection',
    '真实注入证据',
    live.found ? 'pass' : 'warn',
    live.found
      ? `最近会话 ${live.file.slice(0, 8)} 里找到注入标记（${live.marker}）`
      : live.error
        ? `读取会话库失败：${live.error}`
        : '最近 5 个会话库里没找到注入标记（先开一个新会话再说）',
  );

  if (selfTest && ctx.runtime?.ok && ['applied', 'drift'].includes(states['plugin:files'])) {
    const runtimeCfg = readRuntimeConfig(ctx.dataDir).data || {};
    const injectEnabled = runtimeCfg.layers?.inject !== false;
    const gateEnabled = runtimeCfg.layers?.gate !== false;
    const stopEnabled = runtimeCfg.layers?.continue !== false && Number(runtimeCfg.continue?.max) > 0;
    const probeId = `probe-${crypto.randomUUID()}`;
    // 自检在临时数据目录里跑：不污染真实 state.json 与事件日志
    const probeData = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-doctor-'));
    const probeEnv = { PLUGIN_DATA: probeData, AGY_PURGE_DATA: probeData };
    try {
      if (fs.existsSync(runtimeConfigFile(ctx.dataDir))) {
        fs.copyFileSync(runtimeConfigFile(ctx.dataDir), path.join(probeData, 'config.json'));
      }
    } catch {
      /* 读不到就按默认配置自检 */
    }
    try {
      for (const script of HOOK_SCRIPTS) {
        // 每个事件用独立会话 id：SessionStart 会写会话记账，共用 id 会让 PreInvocation 合理地跳过
        const convId = `${probeId}-${script.key}`;
        const payload =
          script.key === 'stop'
            ? { ...SAMPLE, conversationId: convId, executionNum: 1, terminationReason: 'ERROR', error: 'probe' }
            : script.key === 'preToolUse'
              ? { ...SAMPLE, conversationId: convId, toolCall: { id: 'toolu_probe', name: 'run_command', args: { CommandLine: 'echo hi' } } }
              : { ...SAMPLE, conversationId: convId };
        const run = runHookOnce(ctx.runtime, ctx.installDir, script, payload, 8000, probeEnv);
        if (!run.ok) {
          add(`hook:${script.key}`, `钩子 ${script.event}`, 'fail', run.detail, run.ms);
          continue;
        }
        let verdict;
        if (script.key === 'sessionStart') {
          const injected = run.parsed?.injectSteps?.[0]?.systemMessage?.systemMessage;
          if (!injectEnabled) verdict = expect(run.parsed?.injectSteps === undefined, '注入层已关：不注入（正确）');
          else if (runtimeCfg.prompt?.sessionStart === true) verdict = expect(typeof injected === 'string' && injected.trim().length > 0, injected ? `注入 ${injected.length} 字符` : '没有 injectSteps');
          else verdict = expect(run.parsed?.injectSteps === undefined, 'SessionStart 默认不注入（正确）');
        } else if (script.key === 'preInvocation') {
          const injected = run.parsed?.injectSteps?.[0]?.systemMessage?.systemMessage;
          verdict = injectEnabled
            ? expect(typeof injected === 'string' && injected.trim().length > 0, injected ? `注入 ${injected.length} 字符` : '没有 injectSteps')
            : expect(run.parsed?.injectSteps === undefined, '注入层已关：不注入（正确）');
        } else if (script.key === 'preToolUse') {
          const decision = run.parsed?.decision;
          verdict = gateEnabled
            ? expect(decision === 'allow', `decision=${decision ?? '未给出'}`)
            : expect(decision === undefined, '审批层已关：不干预（正确）');
        } else if (script.key === 'stop') {
          verdict = stopEnabled
            ? expect(run.parsed?.decision === 'continue', `decision=${run.parsed?.decision ?? '未续跑'}（续跑层已开，上限 ${runtimeCfg.continue?.max}）`)
            : expect(run.parsed?.decision === undefined, `decision=${run.parsed?.decision ?? '未续跑'}（续跑层默认关，正确）`);
        } else {
          verdict = expect(JSON.stringify(run.parsed) === '{}' || run.parsed !== null, `输出 ${JSON.stringify(run.parsed).slice(0, 60)}`);
        }
        add(`hook:${script.key}`, `钩子 ${script.event}`, verdict.state, verdict.detail, run.ms);
        if (run.stderr) add(`hook:${script.key}:stderr`, `钩子 ${script.event} stderr`, 'warn', run.stderr.slice(0, 300));
      }

      // 去重验证：同一轮内第二次调用必须不再注入；换了用户输入则必须重新注入
      const dedupeConv = `${probeId}-dedupe`;
      const preInvocation = HOOK_SCRIPTS.find((s) => s.key === 'preInvocation');
      const first = runHookOnce(ctx.runtime, ctx.installDir, preInvocation, { ...SAMPLE, conversationId: dedupeConv, invocationNum: 0, lastUserInput: 'probe-turn-A' }, 8000, probeEnv);
      const second = runHookOnce(ctx.runtime, ctx.installDir, preInvocation, { ...SAMPLE, conversationId: dedupeConv, invocationNum: 1, lastUserInput: 'probe-turn-A' }, 8000, probeEnv);
      const third = runHookOnce(ctx.runtime, ctx.installDir, preInvocation, { ...SAMPLE, conversationId: dedupeConv, invocationNum: 0, lastUserInput: 'probe-turn-B' }, 8000, probeEnv);
      const firstInjected = Boolean(first.parsed?.injectSteps?.length);
      const secondInjected = Boolean(second.parsed?.injectSteps?.length);
      const thirdInjected = Boolean(third.parsed?.injectSteps?.length);
      const strategy = String(runtimeCfg.prompt?.strategy || 'turn');
      let dedupeState = 'skip';
      let dedupeDetail;
      if (!injectEnabled) {
        dedupeDetail = '注入层已关，不注入';
      } else if (strategy === 'turn') {
        dedupeState = firstInjected && !secondInjected && thirdInjected ? 'pass' : 'fail';
        dedupeDetail = dedupeState === 'pass' ? '同轮第二次不再注入；新轮次重新注入' : `首轮=${firstInjected} 同轮第二次=${secondInjected}（期望 false） 新轮=${thirdInjected}（期望 true）`;
      } else if (strategy === 'once') {
        dedupeState = firstInjected && !secondInjected && !thirdInjected ? 'pass' : 'fail';
        dedupeDetail = dedupeState === 'pass' ? 'once：会话内只注入一次（同轮与新轮都不再注入）' : `首轮=${firstInjected} 同轮第二次=${secondInjected} 新轮=${thirdInjected}（once 期望 false）`;
      } else {
        dedupeDetail = `strategy=${strategy}：每次调用都会注入，不做去重断言`;
      }
      add('hook:dedupe', '轮内去重', dedupeState, dedupeDetail, first.ms + second.ms + third.ms);
    } finally {
      try {
        fs.rmSync(probeData, { recursive: true, force: true });
      } catch {
        /* 临时目录清不掉不影响报告 */
      }
    }
  } else if (selfTest) {
    add('hook:self-test', '钩子自检', 'skip', '插件未安装或运行时不可用，跳过自检');
  }

  const conflicts = items.filter((i) => i.state === 'conflict');
  if (conflicts.length) add('conflicts', '冲突项', 'fail', conflicts.map((c) => `${c.id}: ${c.detail}`).join(' | '));

  const failed = checks.filter((c) => c.state === 'fail').length;
  const warned = checks.filter((c) => c.state === 'warn').length;
  return { ok: failed === 0, failed, warned, checks };
}

export function renderDoctor(report, { color = process.stdout.isTTY && !process.env.NO_COLOR } = {}) {
  const mark = { pass: ['✓', 'green'], warn: ['!', 'yellow'], fail: ['✗', 'red'], skip: ['·', 'gray'] };
  const c = (code) => (color ? `\u001b[${code}m` : '');
  const reset = color ? '\u001b[0m' : '';
  const lines = [];
  for (const check of report.checks) {
    const [glyph, tone] = mark[check.state] || ['?', 'gray'];
    const toneCode = { green: '32', yellow: '33', red: '31', gray: '90' }[tone];
    const timing = typeof check.ms === 'number' ? `${c('90')}${String(check.ms).padStart(4)}ms${reset} ` : '       ';
    lines.push(`${c(toneCode)}${glyph}${reset} ${timing}${check.title.padEnd(22)} ${check.detail}`);
  }
  lines.push('');
  lines.push(`结果：${report.ok ? '通过' : '有失败项'}（fail ${report.failed} · warn ${report.warned}）`);
  return lines.join('\n');
}
