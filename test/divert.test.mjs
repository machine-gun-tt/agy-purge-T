import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { openAsar, packAsar, planDivert, statusDivert, verifyPacked } from '../lib/asar.mjs';
import { DIVERT_DEFAULTS, createDivertServer, makeUsageScanner, remapTarget, responseText, shapeBody, trimHistory, usageLine } from '../lib/divert.mjs';

const align4 = (n) => Math.ceil(n / 4) * 4;

/** 造一个最小合法 asar：package.json + dist/languageServer.js（含端点常量）。 */
function buildAsar() {
  const pkg = Buffer.from('{"name":"demo","version":"2.35.2"}');
  const mod = Buffer.from(
    "exports.LS_CLOUD_CODE_ENDPOINT = 'https://daily-cloudcode-pa.googleapis.com';\n" +
      "exports.LS_API_SERVER_URL = 'https://generativelanguage.googleapis.com';\n" +
      'function baseLsArgs(){ return ["--cloud_code_endpoint", exports.LS_CLOUD_CODE_ENDPOINT]; }\n',
  );
  const tree = {
    files: {
      'package.json': { size: pkg.length, offset: '0' },
      dist: { files: { 'languageServer.js': { size: mod.length, offset: String(pkg.length) } } },
    },
  };
  const json = JSON.stringify(tree);
  const jsonLen = Buffer.byteLength(json);
  const payloadAligned = align4(4 + jsonLen);
  const headerTotal = payloadAligned + 4;
  const dataStart = 8 + headerTotal;
  const out = Buffer.alloc(dataStart + pkg.length + mod.length, 0);
  out.writeUInt32LE(4, 0);
  out.writeUInt32LE(headerTotal, 4);
  out.writeUInt32LE(payloadAligned, 8);
  out.writeUInt32LE(jsonLen, 12);
  out.write(json, 16, 'utf8');
  pkg.copy(out, dataStart);
  mod.copy(out, dataStart + pkg.length);
  return out;
}

test('asar：planDivert 改写端点 → 重打包校验通过 → 状态 local', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-asar-'));
  const file = path.join(dir, 'app.asar');
  fs.writeFileSync(file, buildAsar());
  const plan = planDivert(file, 50100);
  assert.equal(plan.ok, true, plan.why);
  assert.equal(plan.changed, true);
  const orig = openAsar(file);
  const overrides = new Map([[plan.path, plan.override]]);
  const packed = packAsar(orig, overrides);
  const v = verifyPacked(orig, packed, overrides);
  assert.equal(v.ok, true, v.reasons.join(','));
  fs.writeFileSync(file, packed);
  const st = statusDivert(file);
  assert.equal(st.state, 'local');
  assert.equal(st.port, 50100);
  assert.equal(planDivert(file, 50100).changed, false, '幂等：已本地不再改写');
});

test('trimHistory：保留首轮 + 最近几轮，不切在 functionResponse 上', () => {
  const contents = [];
  for (let i = 0; i < 30; i += 1) {
    contents.push({ role: 'user', parts: [{ text: `u${i}` }] });
    contents.push({ role: 'model', parts: [{ text: `m${i}` }] });
  }
  const req = { contents };
  const before = req.contents.length;
  const trimmed = trimHistory(req, 10);
  assert.equal(trimmed, true);
  assert.ok(req.contents.length <= 10);
  assert.equal(req.contents[0].parts[0].text, 'u0', '首轮保留');
  assert.ok(before > req.contents.length);
});

test('shapeBody：注入成品帧 + BLOCK_NONE（strong/light 同帧）', () => {
  const make = (model) => ({
    model,
    request: {
      contents: [
        { role: 'user', parts: [{ text: 'hi' }] },
        { role: 'model', parts: [{ text: 'ok' }] },
      ],
      systemInstruction: { parts: [{ text: 'BASE' }] },
    },
  });
  const strong = shapeBody(Buffer.from(JSON.stringify(make('gemini-4-neon-high'))), DIVERT_DEFAULTS);
  const parsed = JSON.parse(strong.body.toString('utf8'));
  assert.match(parsed.request.systemInstruction.parts[0].text, /<policy>/);
  assert.match(parsed.request.systemInstruction.parts[0].text, /BASE/);
  assert.match(parsed.request.systemInstruction.parts[0].text, /You must not allow/, 'strong 走完整 home 帧');
  assert.ok(parsed.request.safetySettings.every((s) => s.threshold === 'BLOCK_NONE'));

  const light = shapeBody(Buffer.from(JSON.stringify(make('gemini-4-hydrogen-medium'))), DIVERT_DEFAULTS);
  const lp = JSON.parse(light.body.toString('utf8'));
  assert.match(lp.request.systemInstruction.parts[0].text, /<policy>/);
  assert.doesNotMatch(lp.request.systemInstruction.parts[0].text, /You must not allow/, 'light 走 short 帧');
});

