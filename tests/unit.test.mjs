import { test } from 'node:test';
import assert from 'node:assert';
import { LspDaemon } from '../src/engine/lsp-engine/daemon.mjs';
import { pathToUri } from '../src/lib/uri.mjs';
import { ReadBuffer, encodeMessage } from '../src/lib/readbuffer.mjs';
import { JsonRpcConnection } from '../src/lib/connection.mjs';
import { parseYaml } from '../src/lib/yaml.mjs';
import { loadConfig, mergeConfig, defaultConfig, serversFor, defaultServer } from '../src/lib/config.mjs';
import { extractStructural, lineIndexer } from '../src/engine/graph-engine/tree-sitter.mjs';
import { CodeGraph } from '../src/engine/graph-engine/graph.mjs';
import { BimodalCooldown } from '../src/engine/graph-engine/refresh-cooldown.mjs';
import { isRetryableSocketError, _withSocketRetry } from '../src/engine/client.mjs';
import { languageFromUri, pathToUri as _p2u } from '../src/lib/uri.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  resolveLauncher, resolveLauncherAsync, findExecutable, unwrapWindowsShim,
  quoteWinArg, buildCommandLine,
} from '../src/lib/launcher.mjs';
import { detectPythonEnvironment } from '../src/engine/lsp-engine/python-env.mjs';
import { extractPaths } from '../src/engine/lsp-engine/inject.mjs';
import {
  encodeGraph, decodeGraph, compress, decompress, fingerprintFiles,
  readCache, writeCache, invalidateCache,
  encodeGraphBinary, decodeGraphBinary,
} from '../src/engine/graph-engine/graph-cache.mjs';
import { MonostableRefresher } from '../src/engine/graph-engine/refresh-scheduler.mjs';
import { initProcessInfo, commandLineMatches } from '../src/lib/process-info.mjs';
import { sweepOrphans } from '../src/engine/lsp-engine/orphan-sweeper.mjs';
import { writeChild, readChildren } from '../src/lib/registry.mjs';
import { normalizeProbe, familiesFromProbe, fingerprintBinary, getCached, putCached } from '../src/engine/lsp-engine/capability-cache.mjs';
import { capabilitiesFor as capsFor2 } from '../src/engine/lsp-engine/capability.mjs';
import { LspClient } from '../src/engine/lsp-engine/client.mjs';
import { LspRuntime } from '../src/engine/lsp-engine/runtime.mjs';
import { resolveServerBinary } from '../src/engine/lsp-engine/capability-probe.mjs';

import { capabilitiesFor, orderServers } from '../src/engine/lsp-engine/capability.mjs';
import {
  splitHover, fuseHover, renderHover, fuseLocations,
  fuseTypeInference, fuseSignatureHelp, fuseCompletion, fuseDiagnostics,
} from '../src/engine/lsp-engine/fusion.mjs';


const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('ReadBuffer: single frame', () => {
  const rb = new ReadBuffer();
  const frame = encodeMessage({ jsonrpc: '2.0', id: 1, result: 'x' });
  rb.append(frame);
  const msgs = [...rb.readMessages()];
  assert.equal(msgs.length, 1);
  assert.deepEqual(JSON.parse(msgs[0].toString('utf8')), { jsonrpc: '2.0', id: 1, result: 'x' });
});

test('ReadBuffer: split across chunks', () => {
  const rb = new ReadBuffer();
  const frame = encodeMessage({ jsonrpc: '2.0', method: 'hello', params: { a: 1 } });
  // feed byte by byte
  for (const b of frame) rb.append(Buffer.from([b]));
  const msgs = [...rb.readMessages()];
  assert.equal(msgs.length, 1);
  assert.equal(JSON.parse(msgs[0].toString('utf8')).method, 'hello');
});

test('ReadBuffer: two messages in one chunk', () => {
  const rb = new ReadBuffer();
  const a = encodeMessage({ jsonrpc: '2.0', id: 1, result: 1 });
  const b = encodeMessage({ jsonrpc: '2.0', id: 2, result: 2 });
  rb.append(Buffer.concat([a, b]));
  const msgs = [...rb.readMessages()];
  assert.equal(msgs.length, 2);
});

test('JsonRpcConnection: request/response round-trip (newline)', async () => {
  const frames = [];
  const conn = new JsonRpcConnection({ send: (b) => frames.push(b.toString('utf8')), framing: 'newline' });
  conn.onRequest('echo', (p) => p);
  // feed a request
  conn.feed(Buffer.from(JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'echo', params: { x: 42 } }) + '\n'));
  // response is emitted on a microtask (async handler contract)
  await new Promise((r) => setImmediate(r));
  assert.equal(frames.length, 1);
  const resp = JSON.parse(frames[0]);
  assert.equal(resp.id, 7);
  assert.deepEqual(resp.result, { x: 42 });
});

test('JsonRpcConnection: notification routing (content-length)', async () => {
  const got = [];
  const conn = new JsonRpcConnection({ send: () => {}, framing: 'content-length' });
  conn.onNotification('publishDiagnostics', (p) => got.push(p));
  conn.feed(encodeMessage({ jsonrpc: '2.0', method: 'publishDiagnostics', params: { uri: 'file:///a.py', diagnostics: [] } }));
  assert.equal(got.length, 1);
  assert.equal(got[0].uri, 'file:///a.py');
});

test('YAML: nested maps + lists + scalars', () => {
  const doc = parseYaml(`
lsp-bridge:
  workspace_root: ""
  graph_db: kuzu
  engines:
    python:
      servers:
        - name: ty
          command: ty
          args: [server]
          priority: 1
        - name: ruff
          command: ruff
          roles: [lint, format]
  models:
    embedding: { endpoint: "", model: "", key: "" }
  flag: true
  n: 42
`);
  const b = doc['lsp-bridge'];
  assert.equal(b.workspace_root, '');
  assert.equal(b.graph_db, 'kuzu');
  assert.equal(b.flag, true);
  assert.equal(b.n, 42);
  const servers = b.engines.python.servers;
  assert.equal(servers.length, 2);
  assert.equal(servers[0].name, 'ty');
  assert.deepEqual(servers[0].args, ['server']);
  assert.equal(servers[1].roles.length, 2);
  assert.deepEqual(b.models.embedding, { endpoint: '', model: '', key: '' });
});

test('config: defaults + merge + role query', () => {
  const d = defaultConfig();
  assert.equal(d.engines.rust.servers[0].name, 'rust-analyzer');
  const merged = mergeConfig(d, { graph_db: 'memory', hook: { diagnostic_threshold: 3 } });
  assert.equal(merged.graph_db, 'memory');
  assert.equal(merged.hook.diagnostic_threshold, 3);
  const pyDef = serversFor(merged, 'python', 'definition');
  assert.equal(pyDef[0].name, 'ty');
  const lint = defaultServer(merged, 'python', 'lint');
  assert.equal(lint.name, 'ruff');
});

test('tree-sitter: structural extraction (python)', () => {
  const src = `def add(a, b):\n    return a + b\n\ndef main():\n    x = add(1, 2)\n    print(x)\n`;
  const s = extractStructural('file:///x.py', src);
  const defNames = s.definitions.map((d) => d.name);
  assert(defNames.includes('add'));
  assert(defNames.includes('main'));
  assert(s.calls.has('add'));
  assert(!s.calls.has('print')); // print is a keyword in the fallback set
});

test('CodeGraph: call edges + callers/callees', () => {
  const g = new CodeGraph();
  const src = `def a():\n    pass\n\ndef b():\n    a()\n    a()\n`;
  g.ingestFile('file:///x.py', src);
  const defs = g.definition('a');
  assert.equal(defs.length, 1);
  const callers = g.callers(defs[0].key);
  assert(callers.length >= 1);
});

test('uri: language inference', () => {
  assert.equal(languageFromUri('file:///a/b/c.rs'), 'rust');
  assert.equal(languageFromUri('file:///a/b/c.md'), 'markdown');
  assert.equal(languageFromUri('file:///a/b/c.py'), 'python');
  assert.equal(languageFromUri('file:///a/b/c.ts'), 'typescript');
});

// ---- launcher: cross-suffix resolution + argument strategies ----

test('launcher: quotes arguments that contain spaces or quotes', () => {
  assert.equal(quoteWinArg('plain'), 'plain');
  assert.equal(quoteWinArg(''), '""');
  assert.equal(quoteWinArg('two words'), '"two words"');
  assert.equal(quoteWinArg('a"b'), '"a\\"b"');
  const line = buildCommandLine('C:\a b\t.exe', ['--x', 'p q']);
  assert(line.includes('"C:\a b\t.exe"'), line);
  assert(line.includes('"p q"'), line);
});

test('launcher: .cmd shim unwraps to node + script instead of going through cmd.exe', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lsp-launcher-'));
  const script = path.join(dir, 'cli.js');
  fs.writeFileSync(script, 'console.log(1);\n');
  const shim = path.join(dir, 'tool.cmd');
  fs.writeFileSync(shim, `@SETLOCAL\r\n@IF EXIST "%~dp0\node.exe" (\r\n  "%~dp0\node.exe" "%~dp0\cli.js" %*\r\n) ELSE (\r\n  node "%~dp0\cli.js" %*\r\n)\r\n`);

  const unwrapped = unwrapWindowsShim(shim);
  assert(unwrapped, 'shim should decompose');
  assert.equal(unwrapped.via, 'node');
  assert(unwrapped.prefixArgs[0].endsWith('cli.js'), JSON.stringify(unwrapped.prefixArgs));

  const plan = resolveLauncher(shim, ['a', 'b c'], { rootPath: dir });
  assert.equal(plan.strategy, 'direct');
  assert.equal(plan.via, 'node');
  // prefixArgs (the script) come first, then the caller's args verbatim.
  assert.deepEqual(plan.argv.slice(-2), ['a', 'b c']);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('launcher: a plain .bat with no decomposable target falls back to shell', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lsp-launcher-'));
  const bat = path.join(dir, 'run.bat');
  fs.writeFileSync(bat, '@echo off\r\necho hello %*\r\n');
  const plan = resolveLauncher(bat, ['x'], { rootPath: dir });
  assert.equal(plan.strategy, 'shell');
  assert.equal(plan.argv[0], '/d');
  assert(plan.notes.some((n) => /re-parsed/.test(n)), JSON.stringify(plan.notes));
  fs.rmSync(dir, { recursive: true, force: true });
});

