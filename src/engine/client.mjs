// Engine client: shared by MCP frontends and the hook injector to reach a
// long-lived engine over localhost HTTP. Spawns the engine process on demand
// and waits for it to register its port (health check + poll).
'use strict';

import { spawn } from 'node:child_process';
import http from 'node:http';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { engineStatus, resolvePort } from '../lib/registry.mjs';
import { CONFIG_DIR } from '../lib/config.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const WORKSPACE_HINT = () => path.join(CONFIG_DIR(), 'workspace-hint.json');

/**
 * Resolve the active workspace for a tool call.
 * Order: explicit arg > hint file (per-session entry, legacy flat format,
 * then latest) > process.cwd().
 */
export function resolveWorkspace(explicit) {
  if (explicit && String(explicit).trim() !== '') return String(explicit).trim();
  try {
    const hint = JSON.parse(fs.readFileSync(WORKSPACE_HINT(), 'utf8'));
    const valid = (w) => typeof w === 'string' && w !== '' && fs.existsSync(w);
    // 1) entry for this session, if the hook wrote one
    const sessionId = process.env.KIMI_SESSION_ID;
    if (sessionId && valid(hint?.sessions?.[sessionId]?.workspace)) {
      return hint.sessions[sessionId].workspace;
    }
    // 2) legacy flat format: { workspace, updated_at }
    if (valid(hint?.workspace)) return hint.workspace;
    // 3) latest entry
    if (valid(hint?.latest?.workspace)) return hint.latest.workspace;
  } catch { /* ignore */ }
  return process.cwd();
}

/**
 * Record the workspace seen by a hook (payload.cwd). Session-sharded map so
 * concurrent sessions don't clobber each other; `latest` mirrors the most
 * recent write and the legacy flat fields are kept for older readers.
 */
export function writeWorkspaceHint(workspace, sessionId) {
  try {
    const dir = CONFIG_DIR();
    fs.mkdirSync(dir, { recursive: true });
    const file = WORKSPACE_HINT();
    let data = {};
    try { data = JSON.parse(fs.readFileSync(file, 'utf8')) || {}; } catch { /* ignore */ }
    if (typeof data !== 'object' || Array.isArray(data)) data = {};
    const entry = { workspace, updated_at: new Date().toISOString() };
    if (sessionId) {
      const sessions = (typeof data.sessions === 'object' && data.sessions) || {};
      sessions[sessionId] = entry;
      data.sessions = sessions;
    }
    data.latest = entry;
    data.workspace = workspace;
    data.updated_at = entry.updated_at;
    fs.writeFileSync(file, JSON.stringify(data));
  } catch { /* ignore */ }
}

const ENGINE_ENTRIES = {
  lsp: path.join(__dirname, 'lsp-engine', 'index.mjs'),
  graph: path.join(__dirname, 'graph-engine', 'index.mjs'),
};

/**
 * Resolve an engine's port, spawning it if not running.
 * @param {string} engineName 'lsp' | 'graph'
 * @param {string} workspace
 * @param {(l,m)=>void} [onLog]
 * @param {{startTimeoutMs?: number}} [opts]
 */
export async function ensureEngine(engineName, workspace, onLog = () => {}, opts = {}) {
  const existing = engineStatus(engineName, workspace);
  if (existing && existing.alive) {
    if (await healthOk(existing.port)) return existing.port;
  }
  return spawnEngine(engineName, workspace, onLog, opts.startTimeoutMs ?? 15000);
}

/**
 * Spawn an engine and wait for its port to answer /health.
 * @param {number} [startTimeoutMs] how long to wait; must stay under the
 *   caller's own budget (the hook injector allows 4s end to end).
 */
async function spawnEngine(engineName, workspace, onLog, startTimeoutMs = 15000) {
  const entry = ENGINE_ENTRIES[engineName];
  if (!entry || !fs.existsSync(entry)) {
    throw new Error(`engine "${engineName}" entry not found: ${entry}`);
  }

  // detached on every platform: on Windows a non-detached child dies with the
  // parent, so a hook-spawned engine would be discarded the moment the hook
  // exits (parent is a short-lived `node injector.mjs`). That is not a
  // zero-injection bug — MCP servers keep an engine warm — but it makes every
  // turn pay a cold start and then throw the result away.
  //
  // windowsHide is required *because* of detached: DETACHED_PROCESS starts the
  // engine with no console at all, so every console-subsystem language server
  // it spawns would be handed a fresh VISIBLE console by Windows — one black
  // window per server, persisting as long as the engine does. CREATE_NO_WINDOW
  // (what windowsHide maps to) keeps the daemon chain invisible; measured 5
  // visible windows -> 0 across biome/marksman/rumdl/tsgo/ty.
  const child = spawn(process.execPath, [entry, '--workspace', workspace, '--port', '0'], {
    cwd: path.dirname(entry),
    shell: false,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
    detached: true,
  });
  child.on('error', (err) => onLog('error', `[${engineName}-engine] spawn failed: ${err.message}`));
  // The engine outlives us, so its pipes can close at any time; an unhandled
  // EPIPE here would crash the caller mid-turn.
  child.stdin?.on('error', () => {});
  child.stdout.on('error', () => {});
  child.stderr.on('error', () => {});
  child.stderr.on('data', (c) => onLog('error', `[${engineName}-engine] ${c}`));
  child.stdout.on('data', (c) => onLog('info', `[${engineName}-engine] ${c}`));
  child.unref();

  // Poll for the port file + health.
  const deadline = Date.now() + startTimeoutMs;
  let lastPort = null;
  while (Date.now() < deadline) {
    lastPort = resolvePort(engineName, workspace);
    if (lastPort && (await healthOk(lastPort))) return lastPort;
    await sleep(100);
  }
  throw new Error(`engine "${engineName}" failed to start for ${workspace} within ${startTimeoutMs}ms (lastPort=${lastPort})`);
}

