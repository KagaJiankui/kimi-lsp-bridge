// LspRuntime: orchestrates LSP daemons per (workspace, language) and executes
// typed queries with document sync + fusion across servers. This is the core
// query engine used by both the lsp-engine HTTP front and (optionally) in
// process. Pure Node stdlib.
'use strict';

import fs from 'node:fs';
import path from 'node:path';
import { LspDaemon } from './daemon.mjs';
import { ProjectConfig } from './project-config.mjs';
import { loadConfig, serversFor } from '../../lib/config.mjs';
import { uriToPath, languageFromUri } from '../../lib/uri.mjs';
import { orderServers, capabilitiesFor, canFill, FIELDS } from './capability.mjs';
import {
  fuseHover, fuseLocations, fuseTypeInference, fuseSignatureHelp,
  fuseCompletion, fuseDiagnostics, fuseCodeActions,
} from './fusion.mjs';

// Per-server query budget. Generous for a cold LSP (first request after start
// includes indexing) but short enough that one wedged server cannot stall a
// turn.
const DEFAULT_QUERY_TIMEOUT_MS = 8000;

/** Did this server produce an answer complete enough to stop the fan-out? */
function isComplete(family, result) {
  if (result == null) return false;
  switch (family) {
    case 'definition':
    case 'typeDefinition':
    case 'references': {
      const list = Array.isArray(result) ? result : [result];
      return list.some((l) => l && typeof l === 'object' && (l.uri || l.targetUri));
    }
    case 'hover': {
      const c = result?.contents;
      return Boolean(c && (typeof c === 'string' ? c.trim() : JSON.stringify(c).length > 4));
    }
    case 'typeInference':
      return Boolean(result?.hover?.contents || result?.typeDefinition);
    case 'signatureHelp':
      return Array.isArray(result?.signatures) && result.signatures.length > 0;
    case 'completion': {
      const items = Array.isArray(result) ? result : (result?.items ?? []);
      return items.length > 0;
    }
    case 'diagnostics':
      return Array.isArray(result) && result.length > 0;
    default:
      return false;
  }
}

/** Reject after `ms`, so a hung server cannot hold the fan-out open. */
function withTimeout(promise, ms, onTimeout) {
  let timer;
  return Promise.race([
    Promise.resolve(promise).finally(() => clearTimeout(timer)),
    new Promise((_, reject) => { timer = setTimeout(() => reject(onTimeout()), ms); }),
  ]);
}

export class LspRuntime {
  /**
   * @param {object} opts
   * @param {object} [opts.config] resolved config
   * @param {(l,m)=>void} [opts.onLog]
   * @param {Map<string, object>} [opts.probes] server name -> probe result,
   *   already loaded by the engine. Attached to each server entry so
   *   capabilitiesFor() can use ground truth instead of the name table.
   */
  constructor(opts = {}) {
    this.config = opts.config ?? loadConfig();
    this.onLog = opts.onLog ?? (() => {});
    this._daemons = new Map(); // key = `${workspace}\0${language}\0${serverName}` -> LspDaemon
    this._configCache = new Map(); // `${workspace}\0${language}` -> ProjectConfig
    this._health = new Map(); // `${workspace}\0${server}` -> { failures, until }
    if (opts.probes) this.attachProbes(opts.probes);
  }

  /**
   * Attach probed capabilities to the configured servers. Called with the map
   * from capability-probe; safe to call again after a fresh probe.
   * @param {Map<string, {probe: object|null}>} probes
   */
  attachProbes(probes) {
    let attached = 0;
    for (const eng of Object.values(this.config.engines ?? {})) {
      for (const server of eng.servers ?? []) {
        const hit = probes.get(server.name);
        if (hit?.probe) { server.probe = hit.probe; attached++; }
      }
    }
    if (attached) this.onLog('info', `capabilities: ${attached} server(s) using probed data`);
    return attached;
  }

  /** What this runtime believes each server can do, for diagnostics. */
  capabilityReport() {
    const out = [];
    for (const [lang, eng] of Object.entries(this.config.engines ?? {})) {
      for (const server of eng.servers ?? []) {
        out.push({
          language: lang,
          server: server.name,
          probed: Boolean(server.probe),
          advertised: server.probe?.advertised ?? [],
          families: Object.keys(FIELDS).filter((fam) => canFill(capabilitiesFor(server, fam), FIELDS[fam][0])),
        });
      }
    }
    return out;
  }

  _daemonKey(workspace, language, server) {
    return `${workspace}\0${language}\0${server.name}`;
  }