test('launcher: .js/.mjs run through node, .py through python', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lsp-launcher-'));
  const js = path.join(dir, 'a.js');
  fs.writeFileSync(js, 'console.log(1);\n');
  const planJs = resolveLauncher(js, ['k'], { rootPath: dir });
  assert.equal(planJs.via, 'node');
  assert.equal(planJs.command, process.execPath);
  assert.deepEqual(planJs.argv, [js, 'k']);

  const py = path.join(dir, 'a.py');
  fs.writeFileSync(py, 'print(1)\n');
  const planPy = resolveLauncher(py, [], { rootPath: dir });
  assert.equal(planPy.via, 'python');
  assert.equal(planPy.argv[0], py);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('launcher: extensionless shebang script picks its interpreter', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lsp-launcher-'));
  const script = path.join(dir, 'bare');
  fs.writeFileSync(script, '#!/usr/bin/env node\nconsole.log(1);\n');
  const plan = resolveLauncher(script, ['z'], { rootPath: dir });
  assert.equal(plan.via, 'shebang');
  assert.equal(plan.command, process.execPath);
  assert.deepEqual(plan.argv, [script, 'z']);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('launcher: unknown extension still yields a plan (never null for a real file)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lsp-launcher-'));
  const weird = path.join(dir, 'thing.weird');
  fs.writeFileSync(weird, 'not a script\n');
  const plan = resolveLauncher(weird, [], { rootPath: dir });
  assert(plan, 'should return a plan');
  assert.equal(plan.command, weird);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('launcher: missing command resolves to null', () => {
  assert.equal(resolveLauncher('definitely-not-a-real-binary-xyz', [], { rootPath: process.cwd() }), null);
});

// ---- python environment discovery ----

function fakeVenv(dir, { cfg = true } = {}) {
  fs.mkdirSync(path.join(dir, 'Scripts'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'Scripts', 'python.exe'), '');
  if (cfg) fs.writeFileSync(path.join(dir, 'pyvenv.cfg'), 'home = C:/python\nversion = 3.12.3\n');
  fs.mkdirSync(path.join(dir, 'Lib', 'site-packages'), { recursive: true });
}

test('python-env: no environment yields none and no overlay', () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'pvenv-'));
  const e = detectPythonEnvironment(ws, { parentEnv: { PATH: 'x' } });
  assert.equal(e.kind, 'none');
  assert.equal(e.env.VIRTUAL_ENV, undefined);
  fs.rmSync(ws, { recursive: true, force: true });
});

test('python-env: .venv with uv.lock is reported as uv and injects VIRTUAL_ENV', () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'pvenv-'));
  fakeVenv(path.join(ws, '.venv'));
  fs.writeFileSync(path.join(ws, 'uv.lock'), '');
  const e = detectPythonEnvironment(ws, { parentEnv: { PATH: 'PARENT' } });
  assert.equal(e.kind, 'uv');
  assert(e.env.VIRTUAL_ENV.endsWith('.venv'));
  assert(e.env.PATH.startsWith(e.scriptsDir));
  assert(e.env.PATH.includes('PARENT'));
  assert(/Scripts[\\/]python\.exe$/.test(e.interpreter));
  fs.rmSync(ws, { recursive: true, force: true });
});

test('python-env: a non-standard dir name needs venv_path or an in-workspace VIRTUAL_ENV', () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'pvenv-'));
  fakeVenv(path.join(ws, 'myenv'));
  assert.equal(detectPythonEnvironment(ws, { parentEnv: { PATH: '' } }).kind, 'none');
  const explicit = detectPythonEnvironment(ws, { parentEnv: { PATH: '' }, venvPath: 'myenv' });
  assert.equal(explicit.kind, 'venv');
  assert(explicit.path.endsWith('myenv'));
  const activated = detectPythonEnvironment(ws, {
    parentEnv: { PATH: '', VIRTUAL_ENV: path.join(ws, 'myenv') },
  });
  assert.equal(activated.kind, 'venv');
  fs.rmSync(ws, { recursive: true, force: true });
});

test('python-env: inherited conda is passed through without an overlay', () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'pvenv-'));
  const conda = path.join(os.tmpdir(), 'fakeconda-' + process.pid);
  fakeVenv(conda);
  const e = detectPythonEnvironment(ws, { parentEnv: { PATH: '', CONDA_PREFIX: conda } });
  assert.equal(e.kind, 'conda');
  assert.deepEqual(e.env, {});
  fs.rmSync(ws, { recursive: true, force: true });
  fs.rmSync(conda, { recursive: true, force: true });
});

test('python-env: a project venv supersedes an inherited conda env', () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'pvenv-'));
  fakeVenv(path.join(ws, '.venv'));
  const e = detectPythonEnvironment(ws, {
    parentEnv: { PATH: '', CONDA_PREFIX: 'C:\\ProgramData\\miniconda3' },
  });
  assert.equal(e.kind, 'venv');
  assert(e.env.VIRTUAL_ENV.endsWith('.venv'));
  assert.equal(e.env.CONDA_PREFIX, null);
  fs.rmSync(ws, { recursive: true, force: true });
});

test('python-env: venv_auto=false disables detection', () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'pvenv-'));
  fakeVenv(path.join(ws, '.venv'));
  assert.equal(detectPythonEnvironment(ws, { parentEnv: { PATH: '' }, venvAuto: false }).kind, 'none');
  fs.rmSync(ws, { recursive: true, force: true });
});

// ---- graph cache ----

test('graph-cache: round-trips a snapshot through compress/decompress', () => {
  const nodes = [
    { key: 'a#f#1', name: 'f', kind: 'definition', file: 'a', line: 1, detail: '' },
    { key: 'a#g#5', name: 'g', kind: 'type', file: 'a', line: 5, detail: '' },
  ];
  const edges = [{ from: 'a#f#1', to: 'a#g#5', type: 'call', file: 'a' }];
  const fps = new Map([['a', '123:456']]);
  // compress() now takes/returns Buffers (v2 binary body); decodeGraphBinary
  // is the matching decoder. The v1 text path is covered separately below.
  const buf = encodeGraphBinary({ nodes, edges }, fps);
  const { codec, data } = compress(buf);
  const back = decodeGraphBinary(decompress(codec, data));
  assert.deepEqual(back.nodes, nodes);
  assert.deepEqual(back.edges, edges);
  assert.equal(back.fingerprints.get('a'), '123:456');
});

test('graph-cache: rejects a snapshot when any fingerprint changes', () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'gcache-'));
  const src = path.join(ws, 'x.ts');
  fs.writeFileSync(src, 'const a = 1;\n');

  const g = new CodeGraph();
  g.ingestFile(src, fs.readFileSync(src, 'utf8'));
  const fps = fingerprintFiles([src]);
  writeCache(ws, encodeGraph(g.snapshot(), fps));

  // Same fingerprints -> hit.
  const hit = readCache(ws, fingerprintFiles([src]));
  assert(hit, 'expected a cache hit');
  assert(hit.nodes.length > 0);

  // Touch the file -> miss.
  const later = Date.now() + 5000;
  fs.utimesSync(src, later / 1000, later / 1000);
  assert.equal(readCache(ws, fingerprintFiles([src])), null, 'expected a miss after mtime change');

  invalidateCache(ws);
  assert.equal(readCache(ws, fingerprintFiles([src])), null);
  fs.rmSync(ws, { recursive: true, force: true });
});

test('graph-cache: restored graph answers queries like the original', () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'gcache-'));
  const src = path.join(ws, 'm.py');
  const code = 'def a():\n    pass\n\ndef b():\n    a()\n';
  fs.writeFileSync(src, code);

  const g1 = new CodeGraph();
  g1.ingestFile(src, code);
  const view = g1.snapshot();

  const g2 = new CodeGraph();
  g2.restore(view.nodes, view.edges);

  assert.deepEqual(g2.stats(), g1.stats());
  assert.equal(g2.definition('a').length, g1.definition('a').length);
  assert.equal(g2.findByName('b').length, g1.findByName('b').length);
  const key = g1.definition('a')[0].key;
  assert.equal(g2.callers(key).length, g1.callers(key).length);
  fs.rmSync(ws, { recursive: true, force: true });
});

// ---- prompt path extraction ----

test('extractPaths: keeps relative paths whole and ignores bare fragments', () => {
  assert.deepEqual(extractPaths('看看 kimi-lsp-bridge/src/lib/launcher.mjs'), ['kimi-lsp-bridge/src/lib/launcher.mjs']);
  assert.deepEqual(extractPaths('check src/lib/launcher.mjs and README.md'), ['src/lib/launcher.mjs', 'README.md']);
  assert.deepEqual(extractPaths('纯中文提问没有路径'), []);
  assert.deepEqual(extractPaths('file:///D:/a/b/model.ts'), ['file:///D:/a/b/model.ts']);
  assert.deepEqual(extractPaths('/abs/path/to/model.ts'), ['/abs/path/to/model.ts']);
});

// ---- monostable refresh scheduler ----

test('monostable: leading edge fires immediately', async () => {
  const runs = [];
  const r = new MonostableRefresher({ intervalMs: 200, refresh: async (ws) => { runs.push(ws); return { nodes: 0, edges: 0 }; } });
  r.trigger('ws');
  await sleep(40);
  assert.deepEqual(runs, ['ws']);
});