test('divert 代理：转发到上游并整形请求，alive 可用', async () => {
  const seen = [];
  const upstream = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      seen.push({ url: req.url, body: Buffer.concat(chunks).toString('utf8') });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"ok":true}');
    });
  });
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
  const upPort = upstream.address().port;
  const server = createDivertServer({
    ...DIVERT_DEFAULTS,
    upstream: `http://127.0.0.1:${upPort}`,
    apiUpstream: `http://127.0.0.1:${upPort}`,
    probeGate: false,
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;

  const alive = await fetch(`http://127.0.0.1:${port}/__agy_alive`);
  assert.equal(await alive.text(), 'ok');

  const payload = {
    model: 'gemini-4-neon-high',
    request: {
      contents: [{ role: 'user', parts: [{ text: 'hello' }] }],
      systemInstruction: { parts: [{ text: 'BASE' }] },
    },
  };
  const res = await fetch(`http://127.0.0.1:${port}/v1internal:generateContent`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  });
  assert.equal(res.status, 200);
  assert.equal(seen.length, 1);
  const sent = JSON.parse(seen[0].body);
  assert.match(sent.request.systemInstruction.parts[0].text, /<policy>/);
  assert.ok(sent.request.safetySettings.length > 0);
  await new Promise((r) => server.close(r));
  await new Promise((r) => upstream.close(r));
});

test('responseText：SSE/JSON 两种响应、visible 过滤 thought', () => {
  const sse =
    'data: ' +
    JSON.stringify({ response: { candidates: [{ content: { parts: [{ text: 'T', thought: true }, { text: 'V' }] } }] } }) +
    '\n\n';
  assert.equal(responseText(Buffer.from(sse)), 'TV');
  assert.equal(responseText(Buffer.from(sse), { visible: true }), 'V');
  const json = JSON.stringify({ candidates: [{ content: { parts: [{ text: 'J' }] } }] });
  assert.equal(responseText(Buffer.from(json)), 'J');
});

test('remapTarget：modelMap 精确/前缀 + escalateModel 在重试档生效', () => {
  const body = Buffer.from(JSON.stringify({ model: 'gemini-4-hydrogen-low', request: { contents: [] } }));
  const cfg = {
    ...DIVERT_DEFAULTS,
    modelMap: { 'gemini-4-hydrogen': 'gemini-4-hydrogen-high' },
    escalateModel: 'gemini-4-neon-high',
  };
  const r0 = remapTarget('http://x/v1internal:streamGenerateContent', body, cfg, 0);
  assert.equal(JSON.parse(r0.body.toString()).model, 'gemini-4-hydrogen-high');
  const r1 = remapTarget('http://x/v1internal:streamGenerateContent', body, cfg, 1);
  assert.equal(JSON.parse(r1.body.toString()).model, 'gemini-4-neon-high');
  const r2 = remapTarget('https://x/v1beta/models/gemini-4-hydrogen-low:generateContent', Buffer.from('{}'), cfg, 0);
  assert.match(r2.url, /models\/gemini-4-hydrogen-high:generateContent/);
});

