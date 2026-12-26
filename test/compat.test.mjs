import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { MIN_HOST_VERSION, compareVersions, parseVersion, resolveMacInfoPlist, supportStatus } from '../lib/compat.mjs';

test('parseVersion 解析常见形式', () => {
  assert.deepEqual(parseVersion('2.35.2'), [2, 35, 2]);
  assert.deepEqual(parseVersion('v2.40'), [2, 40, 0]);
  assert.equal(parseVersion('nope'), null);
});

test('compareVersions 数字比较', () => {
  assert.equal(compareVersions('2.35.2', '2.35.2'), 0);
  assert.equal(compareVersions('2.35.3', '2.35.2'), 1);
  assert.equal(compareVersions('2.9.0', '2.35.2'), -1);
  assert.equal(compareVersions('2.40.0', '2.35.2'), 1);
});

test('supportStatus：最低 2.35.2', () => {
  assert.equal(MIN_HOST_VERSION, '2.35.2');
  assert.equal(supportStatus('2.35.2').status, 'ok');
  assert.equal(supportStatus('2.40.0').status, 'ok');
  assert.equal(supportStatus('2.35.1').status, 'below');
  assert.equal(supportStatus(null).status, 'unknown');
  assert.equal(supportStatus('unknown').status, 'unknown');
});

test('resolveMacInfoPlist 优先匹配 Contents/Info.plist，缺失时回退上一层', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-plist-'));
  const contents = path.join(base, 'Contents');
  fs.mkdirSync(contents, { recursive: true });
  const direct = path.join(contents, 'Info.plist');
  fs.writeFileSync(direct, '<plist/>');
  assert.equal(resolveMacInfoPlist(contents), path.resolve(direct));

  fs.rmSync(direct);
  const parent = path.join(base, 'Info.plist');
  fs.writeFileSync(parent, '<plist/>');
  assert.equal(resolveMacInfoPlist(contents), path.resolve(parent));
  fs.rmSync(base, { recursive: true, force: true });
});
