// Hook injector middleware: pure stdlib, fast, always exits 0.
// Handles four events:
//   UserPromptSubmit → inject outline + diagnostics via the lsp-engine
//   PreToolUse       → (optional) block Edit/Write when diagnostics >= threshold
//   Stop             → (optional) re-push a fix turn when diagnostics rose
//   PostCompact      → re-inject outline anchors after context compaction
//
// Reads the hook payload from stdin (JSON). Writes to stdout ONLY a single
// JSON object `{"message": "..."}` (or nothing). Never writes anything else,
// per the Kimi hook contract (see docs/research.md §2.4).
'use strict';

import fs from 'node:fs';
import path from 'node:path';
import { lspInject, lspQuery, writeWorkspaceHint, resolveWorkspace, graphNotifyChange, graphTouch } from '../src/engine/client.mjs';
import { loadConfig, CONFIG_DIR } from '../src/lib/config.mjs';
import { extractPaths } from '../src/engine/lsp-engine/inject.mjs';

// Hook timeout is 5s (manifest). Budget: engine cold start plus LSP initialize
// must fit, so the engine start window is bounded by what's left here rather
// than the 15s the MCP path allows.
const MAX_MS = 4000;
const ENGINE_START_MS = 3000; // leaves ~1s for the LSP round-trip

function main() {
  const input = readStdinSync();
  const payload = input ? parseJson(input) : {};
  const event = payload.hook_event_name || payload.hookEventName || '';
  const cwd = payload.cwd || process.cwd();

  const timer = setTimeout(() => process.exit(0), MAX_MS);
  run(event, payload, cwd)
    .then((out) => { emit(out); clearTimeout(timer); process.exit(0); })
    .catch(() => { clearTimeout(timer); process.exit(0); });
}

async function run(event, payload, cwd) {
  // Persist workspace so MCP tool calls (separate processes) resolve the same root.
  // session_id is per-session: the hint file keys workspaces by session so
  // concurrent sessions no longer overwrite each other (defect D). Passing an
  // extra arg is harmless against the old writeWorkspaceHint(workspace) signature.
  const sessionId = payload.session_id || payload.sessionId || undefined;
  writeWorkspaceHint(cwd, sessionId);

  switch (event) {
    case 'UserPromptSubmit': {
      const config = loadConfig();
      const paths = extractPaths(payload.prompt);
      if (!paths.length) return null;
      // Synchronous ensure: engine cold-start is ~270ms, well within the 5s
      // hook budget. Do NOT use the fast path — it silently returns null on a
      // cold engine, which is exactly the "no injection ever" bug.
      const res = await lspInject(cwd, { workspace: cwd, paths, deepRules: config.hook?.deep_rules ?? true }, () => {}, { startTimeoutMs: ENGINE_START_MS });
      return res?.message ? { message: res.message } : null;
    }

    // Event-driven graph refresh. Both fire-and-forget: the engine coalesces
    // them through one monostable window, and a hook never blocks on a rebuild.
    case 'SessionEnd':
    case 'SubagentStart': {
      void graphNotifyChange(cwd).catch(() => {});
      return null;
    }

    // PostToolUse is where the write has already landed, so the mtime is the
    // new one. Reporting the path keeps it in the engine's MRU set, which is
    // what makes the next query see the edit immediately instead of waiting
    // for the rolling long-tail sweep. Also acts as the file-creation signal:
    // a path the engine has never walked is picked up because it is MRU.
    case 'PostToolUse': {
      const tool = payload.tool_name ?? '';
      if (tool !== 'Edit' && tool !== 'Write' && tool !== 'MultiEdit' && tool !== 'NotebookEdit') return null;
      const files = filesFromToolInput(tool, payload.tool_input);
      if (!files.length) return null;
      void graphTouch(resolveWorkspace(cwd), files).catch(() => {});
      return null;
    }

    case 'PreToolUse': {
      const config = loadConfig();
      const threshold = config.hook?.diagnostic_threshold ?? 0;
      if (threshold <= 0) return null;
      const tool = payload.tool_name ?? '';
      if (tool !== 'Edit' && tool !== 'Write') return null;
      // Determine target file from tool_input, then check diagnostics count.
      const file = fileFromToolInput(tool, payload.tool_input);
      if (!file) return null;
      const res = await lspQuery(cwd, { method: 'diagnostics', uri: file }, () => {});
      const errors = countErrors(res);
      if (errors >= threshold) {
        const reason = `Blocked ${tool}: ${errors} error(s) remain in ${path.basename(file)}. Fix them or lower diagnostic_threshold.\n` + summaryDiagnostics(res);
        return { message: reason, permissionDecision: 'deny', permissionDecisionReason: reason };
      }
      return null;
    }

    case 'Stop': {
      // Observe diagnostics delta; state is read on the next UserPromptSubmit.
      const stateFile = path.join(CONFIG_DIR(), 'hook-state.json');
      const prev = readState(stateFile);
      writeState(stateFile, { at: Date.now() });
      return null; // MVP: observe only; re-push is a later enhancement.
    }

    case 'PostCompact': {
      // After compaction, re-inject a compact outline anchor for files we can
      // cheaply identify from the persisted workspace hint.
      const ws = resolveWorkspace(cwd);
      const res = await lspInject(ws, { workspace: ws, paths: recentPaths(ws), deepRules: false }, () => {}, { startTimeoutMs: ENGINE_START_MS });
      return res?.message ? { message: 'Context compacted — symbol anchors:\n' + res.message } : null;
    }

    default:
      return null;
  }
}

