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
    new Promise((_, reject) => {
      timer = setTimeout(() => {
        try {
          reject(onTimeout());
        } catch (err) {
          reject(err);
        }
      }, ms);
    }),
  ]);
}

// Families whose fusion needs every server's contribution: unions
// (diagnostics/completion), merged locations (definition/typeDefinition/
// references), field-level fusion (hover/typeInference) and most-complete
// selection (signatureHelp). The fan-out waits for all of them; families
// outside this set keep authoritative early-stop.
const WAIT_ALL_FAMILIES = new Set([
  'diagnostics', 'completion', 'references', 'hover', 'typeInference',
  'definition', 'typeDefinition', 'signatureHelp',
]);

const DOCUMENT_DIAGNOSTIC_MODES = new Set(['auto', 'pull', 'push', 'both', 'off']);
const WORKSPACE_DIAGNOSTIC_MODES = new Set(['auto', 'pull', 'off']);
const PULL_DOCUMENT_MODES = new Set(['auto', 'pull', 'both']);

function diagnosticsConfig(server) {
  const raw = server?.diagnostics;
  const cfg = raw && typeof raw === 'object' ? raw : {};
  return {
    document: DOCUMENT_DIAGNOSTIC_MODES.has(cfg.document) ? cfg.document : 'auto',
    workspace: WORKSPACE_DIAGNOSTIC_MODES.has(cfg.workspace) ? cfg.workspace : 'auto',
  };
}

function cachedDiagnostics(client, uri) {
  const cached = client.diagnostics?.get?.(uri);
  return Array.isArray(cached) ? cached : [];
}

async function pullDocumentDiagnostics(client, uri) {
  const res = await client.documentDiagnostic(uri);
  if (Array.isArray(res)) return res;
  if (res?.kind === 'unchanged') {
    const cached = client._pulledDiagnostics?.get?.(uri);
    return Array.isArray(cached) ? cached : cachedDiagnostics(client, uri);
  }
  return Array.isArray(res?.items) ? res.items : [];
}