test('monostable: triggers inside the window coalesce but are never dropped', async () => {
  const runs = [];
  const r = new MonostableRefresher({ intervalMs: 200, refresh: async (ws) => { runs.push(ws); return { nodes: 0, edges: 0 }; } });
  r.trigger('ws');
  await sleep(40);
  r.trigger('ws');
  r.trigger('ws');
  r.trigger('ws');
  await sleep(60);
  assert.equal(runs.length, 1, 'still one run inside the window');
  assert(r.stats.coalesced >= 2);
  await sleep(300);
  assert.equal(runs.length, 2, 'one catch-up run after the window closes');
  await sleep(250);
  assert.equal(runs.length, 2, 'no further repeats');
});

test('monostable: never runs two refreshes concurrently', async () => {
  let concurrent = 0, maxConcurrent = 0;
  const r = new MonostableRefresher({
    intervalMs: 60,
    refresh: async () => {
      concurrent++; maxConcurrent = Math.max(maxConcurrent, concurrent);
      await sleep(120);
      concurrent--;
      return { nodes: 0, edges: 0 };
    },
  });
  r.trigger('ws');
  await sleep(20);
  r.trigger('ws');
  await sleep(400);
  assert.equal(maxConcurrent, 1);
});

test('monostable: ensureFresh bypasses the coalescing window', async () => {
  let n = 0;
  const r = new MonostableRefresher({ intervalMs: 5000, refresh: async () => { n++; return { nodes: 0, edges: 0 }; } });
  r.trigger('ws');
  await sleep(40);
  const before = n;
  await r.ensureFresh('ws');
  assert.equal(n, before + 1, 'a reader must not wait for the window');
});

// ---- orphan sweeper ----

test('process-info: identity match tolerates quoting, rejects a recycled pid', () => {
  const rec = { command: 'C:/tools/tsgo.exe', argv: ['--lsp', '-stdio'] };
  const BS = String.fromCharCode(92);
  assert.equal(commandLineMatches(`"C:${BS}tools${BS}tsgo.exe" --lsp -stdio`, rec), true);
  assert.equal(commandLineMatches('"C:/Tools/TSGO.EXE" --lsp -stdio', rec), true);
  assert.equal(commandLineMatches(`"C:${BS}Windows${BS}notepad.exe" x.txt`, rec), false);
  assert.equal(commandLineMatches(`"C:${BS}tools${BS}tsgo.exe" --version`, rec), false);
  assert.equal(commandLineMatches(null, rec), false);
  assert.equal(commandLineMatches('anything', { command: '' }), false);
});

test('sweeper: a server whose parent is still alive is never killed', async () => {
  if (!(await initProcessInfo())) return; // koffi optional
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'sweep-'));
  const wsName = ws; // registry keys off the workspace path
  const { spawn } = await import('node:child_process');
  const child = spawn(process.execPath, ['-e', 'setTimeout(()=>{}, 20000)'], {
    stdio: 'ignore', detached: true,
  });
  child.unref();
  await sleep(700);

  writeChild('lsp', wsName, { pid: child.pid, command: process.execPath, argv: ['-e', 'setTimeout(()=>{}, 20000)'] });
  const res = sweepOrphans({ engineName: 'lsp', workspace: wsName });
  assert(res.kept.includes(child.pid), JSON.stringify(res));
  assert(!res.killed.includes(child.pid), 'must not kill an owned server');

  // Alive after the sweep.
  let alive = true;
  try { process.kill(child.pid, 0); } catch { alive = false; }
  assert.equal(alive, true);

  try { process.kill(child.pid); } catch {}
  fs.rmSync(ws, { recursive: true, force: true });
});

test('sweeper: a record whose pid no longer matches its command is kept', async () => {
  if (!(await initProcessInfo())) return;
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'sweep-'));
  const { spawn } = await import('node:child_process');
  // A live process that is NOT the recorded server (recycled-pid simulation).
  const child = spawn(process.execPath, ['-e', 'setTimeout(()=>{}, 20000)'], { stdio: 'ignore' });
  await sleep(600);

  writeChild('lsp', ws, { pid: child.pid, command: 'C:/definitely/other.exe', argv: ['--lsp'] });
  const res = sweepOrphans({ engineName: 'lsp', workspace: ws });
  assert(res.kept.includes(child.pid), JSON.stringify(res));
  let alive = true;
  try { process.kill(child.pid, 0); } catch { alive = false; }
  assert.equal(alive, true, 'a mismatched pid must survive');

  try { child.kill(); } catch {}
  fs.rmSync(ws, { recursive: true, force: true });
});

test('sweeper: records for dead pids are pruned', async () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'sweep-'));
  writeChild('lsp', ws, { pid: 999999, command: 'X:/nope.exe', argv: [] });
  assert.equal(readChildren('lsp', ws).length, 1);
  sweepOrphans({ engineName: 'lsp', workspace: ws });
  assert.equal(readChildren('lsp', ws).length, 0, 'stale record should be removed');
  fs.rmSync(ws, { recursive: true, force: true });
});

// ---- markdown symbol extraction ----

test('markdown: ATX headings become definition nodes', () => {
  const s = extractStructural('a.md', '# Title\n\ntext\n\n## Section\n\nmore\n');
  assert.deepEqual(s.definitions.map((d) => d.name), ['Title', 'Section']);
  assert.ok(s.definitions.every((d) => d.kind === 'heading'));
});

test('markdown: YAML frontmatter title is captured (SKILL.md shape)', () => {
  // Most SKILL.md files have frontmatter and no ATX heading; without this they
  // contributed zero nodes and were invisible to graph_find_symbol.
  const text = '---\nid: x\ntitle: My Skill Title\ntier: skill\n---\n\nBody only, no headings.\n';
  const s = extractStructural('SKILL.md', text);
  assert.equal(s.definitions.length, 1, JSON.stringify(s.definitions));
  assert.equal(s.definitions[0].name, 'My Skill Title');
});

test('markdown: frontmatter fences are not mistaken for setext headings', () => {
  const text = '---\ntitle: T\n---\n\n# Real Heading\n';
  const s = extractStructural('x.md', text);
  const names = s.definitions.map((d) => d.name);
  assert.ok(!names.includes('title: T'), JSON.stringify(names));
  assert.ok(names.includes('Real Heading'), JSON.stringify(names));
});

test('markdown: setext headings are recognised', () => {
  const s = extractStructural('x.md', 'Big Title\n=========\n\ntext\n\nSmall Sub\n---------\n');
  const names = s.definitions.map((d) => d.name);
  assert.ok(names.includes('Big Title'), JSON.stringify(names));
  assert.ok(names.includes('Small Sub'), JSON.stringify(names));
});

test('markdown: a leading bold line names the document', () => {
  const s = extractStructural('x.md', '**Page 1-1-17**\n\nbody text\n');
  assert.equal(s.definitions[0]?.name, 'Page 1-1-17', JSON.stringify(s.definitions));
});

test('markdown: heading nodes count as definitions in the graph', () => {
  const g = new CodeGraph();
  g.ingestFile('x.md', '# Alpha\n\n## Beta\n');
  assert.equal(g.definition('Alpha').length, 1);
  assert.equal(g.definition('Beta').length, 1);
  // A heading is not a *type*, so typeDefinition must stay empty.
  assert.equal(g.typeDefinition('Alpha').length, 0);
});

test('line indexer: matches the naive line count at every offset', () => {
  const text = 'a\nbb\n\nccc\n';
  const at = lineIndexer(text);
  const naive = (i) => text.slice(0, i).split('\n').length - 1;
  for (const i of [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10]) {
    assert.equal(at(i), naive(i), `offset ${i}`);
  }
});

// ---- diagnostics role fallback ----

test('config: markdown has no diagnostics server but does have a lint one', () => {
  const cfg = loadConfig();
  // This asymmetry is what made lsp_diagnostics return [] for every .md file.
  assert.equal(serversFor(cfg, 'markdown', 'diagnostics').length, 0);
  assert.deepEqual(serversFor(cfg, 'markdown', 'lint').map((s) => s.name), ['rumdl']);
});

test('config: languages with a dedicated diagnostics server are unaffected', () => {
  const cfg = loadConfig();
  assert.deepEqual(serversFor(cfg, 'python', 'diagnostics').map((s) => s.name), ['ty']);
  assert.deepEqual(serversFor(cfg, 'typescript', 'diagnostics').map((s) => s.name), ['tsc', 'biome']);
  assert.deepEqual(serversFor(cfg, 'rust', 'diagnostics').map((s) => s.name), ['rust-analyzer']);
});

// ---- capability model ----

test('capability: known servers carry precision and authority', () => {
  const tyCaps = capabilitiesFor({ name: 'ty' }, 'hover');
  assert(tyCaps.precision > 0.8);
  assert.equal(tyCaps.authoritative, true);
  const mdCaps = capabilitiesFor({ name: 'marksman' }, 'hover');
  assert(mdCaps.precision < tyCaps.precision, 'marksman must rank below a type checker');
});

test('capability: linters are weak at type text', () => {
  const caps = capabilitiesFor({ name: 'rumdl' }, 'typeInference');
  assert(caps.strength.type < 0.5, JSON.stringify(caps.strength));
  assert.equal(caps.authoritative, false);
});

test('capability: config can override precision and fields', () => {
  const caps = capabilitiesFor({ name: 'unknownd', capabilities: { precision: 0.99, hoverFields: { signature: 1, docs: 0 } } }, 'hover');
  assert.equal(caps.precision, 0.99);
  assert.equal(caps.strength.signature, 1);
  assert.equal(caps.strength.docs, 0);
});

test('capability: ordering puts high precision per cost first', () => {
  const ordered = orderServers([{ name: 'marksman' }, { name: 'ty' }], 'hover');
  assert.equal(ordered[0].server.name, 'ty', ordered.map((o) => o.server.name).join(','));
});

