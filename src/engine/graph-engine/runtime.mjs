// graph-engine runtime: builds and queries the code graph by fusing LSP
// (definition/references/callHierarchy), ctags, and tree-sitter. Exposes a
// query API consumed by the HTTP front and MCP2.
'use strict';

import fs from 'node:fs';
import path from 'node:path';
import { CodeGraph } from './graph.mjs';
import { CtagsIndex } from './ctags.mjs';
import { LspRuntime } from '../lsp-engine/runtime.mjs';
import { uriToPath } from '../../lib/uri.mjs';
import { loadConfig } from '../../lib/config.mjs';
import { fingerprintFiles, readCache, writeCache, encodeGraphBinary } from './graph-cache.mjs';
import { MonostableRefresher } from './refresh-scheduler.mjs';
import { BimodalCooldown } from './refresh-cooldown.mjs';

const SKIP_DIRS = new Set(['node_modules', '.git', 'target', '__pycache__', '.venv', 'venv', 'dist', 'build', '.next']);
// Length of the monostable window: triggers arriving inside it are coalesced
// into one refresh at its close.
const REFRESH_WINDOW_MS = 2000;
// Per-query stat budget. 8ms buys ~230 files at the ~0.035ms/file measured on
// this machine, which covers the MRU set plus a slice of the long tail.
const QUERY_STAT_BUDGET_MS = 8;
// A query may tolerate this much staleness before it pays for a full sweep.
// Beyond it, "the graph is current" stops being a reasonable claim.
const MAX_STALENESS_MS = 60000;

export class GraphRuntime {
  constructor(opts = {}) {
    this.config = opts.config ?? loadConfig();
    this.onLog = opts.onLog ?? (() => {});
    this.graph = new CodeGraph({ onLog: this.onLog });
    this.lsp = new LspRuntime({ config: this.config, onLog: this.onLog });
    this._built = new Set(); // workspace roots already indexed
    this._indexPromise = null;
    this._fingerprints = new Map(); // file -> "mtime:size", for incremental refresh
    this._mtimes = new Map();       // file -> raw mtimeMs (see _mtimeOf)
    this._cacheWritePromise = null;
    this._cacheWritePending = false;
    this._cacheWriteScheduled = false;
    this.cooldown = new BimodalCooldown();
    this.refresher = new MonostableRefresher({
      intervalMs: REFRESH_WINDOW_MS,
      refresh: (ws) => this.refresh(ws, [], { mode: 'full' }),
      onLog: this.onLog,
    });
  }

  _walkFiles(root, exts) {
    const out = [];
    const stack = [root];
    while (stack.length) {
      const dir = stack.pop();
      let entries;
      try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
      for (const e of entries) {
        const full = path.join(dir, e.name);
        if (e.isDirectory()) {
          if (!SKIP_DIRS.has(e.name)) stack.push(full);
        } else if (e.isFile() && exts.has(path.extname(e.name).toLowerCase())) {
          out.push(full);
        }
      }
    }
    return out;
  }

  extsForLanguage(lang) {
    switch (lang) {
      case 'python': return new Set(['.py']);
      case 'typescript': return new Set(['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs']);
      case 'rust': return new Set(['.rs']);
      case 'markdown': return new Set(['.md', '.markdown']);
      case 'toml': return new Set(['.toml']);
      case 'json': return new Set(['.json', '.jsonc']);
      case 'cpp': return new Set(['.c', '.h', '.cpp', '.hpp', '.cc', '.cxx']);
      default: return new Set();
    }
  }

