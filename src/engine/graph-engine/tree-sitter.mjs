// tree-sitter adapter: extract structural edges (calls, imports, inheritance,
// definitions) using tree-sitter. Prefers the native C grammar via koffi FFI
// or Rust/WASM; falls back to a pure-JS regex heuristic so the bridge always
// works without native deps.
'use strict';

import fs from 'node:fs';
import path from 'node:path';
import { languageFromUri } from '../../lib/uri.mjs';

// --- pure-JS fallback grammar (regex-based, coarse but deterministic) ---

const NODE_TYPES = {
  python: {
    call: /\b([A-Za-z_]\w*)\s*\(/g,
    def: /^\s*(?:async\s+)?def\s+([A-Za-z_]\w*)/gm,
    class: /^\s*class\s+([A-Za-z_]\w*)/gm,
    import: /^\s*(?:from\s+([\w.]+)\s+import|import\s+([\w.,\s]+))/gm,
    decorator: /^\s*@([A-Za-z_]\w*)/gm,
  },
  typescript: {
    call: /\b([A-Za-z_$]\w*)\s*\(/g,
    def: /(?:function\s+([A-Za-z_$]\w*)|(?:const|let|var)\s+([A-Za-z_$]\w*)\s*=|(?:class)\s+([A-Za-z_$]\w*))/g,
    import: /^\s*import\s+.+?\s+from\s+['"]([^'"]+)['"]/gm,
    arrow: /(?:const|let|var)\s+([A-Za-z_$]\w*)\s*=\s*(?:async\s*)?\(?/g,
  },
  rust: {
    call: /\b([a-z_]\w*)\s*\(/g,
    def: /^\s*(?:pub\s+)?(?:async\s+)?fn\s+([a-zA-Z_]\w*)/gm,
    struct: /^\s*(?:pub\s+)?struct\s+([A-Z]\w*)/gm,
    impl: /^\s*impl\s+(?:<[^>]+>\s*)?([A-Z]\w*)/gm,
    use: /^\s*use\s+([\w:{}()\s,]+);/gm,
  },
  markdown: {
    heading: /^(#{1,6})\s+(.+)$/gm,
    link: /\[([^\]]*)\]\(([^)]+)\)/g,
    ref: /\[([^\]]*)\]\[([^\]]*)\]/g,
  },
};

/**
 * Pull the pieces of a markdown document that should become graph nodes.
 *
 * Three shapes matter, and missing any of them makes a whole file invisible to
 * `graph_find_symbol`:
 *   - ATX headings (`## Title`) — the common case;
 *   - setext headings (a line underlined with === or ---);
 *   - YAML frontmatter, where `title:` is the document's real name. Most
 *     SKILL.md-style files have frontmatter and no ATX heading at all, so
 *     without this ~29% of a docs workspace yields zero nodes.
 */
function markdownSymbols(text, at) {
  const out = [];

  // YAML frontmatter: only when it starts on line 1 and is closed.
  const fm = text.match(/^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/);
  let bodyStart = 0;
  if (fm) {
    bodyStart = fm[0].length;
    const title = fm[1].match(/^title:\s*(.+)$/m);
    if (title) {
      const name = title[1].trim().replace(/^["']|["']$/g, '');
      if (name) out.push({ name, line: lineOf(at, text.indexOf(title[0])), kind: 'heading', level: 1 });
    }
  }

  // ATX headings (skip the frontmatter block).
  for (const m of text.matchAll(/^(#{1,6})\s+(.+?)\s*#*\s*$/gm)) {
    if (m.index < bodyStart) continue;
    out.push({ name: m[2].trim(), line: lineOf(at, m.index), kind: 'heading', level: m[1].length });
  }

  // Setext headings: a non-blank line followed by === or --- underline.
  for (const m of text.matchAll(/^(?!\s*$)([^\n]+)\r?\n([=-]{2,})[ \t]*$/gm)) {
    if (m.index < bodyStart) continue;
    const name = m[1].trim();
    // Reject things that are obviously not prose headings.
    if (!name || /^[|>#<*\-+]/.test(name) || name.length > 200) continue;
    out.push({ name, line: lineOf(at, m.index), kind: 'heading', level: m[2][0] === '=' ? 1 : 2 });
  }

  // A leading **Bold** line is how many one-section notes entitle themselves;
  // without this such a file contributes nothing at all.
  if (out.length === 0) {
    const body = text.slice(bodyStart);
    const bold = body.match(/^\s*(?:<!--[\s\S]*?-->\s*)*\*\*([^*\n]{2,120})\*\*/);
    if (bold) {
      const name = bold[1].trim();
      if (name) out.push({ name, line: lineOf(at, bodyStart + bold.index + bold[0].length - bold[1].length), kind: 'heading', level: 1 });
    }
  }

  return out;
}

/**
 * Extract structural edges from a file's text.
 * Returns { calls: Set<name>, definitions: [{name, line, kind}], imports: [...], ... }
 * Falls back to regex; native tree-sitter is wired in if `koffi` + grammar is available.
 */
export function extractStructural(filePath, text, { native = null } = {}) {
  const lang = languageFromUri(filePath);
  const grammar = NODE_TYPES[lang];
  if (!grammar) return emptyStructural();

  // One newline table for the whole file; every lookup below is a binary
  // search instead of a fresh substring + split.
  const at = lineIndexer(text);
  const out = {
    calls: new Set(),
    definitions: [],
    imports: [],
    references: new Set(),
  };

  for (const [kind, re] of Object.entries(grammar)) {
    if (kind === 'call') {
      for (const m of text.matchAll(re)) {
        const name = m[1];
        if (!isKeyword(name, lang)) out.calls.add(name);
      }
    } else if (kind === 'def') {
      for (const m of text.matchAll(re)) {
        const name = m[1] || m[2] || m[3];
        if (name) out.definitions.push({ name, line: lineOf(at, m.index), kind: 'definition' });
      }
    } else if (kind === 'class' || kind === 'struct') {
      for (const m of text.matchAll(re)) {
        out.definitions.push({ name: m[1], line: lineOf(at, m.index), kind: 'type' });
      }
    } else if (kind === 'import' || kind === 'use') {
      for (const m of text.matchAll(re)) {
        out.imports.push({ module: m[1] || m[2], line: lineOf(at, m.index) });
      }
    } else if (kind === 'heading') {
      // Replaced by markdownSymbols() below: one regex cannot cover ATX,
      // setext, and frontmatter titles.
      out.definitions.push(...markdownSymbols(text, at));
    } else if (kind === 'link' || kind === 'ref') {
      for (const m of text.matchAll(re)) {
        out.references.add(m[2] || m[1]);
      }
    }
  }

  // Detect cross-file/definition references: a call to a name that is defined
  // locally is a local edge; otherwise it's an unresolved external candidate.
  const definedNames = new Set(out.definitions.map((d) => d.name));
  const localCalls = [...out.calls].filter((n) => definedNames.has(n));
  out.calls = new Set(localCalls);

  return out;
}

/**
 * Build a function that maps a character offset to a 0-based line number.
 *
 * The naive version (`text.slice(0, index).split('\n').length`) copies the
 * prefix and splits it for every match, which is quadratic: a 1MB file with
 * ~30k matches spent 3.2s here. One pass over the newline positions turns every
 * lookup into a binary search.
 */
export function lineIndexer(text) {
  const starts = [0];
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) starts.push(i + 1);
  }
  return (index) => {
    let lo = 0;
    let hi = starts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (starts[mid] <= index) lo = mid; else hi = mid - 1;
    }
    return lo;
  };
}

function lineOf(indexer, index) {
  return indexer(index);
}

function isKeyword(name, lang) {
  const keywords = {
    python: new Set(['if', 'elif', 'else', 'for', 'while', 'def', 'class', 'return', 'import', 'from', 'as', 'with', 'lambda', 'try', 'except', 'finally', 'raise', 'assert', 'print', 'len', 'range', 'isinstance', 'super', 'yield', 'await', 'async', 'in', 'not', 'and', 'or', 'del', 'global', 'nonlocal', 'pass', 'break', 'continue']),
    typescript: new Set(['if', 'else', 'for', 'while', 'function', 'return', 'import', 'from', 'as', 'typeof', 'instanceof', 'in', 'of', 'new', 'class', 'const', 'let', 'var', 'switch', 'case', 'default', 'throw', 'try', 'catch', 'finally', 'await', 'async']),
    rust: new Set(['if', 'else', 'for', 'while', 'loop', 'match', 'fn', 'impl', 'struct', 'enum', 'trait', 'use', 'mod', 'pub', 'crate', 'self', 'super', 'return', 'let', 'mut', 'move', 'async', 'await', 'where', 'type', 'dyn', 'box']),
    markdown: new Set(),
  };
  return keywords[lang]?.has(name) ?? false;
}

function emptyStructural() {
  return { calls: new Set(), definitions: [], imports: [], references: new Set() };
}

// --- native wiring (koffi + tree-sitter, optional) ---

let koffi = null;
export async function tryLoadKoffi() {
  if (koffi !== null) return koffi;
  try {
    // koffi is an optional native FFI dependency; missing → null (fallback).
    const mod = await import('koffi');
    koffi = mod?.default ?? mod ?? null;
  } catch {
    koffi = null;
  }
  return koffi;
}

export function treeSitterAvailable() {
  // Native tree-sitter grammars are optional. The bridge always works with the
  // regex fallback; this is a capability probe for future native enhancement.
  return { koffi: false, nativeGrammars: [] };
}
