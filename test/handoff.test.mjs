import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const REPO = path.dirname(fileURLToPath(import.meta.url)).replace(/[\\/]test$/, '');
const BIN = path.join(REPO, 'bin', 'agy-purge.mjs');

function run(args) {
  return spawnSync(process.execPath, [BIN, ...args], { encoding: 'utf8' });
}

test('handoff 生成标准模板并可校验', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-handoff-'));
  const r = run(['handoff', '--dir', dir]);
  assert.equal(r.status, 0, r.stderr);
  const file = path.join(dir, 'handoff.md');
  const text = fs.readFileSync(file, 'utf8');
  for (const s of ['## 任务', '## 输入', '## 验收', '## 回传']) assert.ok(text.includes(s), s);
  assert.equal(run(['handoff', '--check', file]).status, 0);
});

test('handoff 已存在时不覆盖（除非 --force）', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-handoff-'));
  fs.writeFileSync(path.join(dir, 'handoff.md'), 'keep');
  const r = run(['handoff', '--dir', dir]);
  assert.notEqual(r.status, 0);
  assert.equal(fs.readFileSync(path.join(dir, 'handoff.md'), 'utf8'), 'keep');
  assert.equal(run(['handoff', '--dir', dir, '--force']).status, 0);
});

test('handoff --check 报告缺少的段落', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-handoff-'));
  const file = path.join(dir, 'handoff.md');
  fs.writeFileSync(file, '# handoff\n## 任务\nx\n');
  const r = run(['handoff', '--check', file]);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /缺少段落/);
});

test('handoff 支持自定义名称', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-handoff-'));
  assert.equal(run(['handoff', 'porter', '--dir', dir]).status, 0);
  assert.ok(fs.existsSync(path.join(dir, 'handoff-porter.md')));
});

test('布尔开关不会吞掉后面的位置参数（--force porter）', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-handoff-'));
  const r = run(['handoff', '--force', 'porter', '--dir', dir]);
  assert.equal(r.status, 0, r.stderr);
  const file = path.join(dir, 'handoff-porter.md');
  assert.ok(fs.existsSync(file));
  const text = fs.readFileSync(file, 'utf8');
  assert.match(text, /读 handoff-porter\.md 并执行/, '模板应写自定义文件名');
  assert.equal(run(['handoff', '--check', file]).status, 0);
});