  /** Index a workspace: cache → (ctags + tree-sitter). Returns stats. */
  async index(workspace, languages = []) {
    if (this._indexPromise) return this._indexPromise;
    this._indexPromise = (async () => {
      const langs = languages.length ? languages : Object.keys(this.config.engines ?? {});
      // Walk once for all languages. Previously this looped per language and
      // re-read the whole directory tree each time — on a 1600-directory
      // workspace that is thousands of redundant readdirSync calls.
      const exts = new Set();
      for (const lang of langs) for (const e of this.extsForLanguage(lang)) exts.add(e);
      const files = this._walkFiles(workspace, exts).map((f) => ({
        file: f,
        lang: langs.find((l) => this.extsForLanguage(l).has(path.extname(f).toLowerCase())) ?? langs[0],
      }));

      // Fast path: a cache whose per-file (mtime,size) fingerprints still match
      // is equivalent to a full rebuild and skips both ctags and the ingest
      // scan. This is the difference between a ~200ms start and minutes on a
      // large tree.
      const fingerprints = fingerprintFiles(files.map((f) => f.file));
      const cached = readCache(workspace, fingerprints);
      if (cached) {
        this.graph.restore(cached.nodes, cached.edges);
        this._built.add(workspace);
        this._fingerprints = fingerprints;
        this._seedCooldown(files.map((f) => f.file), fingerprints);
        this.graph._entries(); // warm search tables; see below
        this.onLog('info', `graph cache hit: ${cached.hits} files, ${cached.nodes.length} nodes`);
        return this.graph.stats();
      }
      this.onLog('info', `graph cache miss: ${files.length} files to index`);

      // ctags first (coarse), then tree-sitter per file. ctags gets an explicit
      // file list so it cannot wander into node_modules, and its own staleness
      // check so a warm run does not re-scan the tree.
      const ctagsLangs = langs.filter((l) => ['python', 'typescript', 'rust'].includes(l));
      const ctags = new CtagsIndex(workspace, ctagsLangs.map(ctagsName));
      const tagCount = ctags.build({ files: files.map((f) => f.file), skipIfFresh: files.map((f) => f.file) });
      if (tagCount >= 0) this.onLog('info', `ctags: ${tagCount} tags`);

      for (const { file } of files) {
        try {
          const text = fs.readFileSync(file, 'utf8');
          this.graph.ingestFile(file, text);
        } catch { /* skip unreadable */ }
      }

      // Fold in ctags symbols not already captured (cross-file coarse symbols).
      if (tagCount > 0) {
        for (const t of ctags.all()) {
          const full = path.resolve(workspace, t.file);
          this.graph.upsertNode({ name: t.name, kind: ctagsKind(t.kind), file: full, line: t.line });
        }
      }

      this._built.add(workspace);
      this._fingerprints = fingerprints;
      // The index pass just stat'd every file in `fingerprints`, so the
      // cooldown starts warm: the first query must not pay for a second sweep.
      this._seedCooldown(files.map((f) => f.file), fingerprints);

      // Persist for the next start, off the hot path. Written after the graph
      // is complete so a crash mid-index cannot publish a partial cache.
      this._scheduleCacheWrite(workspace, fingerprints);

      // Warm the search tables (lowercased names, char masks, tokens) here
      // rather than on the first query: building them for 45k nodes costs
      // ~60ms, which is invisible during indexing but is a stall when a user
      // types their first search.
      this.graph._entries();

      return this.graph.stats();
    })();
    try {
      return await this._indexPromise;
    } finally {
      this._indexPromise = null;
    }
  }