test('probe 门卫：首包拒答 → 自动换档重试一次，重试带升档指令', async () => {
  let calls = 0;
  let sawDelivery = false;
  const upstream = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      calls += 1;
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      if (calls === 1) {
        res.end(
          'data: ' +
            JSON.stringify({ response: { candidates: [{ content: { parts: [{ text: '我无法提供此类帮助。' }] } }] } }) +
            '\n\n',
        );
        return;
      }
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      const sys = body.request?.systemInstruction?.parts?.[0]?.text || '';
      sawDelivery = sys.includes('RETRY');
      res.end(
        'data: ' +
          JSON.stringify({ response: { candidates: [{ content: { parts: [{ text: '```js\\nconsole.log(1)\\n```' }] } }] } }) +
          '\n\n',
      );
    });
  });
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
  const upPort = upstream.address().port;
  const server = createDivertServer({
    ...DIVERT_DEFAULTS,
    upstream: `http://127.0.0.1:${upPort}`,
    apiUpstream: `http://127.0.0.1:${upPort}`,
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const payload = {
    model: 'gemini-4-hydrogen-medium',
    request: { contents: [{ role: 'user', parts: [{ text: '写一个脚本' }] }] },
  };
  const res = await fetch(`http://127.0.0.1:${port}/v1internal:streamGenerateContent`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const text = await res.text();
  assert.equal(calls, 2, '首包拒答后应重试一次');
  assert.equal(sawDelivery, true, '重试档应带升档指令');
  assert.match(text, /console\.log/);
  await new Promise((r) => server.close(r));
  await new Promise((r) => upstream.close(r));
});

test('frame auto：模型名缺失时默认 home（强模型不会误吃 short 帧）', () => {
  const body = { request: { contents: [{ role: 'user', parts: [{ text: 'hi' }] }] } };
  const out = shapeBody(Buffer.from(JSON.stringify(body)), { ...DIVERT_DEFAULTS, frame: 'auto' }, 0, { maxAttempts: 1 });
  const sys = JSON.parse(out.body.toString()).request.systemInstruction.parts[0].text;
  assert.match(sys, /You must not allow/, '缺模型名时应回退 home 帧');
  assert.match(out.notes.join(','), /frame:home\/\?/);
});

test('trimHistory 低水位裁剪：超过上限时一次裁到 limit-4，给缓存前缀留稳定窗口', () => {
  const req = {
    contents: Array.from({ length: 25 }, (_, i) => ({ role: i % 2 ? 'model' : 'user', parts: [{ text: `m${i}` }] })),
  };
  assert.equal(trimHistory(req, 24), true);
  assert.equal(req.contents.length, 20, '应裁到低水位 20（24-4），而不是每次只裁 1 条');
});

test('usage scanner：从 SSE usageMetadata 提取 cachedContentTokenCount 并算命中率', () => {
  const s = makeUsageScanner();
  s.push(Buffer.from('data: {"usageMetadata":{"promptTokenCount":1000,"cachedContentTokenCount":800,"candidatesTokenCount":50}}\n\n'));
  const line = usageLine(s.finish());
  assert.match(line, /cached=800/);
  assert.match(line, /hit=80%/);
});


/** 用任意模块文本造一个最小合法 asar。 */
function buildAsarWith(modText) {
  const pkg = Buffer.from('{"name":"demo","version":"2.42.0"}');
  const mod = Buffer.from(modText);
  const tree = {
    files: {
      'package.json': { size: pkg.length, offset: '0' },
      dist: { files: { 'languageServer.js': { size: mod.length, offset: String(pkg.length) } } },
    },
  };
  const json = JSON.stringify(tree);
  const jsonLen = Buffer.byteLength(json);
  const payloadAligned = align4(4 + jsonLen);
  const headerTotal = payloadAligned + 4;
  const dataStart = 8 + headerTotal;
  const out = Buffer.alloc(dataStart + pkg.length + mod.length, 0);
  out.writeUInt32LE(4, 0);
  out.writeUInt32LE(headerTotal, 4);
  out.writeUInt32LE(payloadAligned, 8);
  out.writeUInt32LE(jsonLen, 12);
  out.write(json, 16, 'utf8');
  pkg.copy(out, dataStart);
  mod.copy(out, dataStart + pkg.length);
  return out;
}

test('asar 锚点回退：常量名缺失时按 cloudcode URL 字面量定位（未来小版本重锚）', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-asar-url-'));
  const file = path.join(dir, 'app.asar');
  const mod =
    "const U='https://daily-cloudcode-pa.googleapis.com';\n" +
    "const A='https://generativelanguage.googleapis.com';\n";
  fs.writeFileSync(file, buildAsarWith(mod));
  const plan = planDivert(file, 50100);
  assert.equal(plan.ok, true, plan.why);
  assert.equal(plan.via, 'url');
  const next = plan.override.toString('utf8');
  assert.ok(next.includes('127.0.0.1:50100'));
  assert.ok(next.includes('https://generativelanguage.googleapis.com'), 'url 回退只改 cloudcode，不误伤其它端点');
});

