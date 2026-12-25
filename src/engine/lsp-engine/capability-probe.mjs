// Capability probing: ask a server what it can do, and cache the answer.
//
// The `initialize` result already contains everything needed to know which
// query families a server serves — no heuristic guessing from its name. That
// matters because the same binary can advertise different capabilities
// depending on version (ty gaining typeDefinition, a linter gaining pull
// diagnostics), and a hard-coded table silently rots.
//
// Probing costs one process start per binary/context and is cached by binary
// fingerprint plus initialize context, so in steady state it rarely runs.
'use strict';

import { resolveLauncherAsync } from '../../lib/launcher.mjs';
import { LspDaemon } from './daemon.mjs';
import { CLIENT_DIAGNOSTIC_CAPABILITIES } from './client.mjs';
import { getCached, putCached, normalizeProbe, fingerprintBinary } from './capability-cache.mjs';

// A probe must never hold up engine startup: 6s covers a cold JVM-ish server,
// and a timeout is treated as "unknown", not as "incapable".
const PROBE_TIMEOUT_MS = 6000;

async function resolveServerPlan(server, rootPath) {
  try {
    return await resolveLauncherAsync(server.command, server.args ?? [], { rootPath });
  } catch {
    return null;
  }
}

function implementationIdentity(plan) {
  if (!plan) return null;
  if (plan.via === 'node' && plan.viaScript) return plan.viaScript;
  return plan.command ?? null;
}

/** Resolve the actual implementation identity a configured server would spawn. */
export async function resolveServerBinary(server, rootPath) {
  return implementationIdentity(await resolveServerPlan(server, rootPath));
}

function probeCacheContext(server, initializationOptions, plan) {
  return {
    args: [...(server.args ?? [])],
    initializationOptions,
    clientDiagnosticCapabilities: CLIENT_DIAGNOSTIC_CAPABILITIES,
    resolvedCommand: plan?.command ?? null,
    resolvedArgv: plan?.argv ? [...plan.argv] : null,
  };
}

/**
 * Spawn the server just far enough to read `initialize`, then shut it down.
 * @returns {{probe: object, cached: boolean, binary: string|null, error?: string}}
 */
export async function probeServer(server, {
  rootPath, timeoutMs = PROBE_TIMEOUT_MS, useCache = true, initializationOptions = {},
} = {}) {
  const plan = await resolveServerPlan(server, rootPath);
  const binary = implementationIdentity(plan);
  const initOptions = initializationOptions ?? {};
  const context = probeCacheContext(server, initOptions, plan);

  if (useCache && binary) {
    const cached = getCached(binary, null, context);
    if (cached) return { probe: cached, cached: true, binary };
  }

  if (!binary) return { probe: null, cached: false, binary: null, error: 'command not resolvable' };

  const daemon = new LspDaemon({
    name: server.name,
    command: server.command,
    args: server.args ?? [],
    rootPath,
    languageId: 'plaintext',
    // Default to no project options; explicit options are included in the
    // cache context and match the daemon's project-specific initialize call.
    initializationOptions: initOptions,
    onLog: () => {},
  });

  let probe = null;
  let error = null;
  try {
    await Promise.race([
      daemon.ensureStarted(),
      new Promise((_, reject) => setTimeout(() => reject(new Error(`probe timeout after ${timeoutMs}ms`)), timeoutMs)),
    ]);
    // initialize() already ran inside ensureStarted; the result is the shape we
    // normalise. LspDaemon exposes the client, whose `capabilities` holds it.
    probe = normalizeProbe({
      capabilities: daemon.client?.capabilities ?? {},
      serverInfo: daemon.client?.serverInfo ?? { name: server.name },
    });
    probe.binary = binary;
  } catch (e) {
    error = e.message;
  } finally {
    try { await daemon.shutdown(); } catch { /* ignore */ }
  }

  if (probe && binary) {
    // A probe that found no advertised capabilities is recorded but not cached:
    // it may be a proxy that answers late (biome's `lsp-proxy` returns an empty
    // capability set on some versions), and caching that would freeze a wrong
    // answer until the binary changes.
    if (probe.advertised.length > 0) putCached(binary, probe, null, context);
    else probe.uncachedReason = 'no capabilities advertised; not cached';
  }
  return { probe, cached: false, binary, error };
}

/**
 * Probe every configured server once, reusing the cache.
 * Runs concurrently: each probe is an independent process start.
 * @returns {Promise<Map<string, object>>} keyed by server name
 */
export async function probeAll(servers, {
  rootPath, timeoutMs = PROBE_TIMEOUT_MS, useCache = true, initializationOptions = {},
} = {}) {
  const results = new Map();
  await Promise.all(servers.map(async (s) => {
    const options = typeof initializationOptions === 'function'
      ? await initializationOptions(s)
      : initializationOptions;
    const r = await probeServer(s, { rootPath, timeoutMs, useCache, initializationOptions: options });
    results.set(s.name, r);
  }));
  return results;
}

/** Human-readable one-liner for logs and for `lsp_*` capability reporting. */
export function describeProbe(result) {
  if (!result?.probe) return `${result?.error ?? 'unknown'}`;
  const p = result.probe;
  const fams = [];
  if (p.definition) fams.push('def');
  if (p.typeDefinition) fams.push('typeDef');
  if (p.references) fams.push('refs');
  if (p.hover) fams.push('hover');
  if (p.signatureHelp) fams.push('sig');
  if (p.completion) fams.push('completion');
  if (p.diagnosticsPull) fams.push('diag:pull');
  else fams.push('diag:push');
  const src = result.cached ? 'cache' : 'probe';
  const fp = result.binary ? fingerprintBinary(result.binary) : null;
  return `${src} ${p.serverInfo?.name ?? '?'} [${fams.join(',')}]${fp ? ` ${path0(fp.path)}` : ''}`;
}

function path0(p) {
  const parts = String(p).split(/[\\/]/);
  return parts[parts.length - 1];
}