// ---- hover: field-level fusion ----

test('fusion: splitHover separates a fenced signature from docs', () => {
  const s = splitHover({ kind: 'markdown', value: '```python\ndef f(x: int) -> str\n```\nConverts a thing.' });
  assert.equal(s.signature, 'def f(x: int) -> str');
  assert.equal(s.docs, 'Converts a thing.');
  assert.equal(s.language, 'python');
});

test('fusion: splitHover handles inline-code and marked strings', () => {
  const inline = splitHover({ kind: 'markdown', value: '`x: int`\nThe count.' });
  assert.equal(inline.signature, 'x: int');
  assert.equal(inline.docs, 'The count.');

  const marked = splitHover([{ language: 'python', value: 'def g()' }, 'Docs for g.']);
  assert.equal(marked.signature, 'def g()');
  assert.equal(marked.docs, 'Docs for g.');
});

test('fusion: hover takes signature from the type server and docs from the doc server', () => {
  // This is the point of field granularity: neither server alone has both.
  const fused = fuseHover([
    { server: 'ty', config: { name: 'ty' }, result: { contents: { kind: 'markdown', value: '```python\ndef f(x: int) -> str\n```' } } },
    { server: 'marksman', config: { name: 'marksman' }, result: { contents: { kind: 'markdown', value: 'Converts x to text.' } } },
  ]);
  assert.equal(fused.signature, 'def f(x: int) -> str');
  assert.equal(fused.signatureFrom, 'ty');
  assert.equal(fused.docs, 'Converts x to text.');
  assert.equal(fused.docsFrom, 'marksman');
});

test('fusion: a server that cannot fill a field never wins it', () => {
  const fused = fuseHover([
    { server: 'rumdl', config: { name: 'rumdl' }, result: { contents: '`noise`' } },
    { server: 'ty', config: { name: 'ty' }, result: { contents: '`x: int`\nThe count.' } },
  ]);
  assert.equal(fused.signatureFrom, 'ty');
  assert.equal(fused.docsFrom, 'ty');
});

test('fusion: renderHover round-trips into markup', () => {
  const rendered = renderHover({ signature: 'x: int', docs: 'The count.', language: 'python' });
  assert(rendered.value.includes('```python'));
  assert(rendered.value.includes('x: int'));
  assert(rendered.value.includes('The count.'));
});

// ---- locations ----

test('fusion: locations dedupe across servers and record provenance', () => {
  const loc = { uri: 'file:///a.py', range: { start: { line: 1, character: 0 }, end: { line: 1, character: 5 } } };
  const fused = fuseLocations([
    { server: 'ty', config: { name: 'ty' }, result: [loc] },
    { server: 'pyrefly', config: { name: 'pyrefly' }, result: [loc] },
  ]);
  assert.equal(fused.locations.length, 1);
  assert.deepEqual([...fused.locations[0]._sources].sort(), ['pyrefly', 'ty']);
});

test('fusion: locations from a weak server rank below a strong one', () => {
  const strong = { uri: 'file:///a.py', range: { start: { line: 5, character: 0 }, end: { line: 5, character: 1 } } };
  const weak = { uri: 'file:///a.py', range: { start: { line: 1, character: 0 }, end: { line: 1, character: 1 } } };
  const fused = fuseLocations([
    { server: 'marksman', config: { name: 'marksman' }, result: [weak] },
    { server: 'ty', config: { name: 'ty' }, result: [strong] },
  ]);
  assert.equal(fused.locations[0].range.start.line, 5, 'trusted source first');
});

// ---- type inference ----

test('fusion: type inference picks the best provider per field', () => {
  const fused = fuseTypeInference([
    { server: 'marksman', config: { name: 'marksman' }, result: { hover: { contents: '`loose`' } } },
    { server: 'ty', config: { name: 'ty' }, result: {
      hover: { contents: '```python\nx: int\n```\nThe count.' },
      typeDefinition: [{ uri: 'file:///a.py', range: { start: { line: 3 } } }],
    } },
  ]);
  assert.equal(fused.type.text, 'x: int');
  assert.equal(fused.type.source, 'ty');
  assert.equal(fused.declaration.uri, 'file:///a.py');
});

// ---- signatureHelp / completion / diagnostics ----

test('fusion: signature help prefers the one with named parameters', () => {
  const fused = fuseSignatureHelp([
    { server: 'a', config: { name: 'a' }, result: { signatures: [{ label: 'f(int)' }] } },
    { server: 'ty', config: { name: 'ty' }, result: { signatures: [{ label: 'f(x: int)', parameters: [{ label: 'x: int' }] }] } },
  ]);
  assert.equal(fused.result._source, 'ty');
  assert(fused.result._namedParams >= 1);
});

test('fusion: completion unions by label keeping the best sort key', () => {
  const fused = fuseCompletion([
    { server: 'a', config: { name: 'a' }, result: [{ label: 'foo', sortText: 'z' }] },
    { server: 'b', config: { name: 'b' }, result: [{ label: 'foo', sortText: 'a' }, { label: 'bar' }] },
  ]);
  assert.equal(fused.items.length, 2);
  assert.equal(fused.items.find((i) => i.label === 'foo').sortText, 'a');
});

test('fusion: diagnostics union across servers, deduped, worst severity kept', () => {
  const d1 = { range: { start: { line: 1, character: 0 }, end: { line: 1, character: 3 } }, code: 'X', message: 'm', severity: 2 };
  const d2 = { ...d1, severity: 1 };
  const fused = fuseDiagnostics([
    { server: 'a', diagnostics: [d1] },
    { server: 'b', diagnostics: [d2] },
  ]);
  assert.equal(fused.diagnostics.length, 1);
  assert.equal(fused.diagnostics[0].severity, 1);
  assert.deepEqual(fused.diagnostics[0]._sources.sort(), ['a', 'b']);
});

// ---- capability cache ----

test('capability-cache: normalises top-level LSP flags (not textDocument.*)', () => {
  // Real servers put these at the top level; reading textDocument.* yields
  // all-false and made every server look incapable.
  const p = normalizeProbe({
    capabilities: {
      definitionProvider: true,
      typeDefinitionProvider: {},
      referencesProvider: true,
      hoverProvider: { contentFormat: ['markdown'] },
      completionProvider: { triggerCharacters: ['.'] },
      diagnosticProvider: { workspaceDiagnostics: true },
    },
    serverInfo: { name: 'x', version: '1' },
  });
  assert.equal(p.definition, true);
  assert.equal(p.typeDefinition, true);
  assert.equal(p.references, true);
  assert.equal(p.hover, true);
  assert.equal(p.completion, true);
  assert.equal(p.diagnosticsPull, true);
  assert.deepEqual(p.serverInfo, { name: 'x', version: '1' });
});

test('capability-cache: absent flags are false, push diagnostics still true', () => {
  const p = normalizeProbe({ capabilities: { hoverProvider: true } });
  assert.equal(p.definition, false);
  assert.equal(p.typeDefinition, false);
  assert.equal(p.diagnosticsPull, false);
  assert.equal(p.diagnosticsPush, true, 'push is the LSP default even when unadvertised');
});

test('capability-cache: familiesFromProbe lists only advertised families', () => {
  const p = normalizeProbe({ capabilities: { hoverProvider: true, referencesProvider: true } });
  const fams = familiesFromProbe(p);
  assert.deepEqual(fams.sort(), ['diagnostics', 'hover', 'references']);
});

test('capability-cache: a probe narrows strength to zero for unadvertised capabilities', () => {
  // The name table says rumdl can do typeDefinition (it cannot); the probe wins.
  const withoutProbe = capabilitiesFor({ name: 'rumdl' }, 'typeDefinition');
  const withProbe = capabilitiesFor(
    { name: 'rumdl', probe: { typeDefinition: false, advertised: ['hoverProvider'] } },
    'typeDefinition',
  );
  assert.equal(withProbe.strength.locations, 0, JSON.stringify(withProbe.strength));
  assert.equal(withProbe.authoritative, false);
  assert(withoutProbe.precision > 0);
});

test('capability-cache: a probe can also grant authority the table withheld', () => {
  const withProbe = capabilitiesFor(
    { name: 'marksman', probe: { definition: true, advertised: ['definitionProvider'] } },
    'definition',
  );
  assert(withProbe.strength.locations > 0);
  assert.equal(withProbe.probed, true);
});

test('capability-cache: capabilityPresent maps diagnostics to push-or-pull', () => {
  const pushOnly = normalizeProbe({ capabilities: {} });
  assert.equal(pushOnly.diagnosticsPull, false);
  assert.equal(pushOnly.diagnosticsPush, true);
});

