// Engine process registry: pidfile + localhost port discovery with an
// exclusive lock (Windows file-lock semantics via 'wx' create).
// Layout: $KIMI_CODE_HOME/lsp-bridge/engines/<engine>/<workspace-hash>/
//   - port      : the port this engine listens on
//   - pid       : the engine process id
'use strict';

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import os from 'node:os';
import { CONFIG_DIR } from './config.mjs';

export function hashWorkspace(workspaceRoot) {
  const norm = workspaceRoot.replace(/[\\/]+/g, '/').replace(/\/+$/, '').toLowerCase();
  return crypto.createHash('sha1').update(norm).digest('hex').slice(0, 16);
}

export function engineDir(engineName, workspaceRoot) {
  const hash = hashWorkspace(workspaceRoot);
  return path.join(CONFIG_DIR(), 'engines', engineName, hash);
}

export function resolvePort(engineName, workspaceRoot) {
  const dir = engineDir(engineName, workspaceRoot);
  try {
    return parseInt(fs.readFileSync(path.join(dir, 'port'), 'utf8').trim(), 10);
  } catch {
    return null;
  }
}

export function writeRegistry(engineName, workspaceRoot, { port, pid }) {
  const dir = engineDir(engineName, workspaceRoot);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'port'), String(port));
  fs.writeFileSync(path.join(dir, 'pid'), String(pid));
}

/** Directory holding the engine's `children/` records (one file per server). */
export function childrenDir(engineName, workspaceRoot) {
  return path.join(engineDir(engineName, workspaceRoot), 'children');
}

/**
 * Record a spawned language server so a later engine (or the same one after a
 * crash) can find and clean it up if the engine dies without shutting it down.
 * @param {{pid: number, command: string, argv: string[]}} child
 */
export function writeChild(engineName, workspaceRoot, child) {
  if (process.platform !== 'win32') return;
  try {
    const dir = childrenDir(engineName, workspaceRoot);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, String(child.pid)), JSON.stringify({
      ...child,
      recordedAt: new Date().toISOString(),
    }));
  } catch { /* registry is best-effort; never break a spawn over it */ }
}

export function removeChild(engineName, workspaceRoot, pid) {
  try { fs.rmSync(path.join(childrenDir(engineName, workspaceRoot), String(pid)), { force: true }); } catch { /* ignore */ }
}

/** All recorded child servers for this engine+workspace. */
export function readChildren(engineName, workspaceRoot) {
  const dir = childrenDir(engineName, workspaceRoot);
  const out = [];
  let names = [];
  try { names = fs.readdirSync(dir); } catch { return out; }
  for (const name of names) {
    try {
      const rec = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'));
      if (rec && typeof rec.pid === 'number') out.push(rec);
    } catch { /* skip malformed */ }
  }
  return out;
}

export function removeRegistry(engineName, workspaceRoot) {
  const dir = engineDir(engineName, workspaceRoot);
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
}

/** Is the engine with this pid alive? */
export function isAlive(pid) {
  if (!pid || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch { return false; }
}

export function engineStatus(engineName, workspaceRoot) {
  const dir = engineDir(engineName, workspaceRoot);
  try {
    const port = parseInt(fs.readFileSync(path.join(dir, 'port'), 'utf8').trim(), 10);
    const pid = parseInt(fs.readFileSync(path.join(dir, 'pid'), 'utf8').trim(), 10);
    return { port, pid, alive: isAlive(pid) };
  } catch {
    return null;
  }
}

export function kimiHome() {
  return process.env.KIMI_CODE_HOME || path.join(os.homedir(), '.kimi-code');
}
