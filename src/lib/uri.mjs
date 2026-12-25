// URI <-> filesystem path helpers (Windows-aware), built on node:url.
'use strict';

import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';

export function pathToUri(p) {
  return pathToFileURL(path.resolve(p)).href;
}

export function uriToPath(uri) {
  if (uri.startsWith('file://')) {
    try { return fileURLToPath(uri); } catch { /* fall through to heuristic */ }
  }
  // tolerate bare paths and POSIX-style file URIs on Windows
  return path.resolve(uri.replace(/^file:\/\//, ''));
}

export function isFilePathLike(uri) {
  return uri.startsWith('file://') || /^[a-zA-Z]:[\\/]/.test(uri) || uri.startsWith('/');
}

/** Normalize a model-supplied location into `{ uri, path }`. */
export function normalizeUri(uriOrPath) {
  const uri = isFilePathLike(uriOrPath) && !uriOrPath.startsWith('file://')
    ? pathToUri(uriOrPath)
    : uriOrPath;
  return { uri, path: uriToPath(uri) };
}

/** Infer a language key from a URI or plain path (robust to Windows vs POSIX). */
export function languageFromUri(uri, overrides = {}) {
  let p;
  try {
    p = uriToPath(uri);
  } catch {
    p = uri;
  }
  const ext = path.extname(p).toLowerCase();
  if (overrides[ext]) return overrides[ext];
  const base = path.basename(p).toLowerCase();
  switch (ext) {
    case '.py': return 'python';
    case '.ts': case '.tsx': case '.mts': case '.cts': case '.js': case '.jsx': case '.mjs': case '.cjs': return 'typescript';
    case '.rs': return 'rust';
    case '.md': case '.markdown': return 'markdown';
    case '.toml': return 'toml';
    case '.json': case '.jsonc': return 'json';
    case '.c': case '.h': case '.cpp': case '.hpp': case '.cc': case '.cxx': return 'cpp';
    case '.typ': return 'typst';
    case '.tex': return 'latex';
    default:
      if (base === 'cargo.toml') return 'rust';
      if (base === 'pyproject.toml') return 'python';
      return 'unknown';
  }
}
