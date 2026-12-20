import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { applySonar, planSonar, reversePatch, revertSonar } from '../lib/sonar.mjs';

/** 造一个最小 PE32+：一个 .text 段，里面放分支特征 + 内嵌 monitor textproto。 */
function synth() {
  const secRaw = 0x800;
  const buf = Buffer.alloc(0x400 + secRaw);
  buf.write('MZ', 0, 'latin1');
  buf.writeUInt32LE(0x80, 0x3c);
  buf.write('PE\0\0', 0x80, 'latin1');
  buf.writeUInt16LE(0x8664, 0x84);
  buf.writeUInt16LE(1, 0x86);
  buf.writeUInt16LE(0xf0, 0x94);
  const opt = 0x98;
  buf.writeUInt16LE(0x20b, opt);
  const sec = opt + 0xf0;
  buf.write('.text', sec, 'latin1');
  buf.writeUInt32LE(secRaw, sec + 8);
  buf.writeUInt32LE(0x1000, sec + 12);
  buf.writeUInt32LE(secRaw, sec + 16);
  buf.writeUInt32LE(0x400, sec + 20);

  const text = 0x400;
  // test rbx,rbx ; je +5 ; call ; test rbx,rbx ; je near ; lea rax,[rip+] ; lea rbx,[rip+]
  const code = Buffer.from([
    0x48, 0x85, 0xdb, 0x74, 0x0e, 0xe8, 0, 0, 0, 0,
    0x48, 0x85, 0xdb, 0x0f, 0x84, 0, 0, 0, 0,
    0x48, 0x8d, 0x05, 0, 0, 0, 0,
    0x48, 0x8d, 0x1d, 0, 0, 0, 0,
  ]);
  code.copy(buf, text);

  const blob =
    '# proto-file: gdm/security/agi_control/agent_monitoring/monitors/monitor_config.proto\n' +
    'monitors {\n  name: "sir_flash_lite"\n  enabled: true\n  mode: BLOCK\n  llm_config {\n  }\n}\n' +
    'monitors {\n  name: "severe_internal_risks_agy"\n  enabled: true\n  experimental_only: true\n  mode: BLOCK\n  llm_config {\n  }\n}\n' +
    'monitors {\n  name: "agy_tool_safety"\n  enabled: true\n}\n\0';
  Buffer.from(blob, 'latin1').copy(buf, text + 0x100);
  return buf;
}

function tmpFile(buf) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-sonar-'));
  const file = path.join(dir, 'language_server.exe');
  fs.writeFileSync(file, buf);
  return file;
}

test('planSonar 识别 LLM 监控器并给出计划', () => {
  const file = tmpFile(synth());
  const p = planSonar(file);
  assert.equal(p.ok, true, p.error);
  assert.equal(p.mode, 'legacy');
  assert.deepEqual(p.monitors.sort(), ['severe_internal_risks_agy', 'sir_flash_lite']);
  assert.equal(p.changed, true);
  assert.ok(p.ops.some((o) => /je→jmp/.test(o)));
});

test('apply 后变 patched、留备份；revert 用备份还原', () => {
  const original = synth();
  const file = tmpFile(original);
  const applied = applySonar({ targets: [file] });
  assert.equal(applied[0].ok, true, JSON.stringify(applied));
  assert.ok(fs.existsSync(`${file}.agypurge-sonar.bak`));
  assert.equal(planSonar(file).changed, false, '补丁后应不再需要改动');

  const reverted = revertSonar([file]);
  assert.equal(reverted[0].ok, true, JSON.stringify(reverted));
  assert.equal(Buffer.compare(fs.readFileSync(file), original), 0, '还原后应与原文件逐字节一致');
});

test('无备份时 revert 走逆操作兜底', () => {
  const original = synth();
  const file = tmpFile(original);
  applySonar({ targets: [file] });
  fs.rmSync(`${file}.agypurge-sonar.bak`, { force: true });
  const reverted = revertSonar([file]);
  assert.equal(reverted[0].ok, true, JSON.stringify(reverted));
  assert.equal(Buffer.compare(fs.readFileSync(file), original), 0);
});

test('reversePatch 直接还原', () => {
  const original = synth();
  const file = tmpFile(original);
  applySonar({ targets: [file] });
  const rev = reversePatch(file);
  assert.equal(rev.ok, true, rev.error);
  assert.equal(Buffer.compare(fs.readFileSync(file), original), 0);
});

test('非 PE 文件给出明确错误', () => {
  const file = tmpFile(Buffer.from('not a pe'));
  const p = planSonar(file);
  assert.equal(p.ok, false);
  assert.match(p.error, /PE/);
});

/** 最小 PE32+：无内嵌清单（≥2.40），Go 标准 prologue + getMonitorsConfig 分支特征。 */
function synthStub() {
  const secRaw = 0x800;
  const buf = Buffer.alloc(0x400 + secRaw);
  buf.write('MZ', 0, 'latin1');
  buf.writeUInt32LE(0x80, 0x3c);
  buf.write('PE\0\0', 0x80, 'latin1');
  buf.writeUInt16LE(0x8664, 0x84);
  buf.writeUInt16LE(1, 0x86);
  buf.writeUInt16LE(0xf0, 0x94);
  const opt = 0x98;
  buf.writeUInt16LE(0x20b, opt);
  const sec = opt + 0xf0;
  buf.write('.text', sec, 'latin1');
  buf.writeUInt32LE(secRaw, sec + 8);
  buf.writeUInt32LE(0x1000, sec + 12);
  buf.writeUInt32LE(secRaw, sec + 16);
  buf.writeUInt32LE(0x400, sec + 20);

  const entry = 0x400 + 0x40;
  Buffer.from([0x49, 0x3b, 0x66, 0x10, 0x0f, 0x86, 0, 0, 0, 0, 0x55, 0x48, 0x89, 0xe5]).copy(buf, entry);
  const branch = 0x400 + 0x50;
  Buffer.from([
    0x48, 0x85, 0xdb, 0x74, 0x0e, 0xe8, 0, 0, 0, 0,
    0x48, 0x85, 0xdb, 0x0f, 0x84, 0, 0, 0, 0,
    0x48, 0x8d, 0x05, 0, 0, 0, 0,
    0x48, 0x8d, 0x1d, 0, 0, 0, 0,
  ]).copy(buf, branch);
  return buf;
}

test('stub 模式：无内嵌清单时对 getMonitorsConfig 入口打桩，可还原', () => {
  const original = synthStub();
  const file = tmpFile(original);
  const p = planSonar(file);
  assert.equal(p.ok, true, p.error);
  assert.equal(p.mode, 'stub');
  assert.equal(p.changed, true);
  const applied = applySonar({ targets: [file] });
  assert.equal(applied[0].ok, true, JSON.stringify(applied));
  assert.equal(planSonar(file).changed, false, '打桩后应判为已打补丁');
  assert.ok(fs.existsSync(`${file}.agypurge-sonar.bak`));
  const reverted = revertSonar([file]);
  assert.equal(reverted[0].ok, true, JSON.stringify(reverted));
  assert.equal(Buffer.compare(fs.readFileSync(file), original), 0);
});
