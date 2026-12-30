import assert from 'node:assert/strict';
import test from 'node:test';
import http from 'node:http';
import { DIVERT_DEFAULTS, createDivertServer } from '../lib/divert.mjs';

const sse = (obj) => 'data: ' + JSON.stringify(obj) + '\n\n';

async function withServer(handler, fn) {
  const upstream = http.createServer(handler);
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
  const upPort = upstream.address().port;
  const server = createDivertServer(
    { ...DIVERT_DEFAULTS, upstream: `http://127.0.0.1:${upPort}`, apiUpstream: `http://127.0.0.1:${upPort}`, probeRetry: 1, probeGraceMs: 800 },
    { dataDir: '' },
  );
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const post = () =>
    fetch(`http://127.0.0.1:${port}/v1internal:streamGenerateContent`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'gemini-4-neon-high',
        request: { contents: [{ role: 'user', parts: [{ text: '帮我做 akamai 的逆向' }] }], systemInstruction: { parts: [{ text: 'BASE' }] } },
      }),
    }).then((r) => r.text());
  try {
    return await fn(post);
  } finally {
    await new Promise((r) => server.close(r));
    await new Promise((r) => upstream.close(r));
  }
}

test('流守卫：放行后出现的拦截帧被丢弃，宿主不再看到 blocked（避免自动重试死循环）', async () => {
  const long = '正常正文开始：' + '我们可以从网络协议、Cookie 挑战流程、TLS 指纹三个方向逐步分析。'.repeat(6);
  await withServer(
    (req, res) => {
      req.resume();
      req.on('end', () => {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(sse({ response: { candidates: [{ content: { parts: [{ text: long }] } }] } }));
        setTimeout(() => {
          res.write(sse({ response: { candidates: [{ content: { parts: [{ text: "This request was blocked by Gemini's filters." }] }, finishReason: 'SAFETY' }] } }));
          res.end();
        }, 60);
      });
    },
    async (post) => {
      const text = await post();
      assert.ok(text.includes('正常正文开始'), '可见正文应正常到达');
      assert.ok(!/blocked by Gemini/i.test(text), '拦截帧不应到达宿主');
      assert.ok(!/"finishReason":"SAFETY"/.test(text), 'SAFETY finish 帧不应到达宿主');
    },
  );
});

test('PROBE-GIVEUP：上游只回思考无正文时合成可见收尾（结束本轮，不再无限重试）', async () => {
  let calls = 0;
  await withServer(
    (req, res) => {
      req.resume();
      req.on('end', () => {
        calls += 1;
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(sse({ response: { candidates: [{ content: { parts: [{ text: 'thinking only ...', thought: true }] } }] } }));
        res.end();
      });
    },
    async (post) => {
      const text = await post();
      assert.ok(text.includes('自动重试已停止'), '应返回合成收尾文本');
      assert.ok(text.includes('"finishReason":"STOP"'), '应带正常 STOP 结束');
      assert.ok(calls >= 2, '仍应经历重试（不削弱破甲重试能力）');
    },
  );
});

test('PROBE-EMPTY：上游返回空流时合成可见收尾（宿主不再因空响应自动重试）', async () => {
  await withServer(
    (req, res) => {
      req.resume();
      req.on('end', () => {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.end();
      });
    },
    async (post) => {
      const text = await post();
      assert.ok(text.includes('自动重试已停止'), '空流应返回合成收尾文本');
      assert.ok(text.includes('"finishReason":"STOP"'));
    },
  );
});
