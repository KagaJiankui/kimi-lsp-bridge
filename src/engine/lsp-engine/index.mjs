// lsp-engine entry point: long-lived process that owns the LSP daemons and
// serves a localhost HTTP API. Registers itself in the pidfile registry.
//
//   node src/engine/lsp-engine/index.mjs --workspace <root> [--port <n>]
'use strict';

import { LspRuntime } from './runtime.mjs';
import { createHttpServer } from './http.mjs';
import { writeRegistry, removeRegistry } from '../../lib/registry.mjs';
import { initProcessInfo } from '../../lib/process-info.mjs';
import { sweepOrphans } from './orphan-sweeper.mjs';
import { probeAll } from './capability-probe.mjs';

const argv = process.argv.slice(2);
function flag(name, fallback) {
  const i = argv.indexOf(name);
  return i !== -1 && argv[i + 1] ? argv[i + 1] : fallback;
}

const workspace = flag('--workspace', process.cwd());
const port = parseInt(flag('--port', '0'), 10); // 0 = ephemeral

const onLog = (level, msg) => {
  const line = `[lsp-engine][${level}] ${msg}`;
  if (level === 'error') console.error(line);
  else console.log(line);
};

const runtime = new LspRuntime({ onLog });
const server = createHttpServer(runtime, onLog, workspace);

// Reclaim servers left behind by an engine that died abnormally. Detached
// children survive their parent, so without this a crash leaks a port, memory,
// and an extra process per language. Runs before the first request, and only
// kills pids whose command line matches what we recorded.
await initProcessInfo();
const sweep = sweepOrphans({ engineName: 'lsp', workspace, onLog });
if (sweep.killed.length) onLog('info', `orphan sweep: reclaimed ${sweep.killed.length} server(s)`);
else if (sweep.scanned) onLog('info', `orphan sweep: ${sweep.scanned} record(s), nothing to reclaim`);

// Probe configured servers for their real capabilities (cached by binary
// fingerprint). This is what lets fusion route work to servers that actually
// advertise the capability, instead of trusting a hard-coded name table.
const allServers = Object.values(runtime.config.engines ?? {}).flatMap((e) => e.servers ?? []);
if (allServers.length) {
  try {
    const probes = await probeAll(allServers, {
      rootPath: workspace,
      initializationOptions: (server) => runtime.initializationOptionsFor(workspace, server),
    });
    runtime.attachProbes(probes);
    const cachedCount = [...probes.values()].filter((p) => p.cached).length;
    onLog('info', `capabilities: probed ${probes.size} server(s), ${cachedCount} from cache`);
  } catch (e) {
    onLog('warn', `capability probe failed: ${e.message}`);
  }
}

server.listen(port, '127.0.0.1', () => {
  const actual = server.address().port;
  writeRegistry('lsp', workspace, { port: actual, pid: process.pid });
  onLog('info', `listening on 127.0.0.1:${actual} for ${workspace}`);
});

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

async function shutdown() {
  onLog('info', 'shutting down');
  removeRegistry('lsp', workspace);
  try { server.close(); } catch { /* ignore */ }
  await runtime.shutdown();
  process.exit(0);
}
