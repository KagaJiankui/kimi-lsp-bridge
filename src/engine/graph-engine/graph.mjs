// Code graph: adjacency model over symbols and edges (definition / call /
// import / reference / inheritance). Backed by an optional Kùzu graph DB via
// koffi; falls back to a pure-JS in-memory adjacency structure. The query
// layer is identical in both cases.
'use strict';

import { extractStructural } from './tree-sitter.mjs';
import { rankSymbols, makeEntry } from './symbol-search.mjs';

/**
 * Edge types: 'call', 'import', 'define', 'reference', 'inherit', 'type'.
 * Node: { key, name, kind, file, line, detail }.
 */
export class CodeGraph {
  constructor({ onLog = () => {} } = {}) {
    this.onLog = onLog;
    this.nodes = new Map();       // key -> node
    this.edges = [];             // { from, to, type, file }
    this._outIndex = new Map();  // from -> [{to, type, file}]
    this._inIndex = new Map();   // to   -> [{from, type, file}]
    this._nameIndex = new Map(); // name -> Set<key>
    this._fileIndex = new Map(); // file -> Set<key>
    this._fileText = new Map();  // file -> text (for re-extraction)
    this._searchEntries = null;  // lazily built [(node, lc, asciiMask)]
    this._fanIn = null;          // lazily built key -> reference count
  }

  nodeKey(name, file, line) {
    return `${file}#${name}#${line}`;
  }

  upsertNode({ name, kind, file, line, detail }) {
    const key = this.nodeKey(name, file, line);
    let n = this.nodes.get(key);
    if (!n) {
      n = { key, name, kind: kind ?? 'symbol', file, line: line ?? 0, detail: detail ?? '' };
      this.nodes.set(key, n);
      this._indexName(name, key);
      this._indexFile(file, key);
      this._searchEntries = null; // a new node must become searchable
    }
    return n;
  }

  addEdge(from, to, type, file) {
    if (!from || !to || from === to) return;
    this.edges.push({ from, to, type, file });
    this._pushIndex(this._outIndex, from, { to, type, file });
    this._pushIndex(this._inIndex, to, { from, type, file });
    this._fanIn = null; // ranking uses fan-in; re-derive on next search
  }

  _indexName(name, key) {
    let set = this._nameIndex.get(name);
    if (!set) this._nameIndex.set(name, (set = new Set()));
    set.add(key);
  }

  _indexFile(file, key) {
    let set = this._fileIndex.get(file);
    if (!set) this._fileIndex.set(file, (set = new Set()));
    set.add(key);
  }

  _pushIndex(map, key, entry) {
    let list = map.get(key);
    if (!list) map.set(key, (list = []));
    list.push(entry);
  }

  /** Ingest one file's structural edges (tree-sitter/regex). */
  ingestFile(filePath, text) {
    const s = extractStructural(filePath, text);
    this._fileText.set(filePath, text);

    // definition nodes
    for (const d of s.definitions) {
      const key = this.nodeKey(d.name, filePath, d.line);
      const node = this.upsertNode({ name: d.name, kind: d.kind, file: filePath, line: d.line });
      this.addEdge(node.key, node.key, 'define', filePath);
    }
    // call edges: from the file's "scope" node to each called local symbol.
    // Local calls resolve to definition nodes in the same file if present.
    const defined = new Map(); // name -> key (first def in file)
    for (const d of s.definitions) {
      if (!defined.has(d.name)) defined.set(d.name, this.nodeKey(d.name, filePath, d.line));
    }
    for (const callName of s.calls) {
      const targetKey = defined.get(callName);
      if (!targetKey) continue;
      // Edge from a caller scope; use a per-file pseudo-node for the caller.
      const caller = this.upsertNode({ name: `(scope)`, kind: 'scope', file: filePath, line: 0 });
      this.addEdge(caller.key, targetKey, 'call', filePath);
    }
    // import edges: module name as a node.
    for (const imp of s.imports) {
      const modName = imp.module?.split('.')[0] ?? imp.module;
      if (!modName) continue;
      const modNode = this.upsertNode({ name: modName, kind: 'module', file: filePath, line: imp.line });
      const scope = this.upsertNode({ name: `(scope)`, kind: 'scope', file: filePath, line: 0 });
      this.addEdge(scope.key, modNode.key, 'import', filePath);
    }
    return this;
  }

  // ---- queries ----

  findByName(name) {
    const set = this._nameIndex.get(name);
    return set ? [...set].map((k) => this.nodes.get(k)).filter(Boolean) : [];
  }

  /**
   * Ranked symbol search for `graph_find_symbol`.
   *
   * Tiers dominate (exact / prefix / substring / fuzzy) and a bounded weighted
   * score only orders within a tier — see symbol-search.mjs for why a cascade
   * beats a single normalised distance, and why it is not a trained ranker.
   *
   * Kept separate from `findByName` because `definition()`/`typeDefinition()`
   * rely on exact matching and must not start returning fuzzy hits — those feed
   * `graph_definition`, where a wrong-but-similar node is worse than nothing.
   */
  searchByName(name, limit = 100) {
    const exact = this.findByName(name);
    if (exact.length) return exact;
    const query = String(name ?? '');
    if (!query) return [];
    // A plain lowercase query that matches nothing exactly still deserves the
    // ranked path; the entries are built once and reused for every query.
    const { nodes } = rankSymbols(query, this._entries(), {
      limit,
      fanIn: (key) => this._fanInCount(key),
    });
    return nodes;
  }

  /** Search entries, built on first use and invalidated by any mutation. */
  _entries() {
    if (!this._searchEntries) {
      this._searchEntries = [];
      for (const node of this.nodes.values()) this._searchEntries.push(makeEntry(node));
    }
    return this._searchEntries;
  }

