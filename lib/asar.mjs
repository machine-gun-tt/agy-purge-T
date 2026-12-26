/**
 * agy-purge — app.asar 读写（零依赖）
 *
 * 只做「读整包 → 改写一个模块 → 重打包」这一条路径，用于把模型端点常量
 * 指向本地 divert 代理。所有写盘前都必须过 verifyPacked。
 *
 * 布局（Electron asar）：
 *   u32@0 = 4；u32@4 = headerTotal；u32@8 = payloadAligned；u32@12 = jsonLen
 *   json@16（尾 4 字节对齐）；数据段起点 = 8 + headerTotal
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const ALIGN = 4;
const align4 = (n) => Math.ceil(n / ALIGN) * ALIGN;

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function walk(node, prefix, out) {
  for (const [name, child] of Object.entries(node.files || {})) {
    const p = `${prefix}/${name}`;
    if (child.files) {
      walk(child, p, out);
    } else {
      out.push({
        path: p,
        size: Number(child.size),
        unpacked: Boolean(child.unpacked),
        offset: child.offset === undefined ? null : Number(child.offset),
        integrity: child.integrity || null,
      });
    }
  }
}

export class AsarError extends Error {}

export function openAsar(input) {
  const buf = Buffer.isBuffer(input) ? input : fs.readFileSync(input);
  if (buf.length < 16) throw new AsarError('too-small');
  if (buf.readUInt32LE(0) !== 4) throw new AsarError('bad-magic');
  const headerTotal = buf.readUInt32LE(4);
  const payloadAligned = buf.readUInt32LE(8);
  const jsonLen = buf.readUInt32LE(12);
  const problems = [];
  if (16 + jsonLen > buf.length) problems.push('json-overruns');
  if (headerTotal !== align4(4 + jsonLen) + 4) problems.push('headerTotal-mismatch');
  if (payloadAligned !== align4(4 + jsonLen)) problems.push('payloadAligned-mismatch');
  const dataStart = 8 + headerTotal;
  if (dataStart > buf.length) problems.push('dataStart-overruns');
  if (problems.length) throw new AsarError(`header-inconsistent:${problems.join(',')}`);
  let header;
  try {
    header = JSON.parse(buf.subarray(16, 16 + jsonLen).toString('utf8'));
  } catch {
    throw new AsarError('json-unparseable');
  }
  const entries = [];
  walk(header, '', entries);
  return { buf, header, entries, dataStart, size: buf.length };
}

export function readEntry(asar, p) {
  const e = asar.entries.find((x) => x.path === p);
  if (!e || e.unpacked || e.offset === null) return null;
  const start = asar.dataStart + e.offset;
  return asar.buf.subarray(start, start + e.size);
}

export function findByContent(asar, needles, { maxBytes = 1 << 20 } = {}) {
  const hits = [];
  for (const e of asar.entries) {
    if (e.unpacked || e.size > maxBytes) continue;
    const body = readEntry(asar, e.path);
    if (body && needles.every((n) => body.includes(Buffer.from(n, 'utf8')))) hits.push(e.path);
  }
  return hits;
}

function readBody(asar, e) {
  const start = asar.dataStart + e.offset;
  return asar.buf.subarray(start, start + e.size);
}

function integrityOf(data, blockSize = 4194304) {
  const bs = blockSize > 0 ? blockSize : 4194304;
  const blocks = [];
  for (let i = 0; i < data.length; i += bs) blocks.push(sha256(data.subarray(i, i + bs)));
  if (!blocks.length) blocks.push(sha256(Buffer.alloc(0)));
  return { algorithm: 'SHA256', hash: sha256(data), blockSize: bs, blocks };
}

/** 打包：overrides 为 `Map<path, Buffer>`；unpacked 条目原样搬运，不占数据段。 */
function nodeAt(tree, p) {
  let node = tree;
  for (const part of p.split('/').filter(Boolean)) {
    node = node.files && node.files[part];
    if (!node) return null;
  }
  return node;
}

/** 打包：overrides 为 `Map<path, Buffer>`；保留原 header 里的所有字段（executable 等）。 */
export function packAsar(asar, overrides = new Map()) {
  const tree = JSON.parse(JSON.stringify(asar.header));
  const placed = [];
  const paths = asar.entries.map((e) => e.path).sort();
  for (const p of paths) {
    const e = asar.entries.find((x) => x.path === p);
    if (e.unpacked) continue;
    const node = nodeAt(tree, p);
    if (!node) continue;
    const body = overrides.has(p) ? overrides.get(p) : readBody(asar, e);
    if (overrides.has(p)) {
      node.size = body.length;
      node.integrity = integrityOf(body, e.integrity?.blockSize);
    }
    placed.push({ node, body });
  }
  let cursor = 0;
  for (const item of placed) {
    cursor = align4(cursor);
    item.node.offset = String(cursor);
    cursor += item.body.length;
  }
  const json = JSON.stringify(tree);
  const jsonLen = Buffer.byteLength(json);
  const payloadAligned = align4(4 + jsonLen);
  const headerTotal = payloadAligned + 4;
  const dataStart = 8 + headerTotal;
  const total = align4(dataStart + cursor);
  const out = Buffer.alloc(total, 0);
  out.writeUInt32LE(4, 0);
  out.writeUInt32LE(headerTotal, 4);
  out.writeUInt32LE(payloadAligned, 8);
  out.writeUInt32LE(jsonLen, 12);
  out.write(json, 16, 'utf8');
  let c = 0;
  for (const item of placed) {
    c = align4(c);
    item.body.copy(out, dataStart + c);
    c += item.body.length;
  }
  return out;
}

