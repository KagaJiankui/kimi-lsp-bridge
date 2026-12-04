// HTTP front for the lsp-engine: exposes a small JSON API over localhost so
// the MCP frontends and the hook injector can share one set of warm LSP daemons.
//   POST /query  { method, workspace, uri, position, range, ... }
//   POST /inject { workspace, paths, deepRules }
//   GET  /health
'use strict';

import http from 'node:http';
import { normalizeUri } from '../../lib/uri.mjs';

export function createHttpServer(runtime, onLog = () => {}, defaultWorkspace = process.cwd()) {
  return http.createServer(async (req, res) => {
    res.setHeader('Content-Type', 'application/json; charset=utf-8');

    const send = (code, obj) => {
      res.statusCode = code;
      res.end(JSON.stringify(obj));
    };

    try {
      if (req.method === 'GET' && req.url === '/health') {
        return send(200, { ok: true, pid: process.pid });
      }

      if (req.method === 'POST' && req.url === '/query') {
        const body = await readBody(req);
        const result = await handleQuery(runtime, body, defaultWorkspace);
        return send(200, result);
      }

      if (req.method === 'POST' && req.url === '/inject') {
        const body = await readBody(req);
        const { buildInjection, extractPaths } = await import('./inject.mjs');
        const paths = body.paths ?? extractPaths(body.prompt);
        const ws = body.workspace ?? defaultWorkspace;
        const result = await buildInjection(runtime, ws, paths, {
          deepRules: body.deepRules ?? true,
        });
        return send(200, result ?? { message: null });
      }

      return send(404, { error: 'not found' });
    } catch (err) {
      onLog('error', `http: ${err.message}`);
      return send(500, { error: err.message });
    }
  });
}

async function handleQuery(runtime, body, defaultWorkspace) {
  const { method, workspace, uri: rawUri, position, range, context, query, newName, only } = body;
  const ws = workspace ?? defaultWorkspace;
  // One normalisation point for every method. LSP servers key their diagnostic
  // buffers and symbol tables by URI string, so a bare Windows path
  // ("D:/x/y.md") never matches the "file:///d%3A/x/y.md" they publish — the
  // query silently returns []. normalizeUri() already existed but was unused.
  const uri = rawUri ? normalizeUri(rawUri).uri : rawUri;
  const norm = (pos) => {
    if (!pos) return pos;
    // Accept {line, character} or {line, column} (1-based line tolerated).
    let line = pos.line ?? pos.row ?? 0;
    let character = pos.character ?? pos.column ?? pos.col ?? 0;
    if (pos._oneBasedLine) line -= 1;
    if (pos.line !== undefined && pos.line >= 1) { /* keep 0-based default; caller may pass raw */ }
    return { line, character };
  };
  const pos = norm(position);
  const rng = range ? { start: norm(range.start), end: norm(range.end) } : undefined;

  switch (method) {
    case 'definition': return runtime.definition(ws, uri, pos);
    case 'type_definition': return runtime.typeDefinition(ws, uri, pos);
    case 'references': return runtime.references(ws, uri, pos, context);
    case 'hover': return runtime.hover(ws, uri, pos);
    case 'diagnostics': return runtime.diagnostics(ws, uri);
    case 'code_action': return runtime.codeAction(ws, uri, rng, only);
    case 'format': return runtime.format(ws, uri, rng);
    case 'lint': return runtime.lint(ws, uri);
    case 'completion': return runtime.completion(ws, uri, pos);
    case 'document_symbols': return runtime.documentSymbols(ws, uri);
    case 'workspace_symbols': return runtime.workspaceSymbols(ws, query);
    case 'type_inference': return runtime.typeInference(ws, uri, pos);
    case 'signature_help': return runtime.signatureHelp(ws, uri, pos);
    case 'rename': return runtime.rename(ws, uri, pos, newName);
    default: throw new Error(`unknown query method: ${method}`);
  }
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (c) => { data += c; if (data.length > 10 * 1024 * 1024) { reject(new Error('body too large')); req.destroy(); } });
    req.on('end', () => { try { resolve(JSON.parse(data || '{}')); } catch (e) { reject(e); } });
    req.on('error', reject);
  });
}
