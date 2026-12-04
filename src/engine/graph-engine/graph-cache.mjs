// Persistent cache for the code graph.
//
// Building the graph means reading and regex-scanning every source file in the
// workspace; on a mid-size repo that is seconds, on a monorepo minutes. The
// result changes only when a file changes, so it is cached on disk and
// invalidated per file by (mtimeMs, size).
//
// Format: a compact line-oriented text body, then a single compression pass.
// Line orientation (rather than JSON) keeps the decoded payload small and lets
// us skip a JSON.parse of the whole graph, which costs more than the inflate
// itself on large repos. zstd is preferred (fast decode at a good ratio); gzip
// is the fallback for Node builds without zstd.
'use strict';

import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import { CONFIG_DIR } from '../../lib/config.mjs';

const MAGIC = 'LSPBRIDGEGRAPH1';
// v2 is a binary body: length-prefixed strings, no escaping. The header carries
// the version so an old file still decodes through the v1 path.
const MAGIC2 = 'LSPBRIDGEGRAPH2';
const CODEC_ZSTD = 'zstd';
const CODEC_GZIP = 'gzip';

export function hasZstd() {
  return typeof zlib.zstdCompressSync === 'function' && typeof zlib.zstdDecompressSync === 'function';
}

function hashWorkspace(workspaceRoot) {
  const norm = path.resolve(workspaceRoot).replace(/[\\/]+/g, '/').replace(/\/+$/, '').toLowerCase();
  return crypto.createHash('sha1').update(norm).digest('hex').slice(0, 16);
}

export function cachePathFor(workspaceRoot) {
  return path.join(CONFIG_DIR(), 'graph-cache', `${hashWorkspace(workspaceRoot)}.graph.zst`);
}

/** (mtimeMs, size) per file — the invalidation key. */
export function fingerprintFiles(files) {
  const out = new Map();
  for (const f of files) {
    try {
      const st = fs.statSync(f);
      out.set(f, `${st.mtimeMs}:${st.size}`);
    } catch { /* vanished mid-scan; treat as changed */ }
  }
  return out;
}

/**
 * Escape one field for the v1 line-oriented format. Kept only so old caches
 * still decode; new writes use the binary format below.
 *
 * What this cost, measured on a 132k-node workspace: 33.9MB of text, of which
 * 1.93MB was backslashes — every Windows path separator doubled — plus a full
 * regex pass per field on both encode and decode. The escape existed because
 * TAB and newline would split a record; but real data contains ZERO tabs and
 * ZERO newlines (node keys/names/files come from identifiers and paths). A
 * length-prefixed binary layout removes the need for escaping entirely, and
 * with it 25% of the load time (esc 4.1% + unesc 16% + decode 5.1%).
 */
function esc(v) {
  if (v === undefined || v === null) return '';
  return String(v).replace(/\\/g, '\\\\').replace(/\t/g, '\\t').replace(/\n/g, '\\n').replace(/\r/g, '\\r');
}

function unesc(v) {
  if (v === undefined) return '';
  return v.replace(/\\([\\tnr])/g, (_, c) => (c === '\\' ? '\\' : c === 't' ? '\t' : c === 'n' ? '\n' : '\r'));
}

/**
 * Binary v2 encoder with a string pool.
 *
 * Layout: `MAGIC2`, then the pool (every distinct string once), then records
 * that reference the pool by varint index.
 *
 * Why a pool: file paths repeat massively across nodes. On a 132k-node
 * workspace the `file` fields alone hold 11.43MB of bytes for 5,204 distinct
 * paths (511KB), and `key` embeds the path again. Pooling cuts the payload and,
 * more importantly, lets the decoder hand out the SAME string object for every
 * reference — V8 interns short strings but not 60-char paths, so the naive
 * decoder allocated 132k near-identical path strings.
 *
 * It also repairs a compression regression: raw binary (no escaping) is 7%
 * smaller than the v1 text, but compresses 14% WORSE, because varint length
 * prefixes and interleaved field boundaries break zstd's match distances. A
 * pool restores long identical runs.
 *
 * @param {{nodes: Array, edges: Array}} graph
 * @param {Map<string,string>} fingerprints
 * @returns {Buffer}
 */