  _fanInCount(key) {
    if (!this._fanIn) {
      this._fanIn = new Map();
      for (const e of this.edges) this._fanIn.set(e.to, (this._fanIn.get(e.to) ?? 0) + 1);
    }
    return this._fanIn.get(key) ?? 0;
  }

  _invalidateSearch() {
    this._searchEntries = null;
    this._fanIn = null;
  }

  callers(nodeKey) {
    return (this._inIndex.get(nodeKey) ?? []).filter((e) => e.type === 'call').map((e) => this.nodes.get(e.from)).filter(Boolean);
  }

  callees(nodeKey) {
    return (this._outIndex.get(nodeKey) ?? []).filter((e) => e.type === 'call').map((e) => this.nodes.get(e.to)).filter(Boolean);
  }

  references(nodeKey) {
    return (this._inIndex.get(nodeKey) ?? []).map((e) => this.nodes.get(e.from)).filter(Boolean);
  }

  // `heading` is what markdown produces: a heading IS the definition in a prose
  // document, so leaving it out made graph_definition return [] for every .md.
  definition(name) {
    return this.findByName(name)
      .filter((n) => n.kind === 'definition' || n.kind === 'type' || n.kind === 'heading');
  }

  typeDefinition(name) {
    return this.findByName(name).filter((n) => n.kind === 'type' || n.kind === 'class' || n.kind === 'struct');
  }

  /** Export neighborhood subgraph (2 hops) for a node. */
  subgraph(nodeKey, hops = 1) {
    const visited = new Set();
    const nodes = [];
    const edges = [];
    const frontier = [[nodeKey, 0]];
    while (frontier.length) {
      const [k, depth] = frontier.shift();
      if (visited.has(k)) continue;
      visited.add(k);
      const n = this.nodes.get(k);
      if (n) nodes.push(n);
      if (depth >= hops) continue;
      const out = this._outIndex.get(k) ?? [];
      const inc = this._inIndex.get(k) ?? [];
      for (const e of [...out, ...inc]) {
        edges.push(e);
        frontier.push([e.type === 'call' || e.type === 'define' ? (e.to ?? e.from) : (e.to === k ? e.from : e.to), depth + 1]);
      }
    }
    return { nodes, edges: dedupeEdges(edges) };
  }

  stats() {
    return { nodes: this.nodes.size, edges: this.edges.length };
  }

  /** Build the whole graph from a list of { file, text }. */
  buildFrom(files) {
    for (const f of files) this.ingestFile(f.file, f.text);
    return this;
  }

  /** Plain-data view for the on-disk cache. */
  snapshot() {
    return { nodes: [...this.nodes.values()], edges: this.edges };
  }

  /**
   * Drop every node and edge contributed by one file. Required for incremental
   * refresh: re-ingesting a changed file must not leave its previous symbols
   * behind, otherwise the graph accumulates stale definitions forever.
   */
  removeFile(filePath) {
    const keys = this._fileIndex.get(filePath);
    if (!keys || keys.size === 0) {
      // Still drop edges from pseudo-nodes of this file, if any.
      this._dropEdgesFor((e) => e.file === filePath, new Set());
      return 0;
    }
    const removing = new Set(keys);
    this._dropEdgesFor((e) => e.file === filePath, removing);

    const removed = removing.size;
    for (const key of removing) {
      const n = this.nodes.get(key);
      this.nodes.delete(key);
      if (n) {
        const nameSet = this._nameIndex.get(n.name);
        if (nameSet) { nameSet.delete(key); if (nameSet.size === 0) this._nameIndex.delete(n.name); }
      }
    }
    this._fileIndex.delete(filePath);
    this._fileText.delete(filePath);
    this._invalidateSearch();
    return removed;
  }

  /** Rebuild node/edge adjacency from scratch (used by removeFile). */
  _dropEdgesFor(pred, removing) {
    if (this.edges.length === 0) return;
    const keep = [];
    for (const e of this.edges) {
      if (pred(e) || removing.has(e.from) || removing.has(e.to)) continue;
      keep.push(e);
    }
    if (keep.length === this.edges.length) return;
    this.edges = keep;
    // Adjacency has to be rebuilt: it is cheaper than surgically removing
    // entries from both indexes for a handful of edges.
    this._outIndex.clear();
    this._inIndex.clear();
    for (const e of this.edges) {
      this._pushIndex(this._outIndex, e.from, { to: e.to, type: e.type, file: e.file });
      this._pushIndex(this._inIndex, e.to, { from: e.from, type: e.type, file: e.file });
    }
  }

  /** Files currently present in the graph. */
  files() {
    return [...this._fileIndex.keys()];
  }

  /** Rebuild all indexes from a snapshot (cache load). */
  restore(nodes, edges) {
    this.nodes.clear();
    this.edges = [];
    this._outIndex.clear();
    this._inIndex.clear();
    this._nameIndex.clear();
    this._fileIndex.clear();

    for (const n of nodes) {
      this.nodes.set(n.key, n);
      this._indexName(n.name, n.key);
      this._indexFile(n.file, n.key);
    }
    for (const e of edges) {
      this.edges.push(e);
      this._pushIndex(this._outIndex, e.from, { to: e.to, type: e.type, file: e.file });
      this._pushIndex(this._inIndex, e.to, { from: e.from, type: e.type, file: e.file });
    }
    this._invalidateSearch();
    return this;
  }

  async toKuzu() {
    // Optional: emit nodes/edges for a Kùzu loader. Pure-JS is the default.
    return { nodes: [...this.nodes.values()], edges: this.edges };
  }
}

function dedupeEdges(edges) {
  const seen = new Set();
  const out = [];
  for (const e of edges) {
    const k = `${e.from}\0${e.to}\0${e.type}`;
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(e);
  }
  return out;
}