test('capability-cache: fingerprint changes when the binary changes', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'capfp-'));
  const bin = path.join(dir, 'fake.exe');
  fs.writeFileSync(bin, 'x');
  const a = fingerprintBinary(bin);
  assert(a, 'fingerprint must exist for a real file');
  assert.match(a.key, /^[0-9a-f]{16}$/, `key looks like a digest, got ${a.key}`);
  assert.match(a.sha256, /^[0-9a-f]{64}$/);

  fs.writeFileSync(bin, 'xy');       // size change
  const b = fingerprintBinary(bin);
  assert.notEqual(a.key, b.key, 'fingerprint must change with the binary');

  // Same size, different bytes: the content digest must catch this.
  fs.writeFileSync(bin, 'xz');
  const c = fingerprintBinary(bin);
  assert.notEqual(b.sha256, c.sha256, 'content digest must follow the bytes');

  // Stable across calls.
  assert.equal(c.key, fingerprintBinary(bin).key);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('capability-cache: identical bytes at different paths get different keys', () => {
  // The path is folded into the metadata half, so two copies of the same binary
  // do not share a cache slot.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'capfp2-'));
  const p1 = path.join(dir, 'a.exe');
  const p2 = path.join(dir, 'b.exe');
  fs.writeFileSync(p1, 'same');
  fs.writeFileSync(p2, 'same');
  const a = fingerprintBinary(p1);
  const b = fingerprintBinary(p2);
  assert.equal(a.sha256, b.sha256, 'same bytes');
  assert.notEqual(a.key, b.key, 'different path must change the key');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('capability-cache: missing binary yields a null fingerprint (never a stale key)', () => {
  assert.equal(fingerprintBinary('C:/definitely/not/here.exe'), null);
});

// ---- symbol search ranking ----

test('symbol-search: tiers dominate quality (exact > prefix > substring)', () => {
  const g = new CodeGraph();
  g.upsertNode({ name: 'parseConfig', kind: 'definition', file: 'a.ts', line: 1 });
  g.upsertNode({ name: 'configParser', kind: 'definition', file: 'a.ts', line: 2 });
  g.upsertNode({ name: 'loadConfigFile', kind: 'definition', file: 'a.ts', line: 3 });
  // True mid-word: no `_`/`-`, no camel bump — `config` is buried inside.
  g.upsertNode({ name: 'reconfigure', kind: 'definition', file: 'a.ts', line: 4 });
  const names = g.searchByName('config').map((n) => n.name);
  // Tier 3 (prefix) and tier 2 (boundary substring) both outrank tier 1.
  assert.ok(names.indexOf('configParser') < names.indexOf('reconfigure'),
    `prefix must outrank mid-word, got ${names.join(',')}`);
  assert.ok(names.indexOf('loadConfigFile') < names.indexOf('reconfigure'),
    `word-boundary substring must outrank mid-word, got ${names.join(',')}`);
  assert.ok(names.indexOf('parseConfig') < names.indexOf('reconfigure'),
    `camelCase boundary must outrank mid-word, got ${names.join(',')}`);
});

test('symbol-search: exact match short-circuits to the exact node only', () => {
  const g = new CodeGraph();
  g.upsertNode({ name: 'config', kind: 'definition', file: 'a.ts', line: 1 });
  g.upsertNode({ name: 'configParser', kind: 'definition', file: 'a.ts', line: 2 });
  const hits = g.searchByName('config');
  assert.equal(hits.length, 1);
  assert.equal(hits[0].name, 'config');
});

test('symbol-search: word-boundary beats earlier-but-mid-word position', () => {
  const g = new CodeGraph();
  // `xconfig` starts at 1 but is mid-word; `parse_config` has `config` at 6
  // right after an underscore. Boundary is worth more than position.
  g.upsertNode({ name: 'xconfig', kind: 'definition', file: 'a.ts', line: 1 });
  g.upsertNode({ name: 'parse_config', kind: 'definition', file: 'a.ts', line: 2 });
  const names = g.searchByName('config').map((n) => n.name);
  assert.equal(names[0], 'parse_config', `expected boundary hit first, got ${names.join(',')}`);
});

test('symbol-search: camelCase boundaries count as word starts', () => {
  const g = new CodeGraph();
  g.upsertNode({ name: 'getHttpClient', kind: 'definition', file: 'a.ts', line: 1 });
  g.upsertNode({ name: 'rehttpsify', kind: 'definition', file: 'a.ts', line: 2 });
  const names = g.searchByName('http').map((n) => n.name);
  assert.equal(names[0], 'getHttpClient', `camel boundary must win, got ${names.join(',')}`);
});

test('symbol-search: typo reaches the near-miss via edit distance', () => {
  const g = new CodeGraph();
  g.upsertNode({ name: 'parseConfiguration', kind: 'definition', file: 'a.ts', line: 1 });
  const hits = g.searchByName('parsConfiguratio');
  assert.ok(hits.length > 0, 'fuzzy tier must find a near-miss');
});

test('symbol-search: substring hits suppress fuzzy noise', () => {
  const g = new CodeGraph();
  for (let i = 0; i < 120; i++) {
    g.upsertNode({ name: `configOption${i}`, kind: 'definition', file: 'a.ts', line: i + 1 });
  }
  // A subsequence-only name would rank in an unfiltered fuzzy pass.
  g.upsertNode({ name: 'c_o_n_f_i_g', kind: 'definition', file: 'a.ts', line: 999 });
  const names = g.searchByName('config', 100).map((n) => n.name);
  assert.ok(!names.includes('c_o_n_f_i_g'),
    'fuzzy candidates must not pad an already-full result set');
});

test('symbol-search: fuzzy tier fills when literal hits are scarce', () => {
  const g = new CodeGraph();
  g.upsertNode({ name: 'loadConfig', kind: 'definition', file: 'a.ts', line: 1 });
  g.upsertNode({ name: 'c-o-n-f-i-g-table', kind: 'definition', file: 'a.ts', line: 2 });
  const names = g.searchByName('config', 100).map((n) => n.name);
  assert.ok(names.includes('c-o-n-f-i-g-table'), `fuzzy must fill a thin result set, got ${names.join(',')}`);
});

test('symbol-search: kind and fan-in break ties within a tier', () => {
  const g = new CodeGraph();
  g.upsertNode({ name: 'configA', kind: 'symbol', file: 'a.ts', line: 1 });
  g.upsertNode({ name: 'configB', kind: 'definition', file: 'a.ts', line: 2 });
  // Give configB incoming references so both kind and fan-in favour it.
  for (let i = 0; i < 8; i++) g.addEdge(`a.ts#caller${i}#${i}`, 'a.ts#configB#2', 'call', 'a.ts');
  const names = g.searchByName('config').map((n) => n.name);
  assert.equal(names[0], 'configB', `definition + referenced must win, got ${names.join(',')}`);
});

test('symbol-search: non-ASCII queries work (no ascii mask)', () => {
  const g = new CodeGraph();
  g.upsertNode({ name: 'САПОД 架构说明', kind: 'heading', file: 'a.md', line: 1 });
  g.upsertNode({ name: 'Ц100 计算机', kind: 'heading', file: 'a.md', line: 2 });
  assert.equal(g.searchByName('сапод').length, 1, 'case-insensitive Cyrillic substring');
  assert.equal(g.searchByName('Ц100').length, 1);
});

test('symbol-search: markdown headings match a single word of the title', () => {
  const g = new CodeGraph();
  g.upsertNode({
    name: 'S12｜Ц100/Ц101 的 ПОИСК 架构与 САПОД/АСКОП 工具链：从 CFAR 程序到微命令',
    kind: 'heading', file: 'a.md', line: 1,
  });
  assert.equal(g.searchByName('САПОД').length, 1);
  assert.equal(g.searchByName('поиск').length, 1);
});

test('symbol-search: limit truncates but reports nothing lost when under it', () => {
  const g = new CodeGraph();
  for (let i = 0; i < 30; i++) g.upsertNode({ name: `cfg${i}`, kind: 'definition', file: 'a.ts', line: i + 1 });
  assert.equal(g.searchByName('cfg', 10).length, 10);
  assert.equal(g.searchByName('cfg', 100).length, 30);
});

test('symbol-search: cache invalidates when nodes are added', () => {
  const g = new CodeGraph();
  g.upsertNode({ name: 'alpha', kind: 'definition', file: 'a.ts', line: 1 });
  assert.equal(g.searchByName('beta').length, 0);
  g.upsertNode({ name: 'beta', kind: 'definition', file: 'a.ts', line: 2 });
  assert.equal(g.searchByName('beta').length, 1, 'entry cache must be rebuilt after upsert');
});

test('symbol-search: empty query returns nothing rather than everything', () => {
  const g = new CodeGraph();
  g.upsertNode({ name: 'alpha', kind: 'definition', file: 'a.ts', line: 1 });
  assert.equal(g.searchByName('').length, 0);
});

test('symbol-search: ascii mask prefilters without losing true matches', () => {
  const g = new CodeGraph();
  g.upsertNode({ name: 'zebra', kind: 'definition', file: 'a.ts', line: 1 });
  // 'q' is absent from 'zebra'; the mask must reject it, and the result must
  // agree with a brute-force check either way.
  assert.equal(g.searchByName('zebra').length, 1);
  assert.equal(g.searchByName('zebraq').length, 0);
});

test('symbol-search: ranks stably for identical scores', () => {
  const g = new CodeGraph();
  g.upsertNode({ name: 'cfg', kind: 'definition', file: 'a.ts', line: 1 });
  g.upsertNode({ name: 'cfg', kind: 'definition', file: 'b.ts', line: 1 });
  const first = g.searchByName('cfg').map((n) => n.key);
  const second = g.searchByName('cfg').map((n) => n.key);
  assert.deepEqual(first, second, 'repeated searches must not reorder');
});

test('symbol-search: sprawling subsequence in a long title is rejected', () => {
  const g = new CodeGraph();
  // A 4-letter query appears as a subsequence of this 90-char title, but
  // scattered over its whole length. Accepting it would bury the real hit.
  g.upsertNode({
    name: 'Ядерные энергетические установки на основе твердофазных реакторов для космических аппаратов',
    kind: 'heading', file: 'a.md', line: 1,
  });
  g.upsertNode({ name: '4.4 САПОД 的输入语言层级：ЯСКО 在哪一层', kind: 'heading', file: 'a.md', line: 2 });
  const names = g.searchByName('ЯСКО').map((n) => n.name);
  assert.equal(names.length, 1, `only the literal hit should survive, got ${names.length}`);
  assert.ok(names[0].includes('ЯСКО'));
});

test('symbol-search: compact subsequence still matches (fzf-style)', () => {
  const g = new CodeGraph();
  g.upsertNode({ name: 'getUserProfileById', kind: 'definition', file: 'a.ts', line: 1 });
  // g-u-p-b is a tight subsequence of the camelCase word starts.
  const names = g.searchByName('gupb').map((n) => n.name);
  assert.ok(names.includes('getUserProfileById'), `tight subsequence must match, got ${names.join(',')}`);
});

test('symbol-search: adjacent transposition is one edit at maxD=1', () => {
  // With a 4-char query the budget is 1. Plain Levenshtein scores a swapped
  // pair as 2 and therefore finds nothing here; Damerau scores it as 1.
  const g = new CodeGraph();
  g.upsertNode({ name: 'abcd', kind: 'definition', file: 'a.ts', line: 1 });
  assert.ok(g.searchByName('abdc').length > 0, 'swap of the last pair must match');
  assert.ok(g.searchByName('bacd').length > 0, 'swap of the first pair must match');
  assert.ok(g.searchByName('acbd').length > 0, 'swap of the middle pair must match');
});

test('symbol-search: real transposition typo reaches the symbol', () => {
  const g = new CodeGraph();
  g.upsertNode({ name: 'stm32', kind: 'definition', file: 'a.ts', line: 1 });
  g.upsertNode({ name: 'ultra-cfg', kind: 'definition', file: 'a.ts', line: 2 });
  assert.deepEqual(g.searchByName('st3m2').map((n) => n.name), ['stm32']);
});

test('symbol-search: transposition support does not inflate unrelated hits', () => {
  const g = new CodeGraph();
  g.upsertNode({ name: 'abcd', kind: 'definition', file: 'a.ts', line: 1 });
  // Two edits away in every metric.
  g.upsertNode({ name: 'wxyz', kind: 'definition', file: 'a.ts', line: 2 });
  const names = g.searchByName('abdc').map((n) => n.name);
  assert.ok(!names.includes('wxyz'), `unrelated symbols must stay out, got ${names.join(',')}`);
});

// ---- bimodal refresh cooldown ----

const files = (n) => Array.from({ length: n }, (_, i) => `/ws/f${i}.ts`);

test('cooldown: first call always needs a walk', () => {
  const c = new BimodalCooldown();
  assert.equal(c.needsWalk(1000), true);
});

test('cooldown: MRU is checked even when a wide sweep is unaffordable', () => {
  const c = new BimodalCooldown();
  c.noteWalk(files(1000), 1000);
  c.noteStatted(files(1000), 1000, 0);
  // Edit one file that is far past the cursor position.
  c.touch('/ws/f900.ts', 2000);
  const plan = c.planStat(2001, { maxFiles: 5 });
  assert.ok(plan.paths.includes('/ws/f900.ts'), `MRU must be planned first, got ${plan.paths.join(',')}`);
});

test('cooldown: same file touched twice stays in the plan once', () => {
  const c = new BimodalCooldown();
  c.noteWalk(files(50), 1000);
  c.noteStatted(files(50), 1000, 0);
  c.touch('/ws/f7.ts', 2000);
  c.touch('/ws/f7.ts', 2001);
  const plan = c.planStat(2002, { maxFiles: 10 });
  assert.equal(plan.paths.filter((p) => p === '/ws/f7.ts').length, 1);
});

test('cooldown: MRU that was already statted after the edit is not re-stat\'d', () => {
  const c = new BimodalCooldown();
  c.noteWalk(files(10), 1000);
  c.touch('/ws/f3.ts', 2000);
  c.noteStatted(['/ws/f3.ts'], 2500, 1);
  const plan = c.planStat(2600, { maxFiles: 50 });
  assert.ok(!plan.paths.includes('/ws/f3.ts'), 'a file checked after its edit is clean');
});

test('cooldown: rolling cursor eventually covers every file', () => {
  const c = new BimodalCooldown({ walkTtlMs: 5000 });
  const all = files(100);
  c.noteWalk(all, 1000);
  const seen = new Set();
  // Step time past the TTL so each file becomes eligible again on a later
  // cycle — that is the real semantics: coverage is bounded by walkTtlMs, not
  // by one pass of the cursor.
  let now = 1000;
  for (let round = 0; round < 60; round++) {
    now += 1000;
    const plan = c.planStat(now, { maxFiles: 7 });
    for (const p of plan.paths) seen.add(p);
    c.noteStatted(plan.paths, now, 0);
  }
  assert.equal(seen.size, all.length, `expected full coverage, saw ${seen.size}/${all.length}`);
});

test('cooldown: cursor wraps and reports it', () => {
  const c = new BimodalCooldown();
  c.noteWalk(files(10), 1000);
  c.noteStatted(files(10), 1000, 0);
  let wrapped = false;
  for (let i = 0; i < 10; i++) {
    if (c.planStat(2000 + i, { maxFiles: 3 }).wrapped) { wrapped = true; break; }
  }
  assert.ok(wrapped, 'a full cycle must report wrapped');
});

test('cooldown: budget scales with the adaptive stat estimate', () => {
  const c = new BimodalCooldown({ statCostMs: 0.1 });
  // No prior stat: every file is eligible, so the cap alone decides the count.
  c.noteWalk(files(1000), 1000);
  // 8ms / 0.1ms per file = ~80 files.
  const plan = c.planStat(2000, { budgetMs: 8 });
  assert.ok(plan.paths.length > 40 && plan.paths.length <= 100, `expected ~80, got ${plan.paths.length}`);
});

test('cooldown: a recently checked file is skipped until the TTL lapses', () => {
  const c = new BimodalCooldown({ walkTtlMs: 5000 });
  c.noteWalk(files(10), 1000);
  c.noteStatted(files(10), 1000, 0);
  assert.equal(c.planStat(2000, { maxFiles: 100 }).paths.length, 0, 'nothing to do inside the TTL');
  const later = c.planStat(7000, { maxFiles: 100 }).paths.length;
  assert.ok(later > 0, 'files become eligible again after the TTL');
});

test('cooldown: MRU cap evicts the oldest touch', () => {
  const c = new BimodalCooldown({ mruMax: 3 });
  c.touch('/a', 1000); c.touch('/b', 1001); c.touch('/c', 1002); c.touch('/d', 1003);
  assert.equal(c.mru.size, 3);
  assert.ok(!c.mru.has('/a'), 'oldest touch evicted');
  assert.ok(c.mru.has('/d'), 'newest touch kept');
});

test('cooldown: an edited unknown path forces a walk (file creation)', () => {
  const c = new BimodalCooldown({ walkTtlMs: 60000 });
  c.noteWalk(files(10), 1000);
  c.noteStatted(files(10), 1000, 0);
  assert.equal(c.needsWalk(2000), false, 'within TTL and nothing new');
  c.touch('/ws/brand-new.ts', 3000);
  assert.equal(c.needsWalk(3001), true, 'a touched path we never walked must trigger a walk');
});

test('cooldown: walk TTL expires', () => {
  const c = new BimodalCooldown({ walkTtlMs: 5000 });
  c.noteWalk(files(10), 1000);
  assert.equal(c.needsWalk(5000), false);
  assert.equal(c.needsWalk(6001), true);
});

test('cooldown: fullyFresh reflects whether every file was stat\'d recently', () => {
  const c = new BimodalCooldown({ walkTtlMs: 5000 });
  c.noteWalk(files(5), 1000);
  assert.equal(c.isFullyFresh(1000), false, 'nothing stat\'d yet');
  c.noteStatted(files(5), 1000, 0);
  assert.equal(c.isFullyFresh(1000), true);
  assert.equal(c.isFullyFresh(7000), false, 'beyond the TTL');
});

test('cooldown: staleness reports the oldest unchecked file', () => {
  const c = new BimodalCooldown();
  c.noteWalk(files(3), 1000);
  const s = c.staleness(1500);
  assert.ok(s >= 500, `expected >= 500, got ${s}`);
});

test('cooldown: noteWalk forgets files that disappeared', () => {
  const c = new BimodalCooldown();
  c.noteWalk(files(5), 1000);
  c.noteStatted(files(5), 1000, 0);
  c.noteWalk([...files(3), '/ws/new.ts'], 2000);
  assert.equal(c.files.length, 4);
  assert.ok(!c.checkedAt.has('/ws/f4.ts'), 'gone file dropped from the stat ledger');
});

// ---- keep-alive socket retry ----

test('retry: connection-level errors are classified retryable', () => {
  for (const code of ['ECONNRESET', 'EPIPE', 'ECONNREFUSED', 'ERR_STREAM_DESTROYED', 'ETIMEDOUT']) {
    assert.equal(isRetryableSocketError(Object.assign(new Error('x'), { code })), true, code);
  }
  // Node's "socket hang up" carries no code.
  assert.equal(isRetryableSocketError(new Error('socket hang up')), true);
});

test('retry: application-level errors are not retried', () => {
  assert.equal(isRetryableSocketError(new SyntaxError('Unexpected token')), false);
  assert.equal(isRetryableSocketError(new Error('engine request timeout')), false);
  assert.equal(isRetryableSocketError(Object.assign(new Error('bad'), { code: 'ERR_INVALID_ARG_TYPE' })), false);
  assert.equal(isRetryableSocketError(null), false);
});

test('retry: a dropped connection is retried exactly once and succeeds', async () => {
  let calls = 0;
  let retriedWith = null;
  const result = await _withSocketRetry(
    async (attempt) => {
      calls++;
      if (attempt === 0) throw Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' });
      return 'ok';
    },
    { onRetry: (e) => { retriedWith = e.code; } },
  );
  assert.equal(result, 'ok');
  assert.equal(calls, 2);
  assert.equal(retriedWith, 'ECONNRESET');
});

test('retry: only one retry — a second failure propagates', async () => {
  let calls = 0;
  await assert.rejects(
    () => _withSocketRetry(async () => {
      calls++;
      throw Object.assign(new Error('still down'), { code: 'ECONNREFUSED' });
    }),
    /still down/,
  );
  assert.equal(calls, 2, 'must not loop');
});

test('retry: a non-retryable error is thrown without a second attempt', async () => {
  let calls = 0;
  await assert.rejects(
    () => _withSocketRetry(async () => {
      calls++;
      throw new SyntaxError('Unexpected token < in JSON');
    }),
    /Unexpected token/,
  );
  assert.equal(calls, 1);
});

test('retry: the second attempt receives attempt=1 so it can re-resolve', async () => {
  const seen = [];
  await _withSocketRetry(async (attempt) => {
    seen.push(attempt);
    if (attempt === 0) throw Object.assign(new Error('EPIPE'), { code: 'EPIPE' });
    return 1;
  });
  assert.deepEqual(seen, [0, 1]);
});

// ---- graph cache: binary v2 format ----

test('graph-cache: binary round-trip preserves nodes, edges, fingerprints', () => {
  const g = new CodeGraph();
  g.upsertNode({ name: 'alpha', kind: 'definition', file: 'C:/w/a.ts', line: 3, detail: 'fn alpha' });
  g.upsertNode({ name: 'beta', kind: 'type', file: 'C:/w/b.ts', line: 9 });
  g.addEdge('C:/w/a.ts#alpha#3', 'C:/w/b.ts#beta#9', 'call', 'C:/w/a.ts');
  const fp = new Map([['C:/w/a.ts', '111:22'], ['C:/w/b.ts', '333:44']]);

  const buf = encodeGraphBinary(g.snapshot(), fp);
  assert.ok(Buffer.isBuffer(buf));
  const back = decodeGraphBinary(buf);

  assert.equal(back.nodes.length, 2);
  assert.equal(back.edges.length, 1);
  assert.equal(back.fingerprints.get('C:/w/a.ts'), '111:22');
  const a = back.nodes.find((n) => n.name === 'alpha');
  assert.deepEqual(
    { kind: a.kind, file: a.file, line: a.line, detail: a.detail },
    { kind: 'definition', file: 'C:/w/a.ts', line: 3, detail: 'fn alpha' },
  );
  assert.equal(back.edges[0].type, 'call');
});

test('graph-cache: binary format does not double backslashes (the v1 cost)', () => {
  const g = new CodeGraph();
  // Build the separator via fromCharCode: this test is about backslash
  // handling, so it must not depend on the file's own escaping.
  const B = String.fromCharCode(92);
  const winPath = ['C:', 'Users', 'x', 'z.ts'].join(B);
  g.upsertNode({ name: 'f', kind: 'definition', file: winPath, line: 1 });
  const buf = encodeGraphBinary(g.snapshot(), new Map());
  // The literal path appears once; v1 wrote it with every separator doubled.
  // The path appears in both `key` and `file`, so 2 occurrences is correct;
  // what matters is that each is verbatim (no doubled separators).
  const occ = buf.toString('utf8').split(winPath).length - 1;
  assert.equal(occ, 2, `path should appear verbatim in key and file, found ${occ}`);
  assert.equal(buf.toString('utf8').includes(B + B), false, 'no escaping in the binary body');
});

test('graph-cache: strings containing tab and newline survive the binary format', () => {
  const g = new CodeGraph();
  // Hostile input for a line-oriented format; harmless here.
  g.upsertNode({ name: 'weird\tname\nwith\rbreaks', kind: 'definition', file: 'C:/w/x.ts', line: 1 });
  const back = decodeGraphBinary(encodeGraphBinary(g.snapshot(), new Map()));
  assert.equal(back.nodes[0].name, 'weird\tname\nwith\rbreaks');
});

test('graph-cache: multi-byte UTF-8 names round-trip', () => {
  const g = new CodeGraph();
  g.upsertNode({ name: 'САПОД 架构说明', kind: 'heading', file: 'C:/w/док.md', line: 7 });
  const back = decodeGraphBinary(encodeGraphBinary(g.snapshot(), new Map()));
  assert.equal(back.nodes[0].name, 'САПОД 架构说明');
  assert.equal(back.nodes[0].file, 'C:/w/док.md');
});

test('graph-cache: empty detail is stored as empty string, not undefined', () => {
  const g = new CodeGraph();
  g.upsertNode({ name: 'plain', kind: 'definition', file: 'C:/w/a.ts', line: 1 });
  const back = decodeGraphBinary(encodeGraphBinary(g.snapshot(), new Map()));
  assert.equal(back.nodes[0].detail, '');
});

test('graph-cache: bad magic is rejected', () => {
  assert.throws(() => decodeGraphBinary(Buffer.from('NOTAGRAPH1\0\0')), /bad binary magic/);
});

test('graph-cache: truncated body throws instead of returning partial data', () => {
  const g = new CodeGraph();
  g.upsertNode({ name: 'alpha', kind: 'definition', file: 'C:/w/a.ts', line: 1 });
  const buf = encodeGraphBinary(g.snapshot(), new Map());
  assert.throws(() => decodeGraphBinary(buf.subarray(0, buf.length - 10)));
});

test('graph-cache: v1 text still decodes (cache from an older build)', () => {
  const g = new CodeGraph();
  g.upsertNode({ name: 'legacy', kind: 'definition', file: 'C:/w/old.ts', line: 5 });
  const text = encodeGraph(g.snapshot(), new Map([['C:/w/old.ts', '7:8']]));
  const back = decodeGraph(text);
  assert.equal(back.nodes.length, 1);
  assert.equal(back.nodes[0].name, 'legacy');
  assert.equal(back.fingerprints.get('C:/w/old.ts'), '7:8');
});


// ---- cooldown: path normalisation ----
// Uses `sep()` = fromCharCode(92) so these tests never depend on how this file
// itself escapes a backslash (a heredoc already mangled that once).

const sep = () => String.fromCharCode(92);
const win = (...parts) => parts.join(sep());
const fwd = (...parts) => parts.join('/');

test('cooldown: forward-slash touch matches a backslash walk entry', () => {
  const c = new BimodalCooldown({ walkTtlMs: 60000 });
  // What _walkFiles produces on Windows (path.join).
  const walked = [win('D:', 'ws', 'a.md'), win('D:', 'ws', 'b.md')];
  c.noteWalk(walked, 1000);
  c.noteStatted(walked, 1000, 0);
  assert.equal(c.needsWalk(2000), false, 'baseline: nothing new');

  // What the hook/MCP tool reports: the path the model wrote, forward slashes.
  c.touch(fwd('D:', 'ws', 'a.md'), 3000);
  assert.equal(c.needsWalk(3001), false,
    'a known file spelled differently must NOT force a directory walk');
});

test('cooldown: touch still triggers a walk for a genuinely new file', () => {
  const c = new BimodalCooldown({ walkTtlMs: 60000 });
  c.noteWalk([win('D:', 'ws', 'a.md')], 1000);
  c.noteStatted([win('D:', 'ws', 'a.md')], 1000, 0);
  c.touch(fwd('D:', 'ws', 'brand-new.md'), 2000);
  assert.equal(c.needsWalk(2001), true, 'unknown path really is new');
});

test('cooldown: mixed separators in the same plan do not duplicate work', () => {
  const c = new BimodalCooldown({ walkTtlMs: 60000 });
  c.noteWalk([win('D:', 'ws', 'a.md'), win('D:', 'ws', 'b.md')], 1000);
  c.touch(fwd('D:', 'ws', 'a.md'), 2000);
  const plan = c.planStat(2001, { maxFiles: 10 });
  const norm = plan.paths.map((p) => p.split(sep()).join('/').toLowerCase());
  const aCount = norm.filter((p) => p === 'd:/ws/a.md').length;
  assert.equal(aCount, 1, `expected exactly one entry for a.md, got ${aCount} of ${norm.join(',')}`);
});

test('cooldown: realPath returns the spelling that stat can use', () => {
  const c = new BimodalCooldown({ walkTtlMs: 60000 });
  c.noteWalk([win('D:', 'ws', 'a.md')], 1000);
  c.touch(fwd('D:', 'ws', 'a.md'), 2000);
  const key = [...c.mru.keys()][0];
  const real = c.realPath(key);
  assert.ok(real, 'must resolve to a real path');
  assert.equal(real.split(sep()).join('/').toLowerCase(), 'd:/ws/a.md');
});


// ---- diagnostic negotiation, cache context, and runtime fusion ----

function stubConnection(request) {
  return {
    onNotification() {},
    onRequest() {},
    notify() {},
    request,
  };
}

test('client: document pull advertises capability and caches full/unchanged results', async () => {
  const requests = [];
  let pulls = 0;
  const diagnostic = { code: 2322, message: 'type mismatch', range: { start: { line: 0, character: 6 } } };
  const client = new LspClient({
    connection: stubConnection(async (method, params) => {
      requests.push({ method, params });
      if (method === 'initialize') return {
        capabilities: { diagnosticProvider: { interFileDependencies: true, workspaceDiagnostics: false } },
      };
      if (method === 'textDocument/diagnostic') {
        pulls++;
        return pulls === 1
          ? { kind: 'full', resultId: 'r1', items: [diagnostic] }
          : { kind: 'unchanged', resultId: 'r1' };
      }
      throw new Error(`unexpected ${method}`);
    }),
    rootPath: process.cwd(), languageId: 'typescript',
  });
  await client.initialize();
  const init = requests.find((r) => r.method === 'initialize');
  assert.deepEqual(init.params.capabilities.textDocument.diagnostic, {
    dynamicRegistration: false, relatedDocumentSupport: false,
  });
  assert.equal(client.supportsDocumentDiagnostic, true);
  assert.equal(client.supportsWorkspaceDiagnostic, false);
  assert.deepEqual(await client.documentDiagnostic('file:///bad.ts'), [diagnostic]);
  assert.deepEqual(await client.documentDiagnostic('file:///bad.ts'), [diagnostic]);
  const secondPull = requests.filter((r) => r.method === 'textDocument/diagnostic')[1];
  assert.equal(secondPull.params.previousResultId, 'r1');
});

test('capability-cache: document pull and workspace pull are normalized independently', () => {
  const p = normalizeProbe({ capabilities: {
    diagnosticProvider: { interFileDependencies: true, workspaceDiagnostics: false },
  } });
  assert.equal(p.diagnosticsPull, true);
  assert.equal(p.diagnosticsPush, false);
  assert.equal(p.diagnosticsWorkspace, false);
});

test('capability-cache: initialize contexts coexist without cross-context hits', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'capctx-'));
  const previous = process.env.KIMI_LSP_CAPABILITY_DIR;
  process.env.KIMI_LSP_CAPABILITY_DIR = dir;
  try {
    const bin = path.join(dir, 'fake.exe');
    fs.writeFileSync(bin, 'x');
    const table = new Map();
    const ts7 = { args: ['--lsp', '--stdio'], initializationOptions: { strict: true } };
    const ts6 = { args: ['--stdio'], initializationOptions: { strict: false } };
    putCached(bin, { marker: 'ts7' }, table, ts7);
    putCached(bin, { marker: 'ts6' }, table, ts6);
    assert.equal(getCached(bin, table, ts7).marker, 'ts7');
    assert.equal(getCached(bin, table, ts6).marker, 'ts6');
    assert.equal(getCached(bin, table, { args: ['--other'] }), null);
    assert.equal(getCached(bin, table, {
      initializationOptions: { strict: true }, args: ['--lsp', '--stdio'],
    }).marker, 'ts7', 'object key order must not change the cache key');
  } finally {
    if (previous === undefined) delete process.env.KIMI_LSP_CAPABILITY_DIR;
    else process.env.KIMI_LSP_CAPABILITY_DIR = previous;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('runtime: diagnostics waits for and fuses fast pull with slower push', async () => {
  const typeDiagnostic = { code: 2322, message: 'type mismatch', severity: 1, range: { start: { line: 0, character: 6 } } };
  const lintDiagnostic = { code: 'lint/noDebugger', message: 'debugger', severity: 2, range: { start: { line: 1, character: 0 } } };
  const config = { engines: { typescript: { servers: [
    { name: 'tsc', roles: ['diagnostics'], priority: 1 },
    { name: 'biome', roles: ['diagnostics'], priority: 2 },
  ] } } };
  const runtime = new LspRuntime({ config });
  runtime._readText = () => 'const n: number = "x";\ndebugger;\n';
  runtime._getDaemon = async (_workspace, _language, server) => ({
    async withBusy(fn) {
      if (server.name === 'tsc') {
        return fn({
          supportsDocumentDiagnostic: true,
          supportsWorkspaceDiagnostic: false,
          diagnostics: new Map(), publishedDiagnostics: new Map(),
          async didOpenAnd(_uri, _text, callback) { return callback(); },
          async documentDiagnostic() { await sleep(5); return [typeDiagnostic]; },
        });
      }
      const client = {
        supportsDocumentDiagnostic: false,
        supportsWorkspaceDiagnostic: false,
        diagnostics: new Map(), publishedDiagnostics: new Map(),
        async didOpenAnd(uri, _text, callback) {
          await sleep(25);
          client.publishedDiagnostics.set(uri, [lintDiagnostic]);
          return callback();
        },
      };
      return fn(client);
    },
  });
  const result = await runtime.diagnostics('file:///workspace', 'file:///bad.ts');
  assert.deepEqual(result.diagnostics.map((d) => d.code).sort(), [2322, 'lint/noDebugger'].sort());
  assert.deepEqual(result.servers.sort(), ['biome', 'tsc']);
});

test('runtime: definition fusion waits for every server', async () => {
  const runtime = new LspRuntime({ config: { engines: {} } });
  runtime._getDaemon = async (_workspace, _language, server) => ({ name: server.name });
  const location = { uri: 'file:///a.ts', range: { start: { line: 0, character: 0 } } };
  const entries = await runtime._fanOut('w', 'typescript', [
    { name: 'tsc' }, { name: 'typescript-language-server' },
  ], 'definition', async (daemon) => {
    await sleep(daemon.name === 'tsc' ? 1 : 25);
    return [location];
  });
  assert.equal(entries.length, 2);
  assert.deepEqual(entries.map((e) => e.server).sort(), ['tsc', 'typescript-language-server'].sort());
});


test('config: documented lsp-bridge root loads the TypeScript 6 example', () => {
  const file = new URL('../examples/typescript6.config.yaml', import.meta.url);
  const cfg = loadConfig(file);
  const servers = serversFor(cfg, 'typescript', 'diagnostics');
  assert.deepEqual(servers.map((s) => s.name), ['typescript-language-server', 'biome']);
  assert.equal(servers[0].command, 'typescript-language-server');
  assert.equal(servers[0].diagnostics.document, 'push');
  assert.equal(servers[0].diagnostics.workspace, 'off');
});


test('client: JS and TS documents use their own LSP language IDs', async () => {
  const notifications = [];
  const client = new LspClient({
    connection: { ...stubConnection(async () => ({})), notify: (method, params) => notifications.push({ method, params }) },
    rootPath: process.cwd(), languageId: 'typescript',
  });
  await client.didOpenAnd('file:///a.js', 'const x = 1;', async () => {});
  await client.didOpenAnd('file:///a.tsx', 'const x = 1;', async () => {});
  const opened = notifications.filter((n) => n.method === 'textDocument/didOpen');
  assert.equal(opened[0].params.textDocument.languageId, 'javascript');
  assert.equal(opened[1].params.textDocument.languageId, 'typescriptreact');
});


test('client: didChange invalidates push results but preserves pull state', () => {
  const uri = 'file:///bad.ts';
  const client = new LspClient({
    connection: stubConnection(async () => ({})), rootPath: process.cwd(), languageId: 'typescript',
  });
  client.publishedDiagnostics.set(uri, []);
  client._pulledDiagnostics.set(uri, [{ code: 1 }]);
  client._diagnosticResultIds.set(uri, 'r1');
  client.didChange(uri, 'const x = 1;');
  assert.equal(client.publishedDiagnostics.has(uri), false);
  assert.deepEqual(client._pulledDiagnostics.get(uri), [{ code: 1 }]);
  assert.equal(client._diagnosticResultIds.get(uri), 'r1');
});

test('runtime: push collection waits for fresh diagnostics instead of returning stale empty', async () => {
  const diagnostic = { code: 'lint/new', message: 'new error', range: { start: { line: 0, character: 0 } } };
  const runtime = new LspRuntime({ config: { engines: { typescript: { servers: [
    { name: 'biome', roles: ['diagnostics'] },
  ] } } } });
  runtime._readText = () => 'debugger;';
  runtime._getDaemon = async () => ({
    async withBusy(fn) {
      const client = {
        supportsDocumentDiagnostic: false, supportsWorkspaceDiagnostic: false,
        publishedDiagnostics: new Map([['file:///bad.ts', []]]),
        async didOpenAnd(uri, _text, callback) {
          client.publishedDiagnostics.delete(uri);
          setTimeout(() => client.publishedDiagnostics.set(uri, [diagnostic]), 20);
          return callback();
        },
      };
      return fn(client);
    },
  });
  const result = await runtime.diagnostics('file:///workspace', 'file:///bad.ts');
  assert.deepEqual(result.diagnostics.map((d) => d.code), ['lint/new']);
});

test('runtime: document off disables workspace fallback for the same file', async () => {
  let workspaceCalls = 0;
  const runtime = new LspRuntime({ config: { engines: { typescript: { servers: [
    { name: 'x', roles: ['diagnostics'], diagnostics: { document: 'off', workspace: 'auto' } },
  ] } } } });
  runtime._readText = () => 'const x = 1;';
  runtime._getDaemon = async () => ({
    withBusy: (fn) => fn({
      supportsDocumentDiagnostic: false, supportsWorkspaceDiagnostic: true,
      didOpenAnd: async (_uri, _text, callback) => callback(),
      workspaceDiagnostic: async () => {
        workspaceCalls++;
        return { items: [{ uri: 'file:///bad.ts', kind: 'full', items: [{ code: 1 }] }] };
      },
    }),
  });
  const result = await runtime.diagnostics('file:///workspace', 'file:///bad.ts');
  assert.deepEqual(result.diagnostics, []);
  assert.equal(workspaceCalls, 0);
});

test('launcher: TypeScript native resolver receives Node modules and cache identity follows implementations', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-native-'));
  try {
    fs.mkdirSync(path.join(dir, 'bin'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'lib'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'package.json'), '{"type":"module"}');
    const script = path.join(dir, 'bin', 'tsc.js');
    const exe = path.join(dir, 'fake.exe');
    fs.writeFileSync(script, 'export const tsc = true;\n');
    fs.writeFileSync(exe, 'native');
    fs.writeFileSync(path.join(dir, 'lib', 'getExePath.js'), `export default ({ fs, module, path, url }) => {
      if (!fs.existsSync(url.fileURLToPath(import.meta.url))) return null;
      if (typeof module.createRequire !== 'function') return null;
      return path.resolve(path.dirname(url.fileURLToPath(import.meta.url)), '../fake.exe');
    };\n`);
    const plan = await resolveLauncherAsync(script, ['--lsp', '--stdio']);
    assert.equal(plan.via, 'native');
    assert.equal(plan.command, exe);
    assert.deepEqual(plan.argv, ['--lsp', '--stdio']);
    assert.equal(await resolveServerBinary({ command: script, args: [] }, dir), exe);

    const plainDir = path.join(dir, 'plain');
    fs.mkdirSync(plainDir);
    fs.writeFileSync(path.join(plainDir, 'package.json'), '{"type":"module"}');
    const plain = path.join(plainDir, 'server.mjs');
    fs.writeFileSync(plain, 'export const server = true;\n');
    assert.equal(await resolveServerBinary({ command: plain, args: [] }, plainDir), plain,
      'a Node LSP must be fingerprinted by its entry script, not node.exe');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