function fileFromToolInput(tool, input) {
  const pathCandidates = [];
  if (input && typeof input === 'object') {
    if (typeof input.path === 'string') pathCandidates.push(input.path);
    if (typeof input.file_path === 'string') pathCandidates.push(input.file_path);
    if (typeof input.filePath === 'string') pathCandidates.push(input.filePath);
  }
  return pathCandidates[0] ?? null;
}

/**
 * Every file path a write-ish tool touched. `fileFromToolInput` returns only
 * the first (it gates a diagnostic check, where one target is enough); this
 * collects all of them for the graph's MRU set. MultiEdit carries an `edits`
 * array and notebooks use `notebook_path`, so neither shape is covered by the
 * single-path helper.
 */
function filesFromToolInput(tool, input) {
  const out = new Set();
  const add = (v) => { if (typeof v === 'string' && v) out.add(v); };
  if (input && typeof input === 'object') {
    add(input.path);
    add(input.file_path);
    add(input.filePath);
    add(input.notebook_path);
    if (Array.isArray(input.edits)) for (const e of input.edits) { if (e && typeof e === 'object') add(e.file_path ?? e.path); }
  }
  return [...out];
}

function countErrors(res) {
  let n = 0;
  const walk = (x) => {
    if (Array.isArray(x)) { for (const e of x) walk(e); return; }
    if (x && typeof x === 'object') {
      if (x.severity === 1) n++;
      if (x.diagnostics) walk(x.diagnostics);
      if (x.items) walk(x.items);
    }
  };
  walk(res);
  return n;
}

function summaryDiagnostics(res) {
  const lines = [];
  const walk = (x) => {
    if (Array.isArray(x)) { for (const e of x) walk(e); return; }
    if (x && typeof x === 'object') {
      if (x.severity === 1 && x.message) lines.push(`- L${(x.range?.start?.line ?? 0) + 1}: ${x.message}`);
      if (x.diagnostics) walk(x.diagnostics);
      if (x.items) walk(x.items);
    }
  };
  walk(res);
  return lines.slice(0, 5).join('\n');
}

function recentPaths(ws) {
  // Cheap heuristic: return files modified in the last 5 minutes.
  const out = [];
  try {
    const now = Date.now();
    const stack = [ws];
    const exts = new Set(['.py', '.ts', '.tsx', '.js', '.rs', '.md']);
    while (stack.length && out.length < 5) {
      const dir = stack.pop();
      let entries;
      try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
      for (const e of entries) {
        const full = path.join(dir, e.name);
        if (e.isDirectory()) { if (!['node_modules', '.git', 'target'].includes(e.name)) stack.push(full); }
        else if (exts.has(path.extname(e.name).toLowerCase())) {
          try { if (now - fs.statSync(full).mtimeMs < 5 * 60 * 1000) out.push(full); } catch { /* ignore */ }
        }
      }
    }
  } catch { /* ignore */ }
  return out;
}

function readStdinSync() {
  try {
    const buf = fs.readFileSync(0, 'utf8');
    return buf;
  } catch { return ''; }
}

function parseJson(s) {
  try { return JSON.parse(s); } catch { return {}; }
}

function emit(out) {
  if (!out) return;
  // Always a single JSON object. PreToolUse blocking uses hookSpecificOutput.
  if (out.permissionDecision === 'deny') {
    process.stdout.write(JSON.stringify({
      message: out.message ?? '',
      hookSpecificOutput: {
        permissionDecision: 'deny',
        permissionDecisionReason: out.permissionDecisionReason ?? out.message ?? '',
      },
    }));
  } else {
    process.stdout.write(JSON.stringify({ message: out.message ?? '' }));
  }
}

function readState(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}
function writeState(file, obj) {
  try { fs.writeFileSync(file, JSON.stringify(obj)); } catch { /* ignore */ }
}

main();
