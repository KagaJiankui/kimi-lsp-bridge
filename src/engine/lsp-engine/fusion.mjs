// Fusion strategies: combine answers from several servers.
//
// The important idea is that fusion happens at the granularity the information
// actually has, not at the granularity the RPC happened to use:
//
//   locations      -> one merged list, each entry tagged with who produced it
//                     and how strongly it is trusted (dedupe, not concat)
//   hover          -> TWO fields (signature, docs). One server may own the type
//                     and another the documentation; picking one whole hover
//                     throws information away, so fields are fused separately
//   typeInference  -> one best answer per field (type / declaration / docs)
//   signatureHelp  -> the most complete signature, not the first
//   diagnostics    -> union, deduped by range+code, severity maxed
//   completion     -> union by label, best rank kept
//
// Every fused result carries provenance, so a caller can tell how much to trust
// a field rather than having to guess which of N blobs to believe.
'use strict';

import { capabilitiesFor, canFill, fieldScore } from './capability.mjs';

// ---- hover: decompose into fields, fuse per field ----

/**
 * Split an LSP Hover.contents value into { signature, docs, language }.
 *
 * Shapes seen in practice:
 *   MarkupContent { kind, value }
 *   MarkedString  "text" | { language, value }
 *   array of the above
 * A markdown body usually leads with a fenced or inline code block that IS the
 * type/signature; the prose after it is the docs. That split is what makes
 * field-level fusion possible.
 */