  async _getDaemon(workspace, language, server) {
    const key = this._daemonKey(workspace, language, server);
    let d = this._daemons.get(key);
    if (d) return d;

    const pc = this._getProjectConfig(workspace, language);
    const init = pc.read().initializationOptions ?? {};
    // Python servers locate the interpreter environment purely through the
    // child's env (VIRTUAL_ENV), so a project venv is injected here.
    const env = language === 'python' ? (pc.pythonEnv?.env ?? {}) : {};
    d = new LspDaemon({
      name: server.name,
      command: server.command,
      args: server.args ?? [],
      rootPath: workspace,
      initializationOptions: init,
      languageId: languageIdFor(language),
      env,
      engineName: this.engineName ?? 'lsp',
      registryWorkspace: workspace,
      onLog: this.onLog,
    });
    this._daemons.set(key, d);
    return d;
  }

  _getProjectConfig(workspace, language) {
    const key = `${workspace}\0${language}`;
    let pc = this._configCache.get(key);
    if (!pc) {
      const eng = this.config.engines?.[language] ?? {};
      pc = new ProjectConfig(workspace, language, {
        venvAuto: eng.venv_auto !== false,
        venvPath: eng.venv_path ?? '',
      });
      this._configCache.set(key, pc);
    }
    return pc;
  }

  /** Read current file text from disk (source of truth for buffer sync). */
  _readText(uri) {
    const p = uriToPath(uri);
    return fs.readFileSync(p, 'utf8');
  }

  /** Open + sync the doc, run fn(client, text), return result. */
  async _withOpen(daemon, uri, fn) {
    return daemon.withBusy(async (client) => {
      const text = this._readText(uri);
      return client.didOpenAnd(uri, text, async () => fn(client, text));
    });
  }

  /** Resolve servers that can serve `role` for the given language. */
  _serversForRole(language, role) {
    return serversFor(this.config, language, role);
  }

  /** Resolve language from a URI. */
  languageOf(uri) {
    return languageFromUri(uri);
  }

  // ---- multi-source fan-out ----
  //
  // Three disciplines, all of which the previous serial loop lacked:
  //   1. concurrent — total latency is the slowest server, not the sum;
  //   2. budgeted    — each server gets its own deadline, so one hung process
  //                    cannot hold the caller;
  //   3. early stop  — once an authoritative server returns a complete answer,
  //                    the remaining ones are not awaited at all.
  // A server that fails or times out is parked for a short cooldown instead of
  // being retried on every call.
  async _fanOut(workspace, language, servers, family, fn, { timeoutMs = DEFAULT_QUERY_TIMEOUT_MS } = {}) {
    const ordered = orderServers(servers, family);
    const entries = [];
    let decided = false;

    const run = async ({ server, caps }) => {
      if (this._isCoolingDown(server.name, workspace)) {
        return { server: server.name, config: server, error: 'temporarily disabled after failures' };
      }
      try {
        const d = await this._getDaemon(workspace, language, server);
        const result = await withTimeout(fn(d), timeoutMs, () => {
          throw new Error(`timed out after ${timeoutMs}ms`);
        });
        this._recordSuccess(server.name, workspace);
        return { server: server.name, config: server, caps, result };
      } catch (err) {
        this._recordFailure(server.name, workspace);
        return { server: server.name, config: server, error: err.message };
      }
    };

    // Settle-as-they-arrive so an authoritative answer can stop the wait.
    await new Promise((resolve) => {
      let pending = ordered.length;
      if (pending === 0) return resolve();
      for (const item of ordered) {
        run(item).then((entry) => {
          entries.push(entry);
          if (!decided && entry.result && entry.caps?.authoritative && isComplete(family, entry.result)) {
            decided = true;
            resolve();               // stop waiting; slower servers are abandoned
            return;
          }
          if (--pending === 0) resolve();
        });
      }
    });

    return entries;
  }

  _isCoolingDown(server, workspace) {
    const st = this._health.get(`${workspace}\0${server}`);
    return Boolean(st && st.until > Date.now());
  }

  _recordFailure(server, workspace) {
    const key = `${workspace}\0${server}`;
    const st = this._health.get(key) ?? { failures: 0, until: 0 };
    st.failures += 1;
    // 0.5s, 1s, 2s, 4s capped at 8s: a broken server costs one probe per window
    // rather than a full timeout on every query.
    st.until = Date.now() + Math.min(500 * 2 ** (st.failures - 1), 8000);
    this._health.set(key, st);
  }