function healthOk(port) {
  return new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port, path: '/health', timeout: 800 }, (res) => {
      res.resume();
      resolve(res.statusCode === 200);
    });
    req.on('error', () => resolve(false));
    req.on('timeout', () => { req.destroy(); resolve(false); });
  });
}

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

/**
 * Connection-level failures that mean "that socket died", not "the request was
 * wrong". A keep-alive socket outlives the engine process that served it: after
 * a restart (code change, crash, /reload) the next request on the pooled socket
 * fails with ECONNRESET even though a perfectly healthy engine is listening on
 * a fresh port. Retrying is what turns that into a normal call.
 */
const RETRYABLE_SOCKET_CODES = new Set([
  'ECONNRESET',
  'EPIPE',
  'ECONNREFUSED',
  'ERR_STREAM_DESTROYED',
  'ETIMEDOUT',
]);

export function isRetryableSocketError(err) {
  if (!err) return false;
  if (RETRYABLE_SOCKET_CODES.has(err.code)) return true;
  // A destroyed keep-alive socket surfaces as "socket hang up" with no code.
  return /socket hang ?up/i.test(err.message ?? '');
}

/**
 * Run `attempt` once; on a connection-level failure run it once more.
 *
 * `attempt` receives the attempt number and is expected to re-resolve the
 * endpoint, which is why the retry can help at all: the engine it talks to may
 * have moved to a different port. One retry only — a second failure is a real
 * problem (bad payload, missing binary, engine that cannot start) and looping
 * would turn a fast error into a timeout.
 *
 * Safe by the endpoints' contract: every engine route is idempotent (`/query`,
 * `/inject`, `/touch`, `/refresh` are reads or markers). A retry cannot
 * double-apply a write. If a non-idempotent route is ever added it must not go
 * through here.
 */
async function withSocketRetry(attempt, { onRetry = () => {} } = {}) {
  try {
    return await attempt(0);
  } catch (err) {
    if (!isRetryableSocketError(err)) throw err;
    onRetry(err);
    return attempt(1);
  }
}
export { withSocketRetry as _withSocketRetry };

/**
 * POST to an engine's /query or /inject endpoint.
 * @param {{startTimeoutMs?: number}} [opts] engine cold-start budget
 */
export function engineRequest(engineName, workspace, endpoint, payload, onLog = () => {}, opts = {}) {
  return withSocketRetry(
    async () => {
      // Re-resolved per attempt on purpose: after a restart the engine has a
      // new port, so reusing the first one would guarantee a second failure.
      const port = await ensureEngine(engineName, workspace, onLog, opts);
      return postJson(port, endpoint, payload);
    },
    {
      onRetry: (err) => onLog('warn', `[${engineName}] connection lost (${err.code ?? err.message}); reconnecting once`),
    },
  );
}

function postJson(port, endpoint, payload) {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify(payload);
    const req = http.request({
      host: '127.0.0.1', port, path: endpoint, method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
      timeout: 60000,
    }, (res) => {
      let data = '';
      res.on('data', (c) => { data += c; });
      res.on('end', () => {
        try { resolve(JSON.parse(data || '{}')); } catch (e) { reject(e); }
      });
    });
    req.on('error', reject);
    req.on('timeout', () => { req.destroy(); reject(new Error('engine request timeout')); });
    req.end(body);
  });
}

export function lspQuery(workspace, payload, onLog, opts) {
  return engineRequest('lsp', workspace, '/query', { ...payload, workspace }, onLog, opts);
}

export function lspInject(workspace, payload, onLog, opts) {
  return engineRequest('lsp', workspace, '/inject', { ...payload, workspace }, onLog, opts);
}

export function graphQuery(workspace, payload, onLog) {
  return engineRequest('graph', workspace, '/query', { ...payload, workspace }, onLog);
}

/**
 * Fire-and-forget refresh trigger for the code graph. Resolves to
 * {accepted} or null when the graph engine is not running — a hook must never
 * pay a cold start just to nudge the graph.
 */
export async function graphNotifyChange(workspace, onLog = () => {}) {
  const existing = engineStatus('graph', workspace);
  if (!existing || !existing.alive || !(await healthOk(existing.port))) return null;
  try {
    // Retried like engineRequest: the port was healthy a moment ago, so a
    // socket error here means the engine restarted in between, not that the
    // caller did anything wrong. Still returns null on persistent failure —
    // a hook must never throw.
    return await withSocketRetry(() => postJson(engineStatus('graph', workspace)?.port ?? existing.port, '/refresh', { workspace }));
  } catch (e) {
    onLog('warn', `graph refresh notify failed: ${e.message}`);
    return null;
  }
}

/**
 * Report edited files to the graph engine so they stay hot (MRU) and get
 * re-checked on the next query without waiting for the rolling sweep.
 *
 * Deliberately fire-and-forget like graphNotifyChange: a PreToolUse/PostToolUse
 * hook has a 5s budget shared with its real work, and losing a touch only costs
 * freshness for one file, not correctness. Returns null when no engine is up.
 */
export async function graphTouch(workspace, files, onLog = () => {}) {
  if (!files || files.length === 0) return null;
  const existing = engineStatus('graph', workspace);
  if (!existing || !existing.alive || !(await healthOk(existing.port))) return null;
  try {
    return await withSocketRetry(() => postJson(engineStatus('graph', workspace)?.port ?? existing.port, '/touch', { workspace, files }));
  } catch (e) {
    onLog('warn', `graph touch failed: ${e.message}`);
    return null;
  }
}
