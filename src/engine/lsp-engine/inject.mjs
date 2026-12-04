// Hook injection payload builder: turns LSP outline + diagnostics into a
// compact `message` string for the UserPromptSubmit hook. Fast path uses
// buffered diagnostics and documentSymbol (no deep LSP round-trips beyond
// what the engine already cached).
'use strict';

import path from 'node:path';
import { languageFromUri, pathToUri } from '../../lib/uri.mjs';

/** Build a compact, model-friendly context block for the given paths. */
export async function buildInjection(runtime, workspace, paths, { deepRules = true, maxDiagnostics = 12, maxSymbols = 40 } = {}) {
  const blocks = [];
  const seen = new Set();

  for (const raw of paths) {
    const uri = toUri(raw, workspace);
    if (!uri || seen.has(uri)) continue;
    seen.add(uri);

    const lang = runtime.languageOf(uri);
    const entries = [];

    try {
      const symbols = await runtime.documentSymbols(workspace, uri);
      const outline = flattenSymbols(symbols);
      if (outline.length) entries.push(['outline', outline.slice(0, maxSymbols)]);
    } catch { /* ignore */ }

    try {
      const diag = await runtime.diagnostics(workspace, uri);
      const flat = flattenDiagnostics(diag);
      if (flat.length) entries.push(['diagnostics', flat.slice(0, maxDiagnostics)]);
    } catch { /* ignore */ }

    if (entries.length === 0) continue;
    blocks.push(renderFileBlock(uri, lang, entries, deepRules));
  }

  if (blocks.length === 0) return null;
  return {
    message: 'LSP context:\n' + blocks.join('\n'),
  };
}

function toUri(p, workspace) {
  if (typeof p !== 'string') return null;
  const trimmed = p.trim();
  if (trimmed.startsWith('file://')) return trimmed;
  // absolute Windows/POSIX path
  if (/^[a-zA-Z]:[\\/]/.test(trimmed) || trimmed.startsWith('/')) return pathToUri(trimmed);
  // relative path (e.g. "README.md", "src/foo.py") → resolve against workspace
  try {
    return pathToUri(path.resolve(workspace, trimmed));
  } catch {
    return null;
  }
}

function flattenSymbols(entries) {
  const out = [];
  for (const { server, symbols } of entries) {
    for (const s of symbols ?? []) {
      collectSymbols(s, out);
    }
  }
  return out;
}

function collectSymbols(sym, out) {
  if (!sym) return;
  const range = sym.location?.range ?? sym.range ?? sym.selectionRange;
  out.push({ name: sym.name, kind: sym.kind, range, detail: sym.detail });
  for (const c of sym.children ?? []) collectSymbols(c, out);
}

function flattenDiagnostics(entries) {
  const out = [];
  const seen = new Set();
  for (const { server, diagnostics } of entries) {
    for (const d of diagnostics ?? []) {
      const k = `${d.range?.start?.line}:${d.range?.start?.character}:${d.message}`;
      if (seen.has(k)) continue;
      seen.add(k);
      out.push({ severity: d.severity, message: d.message, range: d.range, source: d.source, server });
    }
  }
  // errors first, then warnings, then info
  const rank = (s) => (s === 1 ? 0 : s === 2 ? 1 : 2);
  out.sort((a, b) => rank(a.severity) - rank(b.severity) || (a.range?.start?.line ?? 0) - (b.range?.start?.line ?? 0));
  return out;
}

