// LSP daemon: spawn a language server as a long-lived child, manage its
// lifecycle (lazy spawn, idle TTL, crash restart), own the JSON-RPC pipe, and
// expose a typed LspClient. Command resolution and the argument strategy
// (direct argv vs. shell command line) live in lib/launcher.mjs.
'use strict';

import { spawn } from 'node:child_process';
import { JsonRpcConnection } from '../../lib/connection.mjs';
import { LspClient } from './client.mjs';
import { resolveLauncherAsync } from '../../lib/launcher.mjs';
import { writeChild, removeChild } from '../../lib/registry.mjs';
import { terminateProcess } from '../../lib/process-info.mjs';

export class LspDaemon {
  /**
   * @param {object} opts
   * @param {string} opts.name        server name (for logs / diagnostics)
   * @param {string} opts.command     executable
   * @param {string[]} opts.args      argv
   * @param {string} opts.rootPath    workspace root (filesystem path)
   * @param {object} opts.initializationOptions
   * @param {string} opts.languageId
   * @param {string} [opts.env]       extra env overlay
   * @param {number} [opts.idleTtlMs] auto-shutdown after idle (0 = never)
   * @param {(level:string, msg:string) => void} [opts.onLog]
   */
  constructor(opts) {
    this.name = opts.name;
    this.command = opts.command;
    this.args = opts.args ?? [];
    this.rootPath = opts.rootPath;
    this.initializationOptions = opts.initializationOptions;
    this.languageId = opts.languageId;
    this.env = opts.env ?? {};
    this.idleTtlMs = opts.idleTtlMs ?? 0;
    this.engineName = opts.engineName ?? 'lsp';
    this.registryWorkspace = opts.registryWorkspace ?? opts.rootPath;
    this.onLog = opts.onLog ?? (() => {});

    this.proc = null;
    this.conn = null;
    this.client = null;
    this._stderrTail = '';
    this._idleTimer = null;
    this._restartBackoffMs = 500;
    this._closed = false;
    this._busy = 0;
    this.lastError = null;
  }

  get running() { return this.proc && !this.proc.killed && this.conn && !this.conn.closed; }

  async ensureStarted() {
    if (this.running) return this;
    return this._spawn();
  }

  async _spawn() {
    // resolveLauncher handles every Windows CLI shape (.exe, .cmd/.bat shims,
    // .ps1, .js, extensionless shebang scripts) and picks the argument
    // strategy: 'direct' passes argv untouched, 'shell' splices a command line
    // for cmd.exe /d /s /c when a wrapper cannot be decomposed.
    const plan = await resolveLauncherAsync(this.command, this.args, {
      rootPath: this.rootPath,
      env: process.env,
    });
    if (!plan) {
      throw new Error(`lsp-bridge: cannot resolve command "${this.command}" (not on PATH)`);
    }
    this.lastPlan = plan;

    const tail = plan.strategy === 'shell'
      ? plan.commandLine
      : plan.argv.slice(1).join(' ');
    this.onLog('info', `[${this.name}] spawning (${plan.via}/${plan.strategy}) ${plan.command} ${tail} in ${this.rootPath}`);
    for (const note of plan.notes) this.onLog('warn', `[${this.name}] ${note}`);

    const child = spawn(plan.command, plan.argv, {
      cwd: this.rootPath,
      shell: false,
      windowsVerbatimArguments: plan.strategy === 'shell',
      env: mergeEnv(this.env),
      stdio: ['pipe', 'pipe', 'pipe'],
      // Windows console policy — settled by reading the upstream editors rather
      // than by measuring alone. All three official VS Code extensions launch
      // their server with a plain `child_process.spawn` and no console flags:
      //
      //   biome-vscode   ServerOptions = { command, args:['lsp-proxy'], transport: stdio }
      //   marksman-vscode ServerOptions = { command }             (no options field at all)
      //   rumdl-vscode   ServerOptions = { command, args:['server','--stdio'], options:{ cwd, env } }
      //
      // None sets `detached`, none sets `windowsHide`. `vscode-languageclient`
      // spawns with defaults, the child inherits VS Code's console-less
      // environment, and nothing is shown.
      //
      // Our own measurements agree, on the metric that matters — server
      // processes owning a VISIBLE window (MainWindowHandle != 0). Rows marked
      // (→ console) were measured from a parent that HAD a console, which is
      // the only reason detached:false shows zero there:
      //
      //   biome start via      visible windows   biome processes
      //   detached:true               3                3
      //   detached:false              0                1     <-- matches upstream (→ console)
      //   detached:false +hide        0                1     (→ console)
      //   detached:true  +hide        3                3
      //
      // The mechanism is inheritance, not process-group leadership: a
      // console-subsystem process that does NOT inherit a console is handed a
      // fresh VISIBLE one by Windows. `detached: true` on Windows means
      // DETACHED_PROCESS — the child inherits no console at all — so biome,
      // marksman, rumdl, tsgo and ty each pop their own window, and biome's
      // resident `lsp-proxy` daemon inherits *that* one (three windows from one
      // server). Earlier runs that appeared to favour `detached` were counting
      // raw conhosts, which drift with process lifetime and included the
      // measuring probe's own powershell.
      //
      // Verified end to end after the change: 2 biome processes, 0 visible
      // windows, LSP replies normally.
      //
      // Same mechanism forces `windowsHide`, because the engine that owns this
      // server may itself have no console (client.mjs starts it DETACHED_PROCESS
      // so a hook-spawned engine survives the hook). `detached: false` here
      // inherits *that* console-less environment, so each server would be
      // handed a fresh visible one. Measured with 8 servers activated:
      //
      //   windowsHide:false  -> 5 visible windows (biome, marksman, rumdl, tsgo, ty)
      //   windowsHide:true   -> 0 visible windows
      //
      // CREATE_NO_WINDOW (what windowsHide maps to) hands the child a hidden
      // console that it and its grandchildren inherit, so biome's daemon stays
      // invisible too. The trade-off is one invisible conhost per server:
      // harmless, and NOT the thing to measure — conhost counts drift with
      // process lifetime and include the probe's own powershell. The metric
      // that matters is a server process owning a VISIBLE window
      // (MainWindowHandle != 0).
      detached: false,
      windowsHide: true,
    });

    this.proc = child;
    this.lastError = null;
    // Record the server so a later engine can find it if this one dies without
    // shutting it down (detached children otherwise survive as orphans).
    writeChild(this.engineName ?? 'lsp', this.registryWorkspace ?? this.rootPath, {
      pid: child.pid,
      command: plan.command,
      argv: plan.argv,
    });
    let stderrBuf = '';

    const conn = new JsonRpcConnection({
      send: (buf) => child.stdin.write(buf),
      framing: 'content-length',
    });

    child.stdout.on('data', (c) => conn.feed(c));
    child.stderr.on('data', (c) => {
      stderrBuf = (stderrBuf + c.toString('utf8')).slice(-4096);
      this._stderrTail = stderrBuf;
    });
    child.on('error', (err) => { this.lastError = err; this.onLog('error', `[${this.name}] spawn error: ${err.message}`); });
    child.on('exit', (code, signal) => {
      this.onLog('info', `[${this.name}] exited code=${code} signal=${signal}`);
      this._teardown(false);
      this._maybeRestart(code);
    });

    this.conn = conn;
    this.client = new LspClient({
      connection: conn,
      rootPath: this.rootPath,
      initializationOptions: this.initializationOptions,
      languageId: this.languageId,
    });

    // Wait for server readiness (initialize + initialized round-trip).
    try {
      await this.client.initialize();
    } catch (err) {
      this.lastError = err;
      this._teardown(true);
      throw new Error(`lsp-bridge: ${this.name} failed to initialize: ${err.message}\nstderr: ${this._stderrTail.slice(-800)}`);
    }
    this._armIdle();
    return this;
  }

