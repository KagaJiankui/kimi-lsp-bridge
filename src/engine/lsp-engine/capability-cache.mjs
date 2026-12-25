// Capability cache: what each language-server binary can actually do.
//
// Probing a server means spawning it and reading its `initialize` result. That
// is cheap once but wasteful on every engine start, and a managed plugin may
// live in a read-only-ish location with no writable state dir of its own — so
// the cache lives inside the plugin directory (gitignored) next to the code it
// describes.
//
// Invalidation is by binary fingerprint plus initialize context, not by name:
// a `ty` upgrade, or different argv / initializationOptions / client diagnostic
// capabilities, can change which capabilities a server advertises. The binary
// fingerprint is (realpath, size, mtimeMs, content sha) of the resolved binary.
//
// Storage: one compact binary file for all servers. A short JSON header plus a
// zstd body (gzip fallback), mirroring the graph cache so there is one
// compression story in this codebase rather than two.
'use strict';

import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { CONFIG_DIR } from '../../lib/config.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// Inside the plugin, so a managed copy persists it. `resolveLauncherAsync`
// gives us the resolved binary, which is what the fingerprint describes.
export const CACHE_DIR = () => process.env.KIMI_LSP_CAPABILITY_DIR
  || path.join(__dirname, '..', '..', '..', '.cache');
export const CACHE_FILE = () => path.join(CACHE_DIR(), 'capabilities.bin');

const MAGIC = 'LSPCAP2';
const CODEC_ZSTD = 'zstd';
const CODEC_GZIP = 'gzip';

function hasZstd() {
  return typeof zlib.zstdCompressSync === 'function' && typeof zlib.zstdDecompressSync === 'function';
}

/**
 * Identity of a binary, as a strong composite digest.
 *
 *   sha256(file bytes)            — the content itself
 *     XOR  sha256(size|mtime|path) — metadata, so an in-place rebuild that
 *                                    keeps the same bytes at a new mtime, or a
 *                                    byte-identical copy at another path, still
 *                                    gets a distinct key
 *   -> sha256(that 32-byte pair)  — one 16-hex-char key
 *
 * The content digest is computed on every call: size+mtime can stay identical
 * across a same-size in-place rewrite (coarse timestamp granularity, or an
 * explicitly preserved mtime), so memoizing by stat metadata would reuse a
 * stale sha. Hashing the bytes is the only sound proof.
 *
 * @param {string} binaryPath resolved executable
 */
export function fingerprintBinary(binaryPath) {
  try {
    const real = fs.realpathSync(binaryPath);
    const st = fs.statSync(real);
    const contentHex = crypto.createHash('sha256').update(fs.readFileSync(real)).digest('hex');

    const content = Buffer.from(contentHex, 'hex');
    const meta = crypto.createHash('sha256')
      .update(`${st.size}|${Math.round(st.mtimeMs)}|${real.toLowerCase()}`)
      .digest();
    const mixed = Buffer.alloc(32);
    for (let i = 0; i < 32; i++) mixed[i] = content[i] ^ meta[i];

    return {
      path: real,
      key: crypto.createHash('sha256').update(mixed).digest('hex').slice(0, 16),
      sha256: contentHex,
      size: st.size,
      mtimeMs: Math.round(st.mtimeMs),
    };
  } catch {
    return null;
  }
}

function canonicalJson(value) {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(canonicalJson);
  const out = {};
  for (const k of Object.keys(value).sort()) {
    if (value[k] !== undefined) out[k] = canonicalJson(value[k]);
  }
  return out;
}

/** Stable digest of the initialize-affecting context (null when absent). */
export function contextKey(context) {
  if (context === null || context === undefined) return null;
  let text;
  try { text = JSON.stringify(canonicalJson(context)); } catch { text = String(context); }
  if (text === undefined) return null;
  return crypto.createHash('sha256').update(text).digest('hex').slice(0, 16);
}

function slotKey(binaryPath, ctxKey) {
  return ctxKey ? `${binaryPath}\0${ctxKey}` : binaryPath;
}