export function encodeGraphBinary(graph, fingerprints) {
  // ---- pass 1: intern every string ----
  const pool = [];
  const index = new Map();
  const intern = (v) => {
    if (v === undefined || v === null) return 0;
    const s = String(v);
    let id = index.get(s);
    if (id === undefined) {
      id = pool.length;
      index.set(s, id);
      pool.push(s);
    }
    return id;
  };

  const fpList = [...fingerprints];
  for (const [file, fp] of fpList) { intern(file); intern(fp); }
  for (const n of graph.nodes) { intern(n.key); intern(n.kind); intern(n.file); intern(n.name); intern(n.detail); }
  for (const e of graph.edges) { intern(e.from); intern(e.to); intern(e.type); intern(e.file); }

  // Intern ids are 0-based, so every reference needs `id + 1` to keep 0 free
  // for "absent" — that keeps `detail`/`file` round-tripping as '' vs missing
  // without a separate presence bitmap.
  const chunks = [];
  let size = 0;
  const push = (buf) => { chunks.push(buf); size += buf.length; };
  const varint = (n) => {
    let v = n >>> 0;
    const out = [];
    while (v >= 0x80) { out.push((v & 0x7f) | 0x80); v >>>= 7; }
    out.push(v);
    push(Buffer.from(out));
  };

  push(Buffer.from(MAGIC2, 'ascii'));

  // ---- pool section ----
  varint(pool.length);
  const blobParts = [];
  let blobLen = 0;
  const offsets = [];
  let cursor = 0;
  for (const s of pool) {
    const b = Buffer.from(s, 'utf8');
    offsets.push(cursor, b.length);
    blobParts.push(b);
    blobLen += b.length;
    cursor += b.length;
  }
  varint(blobLen);
  push(Buffer.concat(blobParts, blobLen));
  for (let i = 0; i < offsets.length; i += 2) { varint(offsets[i]); varint(offsets[i + 1]); }

  // ---- records ----
  varint(fpList.length);
  for (const [file, fp] of fpList) { varint(intern(file) + 1); varint(intern(fp) + 1); }

  varint(graph.nodes.length);
  for (const n of graph.nodes) {
    varint(intern(n.key) + 1);
    varint(intern(n.kind) + 1);
    varint(intern(n.file) + 1);
    varint(intern(n.name) + 1);
    varint(intern(n.detail) + 1);
    varint(Number(n.line) || 0);
  }

  varint(graph.edges.length);
  for (const e of graph.edges) {
    varint(intern(e.from) + 1);
    varint(intern(e.to) + 1);
    varint(intern(e.type) + 1);
    varint(intern(e.file) + 1);
  }

  return Buffer.concat(chunks, size);
}

/**
 * Decode a v2 body. Every string comes from the pool, so repeated paths are the
 * same object in memory rather than 132k copies.
 */