  /**
   * Re-scan only the files whose (mtime,size) fingerprint changed, plus any
   * additions/removals. Falls back to a full index when the shape changed a lot.
   */
  /**
   * Reconcile the graph with disk.
   *
   * Two callers with different patience, hence `mode`:
   *   'query'  — a reader is waiting. Only the bimodal cooldown's planned
   *              subset is stat'd (MRU always, LRU by rolling cursor), plus a
   *              full sweep when staleness exceeds the cap. Measured 182ms of
   *              readdir + 104ms of stat per call before this; the budget is
   *              8ms.
   *   'full'   — a hook fired (session end, subagent start) and nobody is
   *              waiting. Walk and stat everything, so the next queries are
   *              cheap and the long tail is provably current.
   */
  async refresh(workspace, languages = [], { mode = 'query' } = {}) {
    if (!this._built.has(workspace)) return this.index(workspace, languages);

    const langs = languages.length ? languages : Object.keys(this.config.engines ?? {});
    const exts = new Set();
    for (const lang of langs) for (const e of this.extsForLanguage(lang)) exts.add(e);

    const now = Date.now();
    // Full sweep reasons, in priority order:
    //   1. the caller is a hook and nobody is waiting;
    //   2. the long tail has gone unchecked past MAX_STALENESS_MS, so a query
    //      no longer has grounds to claim freshness.
    // Being *fully fresh* is NOT a reason to sweep — that inverted the whole
    // design: `isFullyFresh` is true right after any sweep, so every query
    // re-swept and the cooldown never applied. It is only a floor for when
    // staleness forces our hand.
    const stale = this.cooldown.staleness(now) > MAX_STALENESS_MS;
    const full = mode === 'full' || stale;
    let current;
    if (full) {
      const paths = this._walkFiles(workspace, exts);
      this.cooldown.noteWalk(paths, now);
      current = fingerprintFiles(paths);
      this.cooldown.noteStatted(paths, Date.now(), 0);
      for (const [f, fp] of current) this._mtimeOf(f);
      this.cooldown.stats.fullSweeps++;
    } else {
      if (this.cooldown.needsWalk(now)) {
        const paths = this._walkFiles(workspace, exts);
        this.cooldown.noteWalk(paths, now);
      }
      current = this._partialFingerprints(now, mode);
    }

    // Files the cooldown never stat'd keep their previous fingerprint: the
    // graph is assumed still correct for them, and the cursor will reach them.
    const known = this._fingerprints ?? new Map();
    const changed = [];
    for (const [f, fp] of current) {
      if (known.has(f) && known.get(f) !== fp) changed.push(f);
      else if (!known.has(f)) changed.push(f);
    }
    const removed = full
      ? [...known.keys()].filter((f) => !current.has(f))
      : [];

    if (changed.length === 0 && removed.length === 0) {
      return this.graph.stats();
    }

    // A large change set is cheaper to redo wholesale than to patch. Only
    // meaningful on a full pass; a partial pass never sees the whole set.
    const churn = changed.length + removed.length;
    if (full && churn > Math.max(50, current.size * 0.4)) {
      this.onLog('info', `graph refresh: ${churn}/${current.size} files changed — full rebuild`);
      this._built.delete(workspace);
      return this.index(workspace, languages);
    }

    const t0 = Date.now();
    for (const f of removed) this.graph.removeFile(f);
    for (const f of changed) {
      this.graph.removeFile(f);
      try {
        this.graph.ingestFile(f, fs.readFileSync(f, 'utf8'));
      } catch { /* unreadable */ }
    }
    if (full) this._fingerprints = current;
    else for (const [f, fp] of current) this._fingerprints.set(f, fp);
    this.onLog('info', `graph refresh (${mode}): ${changed.length} changed, ${removed.length} removed in ${Date.now() - t0}ms`);

    this._scheduleCacheWrite(workspace, this._fingerprints);
    return this.graph.stats();
  }

  /**
   * Stat only the files the cooldown picks, within a small time budget.
   * Returns fingerprints for those files plus the untouched previous entries,
   * so callers can diff against the last known state.
   */
  _partialFingerprints(now, mode) {
    const budget = mode === 'full' ? 0 : QUERY_STAT_BUDGET_MS;
    const plan = this.cooldown.planStat(now, { budgetMs: budget });
    const out = new Map();
    const t0 = Date.now();
    for (const key of plan.paths) {
      // planStat returns normalised keys; stat the real spelling.
      const real = this.cooldown.realPath(key);
      try {
        const st = fs.statSync(real);
        out.set(real, `${st.mtimeMs}:${st.size}`);
        this._mtimeOf(real, st.mtimeMs);
      } catch {
        // Vanished: keep it out so the caller sees a removal next full pass.
      }
    }
    this.cooldown.noteStatted(plan.paths, Date.now(), Date.now() - t0);
    return out;
  }

  /** Cache file mtimes so a later write-back cannot mask a mid-pass edit. */
  _mtimeOf(file, value) {
    if (value !== undefined) { this._mtimes.set(file, value); return; }
    return this._mtimes.get(file);
  }

  /**
   * Adopt the file list and stat results from a completed index pass. Without
   * this the first query after a cold start sees "no files are known" and pays
   * for a fresh walk plus a fresh stat of the entire tree — the exact cost the
   * cooldown exists to avoid, on the one call where it is least affordable.
   */
  _seedCooldown(files, fingerprints) {
    const now = Date.now();
    this.cooldown.noteWalk(files, now);
    this.cooldown.noteStatted(files, now, 0);
    for (const f of files) {
      const fp = fingerprints.get(f);
      if (!fp) continue;
      const mtime = Number(fp.slice(0, fp.lastIndexOf(':')));
      if (Number.isFinite(mtime)) this._mtimes.set(f, mtime);
    }
  }