export function splitHover(contents) {
  const parts = normalizeHoverParts(contents);
  let signature = '';
  let docs = '';
  let language = '';

  for (const part of parts) {
    const text = part.text.trim();
    if (!text) continue;

    if (!signature) {
      const fence = text.match(/^```([\w+-]*)\r?\n([\s\S]*?)```/);
      if (fence) {
        language = language || fence[1] || '';
        signature = fence[2].trim();
        const rest = text.slice(fence[0].length).trim();
        if (rest) docs = docs ? `${docs}\n\n${rest}` : rest;
        continue;
      }
      const inline = text.match(/^`([^`\n]+)`\s*(?:\n|$)/);
      if (inline) {
        signature = inline[1].trim();
        const rest = text.slice(inline[0].length).trim();
        if (rest) docs = docs ? `${docs}\n\n${rest}` : rest;
        continue;
      }
      // A leading bare line that looks like a declaration.
      const firstLine = text.split(/\r?\n/, 1)[0];
      const looksDecl = /[=:]|\b(def|class|function|fn|let|const|var|interface|type)\b|\(.*\)/.test(firstLine);
      if (looksDecl && firstLine.length <= 400) {
        signature = firstLine.trim();
        const rest = text.slice(firstLine.length).trim();
        if (rest) docs = docs ? `${docs}\n\n${rest}` : rest;
        continue;
      }
    }
    docs = docs ? `${docs}\n\n${text}` : text;
  }

  return { signature, docs, language };
}

function normalizeHoverParts(contents) {
  if (!contents) return [];
  const one = (c) => {
    if (typeof c === 'string') return { text: c, language: '' };
    if (c && typeof c === 'object') {
      if (typeof c.value === 'string') return { text: c.value, language: c.language ?? '' };
      if (typeof c.text === 'string') return { text: c.text, language: '' };
    }
    return null;
  };
  const list = Array.isArray(contents) ? contents : [contents];
  return list.map(one).filter(Boolean);
}

/**
 * Fuse hover responses at field granularity.
 * @param {Array<{server: string, config?: object, result?: any, error?: string}>} entries
 * @returns {{signature: string, docs: string, language: string,
 *   signatureFrom: string|null, docsFrom: string|null,
 *   servers: string[], errors: Array}}
 */
export function fuseHover(entries) {
  const candidates = [];
  const errors = [];
  const seen = new Set();

  for (const entry of entries) {
    if (entry.error) { errors.push({ server: entry.server, error: entry.error }); continue; }
    const caps = capabilitiesFor(entry.config ?? { name: entry.server }, 'hover');
    const split = splitHover(entry.result?.contents);
    const hasSomething = split.signature || split.docs;
    if (!hasSomething) continue;
    seen.add(entry.server);
    candidates.push({ server: entry.server, caps, ...split });
  }

  // Each field is decided independently: the strongest server that actually
  // produced that field wins. A server strong at types but silent on docs
  // therefore contributes only its signature.
  const bestFor = (field) => candidates
    .filter((c) => canFill(c.caps, field) && (field === 'signature' ? c.signature : c.docs))
    .sort((a, b) => fieldScore(b.caps, field) - fieldScore(a.caps, field))[0] ?? null;

  const sigWinner = bestFor('signature');
  const docsWinner = bestFor('docs');

  return {
    signature: sigWinner?.signature ?? '',
    docs: docsWinner?.docs ?? '',
    language: sigWinner?.language || docsWinner?.language || '',
    signatureFrom: sigWinner?.server ?? null,
    docsFrom: docsWinner?.server ?? null,
    servers: [...seen],
    errors,
  };
}

/** Render a fused hover back into LSP MarkupContent. */
export function renderHover(fused) {
  const chunks = [];
  if (fused.signature) {
    const lang = fused.language || '';
    chunks.push('```' + lang + '\n' + fused.signature + '\n```');
  }
  if (fused.docs) chunks.push(fused.docs);
  return { kind: 'markdown', value: chunks.join('\n\n') };
}

// ---- locations: merge with provenance ----

function locationKey(loc) {
  const uri = loc?.uri || loc?.targetUri || '';
  const r = loc?.range ?? loc?.targetRange ?? {};
  const s = r.start ?? {};
  const e = r.end ?? {};
  // A zero-width range at the same line is the same location regardless of the
  // exact character, which collapses the padding servers add.
  return `${uri}@${s.line ?? ''}:${s.character ?? ''}-${e.line ?? ''}:${e.character ?? ''}`;
}

/**
 * Merge Location[] from several servers. Duplicates are collapsed and the
 * surviving entry records every server that reported it plus the best score,
 * so ordering reflects trust instead of arrival order.
 */
export function fuseLocations(entries) {
  const byKey = new Map();
  const errors = [];

  for (const entry of entries) {
    if (entry.error) { errors.push({ server: entry.server, error: entry.error }); continue; }
    const caps = capabilitiesFor(entry.config ?? { name: entry.server }, 'definition');
    const list = Array.isArray(entry.result) ? entry.result : (entry.result == null ? [] : [entry.result]);

    for (const loc of list) {
      if (!loc || typeof loc !== 'object') continue;
      const key = locationKey(loc);
      const score = fieldScore(caps, 'locations');
      const existing = byKey.get(key);
      if (!existing) {
        byKey.set(key, { ...loc, _sources: [entry.server], _score: score });
      } else {
        if (!existing._sources.includes(entry.server)) existing._sources.push(entry.server);
        if (score > existing._score) existing._score = score;
      }
    }
  }

  const locations = [...byKey.values()].sort((a, b) => {
    if (b._score !== a._score) return b._score - a._score;
    const la = a.range?.start?.line ?? 0;
    const lb = b.range?.start?.line ?? 0;
    if (la !== lb) return la - lb;
    return (a.range?.start?.character ?? 0) - (b.range?.start?.character ?? 0);
  });

  return { locations, errors };
}

// ---- type inference: one best value per field ----

/**
 * @returns {{type: {text, source, precision}|null,
 *   declaration: {uri, range, source}|null,
 *   docs: {text, source}|null, servers: string[], errors: Array}}
 */
export function fuseTypeInference(entries) {
  const errors = [];
  const servers = [];
  const typeCands = [];
  const declCands = [];
  const docsCands = [];

  for (const entry of entries) {
    if (entry.error) { errors.push({ server: entry.server, error: entry.error }); continue; }
    const caps = capabilitiesFor(entry.config ?? { name: entry.server }, 'typeInference');
    servers.push(entry.server);

    const hover = splitHover(entry.result?.hover?.contents);
    if (hover.signature && canFill(caps, 'type')) {
      typeCands.push({ text: hover.signature, source: entry.server, precision: caps.strength.type * caps.precision });
    }
    if (hover.docs && canFill(caps, 'docs')) {
      docsCands.push({ text: hover.docs, source: entry.server, precision: caps.strength.docs * caps.precision });
    }
    const tdef = entry.result?.typeDefinition;
    const loc = Array.isArray(tdef) ? tdef[0] : tdef;
    if (loc?.uri && canFill(caps, 'declaration')) {
      declCands.push({ uri: loc.uri, range: loc.range ?? loc.targetRange, source: entry.server, precision: caps.strength.declaration * caps.precision });
    }
  }

  const best = (list) => list.sort((a, b) => b.precision - a.precision)[0] ?? null;

  return { type: best(typeCands), declaration: best(declCands), docs: best(docsCands), servers, errors };
}

// ---- signature help: prefer the most complete, not the first ----

export function fuseSignatureHelp(entries) {
  const errors = [];
  let best = null;
  let bestRank = -1;

  for (const entry of entries) {
    if (entry.error) { errors.push({ server: entry.server, error: entry.error }); continue; }
    const res = entry.result;
    const sigs = Array.isArray(res?.signatures) ? res.signatures : [];
    if (sigs.length === 0) continue;
    const caps = capabilitiesFor(entry.config ?? { name: entry.server }, 'signatureHelp');
    // "Complete" = has named parameters, which is what makes it usable.
    const named = sigs.reduce((n, s) => n + (s.parameters ?? []).filter((p) => p.label && String(p.label).length).length, 0);
    const rank = named * 10 + caps.strength.signature * caps.precision;
    if (rank > bestRank) { bestRank = rank; best = { ...res, _source: entry.server, _namedParams: named }; }
  }

  return { result: best, errors };
}

// ---- completion: union by label ----

export function fuseCompletion(entries) {
  const errors = [];
  const byLabel = new Map();
  for (const entry of entries) {
    if (entry.error) { errors.push({ server: entry.server, error: entry.error }); continue; }
    const items = Array.isArray(entry.result) ? entry.result : (entry.result?.items ?? []);
    for (const it of items) {
      const label = it?.label;
      if (!label) continue;
      const prev = byLabel.get(label);
      const rank = it.sortText ?? label;
      if (!prev || String(rank) < String(prev.sortText ?? prev.label)) byLabel.set(label, { ...it, _source: entry.server });
    }
  }
  return { items: [...byLabel.values()], errors };
}

// ---- diagnostics: union, dedupe, severity max ----

export function fuseDiagnostics(entries) {
  const byKey = new Map();
  const servers = [];
  for (const entry of entries) {
    if (entry.error) continue;
    if (entry.server) servers.push(entry.server);
    for (const d of entry.diagnostics ?? []) {
      const r = d.range ?? {};
      const key = `${r.start?.line}:${r.start?.character}:${r.end?.line}:${r.end?.character}:${d.code ?? ''}:${d.message ?? ''}`;
      const prev = byKey.get(key);
      if (!prev) {
        byKey.set(key, { ...d, _sources: entry.server ? [entry.server] : [] });
      } else {
        if (entry.server && !prev._sources.includes(entry.server)) prev._sources.push(entry.server);
        if ((d.severity ?? 4) < (prev.severity ?? 4)) prev.severity = d.severity;
      }
    }
  }
  const diagnostics = [...byKey.values()].sort((a, b) =>
    (a.range?.start?.line ?? 0) - (b.range?.start?.line ?? 0)
    || (a.severity ?? 4) - (b.severity ?? 4));
  return { diagnostics, servers };
}

// ---- code actions ----

export function fuseCodeActions(entries) {
  const seen = new Map();
  const actions = [];
  for (const { server, actions: list } of entries) {
    for (const a of list ?? []) {
      const k = `${a.kind ?? ''}\0${a.title ?? ''}`;
      if (seen.has(k)) continue;
      seen.set(k, true);
      actions.push({ ...a, _server: server });
    }
  }
  return actions;
}
