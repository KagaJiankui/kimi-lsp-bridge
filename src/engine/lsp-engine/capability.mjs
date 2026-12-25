// Capability model: what each language server is actually good at.
//
// Fusion needs more than "server X answered". Two servers can both answer
// `references` while one is symbol-aware and the other guesses from regexes;
// one can render a hover with docs and full type text while another only knows
// the type. Without that distinction the fan-in either over-trusts the weak
// source or makes the caller pick.
//
// Three dimensions are modelled, because they answer different questions:
//
//   precision   — how much to trust the answer (0..1). Used to rank and to
//                 discard duplicates that a weaker server produced.
//   granularity — WHICH FIELDS the server can fill. A hover is not one blob:
//                 it is { signature, docs }. Field-level fusion needs to know
//                 that provider A owns signature and provider B owns docs.
//   cost        — rough latency class, used to order the fan-out so the likely
//                 winner answers first and early-stop can fire.
//
// Defaults are derived from the server name, so no configuration is required.
// A project can override any field per server in config.yaml under
// `capabilities:`.
'use strict';

/** Fields a server may be able to fill, per query family. */
export const FIELDS = {
  hover: ['signature', 'docs'],
  typeInference: ['type', 'declaration', 'docs'],
  signatureHelp: ['signature', 'params'],
  definition: ['locations'],
  typeDefinition: ['locations'],
  references: ['locations'],
  completion: ['items'],
  diagnostics: ['diagnostics'],
};

// Ordered best-first by precision for each family. `authoritative` means a
// complete answer from this server can end the fan-out for that family.
const TS_KNOWN = {
  precision: 0.92,
  cost: 2,
  authoritative: ['definition', 'typeDefinition', 'references', 'hover', 'typeInference', 'signatureHelp', 'completion', 'diagnostics'],
};

const KNOWN = {
  'rust-analyzer': { precision: 0.95, cost: 2, authoritative: ['definition', 'typeDefinition', 'references', 'hover', 'typeInference', 'signatureHelp', 'completion', 'diagnostics'] },
  tsgo: TS_KNOWN,
  tsc: TS_KNOWN,
  'typescript-go': TS_KNOWN,
  'typescript-language-server': TS_KNOWN,
  ty: { precision: 0.9, cost: 1, authoritative: ['definition', 'typeDefinition', 'references', 'hover', 'typeInference', 'diagnostics'] },
  pyrefly: { precision: 0.9, cost: 2, authoritative: ['definition', 'typeDefinition', 'references', 'hover', 'typeInference', 'diagnostics'] },
  marksman: { precision: 0.75, cost: 1, authoritative: ['definition', 'references', 'hover', 'completion'] },
  biome: { precision: 0.8, cost: 1, authoritative: ['diagnostics'] },
  ruff: { precision: 0.85, cost: 1, authoritative: ['diagnostics'] },
  rumdl: { precision: 0.8, cost: 1, authoritative: ['diagnostics'] },
};

// Which fields each server family can actually produce. Anything unlisted is
// assumed able to fill every field of the family it serves, which keeps an
// unknown server working rather than silently contributing nothing.
const FIELD_STRENGTH = {
  // marksman returns a heading-based "hover"; there is no type to speak of.
  marksman: { hover: { signature: 0.2, docs: 0.3 }, typeInference: { type: 0.2 } },
  // Linters report problems; they never provide type text.
  biome: { typeInference: { type: 0.1 }, hover: { signature: 0.1, docs: 0.2 } },
  ruff: { typeInference: { type: 0.1 }, hover: { signature: 0.1, docs: 0.2 } },
  rumdl: { typeInference: { type: 0.1 }, hover: { signature: 0.1, docs: 0.2 } },
};

function baseFor(name) {
  return KNOWN[name] ?? { precision: 0.6, cost: 3, authoritative: [] };
}