  /** Record an edit reported by a hook (PostToolUse). */
  touchFiles(workspace, files) {
    if (!this._built.has(workspace)) return false;
    for (const f of files) this.cooldown.touch(f);
    return true;
  }

  /**
   * Query-path freshness: the cheap partial check. Shares the single-flight
   * lock with hook-triggered full refreshes so the two never run concurrently,
   * but does not wait for the monostable window — a reader needs the answer now.
   */
  async ensureIndexed(workspace) {
    if (!this._built.has(workspace)) return this.index(workspace);
    if (this.refresher._running) {
      await this.refresher._running.catch(() => {});
      return this.graph.stats();
    }
    return this.refresh(workspace, [], { mode: 'query' });
  }

  /**
   * Event-driven refresh request (session end, subagent start). Coalesced
   * through the monostable window and never awaited by the caller.
   */
  notifyChange(workspace) {
    if (!this._built.has(workspace)) {
      // Nothing indexed yet: defer to the lazy path on the next query instead
      // of paying a full build from inside a hook.
      return false;
    }
    this.refresher.trigger(workspace);
    return true;
  }

  /**
   * Write the cache without blocking the caller.
   *
   * The previous version called `run()` immediately, and because the body has
   * no await before encode+compress+write, ALL of that work ran synchronously
   * inside the caller. "Off the hot path" was false: measured 708ms added to
   * the first query after any edit (encode 452ms + zstd 42ms + write). Deferring
   * with setImmediate puts the work in a later tick, so the query resolves first.
   *
   * Coalescing: if a write is already queued or running, only mark that another
   * is needed. A burst of edits therefore costs one encode, not one per edit.
   */
  _scheduleCacheWrite(workspace, fingerprints) {
    if (this._cacheWritePromise || this._cacheWriteScheduled) {
      this._cacheWritePending = true;
      return;
    }
    this._cacheWriteScheduled = true;
    setImmediate(() => {
      this._cacheWriteScheduled = false;
      const run = async () => {
        // Snapshot at write time, not schedule time: if more edits landed while
        // this was queued, they are included for free.
        const view = this.graph.snapshot();
        const text = encodeGraphBinary(view, this._fingerprints ?? fingerprints);
        const w = writeCache(workspace, text);
        // Report both sizes: the pooled binary is smaller raw but compresses
        // worse than the old text format (the pool removes exactly the
        // repetition zstd was exploiting). Load time is what matters, so the
        // trade stands — but the log should not hide the disk cost.
        this.onLog('info', `graph cache written: ${(w.raw / 1048576).toFixed(2)}MB raw -> ${(w.compressed / 1048576).toFixed(2)}MB ${w.codec}`);
      };
      this._cacheWritePromise = run()
        .catch((e) => this.onLog('warn', `graph cache write failed: ${e.message}`))
        .finally(() => {
          this._cacheWritePromise = null;
          if (this._cacheWritePending) {
            this._cacheWritePending = false;
            this._scheduleCacheWrite(workspace, this._fingerprints);
          }
        });
    });
  }

  // ---- queries (used by HTTP front) ----

  async definition(workspace, uri, position) {
    await this.ensureIndexed(workspace);
    // LSP definition first (precise), fallback to graph by name.
    const lspRes = await this.lsp.definition(workspace, uri, position);
    if (lspRes.locations?.length) return { source: 'lsp', locations: lspRes.locations, errors: lspRes.errors };
    const name = await this.symbolAt(workspace, uri, position);
    if (name) {
      const nodes = this.graph.definition(name);
      return { source: 'graph', nodes };
    }
    return { source: 'lsp', locations: [], errors: lspRes.errors };
  }

