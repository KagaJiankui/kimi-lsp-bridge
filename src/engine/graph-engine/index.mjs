// graph-engine entry point: long-lived process owning the fused code graph.
//   node src/engine/graph-engine/index.mjs --workspace <root> [--port <n>]
'use strict';

import { GraphRuntime } from './runtime.mjs';
import { createGraphHttpServer } from './http.mjs';
import { writeRegistry, removeRegistry } from '../../lib/registry.mjs';

const argv = process.argv.slice(2);
function flag(name, fallback) {
  const i = argv.indexOf(name);
  return i !== -1 && argv[i + 1] ? argv[i + 1] : fallback;
}

const workspace = flag('--workspace', process.cwd());
const port = parseInt(flag('--port', '0'), 10);

const onLog = (level, msg) => {
  const line = `[graph-engine][${level}] ${msg}`;
  if (level === 'error') console.error(line);
  else console.log(line);
};

const runtime = new GraphRuntime({ onLog });
const server = createGraphHttpServer(runtime, onLog, workspace);

server.listen(port, '127.0.0.1', () => {
  const actual = server.address().port;
  writeRegistry('graph', workspace, { port: actual, pid: process.pid });
  onLog('info', `listening on 127.0.0.1:${actual} for ${workspace}`);
  // Warm the index in the background (non-blocking).
  runtime.index(workspace).then((s) => onLog('info', `indexed: ${JSON.stringify(s)}`)).catch((e) => onLog('error', `index: ${e.message}`));
});

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

async function shutdown() {
  onLog('info', 'shutting down');
  removeRegistry('graph', workspace);
  try { server.close(); } catch { /* ignore */ }
  await runtime.shutdown();
  process.exit(0);
}