function resolveUnpackedRoot(hostRootOrResources) {
  const subdirs = process.platform === 'darwin' ? ['Resources', 'resources'] : ['resources', 'Resources'];
  const candidates = [
    path.join(hostRootOrResources, 'app.asar.unpacked'),
    ...subdirs.map((d) => path.join(hostRootOrResources, d, 'app.asar.unpacked')),
  ];
  for (const dir of candidates) {
    if (fs.existsSync(dir)) return dir;
  }
  return candidates[1];
}

/** 四条宿主口径自检；任一不过不得落盘。 */
export function verifyPacked(original, packedBuf, overrides = new Map(), hostRoot = null) {
  const reasons = [];
  let packed;
  try {
    packed = openAsar(packedBuf);
  } catch (error) {
    return { ok: false, reasons: [`open-failed:${error.message}`] };
  }
  if (packed.dataStart >= packed.size) reasons.push('dataStart-out-of-range');
  const pkgBuf = readEntry(packed, '/package.json');
  if (!pkgBuf) reasons.push('package.json-missing');
  else {
    try {
      JSON.parse(pkgBuf.toString('utf8'));
    } catch {
      reasons.push('package.json-unparsable');
    }
  }
  const origUnpacked = original.entries.filter((e) => e.unpacked).length;
  const newUnpacked = packed.entries.filter((e) => e.unpacked).length;
  if (origUnpacked !== newUnpacked) reasons.push(`unpacked-count:${newUnpacked}/${origUnpacked}`);
  if (hostRoot) {
    const unpackedRoot = resolveUnpackedRoot(hostRoot);
    let missing = 0;
    for (const e of packed.entries.filter((x) => x.unpacked)) {
      const file = path.join(unpackedRoot, ...e.path.split('/').filter(Boolean));
      if (!fs.existsSync(file)) missing += 1;
    }
    if (missing) reasons.push(`unpacked-missing-on-disk:${missing}`);
  }
  let changed = 0;
  for (const e of original.entries) {
    if (e.unpacked || overrides.has(e.path)) continue;
    const a = readBody(original, e);
    const b = packed.entries.find((x) => x.path === e.path);
    if (!b) {
      changed += 1;
      continue;
    }
    const c = readBody(packed, b);
    if (sha256(a) !== sha256(c)) changed += 1;
  }
  if (changed) reasons.push(`bytes-changed:${changed}`);
  if (packed.entries.length !== original.entries.length) {
    reasons.push(`entry-count:${packed.entries.length}/${original.entries.length}`);
  }
  return { ok: reasons.length === 0, reasons };
}

/* ------------------------------------------------------------ divert 端点改写 */

const LOCAL_RE = /^http:\/\/127\.0\.0\.1:\d+$/;

export function divertModule(asar) {
  const hits = findByContent(asar, ['LS_CLOUD_CODE_ENDPOINT', '--cloud_code_endpoint']);
  if (hits.length === 1) return { ok: true, path: hits[0], via: 'const' };
  if (hits.length > 1) return { ok: false, why: 'ambiguous', hits };
  // 次要锚点：直接找 cloudcode 端点 URL 字面量（常量名被改 / 模块被拆分时的回退）
  const urlHits = findByContent(asar, ['daily-cloudcode-pa.googleapis.com']);
  if (urlHits.length === 1) return { ok: true, path: urlHits[0], via: 'url' };
  return { ok: false, why: urlHits.length ? 'ambiguous' : 'module-missing', hits: urlHits };
}

export function divertConstants(asar, modulePath, via = 'const') {
  const text = readEntry(asar, modulePath)?.toString('utf8') || '';
  const all = [...text.matchAll(/'https?:\/\/[^'\s]+'/g)].map((m) => m[0]);
  return via === 'url' ? all.filter((c) => /cloudcode-pa\.googleapis\.com/i.test(c)) : all;
}

export function planDivert(asarPath, port) {
  const asar = openAsar(asarPath);
  const loc = divertModule(asar);
  if (!loc.ok) return { ok: false, why: loc.why };
  const text = readEntry(asar, loc.path).toString('utf8');
  const consts = divertConstants(asar, loc.path, loc.via);
  if (consts.length === 0) return { ok: false, why: 'constants-missing' };
  if (consts.every((c) => LOCAL_RE.test(c.slice(1, -1)))) {
    return { ok: true, changed: false, path: loc.path, via: loc.via, port: Number(consts[0].slice(1, -1).split(':').pop()), constants: consts };
  }
  const base = `http://127.0.0.1:${port}`;
  let next = text;
  for (const c of consts) next = next.split(c).join(`'${base}'`);
  return { ok: true, changed: next !== text, path: loc.path, via: loc.via, constants: consts, override: Buffer.from(next, 'utf8') };
}

export function statusDivert(asarPath) {
  try {
    const asar = openAsar(asarPath);
    const loc = divertModule(asar);
    if (!loc.ok) return { state: 'unknown', why: loc.why };
    const consts = divertConstants(asar, loc.path, loc.via);
    const local = consts.length > 0 && consts.every((c) => LOCAL_RE.test(c.slice(1, -1)));
    const port = local ? Number(consts[0].slice(1, -1).split(':').pop()) : null;
    return { state: local ? 'local' : 'remote', local, port, via: loc.via, constants: consts };
  } catch (error) {
    return { state: 'error', why: error.message };
  }
}