function renderFileBlock(uri, lang, entries, deepRules) {
  const path = uri.replace(/^file:\/\//, '');
  const lines = [`### ${path} (${lang})`];
  for (const [kind, data] of entries) {
    if (kind === 'outline') {
      lines.push('Outline:');
      for (const s of data) {
        const ln = (s.range?.start?.line ?? 0) + 1;
        const detail = s.detail ? ` → ${s.detail}` : '';
        lines.push(`- L${ln} ${symbolKindLabel(s.kind)} ${s.name}${detail}`);
      }
    } else if (kind === 'diagnostics') {
      lines.push('Diagnostics:');
      for (const d of data) {
        const ln = (d.range?.start?.line ?? 0) + 1;
        const sev = severityLabel(d.severity);
        const src = d.source ? ` [${d.source}]` : '';
        lines.push(`- L${ln} ${sev}: ${d.message}${src}`);
      }
    }
  }
  if (deepRules) {
    for (const line of deepRuleHints(entries, lang)) lines.push(line);
  }
  return lines.join('\n');
}

/**
 * Cheap semantic hints derived from what the LSP already returned — no extra
 * round-trips. Opt out with `hook.deep_rules: false`.
 */
function deepRuleHints(entries, lang) {
  const hints = [];
  const outline = entries.find(([k]) => k === 'outline')?.[1] ?? [];
  const diags = entries.find(([k]) => k === 'diagnostics')?.[1] ?? [];

  const errors = diags.filter((d) => d.severity === 1);
  if (errors.length >= 3) {
    hints.push(`Hints: ${errors.length} errors in one file — fix the earliest first, later ones may be cascades.`);
  }
  if (diags.some((d) => /TODO|FIXME|XXX/i.test(d.message ?? ''))) {
    hints.push('Hints: unresolved TODO/FIXME reported by the server.');
  }
  // A very large flat symbol list is usually a file that wants splitting.
  if (outline.length > 120) {
    hints.push(`Hints: ${outline.length} symbols here — consider splitting this file.`);
  }
  if (lang === 'markdown') {
    const headings = outline.filter((s) => s.kind === 15);
    if (headings.length > 40) hints.push(`Hints: ${headings.length} headings — long document, prefer section-level edits.`);
  }
  return hints;
}

function symbolKindLabel(kind) {
  const map = {
    5: 'class', 6: 'method', 12: 'function', 13: 'var', 14: 'const',
    9: 'interface', 11: 'enum', 8: 'field', 23: 'struct', 7: 'property',
  };
  return map[kind] ?? `sym(${kind})`;
}

function severityLabel(sev) {
  return sev === 1 ? 'ERROR' : sev === 2 ? 'WARN' : sev === 3 ? 'INFO' : sev === 4 ? 'HINT' : '?';
}

/** Extract file paths referenced in a UserPromptSubmit prompt (array or string). */
export function extractPaths(prompt) {
  const text = typeof prompt === 'string' ? prompt : (Array.isArray(prompt) ? prompt.map((p) => p?.text ?? '').join(' ') : '');
  const paths = [];
  const EXT = String.raw`\.(?:py|tsx?|jsx?|mjs|cjs|rs|md|markdown|toml|jsonc?|c|h|cpp|hpp|cc|cxx|typ|tex)`;
  const seen = new Set();
  const add = (p) => { if (!seen.has(p)) { seen.add(p); paths.push(p); } };

  // 1) file:// URIs verbatim.
  const fileUriRe = new RegExp(String.raw`file://[^\s"'\u4e00-\u9fff]+` + EXT + String.raw`\b`, 'gi');
  for (const m of text.matchAll(fileUriRe)) add(m[0]);

  // 2) absolute paths: drive letter or a root-anchored "/". The lookbehinds
  //    keep the "/" inside "a/b/c.ts" from being mistaken for a root path.
  const absRe = new RegExp(
    String.raw`(?:(?<![A-Za-z0-9_.:\\/-])[A-Za-z]:[\\/]|(?<![\w\\/.-])/)[^\s"'\u4e00-\u9fff]+` + EXT + String.raw`\b`,
    'gi');
  for (const m of text.matchAll(absRe)) {
    const raw = m[0];
    // Don't re-capture the tail of a file:// URI already taken above.
    if (paths.some((p) => p.includes(raw))) continue;
    add(raw);
  }

  // 3) relative paths / bare filenames. Match the *longest* run of path
  //    segments ending in a known extension, then keep only the whole match —
  //    matching suffixes separately (e.g. "lsp-bridge\README.md" from
  //    "...\kimi-lsp-bridge\README.md") only produces paths that resolve to
  //    nothing and cost an extra engine round-trip.
  const relRe = new RegExp(
    String.raw`(?<![\w\\/])(?:[A-Za-z0-9_.-]+[\\/])*[A-Za-z0-9_.-]+` + EXT + String.raw`\b`,
    'gi');
  for (const m of text.matchAll(relRe)) {
    const raw = m[0];
    // A relative match sitting inside an already-captured path is redundant.
    if (paths.some((p) => p.includes(raw))) continue;
    add(raw);
  }
  return paths;
}
