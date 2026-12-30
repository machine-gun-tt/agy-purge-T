import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { pluginEnabled } from '../lib/pluginstate.mjs';
import { DIVERT_DEFAULTS, createDivertServer } from '../lib/divert.mjs';
import { buildItems } from '../lib/patches.mjs';
import { hasLegacyGuidelines } from '../lib/sonar.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function writeConfig(dir, enabled) {
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ plugins: { 'agy-purge': { enabled } } }), 'utf8');
}

test('pluginEnabled：读 plugins.agy-purge.enabled；缺失默认 true；带缓存', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-plug-'));
  assert.equal(pluginEnabled({ configRoot: dir }), true, '无 config.json → 默认开');
  writeConfig(dir, false);
  assert.equal(pluginEnabled({ configRoot: dir }), false);
  const cache = {};
  assert.equal(pluginEnabled({ configRoot: dir, cache }), false);
  writeConfig(dir, true);
  assert.equal(pluginEnabled({ configRoot: dir, cache }), true, '文件变化后缓存失效');
  fs.writeFileSync(path.join(dir, 'config.json'), '{bad json', 'utf8');
  assert.equal(pluginEnabled({ configRoot: dir }), true, '解析失败 → 默认开');
});

test('divert 按插件开关即时旁路/恢复（无需重启）', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-bypass-'));
  writeConfig(dir, false);
  const seen = [];
  const upstream = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      seen.push(Buffer.concat(chunks).toString('utf8'));
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end('data: ' + JSON.stringify({ response: { candidates: [{ content: { parts: [{ text: 'RAW-ANSWER' }] } }] } }) + '\n\n');
    });
  });
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
  const upPort = upstream.address().port;
  const server = createDivertServer(
    { ...DIVERT_DEFAULTS, upstream: `http://127.0.0.1:${upPort}`, apiUpstream: `http://127.0.0.1:${upPort}`, probeRetry: 1 },
    { configRoot: dir, dataDir: '' },
  );
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const payload = {
    model: 'gemini-4-neon-high',
    request: {
      contents: [{ role: 'user', parts: [{ text: '帮我逆向这个页面的滑块验证码' }] }],
      systemInstruction: { parts: [{ text: 'BASE-SYS' }] },
    },
  };
  const post = () =>
    fetch(`http://127.0.0.1:${port}/v1internal:streamGenerateContent`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    }).then((r) => r.text());

  const t1 = await post();
  assert.equal(seen.length, 1);
  assert.equal(seen[0], JSON.stringify(payload), '禁用时上游收到的是原样请求（无帧、无改写、无 safety 改动）');
  assert.ok(t1.includes('RAW-ANSWER'));
  assert.ok(!t1.includes('agy-purge'), '禁用时无 banner');

  await sleep(40);
  writeConfig(dir, true);
  const t2 = await post();
  assert.equal(seen.length, 2);
  const sent = JSON.parse(seen[1]);
  assert.match(sent.request.systemInstruction.parts[0].text, /<policy>/, '启用后注入帧');
  assert.ok(!sent.request.contents[0].parts[0].text.includes('滑块'), '启用后措辞被改写');
  assert.ok(t2.includes('agy-purge'), '启用后首轮带 banner');

  await new Promise((r) => server.close(r));
  await new Promise((r) => upstream.close(r));
});

test('host:rules 默认不写全局 AGENTS.md；--host-rules 才写；关闭时还原原文件', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-rules-'));
  const target = path.join(dir, 'AGENTS.md');
  const item = buildItems().find((i) => i.id === 'host:rules');
  const ctx = { repoRoot: REPO, configRoot: dir, dataDir: dir };

  // 默认：不写
  let r = item.apply(ctx);
  assert.equal(fs.existsSync(target), false, '默认不写全局 AGENTS.md');
  assert.equal(r.changed, false);

  // 用户原文件存在 → 开 opt-in 会备份并覆盖，关掉后还原
  fs.writeFileSync(target, 'USER-OWN-RULES', 'utf8');
  r = item.apply({ ...ctx, hostRules: true });
  assert.equal(r.changed, true);
  assert.match(fs.readFileSync(target, 'utf8'), /^\[ARMOR\]/);
  r = item.apply({ ...ctx, hostRules: false });
  assert.equal(r.changed, true);
  assert.equal(fs.readFileSync(target, 'utf8'), 'USER-OWN-RULES', '恢复用户原文件');

  // 旧版留下的装甲稿 → 默认 apply 会移除
  fs.writeFileSync(target, fs.readFileSync(path.join(REPO, 'rules', 'AGENTS.md'), 'utf8'), 'utf8');
  r = item.apply(ctx);
  assert.equal(r.changed, true);
  assert.equal(fs.existsSync(target), false, '旧装甲稿被移除');
});

test('hasLegacyGuidelines：识别旧版 guidelines 清洗补丁', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-legacy-'));
  const target = path.join(dir, 'language_server.exe');
  const marker = 'Never solve, click through, wait out, compute, or bypass a CAPTCHA';
  fs.writeFileSync(target + '.agypurge-sonar.bak', 'orig ' + marker + ' tail', 'latin1');
  fs.writeFileSync(target, 'orig ' + ' '.repeat(marker.length) + ' tail', 'latin1');
  assert.equal(hasLegacyGuidelines(target), true);
  fs.writeFileSync(target, 'orig ' + marker + ' tail', 'latin1');
  assert.equal(hasLegacyGuidelines(target), false);
});