  _recordSuccess(server, workspace) {
    this._health.delete(`${workspace}\0${server}`);
  }

  // ---- query API (used by MCP frontend and HTTP engine) ----

  async definition(workspace, uri, position) {
    const lang = this.languageOf(uri);
    const servers = this._serversForRole(lang, 'definition');
    const entries = await this._fanOut(workspace, lang, servers, 'definition', (d) => this._withOpen(d, uri, (c) => c.definition(uri, position)));
    return fuseLocations(entries);
  }

  async typeDefinition(workspace, uri, position) {
    const lang = this.languageOf(uri);
    const servers = this._serversForRole(lang, 'type_definition');
    const entries = await this._fanOut(workspace, lang, servers, 'typeDefinition', (d) => this._withOpen(d, uri, (c) => c.typeDefinition(uri, position)));
    return fuseLocations(entries);
  }

  async references(workspace, uri, position, context) {
    const lang = this.languageOf(uri);
    const servers = this._serversForRole(lang, 'references');
    const entries = await this._fanOut(workspace, lang, servers, 'references', (d) => this._withOpen(d, uri, (c) => c.references(uri, position, context)));
    return fuseLocations(entries);
  }

  async hover(workspace, uri, position) {
    const lang = this.languageOf(uri);
    const servers = this._serversForRole(lang, 'hover');
    const entries = await this._fanOut(workspace, lang, servers, 'hover', (d) => this._withOpen(d, uri, (c) => c.hover(uri, position)));
    // Field-level: the strongest type provider and the richest doc provider
    // need not be the same server.
    return fuseHover(entries);
  }

  async diagnostics(workspace, uri) {
    const lang = this.languageOf(uri);
    // Not every language has a server dedicated to diagnostics: markdown uses
    // marksman (navigation only) plus rumdl (lint/format), and only rumdl
    // actually reports problems. Falling back to the lint server is what makes
    // lsp_diagnostics useful for markdown instead of always returning [].
    let servers = this._serversForRole(lang, 'diagnostics');
    let via = 'diagnostics';
    if (servers.length === 0) {
      servers = this._serversForRole(lang, 'lint');
      via = 'lint';
    }

    const collect = (d) => d.withBusy(async (client) => {
      const pull = client.supportsWorkspaceDiagnostic;
      if (pull) {
        try {
          const res = await client.workspaceDiagnostic();
          for (const it of res?.items ?? []) if (it.uri === uri) return it.items ?? [];
        } catch { /* fall through to the buffer */ }
      }
      try {
        const text = this._readText(uri);
        await client.didOpenAnd(uri, text, async () => {});
        // publishDiagnostics is asynchronous; a fixed wait was too short for
        // linters on large files.
        const deadline = Date.now() + 600;
        while (Date.now() < deadline) {
          const got = client.diagnostics.get(uri);
          if (got && got.length > 0) break;
          await new Promise((r) => setTimeout(r, 30));
        }
      } catch { /* ignore */ }
      return client.diagnostics.get(uri) ?? [];
    });

    const entries = await this._fanOut(workspace, lang, servers, 'diagnostics', (d) => collect(d));
    // Diagnostics are a union, not a contest: every server's findings matter.
    const fused = fuseDiagnostics(entries.map((e) => ({
      server: e.server, diagnostics: Array.isArray(e.result) ? e.result : [], error: e.error,
    })));
    return { diagnostics: fused.diagnostics, servers: fused.servers, via };
  }

  async codeAction(workspace, uri, range, only) {
    const lang = this.languageOf(uri);
    const servers = this._serversForRole(lang, 'code_action');
    const out = [];
    for (const s of servers) {
      const d = await this._getDaemon(workspace, lang, s);
      const actions = await this._withOpen(d, uri, (c) => c.codeAction(uri, range, only));
      if (Array.isArray(actions)) out.push({ server: s.name, actions });
    }
    return fuseCodeActions(out);
  }

  async format(workspace, uri, range) {
    const lang = this.languageOf(uri);
    const servers = this._serversForRole(lang, 'format');
    const out = [];
    for (const s of servers) {
      const d = await this._getDaemon(workspace, lang, s);
      const edits = await this._withOpen(d, uri, (c) => range ? c.rangeFormatting(uri, range) : c.formatting(uri));
      if (edits != null) out.push({ server: s.name, edits });
    }
    return out;
  }

