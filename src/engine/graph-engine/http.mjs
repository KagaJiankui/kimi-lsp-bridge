// graph-engine HTTP front: serves /query and /health. Queries operate on the
// fused code graph (LSP + ctags + tree-sitter).
'use strict';

import http from 'node:http';
import { GraphRuntime } from './runtime.mjs';

export function createGraphHttpServer(runtime, onLog = () => {}, defaultWorkspace = process.cwd()) {
  return http.createServer(async (req, res) => {
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    const send = (code, obj) => { res.statusCode = code; res.end(JSON.stringify(obj)); };

    try {
      if (req.method === 'GET' && req.url === '/health') return send(200, { ok: true, pid: process.pid });
      if (req.method === 'POST' && req.url === '/query') {
        const body = await readBody(req);
        const result = await handleGraphQuery(runtime, body, defaultWorkspace);
        return send(200, result);
      }
      if (req.method === 'POST' && req.url === '/index') {
        const body = await readBody(req);
        const stats = await runtime.index(body.workspace, body.languages ?? []);
        return send(200, stats);
      }
      // Event-driven refresh from a hook (session end, subagent start). Goes
      // through the monostable coalescer and answers immediately with whether
      // the request was accepted, so a short-lived hook never blocks on a
      // rebuild.
      if (req.method === 'POST' && req.url === '/refresh') {
        const body = await readBody(req);
        const accepted = runtime.notifyChange(body.workspace);
        return send(202, { accepted, ...runtime.refresher.stats });
      }
      // Per-edit signal from a PostToolUse hook. Carries the files the agent
      // just wrote, which become the MRU set the next query checks first. A
      // hook is a short-lived process, so it cannot hold this state itself —
      // the engine has to own it. Answers 200 immediately (no I/O beyond a Map
      // insert) so the hook never pays for it.
      if (req.method === 'POST' && req.url === '/touch') {
        const body = await readBody(req);
        const files = Array.isArray(body.files) ? body.files : (body.file ? [body.file] : []);
        const accepted = runtime.touchFiles(body.workspace ?? defaultWorkspace, files);
        return send(200, { accepted, touched: files.length });
      }
      // Diagnostics for the cooldown: how stale is the long tail, how much has
      // been checked, what the adaptive per-file stat estimate is.
      if (req.method === 'GET' && req.url === '/cooldown/status') {
        const now = Date.now();
        return send(200, {
          ...runtime.cooldown.stats,
          known: runtime.cooldown.files.length,
          mru: runtime.cooldown.mru.size,
          cursor: runtime.cooldown.cursor,
          stalenessMs: Math.round(runtime.cooldown.staleness(now)),
          fullyFresh: runtime.cooldown.isFullyFresh(now),
        });
      }
      if (req.method === 'GET' && req.url === '/refresh/status') {
        return send(200, runtime.refresher.stats);
      }
      // Synchronous variant: wait for the refresh to land. Used by tests and by
      // callers that must observe the new state.
      if (req.method === 'POST' && req.url === '/refresh/sync') {
        const body = await readBody(req);
        await runtime.ensureIndexed(body.workspace);
        return send(200, runtime.graph.stats());
      }
      return send(404, { error: 'not found' });
    } catch (err) {
      onLog('error', `graph-http: ${err.message}`);
      return send(500, { error: err.message });
    }
  });
}

async function handleGraphQuery(runtime, body, defaultWorkspace) {
  const { method, workspace, uri, position, name, hops } = body;
  const ws = workspace ?? defaultWorkspace;
  switch (method) {
    case 'definition': return runtime.definition(ws, uri, position);
    case 'type_definition': return runtime.typeDefinition(ws, uri, position);
    case 'references': return runtime.references(ws, uri, position);
    case 'callers': return runtime.callers(ws, uri, position);
    case 'callees': return runtime.callees(ws, uri, position);
    case 'find_symbol': return runtime.findSymbol(ws, name);
    case 'subgraph': return runtime.subgraph(ws, uri, position, hops);
    default: throw new Error(`unknown graph query method: ${method}`);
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
