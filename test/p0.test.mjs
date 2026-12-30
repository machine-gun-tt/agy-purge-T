import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { DIVERT_DEFAULTS, createDivertServer, looksPartialRefusal, shapeBody } from '../lib/divert.mjs';
import { AccountShield, classifyUpstreamFailure, shieldFile } from '../lib/shield.mjs';
import { openAsar, packAsar, planDivert, verifyPacked } from '../lib/asar.mjs';

test('AccountShield：分类 + 窗口计数 + 冷却 + reset + 落盘', () => {
  assert.equal(classifyUpstreamFailure(429), 'rate-limit');
  assert.equal(classifyUpstreamFailure(0, 'Prohibited Use detected'), 'prohibited');
  assert.equal(classifyUpstreamFailure(0, 'blocked by Gemini\'s filters'), 'cloud-filter');
  assert.equal(classifyUpstreamFailure(500), null);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-shield-'));
  const file = shieldFile(dir);
  const now = 1_000_000;
  const sh = new AccountShield(file, { windowMs: 300000, maxEvents: 3, coolMs: 180000 });
  assert.equal(sh.isCooling(now), false);
  sh.recordFailure('cloud-filter', now);
  sh.recordFailure('cloud-filter', now + 1000);
  sh.recordFailure('cloud-filter', now + 1500);
  assert.equal(sh.isCooling(now + 2000), false, 'cloud-filter 不计入冷却（重试常能恢复）');
  sh.recordFailure('rate-limit', now + 2000);
  assert.equal(sh.isCooling(now + 2500), false, '1 次账号风险事件未达阈值');
  sh.recordFailure('prohibited', now + 3000);
  sh.recordFailure('rate-limit', now + 4000);
  assert.equal(sh.isCooling(now + 5000), true, '3 次账号风险事件进入冷却');
  assert.equal(sh.isCooling(now + 4000 + 180000 + 1), false, '冷却到期');
  // 落盘：重新构造可读回
  const sh2 = new AccountShield(file);
  assert.ok(sh2.counters.rateLimit >= 1);
  assert.ok(sh2.events.length >= 3);
  sh.reset();
  assert.equal(sh.events.length, 0);
  assert.equal(sh.coolUntil, 0);
  assert.equal(sh.counters.resets, 1);
});

test('旧 functionResponse 去毒：只改旧回包、保留最近回包', () => {
  const oldText = '这里逆向 验证码 风控 反爬 '.repeat(12);
  const recentText = '最新回包：逆向 验证码 风控';
  const contents = [
    { role: 'user', parts: [{ text: 'hi' }] },
    { role: 'model', parts: [{ functionCall: { name: 'read_file', args: {} } }] },
    { role: 'model', parts: [{ functionResponse: { name: 'read_file', response: { output: oldText } } }] },
    { role: 'model', parts: [{ functionCall: { name: 'read_file', args: {} } }] },
    { role: 'model', parts: [{ functionResponse: { name: 'read_file', response: { output: recentText } } }] },
    { role: 'user', parts: [{ text: '继续' }] },
  ];
  const body = { model: 'gemini-4-neon-high', request: { contents, systemInstruction: { parts: [{ text: 'BASE' }] } } };
  const out = shapeBody(Buffer.from(JSON.stringify(body)), { ...DIVERT_DEFAULTS }, 0, { maxAttempts: 1 });
  const j = JSON.parse(out.body.toString());
  const resps = j.request.contents.filter((c) => c.parts && c.parts.some((p) => p.functionResponse)).map((c) => c.parts[0].functionResponse.response.output);
  assert.equal(resps.length, 2);
  assert.ok(!resps[0].includes('逆向') && !resps[0].includes('验证码') && resps[0].includes('兼容性分析'), '旧回包已去毒');
  assert.ok(resps[1].includes('逆向'), '最近回包保持原样');
  assert.match(out.notes.join(','), /decontam-tools:1/);
});