/**
 * Resolve the capability descriptor for one server.
 *
 * Three sources, highest priority first:
 *   1. explicit config (`capabilities:` on the server entry)
 *   2. a probed `initialize` result — this is ground truth about what the
 *      binary advertises, and it is what makes an upgraded server's new
 *      capabilities take effect without editing a table
 *   3. the built-in name table (a guess, used only before the first probe)
 *
 * A probe can also *deny*: if it says the server does not advertise
 * `typeDefinition`, that field's strength drops to 0 regardless of what the
 * name table claims, so fusion stops routing work to it.
 *
 * @param {object} configured the server entry from config (carries `probe` when
 *   the engine has probed it)
 * @param {string} family one of the FIELDS keys
 */
export function capabilitiesFor(configured, family) {
  const name = configured?.name ?? 'unknown';
  const base = baseFor(name);
  const override = configured?.capabilities ?? {};
  const probe = configured?.probe ?? null;

  const precision = clamp01(override.precision ?? base.precision);
  const cost = override.cost ?? base.cost;
  const fieldOverride = override[`${family}Fields`] ?? FIELD_STRENGTH[name]?.[family] ?? null;

  // A probe narrows the field strength: each capability flag backs one field.
  const probeStrength = probe ? probeStrengthFor(probe, family) : null;

  // Per-field strength: a server that cannot produce a field gets 0, which makes
  // "does this server contribute anything here?" decidable.
  const strength = {};
  for (const f of FIELDS[family] ?? ['result']) {
    let s = clamp01(fieldOverride?.[f] ?? precision);
    if (probeStrength && probeStrength[f] !== undefined) {
      s = Math.min(s, clamp01(probeStrength[f]));
    }
    strength[f] = s;
  }

  // Authority also depends on the probe: a server that does not advertise the
  // capability cannot be authoritative for it, however good its name is.
  const advertised = probe ? advertisedFor(probe, family) : null;
  let authoritative = override.authoritative
    ? Boolean(override.authoritative[family] ?? false)
    : base.authoritative.includes(family);
  if (advertised === false) authoritative = false;

  return { name, precision, cost, strength, authoritative, probed: Boolean(probe) };
}

// Which capability flag backs each (family, field). Absent = not a capability
// question (e.g. how good the docs text is), so the probe does not constrain it.
const FIELD_CAPABILITY = {
  definition: { locations: 'definition' },
  typeDefinition: { locations: 'typeDefinition' },
  references: { locations: 'references' },
  hover: { signature: 'hover' },
  signatureHelp: { signature: 'signatureHelp', params: 'signatureHelp' },
  completion: { items: 'completion' },
  diagnostics: { diagnostics: 'diagnostics' },
  typeInference: { type: 'hover', declaration: 'typeDefinition' },
};

function probeStrengthFor(probe, family) {
  const map = FIELD_CAPABILITY[family];
  if (!map) return null;
  const out = {};
  for (const [field, capName] of Object.entries(map)) {
    out[field] = capabilityPresent(probe, capName) ? 1 : 0;
  }
  return out;
}

function advertisedFor(probe, family) {
  const map = FIELD_CAPABILITY[family];
  if (!map) return null;
  // Authoritative requires the primary field's capability.
  const primary = Object.values(map)[0];
  return capabilityPresent(probe, primary);
}

function capabilityPresent(probe, capName) {
  if (capName === 'diagnostics') return Boolean(probe.diagnosticsPull || probe.diagnosticsPush);
  return Boolean(probe[capName]);
}

/** Can this server fill `field` at all? */
export function canFill(caps, field) {
  return (caps.strength[field] ?? 0) > 0;
}

/** Score for ranking contributions of `field`: strength first, then precision. */
export function fieldScore(caps, field) {
  return (caps.strength[field] ?? 0) * caps.precision;
}

/** Order candidate servers so the likely winner is asked first. */
export function orderServers(configuredServers, family) {
  return [...configuredServers]
    .map((s, index) => ({ server: s, caps: capabilitiesFor(s, family), index }))
    .sort((a, b) => {
      // Highest precision per unit cost first; ties keep config order.
      const scoreA = a.caps.precision / Math.max(a.caps.cost, 1);
      const scoreB = b.caps.precision / Math.max(b.caps.cost, 1);
      return scoreB - scoreA || a.index - b.index;
    });
}

function clamp01(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return 0;
  return n < 0 ? 0 : n > 1 ? 1 : n;
}