  _maybeRestart(code) {
    if (this._closed) return;
    // Unexpected exit (or exit without graceful shutdown) → restart with backoff.
    if (code !== 0 && code !== null) {
      const delay = this._restartBackoffMs;
      this._restartBackoffMs = Math.min(this._restartBackoffMs * 2, 15000);
      this.onLog('warn', `[${this.name}] will restart in ${delay}ms`);
      this._restartTimer = setTimeout(() => { this._restartTimer = null; this._spawn().catch((e) => this.onLog('error', `[${this.name}] restart failed: ${e.message}`)); }, delay);
    } else {
      this._restartBackoffMs = 500;
    }
  }

  /** Run `fn` inside the single-flight busy guard; resets idle timer. */
  async withBusy(fn) {
    if (this._idleTimer) { clearTimeout(this._idleTimer); this._idleTimer = null; }
    this._busy++;
    try {
      await this.ensureStarted();
      return await fn(this.client);
    } finally {
      this._busy--;
      this._armIdle();
    }
  }

  _armIdle() {
    if (this._busy > 0 || this.idleTtlMs <= 0 || this._closed) return;
    if (this._idleTimer) clearTimeout(this._idleTimer);
    this._idleTimer = setTimeout(() => this.shutdown(), this.idleTtlMs);
  }

  async shutdown() {
    if (this._closed) return;
    this._closed = true;
    if (this._idleTimer) { clearTimeout(this._idleTimer); this._idleTimer = null; }
    if (this._restartTimer) { clearTimeout(this._restartTimer); this._restartTimer = null; }
    await this._teardown(true);
  }

  async _teardown(graceful) {
    const conn = this.conn;
    const proc = this.proc;
    this.conn = null;
    this.client = null;
    this.proc = null;
    // We are shutting this server down ourselves, so drop its orphan record.
    if (proc?.pid) removeChild(this.engineName ?? 'lsp', this.registryWorkspace ?? this.rootPath, proc.pid);

    if (conn && !conn.closed && graceful) {
      try { await conn.request('shutdown', null, { timeoutMs: 3000 }).catch(() => {}); conn.notify('exit'); } catch { /* ignore */ }
    }
    conn?.dispose();

    if (proc && proc.exitCode === null && !proc.killed) {
      // Give it a moment after graceful exit, else terminate it. TerminateProcess
      // rather than `taskkill.exe`: the latter is a console-subsystem binary and
      // would allocate a conhost on every shutdown.
      const killTree = () => {
        try {
          if (process.platform === 'win32') {
            if (!terminateProcess(proc.pid)) proc.kill();
          } else {
            proc.kill('SIGTERM');
          }
        } catch { /* ignore */ }
      };
      if (graceful) setTimeout(killTree, 1500);
      else killTree();
    }
  }
}

/**
 * Build the child environment: the parent's, with `overlay` applied on top.
 * A `null` value in the overlay deletes the key instead of clearing it — the
 * venv detector uses that to drop an inherited CONDA_PREFIX when a project
 * venv takes over.
 */
function mergeEnv(overlay = {}) {
  const env = { ...process.env };
  for (const [key, value] of Object.entries(overlay)) {
    if (value === null || value === undefined) delete env[key];
    else env[key] = String(value);
  }
  return env;
}