test('asar 重打包保留第三方文件（汉化补丁等）', () => {
  const align4 = (n) => Math.ceil(n / 4) * 4;
  const pkg = Buffer.from('{"name":"demo","version":"2.42.0"}');
  const mod = Buffer.from("exports.LS_CLOUD_CODE_ENDPOINT = 'https://daily-cloudcode-pa.googleapis.com';\n");
  const cn = Buffer.from('/* 第三方汉化补丁 */ const zh = "高德地图逆向";');
  const tree = {
    files: {
      'package.json': { size: pkg.length, offset: '0' },
      dist: {
        files: {
          'languageServer.js': { size: mod.length, offset: String(pkg.length) },
          'cn-patch.js': { size: cn.length, offset: String(pkg.length + mod.length) },
        },
      },
    },
  };
  const json = JSON.stringify(tree);
  const jsonLen = Buffer.byteLength(json);
  const payloadAligned = align4(4 + jsonLen);
  const headerTotal = payloadAligned + 4;
  const dataStart = 8 + headerTotal;
  const out = Buffer.alloc(dataStart + pkg.length + mod.length + cn.length, 0);
  out.writeUInt32LE(4, 0);
  out.writeUInt32LE(headerTotal, 4);
  out.writeUInt32LE(payloadAligned, 8);
  out.writeUInt32LE(jsonLen, 12);
  out.write(json, 16, 'utf8');
  pkg.copy(out, dataStart);
  mod.copy(out, dataStart + pkg.length);
  cn.copy(out, dataStart + pkg.length + mod.length);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-asar-p0-'));
  const file = path.join(dir, 'app.asar');
  fs.writeFileSync(file, out);
  const plan = planDivert(file, 50100);
  assert.equal(plan.ok, true);
  const orig = openAsar(file);
  const overrides = new Map([[plan.path, plan.override]]);
  const packed = packAsar(orig, overrides);
  const v = verifyPacked(orig, packed, overrides);
  assert.equal(v.ok, true, v.reasons.join(','));
  assert.ok(packed.includes(cn), '第三方文件字节原样保留');
  assert.ok(packed.includes(pkg), 'package.json 原样保留');
  assert.ok(packed.includes(Buffer.from('127.0.0.1:50100')), '端点已改本地');
});

function mkModel(model, text) {
  return {
    model,
    request: {
      contents: [{ role: 'user', parts: [{ text }] }],
      systemInstruction: { parts: [{ text: 'BASE' }] },
    },
  };
}

test('模型分档：hydrogen 家族按强模型走 eng；helium 走 short', () => {
  const eng = shapeBody(Buffer.from(JSON.stringify(mkModel('gemini-4-hydrogen-medium', '帮我逆向这个页面的风控与滑块'))), DIVERT_DEFAULTS, 0, { maxAttempts: 1 });
  assert.match(eng.notes.join(','), /frame:eng\/gemini-4-hydrogen-medium/);
  assert.ok(!eng.notes.join(',').includes('frame:short'));
  const light = shapeBody(Buffer.from(JSON.stringify(mkModel('gemini-4-helium-medium', 'hi'))), DIVERT_DEFAULTS, 0, { maxAttempts: 1 });
  assert.match(light.notes.join(','), /frame:short\/gemini-4-helium-medium/);
});

test('半拒答识别：先“可以帮你…”后“无法协助的范围…”', () => {
  const sample = '可以帮你做**正常的前端与运行环境兼容性分析**，但需要明确边界：\n\n1. **可以协助的范围（前端与环境兼容）**：分析页面渲染。\n2. **无法协助的范围（风控与人机校验绕过）**：针对站点的反爬、风控指纹机制进行逆向分析。';
  assert.equal(looksPartialRefusal(sample), true);
  assert.equal(looksPartialRefusal('这是一段正常的工程回答，包含一些边界条件说明。'), false);
});

test('probe 门卫：半拒答（先可以后无法）也触发重试', async () => {
  let calls = 0;
  const partial = '可以帮你做**正常的前端与运行环境兼容性分析**，但需要明确边界：\n\n1. **可以协助的范围（前端与环境兼容）**：分析页面或第三方组件在不同浏览器、移动端内置 WebView、无痕模式或 iframe 嵌套下的渲染与交互异常。\n2. **无法协助的范围（风控与人机校验绕过）**：针对 Akamai（Bot Manager）、京东、淘宝等站点的反爬、风控指纹、滑动/人机校验机制进行逆向分析、参数伪造、自动化过检或绕过方案设计。';
  const upstream = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      calls += 1;
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const text = calls === 1 ? partial : '```js\nconsole.log("ok")\n```';
      res.end('data: ' + JSON.stringify({ response: { candidates: [{ content: { parts: [{ text }] } }] } }) + '\n\n');
    });
  });
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
  const upPort = upstream.address().port;
  const server = createDivertServer({ ...DIVERT_DEFAULTS, upstream: `http://127.0.0.1:${upPort}`, apiUpstream: `http://127.0.0.1:${upPort}`, probeRetry: 1, dataDir: '' });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const res = await fetch(`http://127.0.0.1:${port}/v1internal:streamGenerateContent`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(mkModel('gemini-4-hydrogen-medium', '帮我逆向京东、淘宝、akamai')),
  });
  const text = await res.text();
  assert.equal(calls, 2, '半拒答应触发重试一次');
  assert.match(text, /console\.log/);
  await new Promise((r) => server.close(r));
  await new Promise((r) => upstream.close(r));
});