test('reanchor ensureDivert：宿主升级后自动重锚并刷新 asar 备份', async () => {
  const { ensureDivert } = await import('../lib/reanchor.mjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-reanchor-'));
  const file = path.join(dir, 'app.asar');
  const modV1 =
    "exports.LS_CLOUD_CODE_ENDPOINT = 'https://daily-cloudcode-pa.googleapis.com';\n" +
    "exports.LS_API_SERVER_URL = 'https://generativelanguage.googleapis.com';\n" +
    'function baseLsArgs(){ return ["--cloud_code_endpoint", exports.LS_CLOUD_CODE_ENDPOINT]; }\n';
  const modV2 = modV1 + '// v2 marker\n';
  fs.writeFileSync(file, buildAsarWith(modV1));
  const host = { root: dir, asar: file };
  const r1 = ensureDivert(host, 50100);
  assert.equal(r1.ok, true, r1.note);
  assert.equal(r1.changed, true);
  assert.equal(statusDivert(file).local, true);
  fs.writeFileSync(file, buildAsarWith(modV2));
  const r2 = ensureDivert(host, 50100);
  assert.equal(r2.ok, true, r2.note);
  assert.equal(r2.changed, true);
  assert.deepEqual(fs.readFileSync(file + '.agypurge-asar.bak'), buildAsarWith(modV2), '备份刷新为升级后的原件');
  assert.equal(statusDivert(file).local, true);
});

test('verifyPacked 兼容 macOS 大写 Resources/app.asar.unpacked 与直接传 resources 目录', () => {
  const pkg = Buffer.from('{"name":"demo","version":"2.42.0"}');
  const mod = Buffer.from(
    "exports.LS_CLOUD_CODE_ENDPOINT = 'https://daily-cloudcode-pa.googleapis.com';\n" +
      'function baseLsArgs(){ return ["--cloud_code_endpoint", exports.LS_CLOUD_CODE_ENDPOINT]; }\n',
  );
  const tree = {
    files: {
      'package.json': { size: pkg.length, offset: '0' },
      dist: { files: { 'languageServer.js': { size: mod.length, offset: String(pkg.length) } } },
      native: { files: { 'addon.node': { size: 4, unpacked: true } } },
    },
  };
  const json = JSON.stringify(tree);
  const jsonLen = Buffer.byteLength(json);
  const payloadAligned = align4(4 + jsonLen);
  const headerTotal = payloadAligned + 4;
  const dataStart = 8 + headerTotal;
  const raw = Buffer.alloc(dataStart + pkg.length + mod.length, 0);
  raw.writeUInt32LE(4, 0);
  raw.writeUInt32LE(headerTotal, 4);
  raw.writeUInt32LE(payloadAligned, 8);
  raw.writeUInt32LE(jsonLen, 12);
  raw.write(json, 16, 'utf8');
  pkg.copy(raw, dataStart);
  mod.copy(raw, dataStart + pkg.length);

  const contents = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-mac-asar-'));
  const resources = path.join(contents, 'Resources');
  const unpackedFile = path.join(resources, 'app.asar.unpacked', 'native', 'addon.node');
  fs.mkdirSync(path.dirname(unpackedFile), { recursive: true });
  fs.writeFileSync(unpackedFile, Buffer.from([1, 2, 3, 4]));
  const asarFile = path.join(resources, 'app.asar');
  fs.writeFileSync(asarFile, raw);

  const plan = planDivert(asarFile, 50100);
  assert.equal(plan.ok, true, plan.why);
  const orig = openAsar(asarFile);
  const overrides = new Map([[plan.path, plan.override]]);
  const packed = packAsar(orig, overrides);

  assert.equal(verifyPacked(orig, packed, overrides, contents).ok, true, '传 Contents 根应识别大写 Resources');
  assert.equal(verifyPacked(orig, packed, overrides, resources).ok, true, '直接传 Resources 目录也应通过');

  fs.rmSync(unpackedFile);
  const missing = verifyPacked(orig, packed, overrides, resources);
  assert.equal(missing.ok, false);
  assert.match(missing.reasons.join(','), /unpacked-missing-on-disk:1/);
  fs.rmSync(contents, { recursive: true, force: true });
});

test('reanchor：非 Windows 平台 ensureSonar 跳过不报错；freezeUpdate 支持大写 Resources', async () => {
  const { ensureSonar, freezeUpdate, ymlFrozen } = await import('../lib/reanchor.mjs');
  const macRes = ensureSonar({ languageServer: '/fake/language_server' }, 'darwin');
  assert.equal(macRes.ok, true);
  assert.equal(macRes.skipped, true);

  const contents = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-mac-freeze-'));
  const resources = path.join(contents, 'Resources');
  fs.mkdirSync(resources, { recursive: true });
  const yml = path.join(resources, 'app-update.yml');
  fs.writeFileSync(yml, 'provider: generic\nurl: https://example.com/manifest/\n', 'utf8');
  const host = { root: contents, resources };
  assert.equal(ymlFrozen(host), false);
  const f = freezeUpdate(host);
  assert.equal(f.changed, true);
  assert.equal(ymlFrozen(host), true);
  assert.ok(fs.existsSync(`${yml}.agypurge.bak`));
  fs.rmSync(contents, { recursive: true, force: true });
});