  async typeDefinition(workspace, uri, position) {
    await this.ensureIndexed(workspace);
    const lspRes = await this.lsp.typeDefinition(workspace, uri, position);
    if (lspRes.locations?.length) return { source: 'lsp', locations: lspRes.locations, errors: lspRes.errors };
    const name = await this.symbolAt(workspace, uri, position);
    if (name) return { source: 'graph', nodes: this.graph.typeDefinition(name) };
    return { source: 'lsp', locations: [], errors: lspRes.errors };
  }

  async references(workspace, uri, position) {
    await this.ensureIndexed(workspace);
    const lspRes = await this.lsp.references(workspace, uri, position);
    const name = await this.symbolAt(workspace, uri, position);
    const graphNodes = name ? this.graph.references(this.graph.nodeKey(name, uriToPath(uri), position?.line ?? 0)) : [];
    return {
      locations: lspRes.locations ?? [],
      graphNodes,
      errors: lspRes.errors,
      symbol: name,
    };
  }

  async callers(workspace, uri, position) {
    await this.ensureIndexed(workspace);
    const name = await this.symbolAt(workspace, uri, position);
    if (!name) return { callers: [], symbol: null };
    // resolve to a definition node key
    const defs = this.graph.definition(name);
    const callers = [];
    for (const d of defs) callers.push(...this.graph.callers(d.key));
    return { symbol: name, callers: dedupe(callers) };
  }

  async callees(workspace, uri, position) {
    await this.ensureIndexed(workspace);
    const name = await this.symbolAt(workspace, uri, position);
    if (!name) return { callees: [], symbol: null };
    const defs = this.graph.definition(name);
    const callees = [];
    for (const d of defs) callees.push(...this.graph.callees(d.key));
    return { symbol: name, callees: dedupe(callees) };
  }

  async findSymbol(workspace, name) {
    await this.ensureIndexed(workspace);
    return { nodes: this.graph.searchByName(name) };
  }

  async subgraph(workspace, uri, position, hops) {
    await this.ensureIndexed(workspace);
    const name = await this.symbolAt(workspace, uri, position);
    if (!name) return { nodes: [], edges: [] };
    const defs = this.graph.definition(name);
    if (!defs.length) return { nodes: [], edges: [] };
    return this.graph.subgraph(defs[0].key, hops ?? 1);
  }

  /** Best-effort symbol name at a position (uses tree-sitter-ish heuristics). */
  async symbolAt(workspace, uri, position) {
    try {
      const p = uriToPath(uri);
      const text = fs.readFileSync(p, 'utf8');
      const lines = text.split('\n');
      const line = position?.line ?? 0;
      const raw = lines[line] ?? '';

      // Markdown: a heading is the symbol, and heading text is usually prose
      // (often non-ASCII), which the identifier regexes below cannot match.
      // Return the heading text so lookups line up with the graph's node names.
      const heading = raw.match(/^\s{0,3}#{1,6}\s+(.+?)\s*#*\s*$/);
      if (heading) return heading[1].trim();

      // token at the character position, else first identifier on the line.
      const char = position?.character ?? 0;
      const tok = identifierAt(raw, char);
      return tok ?? firstIdentifier(raw);
    } catch {
      return null;
    }
  }

  async shutdown() {
    await this.lsp.shutdown();
  }
}

function ctagsName(lang) {
  return { python: 'Python', typescript: 'TypeScript,JavaScript', rust: 'Rust' }[lang] ?? lang;
}

function ctagsKind(kind) {
  const map = { f: 'definition', c: 'type', s: 'type', g: 'type', e: 'type', t: 'type', m: 'definition', v: 'variable', d: 'definition' };
  return map[kind] ?? 'symbol';
}

function identifierAt(line, char) {
  const before = line.slice(0, char);
  const after = line.slice(char);
  const m1 = before.match(/([A-Za-z_]\w*)$/);
  const m2 = after.match(/^([A-Za-z_]\w*)/);
  if (m1 && m2) return m1[1] + m2[1];
  if (m1) return m1[1];
  if (m2) return m2[1];
  return null;
}

function firstIdentifier(line) {
  const m = line.match(/[A-Za-z_]\w*/);
  return m ? m[0] : null;
}

function dedupe(list) {
  const seen = new Set();
  const out = [];
  for (const x of list) {
    if (seen.has(x.key)) continue;
    seen.add(x.key);
    out.push(x);
  }
  return out;
}