async function pullWorkspaceDiagnostics(client, uri) {
  const res = await client.workspaceDiagnostic();
  for (const item of res?.items ?? []) {
    if (item?.uri !== uri) continue;
    if (item.kind === 'unchanged') return cachedDiagnostics(client, uri);
    return Array.isArray(item.items) ? item.items : [];
  }
  return null;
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

  /** Match the options that _getDaemon will send for this server entry. */
  initializationOptionsFor(workspace, server) {
    for (const [language, eng] of Object.entries(this.config.engines ?? {})) {
      if ((eng?.servers ?? []).includes(server)) {
        return this._getProjectConfig(workspace, language).read().initializationOptions ?? {};
      }
    }
    return {};
  }

  // ---- multi-source fan-out ----
  //
  // Three disciplines, all of which the previous serial loop lacked:
  //   1. concurrent — total latency is the slowest server, not the sum;
  //   2. budgeted    — each server gets its own deadline, so one hung process
  //                    cannot hold the caller;
  //   3. early stop  — for families outside WAIT_ALL_FAMILIES, an authoritative
  //                    complete answer abandons the remaining servers; union,
  //                    field-level and most-complete families wait for all.
  // A server that fails or times out is parked for a short cooldown instead of
  // being retried on every call.
  async _fanOut(workspace, language, servers, family, fn, { timeoutMs = DEFAULT_QUERY_TIMEOUT_MS } = {}) {
    const ordered = orderServers(servers, family);
    if (ordered.length === 0) return [];
    const waitAll = WAIT_ALL_FAMILIES.has(family);
    const entries = new Array(ordered.length);

    const run = async ({ server, caps }) => {
      if (this._isCoolingDown(server.name, workspace)) {
        return { server: server.name, config: server, caps, error: 'temporarily disabled after failures' };
      }
      try {
        const d = await this._getDaemon(workspace, language, server);
        const result = await withTimeout(fn(d, server), timeoutMs, () => {
          throw new Error(`timed out after ${timeoutMs}ms`);
        });
        this._recordSuccess(server.name, workspace);
        return { server: server.name, config: server, caps, result };
      } catch (err) {
        this._recordFailure(server.name, workspace);
        return { server: server.name, config: server, caps, error: err.message };
      }
    };

    // Entries are written into fixed slots so the result order follows
    // `ordered`. The returned array is a fresh snapshot: a late run after an
    // authoritative early stop can only touch the internal slot array.
    await new Promise((resolve) => {
      let pending = ordered.length;
      let settled = false;
      const settle = () => {
        if (settled) return;
        settled = true;
        resolve();
      };
      ordered.forEach((item, index) => {
        run(item).then((entry) => {
          entries[index] = entry;
          if (!waitAll && entry.result && entry.caps?.authoritative && isComplete(family, entry.result)) {
            settle();               // stop waiting; slower servers are abandoned
            return;
          }
          if (--pending === 0) settle();
        });
      });
    });

    return entries.filter((entry) => entry !== undefined);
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

  /**
   * Collect diagnostics for one server: sync first, then document pull when
   * enabled/advertised, workspace pull only when advertised, and finally the
   * publishDiagnostics buffer for this sync round.
   */
  async _collectServerDiagnostics(d, uri, server, label = 'diagnostics') {
    const { document: docMode, workspace: wsMode } = diagnosticsConfig(server);
    const serverName = server?.name ?? 'server';

    return d.withBusy(async (client) => {
      let text;
      try {
        text = this._readText(uri);
      } catch (err) {
        this.onLog('warn', `${label}: ${serverName} could not read ${uri}: ${err.message}`);
        return [];
      }

      // Sync the buffer before any diagnostics query: pull servers need the
      // document open and push servers only publish after didOpen/didChange.
      return client.didOpenAnd(uri, text, async () => {
        const supportsDocPull = Boolean(client.supportsDocumentDiagnostic)
          && typeof client.documentDiagnostic === 'function';
        const supportsWsPull = Boolean(client.supportsWorkspaceDiagnostic)
          && typeof client.workspaceDiagnostic === 'function';

        const collectPush = async () => {
          // publishDiagnostics is asynchronous; didChange clears the buffer so
          // this waits for a publish from the sync round above. An empty array
          // is a valid answer and ends the wait immediately.
          const deadline = Date.now() + 600;
          const published = client.publishedDiagnostics ?? client.diagnostics;
          let got = published?.get?.(uri);
          while (!Array.isArray(got) && Date.now() < deadline) {
            await new Promise((r) => setTimeout(r, 30));
            got = published?.get?.(uri);
          }
          return Array.isArray(got) ? got : [];
        };

        // 1. Document pull has priority over workspace pull.
        if (PULL_DOCUMENT_MODES.has(docMode) && supportsDocPull) {
          try {
            const items = await pullDocumentDiagnostics(client, uri);
            if (docMode === 'both') return [...items, ...(await collectPush())];
            return items;
          } catch (err) {
            this.onLog('warn', `${label}: ${serverName} document pull failed: ${err.message}; falling back to push`);
            return collectPush();
          }
        }

        // 2. Workspace pull is only a fallback for document:auto without
        //    document pull support; document:off never leaks through it.
        if (docMode === 'auto' && wsMode !== 'off' && supportsWsPull) {
          try {
            const items = await pullWorkspaceDiagnostics(client, uri);
            if (items !== null) return items;
          } catch (err) {
            this.onLog('warn', `${label}: ${serverName} workspace pull failed: ${err.message}`);
          }
        }

        // 3. Push buffer: explicit push/both, auto without pull support, and
        //    the fallback path for an explicit pull that could not run.
        if (docMode !== 'off' && docMode !== 'pull') return collectPush();
        if (docMode === 'pull' && !supportsDocPull) {
          this.onLog('warn', `${label}: ${serverName} document pull unsupported; falling back to push`);
          return collectPush();
        }
        return [];
      });
    });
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

    const collect = (d, server) => this._collectServerDiagnostics(d, uri, server, 'diagnostics');
    const entries = await this._fanOut(workspace, lang, servers, 'diagnostics', (d, server) => collect(d, server));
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
      const { document: docMode } = diagnosticsConfig(s);
      const actions = await this._withOpen(d, uri, async (c) => {
        if (PULL_DOCUMENT_MODES.has(docMode) && c.supportsDocumentDiagnostic
          && typeof c.documentDiagnostic === 'function') {
          try {
            await withTimeout(c.documentDiagnostic(uri), DEFAULT_QUERY_TIMEOUT_MS, () =>
              new Error(`timed out after ${DEFAULT_QUERY_TIMEOUT_MS}ms`));
          } catch (err) {
            this.onLog('warn', `codeAction: ${s.name} document pull failed: ${err.message}`);
          }
        }
        return c.codeAction(uri, range, only);
      });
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
    const diags = await this._collectServerDiagnostics(d, uri, lintServer, 'lint');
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