export function decodeGraphBinary(buf) {
  if (buf.length < MAGIC2.length || buf.toString('ascii', 0, MAGIC2.length) !== MAGIC2) {
    throw new Error('graph cache: bad binary magic');
  }
  let off = MAGIC2.length;
  const varint = () => {
    let v = 0;
    let shift = 0;
    for (;;) {
      // A truncated body must throw: `buf[off]` past the end is undefined and
      // `undefined & 0x7f` is 0, which would silently end the varint and hand
      // back a bogus, plausible-looking 0.
      if (off >= buf.length) throw new Error('graph cache: truncated binary body');
      const b = buf[off++];
      v |= (b & 0x7f) << shift;
      if ((b & 0x80) === 0) break;
      shift += 7;
      if (shift > 35) throw new Error('graph cache: varint overflow');
    }
    return v >>> 0;
  };

  // ---- pool ----
  const poolSize = varint();
  const blobLen = varint();
  if (off + blobLen > buf.length) throw new Error('graph cache: truncated string pool');
  const blob = buf;
  const blobStart = off;
  off += blobLen;
  const pool = new Array(poolSize);
  for (let i = 0; i < poolSize; i++) {
    const start = varint();
    const len = varint();
    if (blobStart + start + len > blobStart + blobLen) throw new Error('graph cache: pool entry out of range');
    pool[i] = len === 0 ? '' : blob.toString('utf8', blobStart + start, blobStart + start + len);
  }
  // 0 = absent, n = pool[n-1]
  const ref = () => {
    const v = varint();
    if (v === 0) return '';
    if (v > pool.length) throw new Error('graph cache: string reference out of range');
    return pool[v - 1];
  };

  // ---- records ----
  const fingerprints = new Map();
  const fpCount = varint();
  for (let i = 0; i < fpCount; i++) {
    const file = ref();
    const fp = ref();
    fingerprints.set(file, fp);
  }

  const nodeCount = varint();
  const nodes = new Array(nodeCount);
  for (let i = 0; i < nodeCount; i++) {
    const key = ref();
    const kind = ref();
    const file = ref();
    const name = ref();
    const detail = ref();
    const line = varint();
    nodes[i] = { key, kind, file, name, detail, line };
  }

  const edgeCount = varint();
  const edges = new Array(edgeCount);
  for (let i = 0; i < edgeCount; i++) {
    const from = ref();
    const to = ref();
    const type = ref();
    const file = ref();
    edges[i] = { from, to, type, file: file || undefined };
  }

  return { nodes, edges, fingerprints };
}

/**
 * v1 text encoder, kept for the cache-compat test only. New writes use
 * `encodeGraphBinary`.
 * @param {{nodes: Array, edges: Array}} graph plain-data view of CodeGraph
 * @param {Map<string,string>} fingerprints
 */
export function encodeGraph(graph, fingerprints) {
  const lines = [MAGIC];
  lines.push(`F\t${fingerprints.size}`);
  for (const [file, fp] of fingerprints) lines.push(`f\t${esc(fp)}\t${esc(file)}`);
  lines.push(`N\t${graph.nodes.length}`);
  for (const n of graph.nodes) {
    // key is derivable but keep it: cheaper than recomputing on load.
    lines.push(`n\t${esc(n.key)}\t${esc(n.kind)}\t${Number(n.line) || 0}\t${esc(n.file)}\t${esc(n.name)}`);
  }
  lines.push(`E\t${graph.edges.length}`);
  for (const e of graph.edges) lines.push(`e\t${esc(e.from)}\t${esc(e.to)}\t${esc(e.type)}\t${esc(e.file)}`);
  return lines.join('\n');
}

export function decodeGraph(text) {
  const lines = text.split('\n');
  if (lines[0] !== MAGIC) throw new Error('graph cache: bad magic');
  const nodes = [];
  const edges = [];
  const fingerprints = new Map();
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i];
    if (line.length < 2) continue;
    // Single-char tag followed by a TAB. Check length first: `n` rows also
    // contain the letter f in paths, so a prefix test is not enough.
    const tag = line[0];
    if (line[1] !== '\t') continue;
    const parts = line.split('\t');
    switch (tag) {
      case 'f': // f <fingerprint> <file>
        fingerprints.set(unesc(parts[2]), unesc(parts[1]));
        break;
      case 'n': // n <key> <kind> <line> <file> <name>
        nodes.push({
          key: unesc(parts[1]), kind: unesc(parts[2]), line: Number(parts[3]) || 0,
          file: unesc(parts[4]), name: unesc(parts[5]),
        });
        break;
      case 'e': // e <from> <to> <type> <file>
        edges.push({
          from: unesc(parts[1]), to: unesc(parts[2]), type: unesc(parts[3]),
          file: parts[4] ? unesc(parts[4]) : undefined,
        });
        break;
      default: // 'F' / 'N' / 'E' count markers
        break;
    }
  }
  return { nodes, edges, fingerprints };
}