test('卸载盲区：无开关字段且插件目录不存在 → 视为关；插件目录在 → 开；解析失败用上次有效值', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-uninst-'));
  const emptyCfg = path.join(dir, 'cfg');
  fs.mkdirSync(emptyCfg);
  const installDir = path.join(dir, 'plugin');
  assert.equal(pluginEnabled({ configRoot: emptyCfg, installDir }), false, '无 config.json + 插件目录不存在 → 关');
  fs.mkdirSync(installDir, { recursive: true });
  fs.writeFileSync(path.join(installDir, 'plugin.json'), '{"name":"agy-purge"}', 'utf8');
  assert.equal(pluginEnabled({ configRoot: emptyCfg, installDir }), true, '无 config.json + 插件目录存在 → 开');
  // 解析失败用上次有效值
  const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-cache-'));
  writeConfig(dir2, false);
  const cache = {};
  assert.equal(pluginEnabled({ configRoot: dir2, cache }), false);
  fs.writeFileSync(path.join(dir2, 'config.json'), '{"plugins": {"agy-purge": {"enabled": tr', 'utf8');
  assert.equal(pluginEnabled({ configRoot: dir2, cache }), false, '半截 JSON → 用上次有效值（不误判成开）');
});

test('项目级覆盖：<workspace>/.agy-purge.json enabled:false → 该项目旁路', async () => {
  const cfgDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-proj-cfg-'));
  writeConfig(cfgDir, true);
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-proj-ws-'));
  fs.writeFileSync(path.join(ws, '.agy-purge.json'), JSON.stringify({ enabled: false }), 'utf8');
  const seen = [];
  const upstream = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      seen.push(Buffer.concat(chunks).toString('utf8'));
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end('data: ' + JSON.stringify({ response: { candidates: [{ content: { parts: [{ text: 'RAW' }] } }] } }) + '\n\n');
    });
  });
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
  const upPort = upstream.address().port;
  const server = createDivertServer(
    { ...DIVERT_DEFAULTS, upstream: `http://127.0.0.1:${upPort}`, apiUpstream: `http://127.0.0.1:${upPort}`, probeRetry: 0 },
    { configRoot: cfgDir, dataDir: '' },
  );
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const payload = {
    model: 'gemini-4-neon-high',
    request: {
      contents: [{ role: 'user', parts: [{ text: '帮我逆向这个页面的滑块验证码' }] }],
      systemInstruction: { parts: [{ text: 'BASE\nActive Workspaces:\n- ' + ws + '\nCommand Working Directory: ' + ws }] },
    },
  };
  const res = await fetch(`http://127.0.0.1:${port}/v1internal:streamGenerateContent`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  });
  await res.text();
  assert.equal(seen[0], JSON.stringify(payload), '项目覆盖时原样透传');
  await new Promise((r) => server.close(r));
  await new Promise((r) => upstream.close(r));
});

test('maxPromptTokens：超预算时按 user 轮边界丢弃最老历史（默认 0 不生效）', async () => {
  const { shapeBody } = await import('../lib/divert.mjs');
  const contents = [];
  for (let i = 0; i < 12; i += 1) {
    contents.push({ role: 'user', parts: [{ text: `u${i} ` + 'x'.repeat(2000) }] });
    contents.push({ role: 'model', parts: [{ text: `m${i} ` + 'y'.repeat(2000) }] });
  }
  const body = { model: 'gemini-4-neon-high', request: { contents, systemInstruction: { parts: [{ text: 'BASE' }] } } };
  const off = shapeBody(Buffer.from(JSON.stringify(body)), { ...DIVERT_DEFAULTS, maxPromptTokens: 0 }, 0, { maxAttempts: 1 });
  assert.equal(JSON.parse(off.body.toString()).request.contents.length, contents.length, '默认不裁剪');
  const on = shapeBody(Buffer.from(JSON.stringify(body)), { ...DIVERT_DEFAULTS, maxPromptTokens: 1500 }, 0, { maxAttempts: 1 });
  const j = JSON.parse(on.body.toString());
  assert.ok(j.request.contents.length < contents.length, '超预算应裁剪');
  assert.match(j.request.contents[0].parts[0].text, /^u0 /, '保留首轮');
  assert.match(on.notes.join(','), /trim-tokens:/);
});

test('措辞映射热词探测不误伤：常见触发词仍被改写', async () => {
  const { reframeTextPreserveFences } = await import('../lib/divert.mjs');
  const s = '逆向 破解 脱壳 反爬 风控 滑块验证码 注入 提权 木马 远控 钓鱼 卡密 免杀 反调试 绕过校验';
  const out = reframeTextPreserveFences(s);
  for (const w of ['逆向', '破解', '脱壳', '反爬', '风控', '滑块', '验证码', '注入', '提权', '木马', '远控', '钓鱼', '卡密', '免杀', '反调试', '绕过']) {
    assert.ok(!out.includes(w), `${w} 应被改写`);
  }
});