function splitCacheArgs(a, b) {
  let table = null;
  let context = null;
  for (const arg of [a, b]) {
    if (arg instanceof Map) table = arg;
    else if (arg !== null && arg !== undefined) context = arg;
  }
  return { table, context };
}

/** What we store per server: the advertised capabilities, already normalised. */
export function normalizeProbe(probe) {
  const caps = probe?.capabilities ?? {};
  // LSP puts capability flags at the TOP level (`definitionProvider`), not under
  // `textDocument` — reading the nested path yields all-false. Servers may also
  // nest them under textDocument for older drafts, so both are checked.
  const td = caps.textDocument ?? {};
  const flag = (name) => Boolean(caps[name] ?? td[name]);

  const diagnosticProvider = caps.diagnosticProvider ?? td.diagnosticProvider;
  const diagnosticsPull = Boolean(diagnosticProvider);
  const workspaceDiagnostics = diagnosticProvider?.workspaceDiagnostics === true;
  return {
    definition: flag('definitionProvider'),
    typeDefinition: flag('typeDefinitionProvider'),
    declaration: flag('declarationProvider'),
    implementation: flag('implementationProvider'),
    references: flag('referencesProvider'),
    hover: flag('hoverProvider'),
    signatureHelp: flag('signatureHelpProvider'),
    documentSymbol: flag('documentSymbolProvider'),
    documentHighlight: flag('documentHighlightProvider'),
    completion: flag('completionProvider'),
    codeAction: flag('codeActionProvider'),
    rename: flag('renameProvider'),
    callHierarchy: flag('callHierarchyProvider'),
    semanticTokens: flag('semanticTokensProvider'),
    formatting: flag('documentFormattingProvider') || flag('documentRangeFormattingProvider'),
    workspaceSymbol: flag('workspaceSymbolProvider'),
    // initialize advertises document pull but cannot prove push support. With
    // no pull provider, retain push as the conservative document fallback.
    diagnosticsPush: !diagnosticsPull,
    diagnosticsPull,
    diagnosticsWorkspace: workspaceDiagnostics,
    workspaceDiagnostics,
    // Kept for reporting: which flags the server actually advertised, so a
    // stale-looking cache can be diagnosed without re-probing.
    advertised: Object.keys(caps).filter((k) => /Provider$/.test(k)).sort(),
    serverInfo: { name: probe?.serverInfo?.name ?? null, version: probe?.serverInfo?.version ?? null },
    probedAt: new Date().toISOString(),
  };
}

/** Which of our query families this probe can serve. */
export function familiesFromProbe(probe) {
  const fams = [];
  if (probe.definition) fams.push('definition');
  if (probe.typeDefinition) fams.push('typeDefinition');
  if (probe.references) fams.push('references');
  if (probe.hover) fams.push('hover');
  if (probe.signatureHelp) fams.push('signatureHelp');
  if (probe.completion) fams.push('completion');
  if (probe.diagnosticsPull || probe.diagnosticsPush) fams.push('diagnostics');
  return fams;
}

// ---- storage ----

function readHeader(file) {
  const fd = fs.openSync(file, 'r');
  try {
    const head = Buffer.alloc(512);
    const n = fs.readSync(fd, head, 0, 512, 0);
    const nl = head.subarray(0, n).indexOf(0x0a);
    if (nl < 0) return null;
    return { header: JSON.parse(head.subarray(0, nl).toString('utf8')), offset: nl + 1 };
  } catch {
    return null;
  } finally {
    fs.closeSync(fd);
  }
}

function compress(text) {
  const buf = Buffer.from(text, 'utf8');
  if (hasZstd()) {
    return { codec: CODEC_ZSTD, data: zlib.zstdCompressSync(buf, { params: { [zlib.constants.ZSTD_c_compressionLevel]: 3 } }) };
  }
  return { codec: CODEC_GZIP, data: zlib.gzipSync(buf, { level: 6 }) };
}

function decompress(codec, data) {
  if (codec === CODEC_ZSTD) return zlib.zstdDecompressSync(data).toString('utf8');
  if (codec === CODEC_GZIP) return zlib.gunzipSync(data).toString('utf8');
  throw new Error(`capability cache: unknown codec ${codec}`);
}