export function compress(input) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(String(input), 'utf8');
  if (hasZstd()) {
    return {
      codec: CODEC_ZSTD,
      data: zlib.zstdCompressSync(buf, { params: { [zlib.constants.ZSTD_c_compressionLevel]: 3 } }),
    };
  }
  return { codec: CODEC_GZIP, data: zlib.gzipSync(buf, { level: 6 }) };
}

/**
 * Inflate to a Buffer. v2 bodies stay binary; v1 bodies were UTF-8 text, and
 * the caller decides which decoder to use via the magic prefix.
 */
export function decompress(codec, data) {
  if (codec === CODEC_ZSTD) {
    if (!hasZstd()) throw new Error('graph cache: zstd unsupported by this Node build');
    return zlib.zstdDecompressSync(data);
  }
  if (codec === CODEC_GZIP) return zlib.gunzipSync(data);
  throw new Error(`graph cache: unknown codec ${codec}`);
}

/** Read the cache header (codec + byte length) without decoding the body. */
function readHeader(file) {
  const fd = fs.openSync(file, 'r');
  try {
    const head = Buffer.alloc(64);
    const n = fs.readSync(fd, head, 0, 64, 0);
    const firstNl = head.subarray(0, n).indexOf(0x0a);
    if (firstNl < 0) return null;
    const header = JSON.parse(head.subarray(0, firstNl).toString('utf8'));
    return { header, bodyOffset: firstNl + 1 };
  } finally {
    fs.closeSync(fd);
  }
}

export function writeCache(workspaceRoot, payload) {
  const file = cachePathFor(workspaceRoot);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const { codec, data } = compress(payload);
  const raw = Buffer.isBuffer(payload) ? payload.length : Buffer.byteLength(String(payload), 'utf8');
  const header = Buffer.from(JSON.stringify({ v: 2, codec, bytes: data.length }) + '\n', 'utf8');
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, Buffer.concat([header, data]));
  fs.renameSync(tmp, file); // atomic swap; a half-written cache is worse than none
  return { file, codec, compressed: data.length, raw };
}

/**
 * Load a cache if it exists and every recorded file still matches.
 * @returns {null | {nodes: Array, edges: Array, hits: number, misses: number}}
 */
export function readCache(workspaceRoot, currentFingerprints) {
  const file = cachePathFor(workspaceRoot);
  if (!fs.existsSync(file)) return null;

  const head = readHeader(file);
  if (!head) return null;
  const { header, bodyOffset } = head;
  const body = fs.readFileSync(file).subarray(bodyOffset);
  if (body.length !== header.bytes) return null;

  let raw;
  try { raw = decompress(header.codec, body); } catch { return null; }

  let parsed;
  try {
    // Dispatch on the magic inside the decompressed body, not the header
    // version: that keeps one source of truth if the format changes again.
    const isV2 = raw.length >= MAGIC2.length && raw.toString('ascii', 0, MAGIC2.length) === MAGIC2;
    parsed = isV2 ? decodeGraphBinary(raw) : decodeGraph(raw.toString('utf8'));
  } catch { return null; }

  // Invalidate per file: any changed/added/removed file means a rebuild.
  if (parsed.fingerprints.size !== currentFingerprints.size) return null;
  for (const [f, fp] of currentFingerprints) {
    if (parsed.fingerprints.get(f) !== fp) return null;
  }
  return { nodes: parsed.nodes, edges: parsed.edges, hits: parsed.fingerprints.size, misses: 0 };
}

export function invalidateCache(workspaceRoot) {
  try { fs.rmSync(cachePathFor(workspaceRoot), { force: true }); } catch { /* ignore */ }
}