  async lint(workspace, uri) {
    // lint = diagnostics from the lint server (ruff/biome/rumdl), distinct from
    // the type checker's diagnostics.
    const lang = this.languageOf(uri);
    const eng = this.config.engines?.[lang];
    const lintServer = eng?.servers?.find((s) => s.name === eng.lint_default) ?? this._serversForRole(lang, 'lint')[0];
    if (!lintServer) return [];
    const d = await this._getDaemon(workspace, lang, lintServer);
    await d.ensureStarted();
    const diags = await d.withBusy(async (client) => {
      if (client.supportsWorkspaceDiagnostic) {
        try {
          const res = await client.workspaceDiagnostic();
          for (const it of res?.items ?? []) if (it.uri === uri) return it.items ?? [];
        } catch { /* ignore */ }
      }
      const text = this._readText(uri);
      await client.didOpenAnd(uri, text, async () => {});
      await new Promise((r) => setTimeout(r, 50));
      return client.diagnostics.get(uri) ?? [];
    });
    return { server: lintServer.name, diagnostics: diags };
  }

  async completion(workspace, uri, position) {
    const lang = this.languageOf(uri);
    const servers = this._serversForRole(lang, 'completion');
    const entries = await this._fanOut(workspace, lang, servers, 'completion', (d) => this._withOpen(d, uri, (c) => c.completion(uri, position)));
    return fuseCompletion(entries);
  }

  async documentSymbols(workspace, uri) {
    const lang = this.languageOf(uri);
    const servers = this._serversForRole(lang, 'definition');
    const out = [];
    for (const s of servers) {
      const d = await this._getDaemon(workspace, lang, s);
      const symbols = await this._withOpen(d, uri, (c) => c.documentSymbol(uri));
      if (Array.isArray(symbols) && symbols.length) out.push({ server: s.name, symbols });
    }
    return out;
  }

  async workspaceSymbols(workspace, query) {
    // workspace symbols are language-agnostic; query the first configured
    // server of each language that supports workspace/symbol, then fuse.
    const out = [];
    for (const lang of Object.keys(this.config.engines ?? {})) {
      const servers = this._serversForRole(lang, 'definition');
      if (!servers.length) continue;
      const d = await this._getDaemon(workspace, lang, servers[0]);
      try {
        const syms = await d.withBusy((c) => c.workspaceSymbol(query));
        if (Array.isArray(syms) && syms.length) out.push({ language: lang, server: servers[0].name, symbols: syms });
      } catch { /* skip languages without workspace/symbol */ }
    }
    return out;
  }

  async typeInference(workspace, uri, position) {
    // Hover carries the rendered type; typeDefinition carries where the type is
    // declared. Both are collected per server, then fused field by field so the
    // best type text and the best declaration can come from different servers.
    const lang = this.languageOf(uri);
    const servers = this._serversForRole(lang, 'type_inference').length
      ? this._serversForRole(lang, 'type_inference')
      : this._serversForRole(lang, 'hover');
    const entries = await this._fanOut(workspace, lang, servers, 'typeInference', (d) =>
      this._withOpen(d, uri, async (c) => {
        let hover = null;
        let typeDefinition = null;
        try { hover = await c.hover(uri, position); } catch { /* ignore */ }
        try { typeDefinition = await c.typeDefinition(uri, position); } catch { /* ignore */ }
        return { hover, typeDefinition };
      }));
    return fuseTypeInference(entries);
  }

  async signatureHelp(workspace, uri, position) {
    const lang = this.languageOf(uri);
    const servers = this._serversForRole(lang, 'hover');
    const entries = await this._fanOut(workspace, lang, servers, 'signatureHelp', (d) => this._withOpen(d, uri, (c) => c.signatureHelp(uri, position)));
    return fuseSignatureHelp(entries);
  }

  async rename(workspace, uri, position, newName) {
    const lang = this.languageOf(uri);
    const servers = this._serversForRole(lang, 'definition');
    const d = await this._getDaemon(workspace, lang, servers[0]);
    return this._withOpen(d, uri, (c) => c.rename(uri, position, newName));
  }

  async shutdown() {
    const ds = [...this._daemons.values()];
    this._daemons.clear();
    await Promise.allSettled(ds.map((d) => d.shutdown()));
  }
}

function languageIdFor(language) {
  switch (language) {
    case 'python': return 'python';
    case 'typescript': return 'typescript';
    case 'rust': return 'rust';
    case 'markdown': return 'markdown';
    case 'toml': return 'toml';
    case 'json': return 'json';
    case 'cpp': return 'cpp';
    default: return language;
  }
}

// ---- fusion helpers ----