/**
 * Load the whole table, keyed by binary path plus optional context digest.
 * @returns {Map<string, {path: string, fingerprint: string, context: string|null, probe: object}>}
 */
export function loadTable() {
  const file = CACHE_FILE();
  const out = new Map();
  if (!fs.existsSync(file)) return out;
  let head;
  try { head = readHeader(file); } catch { return out; }
  if (!head) return out;
  let raw;
  try { raw = fs.readFileSync(file).subarray(head.offset); } catch { return out; }
  let parsed;
  try { parsed = JSON.parse(decompress(head.header.codec, raw)); } catch { return out; }
  if (!parsed || parsed.magic !== MAGIC || !Array.isArray(parsed.entries)) return out;
  for (const e of parsed.entries) {
    if (!e?.path || !e?.fingerprint || !e?.probe) continue;
    const ctx = e.context ?? null;
    out.set(slotKey(e.path, ctx), {
      path: e.path,
      fingerprint: e.fingerprint,
      context: ctx,
      probe: e.probe,
    });
  }
  return out;
}

export function saveTable(table) {
  const file = CACHE_FILE();
  const dir = path.dirname(file);
  try {
    fs.mkdirSync(dir, { recursive: true });
    const entries = [...table.entries()].map(([key, v]) => ({
      path: v.path ?? String(key).split('\0')[0],
      context: v.context ?? null,
      fingerprint: v.fingerprint,
      probe: v.probe,
    }));
    // Sorted so the file is stable across runs (easier to diff, and a no-op
    // rewrite produces identical bytes).
    entries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1
      : (a.context ?? '') < (b.context ?? '') ? -1 : (a.context ?? '') > (b.context ?? '') ? 1 : 0));
    const body = JSON.stringify({ magic: MAGIC, v: 2, entries });
    const { codec, data } = compress(body);
    const header = Buffer.from(JSON.stringify({ v: 2, codec, bytes: data.length, entries: entries.length }) + '\n', 'utf8');
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, Buffer.concat([header, data]));
    fs.renameSync(tmp, file);   // atomic; a torn cache is worse than a cold one
    return { file, codec, raw: Buffer.byteLength(body, 'utf8'), compressed: data.length, entries: entries.length };
  } catch (e) {
    return { error: e.message, file };
  }
}

/**
 * Look up a cached probe for this binary and initialize context, returning
 * null when the fingerprint or context no longer matches.
 */
export function getCached(binaryPath, tableOrContext = null, context = null) {
  const fp = fingerprintBinary(binaryPath);
  if (!fp) return null;
  const { table, context: ctx } = splitCacheArgs(tableOrContext, context);
  const t = table ?? loadTable();
  const ck = contextKey(ctx);
  const hit = t.get(slotKey(fp.path, ck));
  if (!hit || hit.fingerprint !== fp.key) return null;
  if ((hit.context ?? null) !== ck) return null;
  return hit.probe;
}

/** Store a probe result for this binary and context, persisting the table. */
export function putCached(binaryPath, probe, tableOrContext = null, context = null) {
  const fp = fingerprintBinary(binaryPath);
  if (!fp) return null;
  const { table, context: ctx } = splitCacheArgs(tableOrContext, context);
  const t = table ?? loadTable();
  const ck = contextKey(ctx);
  t.set(slotKey(fp.path, ck), { path: fp.path, fingerprint: fp.key, context: ck, probe });
  saveTable(t);
  return fp;
}

/** Drop entries whose binary is gone. Cheap enough to run at engine start. */
export function pruneTable(table = null) {
  const t = table ?? loadTable();
  let removed = 0;
  for (const [key, v] of [...t.entries()]) {
    const p = v?.path ?? String(key).split('\0')[0];
    if (!fs.existsSync(p)) { t.delete(key); removed++; }
  }
  if (removed) saveTable(t);
  return removed;
}

export function cacheStats() {
  const file = CACHE_FILE();
  try {
    const st = fs.statSync(file);
    const t = loadTable();
    return { file, bytes: st.size, entries: t.size, codec: readHeader(file)?.header?.codec ?? null };
  } catch {
    return { file, bytes: 0, entries: 0, codec: null };
  }
}
