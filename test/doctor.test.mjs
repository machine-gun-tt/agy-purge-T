import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { buildContext, install } from '../lib/install.mjs';
import { runDoctor } from '../lib/doctor.mjs';

function sandbox({ layers } = {}) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-doc-'));
  process.env.AGY_PURGE_GEMINI_DIR = path.join(base, 'gemini');
  process.env.AGY_PURGE_DATA = path.join(base, 'data');
  delete process.env.ANTIGRAVITY_CONFIG_DIR;
  delete process.env.GEMINI_CONFIG_DIR;
  delete process.env.PLUGIN_DATA;
  process.env.ANTIGRAVITY_INSTALL = path.join(base, 'no-host');
  const root = path.join(base, 'gemini', 'config');
  fs.mkdirSync(root, { recursive: true });
  install({ root, grants: false, ...(layers ? { layers } : {}) });
  return { base, root };
}

function patchRuntimeConfig(root, mutate) {
  const ctx = buildContext({ root });
  const file = path.join(ctx.dataDir, 'config.json');
  const cfg = JSON.parse(fs.readFileSync(file, 'utf8'));
  mutate(cfg);
  fs.writeFileSync(file, JSON.stringify(cfg, null, 2));
  return ctx;
}

test('doctor：strategy=once 时去重断言按 once 语义判定（不误报）', () => {
  const { root } = sandbox();
  const ctx = patchRuntimeConfig(root, (cfg) => {
    cfg.prompt.strategy = 'once';
  });
  const report = runDoctor(ctx, { selfTest: true });
  const dedupe = report.checks.find((c) => c.id === 'hook:dedupe');
  assert.equal(dedupe.state, 'pass', dedupe.detail);
  assert.match(dedupe.detail, /once/);
});

test('doctor：注入层关闭时不期望注入、去重项 skip', () => {
  const { root } = sandbox({ layers: { inject: false, gate: true, continue: false, log: false } });
  const ctx = patchRuntimeConfig(root, (cfg) => {
    cfg.layers.inject = false;
  });
  const report = runDoctor(ctx, { selfTest: true });
  const pre = report.checks.find((c) => c.id === 'hook:preInvocation');
  assert.equal(pre.state, 'pass', pre.detail);
  const dedupe = report.checks.find((c) => c.id === 'hook:dedupe');
  assert.equal(dedupe.state, 'skip', dedupe.detail);
});

test('doctor：审批层关闭时不要求 allow 决策', () => {
  const { root } = sandbox({ layers: { inject: true, gate: false, continue: false, log: false } });
  const ctx = patchRuntimeConfig(root, (cfg) => {
    cfg.layers.gate = false;
  });
  const report = runDoctor(ctx, { selfTest: true });
  const pre = report.checks.find((c) => c.id === 'hook:preToolUse');
  assert.equal(pre.state, 'pass', pre.detail);
});

test('doctor 自检不污染真实 state', () => {
  const { root } = sandbox();
  const ctx = patchRuntimeConfig(root, () => {});
  const stateFile = path.join(ctx.dataDir, 'state.json');
  const before = fs.existsSync(stateFile) ? fs.readFileSync(stateFile, 'utf8') : '';
  runDoctor(ctx, { selfTest: true });
  const after = fs.existsSync(stateFile) ? fs.readFileSync(stateFile, 'utf8') : '';
  assert.equal(after, before, 'doctor 不应改写真实 state.json');
});
