// Cross-platform command launcher: turn a configured `command` + `args` into a
// concrete spawn plan. Windows-first — CLI tools arrive as .exe (native), .cmd/
// .bat (npm/pnpm/winget shims), .ps1, or extensionless shebang scripts, and
// only a native binary can be spawned with shell:false.
//
// Two argument strategies are produced:
//   'direct' — argv is passed as a real argument vector (nothing is re-parsed
//              by a shell; safe for spaces, quotes, and unicode).
//   'shell'  — a single command line is spliced together and handed to cmd.exe
//              /d /s /c (only used when a wrapper cannot be decomposed).
'use strict';

import * as fs from 'node:fs';
import * as path from 'node:path';
import * as nodeModule from 'node:module';
import * as url from 'node:url';

const WIN = process.platform === 'win32';
const NODE_MODULES = { fs, module: nodeModule, path, url };

/** Quote one argument for a Windows command line. */
export function quoteWinArg(arg) {
  const s = String(arg);
  if (s === '') return '""';
  if (!/[\s"^&|<>]/.test(s)) return s;
  return '"' + s.replace(/"/g, '\\"') + '"';
}

/** Build a single command line from an executable and its arguments. */
export function buildCommandLine(exe, args = []) {
  return [exe, ...args].map(quoteWinArg).join(' ');
}

/**
 * Resolve `command` + `args` into a spawn plan.
 * @param {string} command executable name or path
 * @param {string[]} [args] arguments configured by the caller
 * @param {{rootPath?: string, env?: NodeJS.ProcessEnv}} [opts]
 * @returns {null | {
 *   strategy: 'direct'|'shell',
 *   command: string,
 *   argv: string[],
 *   commandLine: string,
 *   resolved: string,
 *   via: 'native'|'node'|'powershell'|'python'|'shell'|'shebang'|'batch',
 *   notes: string[],
 * }}
 */
export function resolveLauncher(command, args = [], opts = {}) {
  const rootPath = opts.rootPath ?? process.cwd();
  const env = opts.env ?? process.env;
  const found = findExecutable(command, { rootPath, env });
  if (!found) return null;
  return planFor(found, args, { env });
}

/**
 * Locate a command: absolute/relative path, or a PATH scan.
 * Extension priority: .EXE first (spawnable without a shell), then the rest of
 * PATHEXT in its natural order, then extensionless files (shebang scripts).
 */
export function findExecutable(command, { rootPath = process.cwd(), env = process.env } = {}) {
  const looksLikePath = path.isAbsolute(command) || command.startsWith('.') ||
    command.includes('/') || command.includes('\\');
  if (looksLikePath) {
    const full = path.resolve(rootPath, command);
    return fs.existsSync(full) ? full : null;
  }
  if (!WIN) return scanPath(command, env, ['']);

  const pathexts = (env.PATHEXT || '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean);
  const ordered = [
    ...pathexts.filter((e) => e.toLowerCase() === '.exe'),
    ...pathexts.filter((e) => e.toLowerCase() !== '.exe'),
  ];
  // If the caller already spelled an extension, honour it verbatim first.
  if (path.extname(command)) {
    const exact = scanPath(command, env, ['']);
    if (exact) return exact;
  }
  const withExt = scanPath(command, env, ordered);
  if (withExt) return withExt;
  // Extensionless shims (e.g. pnpm's bin/tsgo, a `#!/usr/bin/env node` script).
  return scanPath(command, env, ['']);
}

function scanPath(command, env, exts) {
  const dirs = (env.PATH || env.Path || '').split(path.delimiter).filter(Boolean);
  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = path.join(dir, command + ext);
      if (fs.existsSync(candidate) && isFile(candidate)) return candidate;
      if (WIN && ext && ext !== ext.toLowerCase()) {
        const lower = path.join(dir, command + ext.toLowerCase());
        if (fs.existsSync(lower) && isFile(lower)) return lower;
      }
    }
  }
  return null;
}

function isFile(p) {
  try { return fs.statSync(p).isFile(); } catch { return false; }
}

function planFor(file, args, { env }) {
  const notes = [];
  const ext = path.extname(file).toLowerCase();

  const direct = (command, prefixArgs, via, extra = {}) => {
    const argv = [...prefixArgs, ...args];
    return {
      strategy: 'direct', command, argv,
      commandLine: buildCommandLine(command, argv),
      resolved: file, via, notes, ...extra,
    };
  };
  const shell = (via, extraNotes = []) => {
    notes.push(...extraNotes);
    const line = buildCommandLine(file, args);
    return {
      strategy: 'shell',
      command: env.ComSpec || 'cmd.exe',
      argv: ['/d', '/s', '/c', `"${line}"`],
      commandLine: line,
      resolved: file, via, notes,
    };
  };

  if (ext === '.exe' || ext === '.com') return direct(file, [], 'native');

  if (ext === '.cmd' || ext === '.bat') {
    const unwrapped = unwrapWindowsShim(file, env);
    if (unwrapped) {
      // The shim's own literal arguments are spliced in ahead of the caller's,
      // then everything is passed as argv — no shell re-parsing.
      const argv = [...unwrapped.prefixArgs, ...args];
      return {
        strategy: 'direct', command: unwrapped.command, argv,
        commandLine: buildCommandLine(unwrapped.command, argv),
        resolved: file, via: unwrapped.via, notes,
        // When the shim hands off to `node <script>`, remember the script so a
        // later async pass can look for a native binary behind it.
        ...(unwrapped.via === 'node' && unwrapped.prefixArgs.length
          ? { viaScript: unwrapped.prefixArgs[0], viaArgs: unwrapped.prefixArgs.slice(1) }
          : {}),
      };
    }
    notes.push('shim could not be decomposed; falling back to cmd.exe');
    return shell('shell', ['arguments are re-parsed by cmd.exe']);
  }

  if (ext === '.ps1') {
    const pwsh = findExecutable('pwsh', { env }) || findExecutable('powershell', { env });
    if (pwsh) return direct(pwsh, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', file], 'powershell');
    notes.push('PowerShell not found on PATH');
    return shell('shell');
  }

  if (ext === '.js' || ext === '.mjs' || ext === '.cjs') {
    return direct(process.execPath, [file], 'node', { viaScript: file, viaArgs: [] });
  }

  if (ext === '.py') {
    const py = findExecutable('python3', { env }) || findExecutable('python', { env });
    if (py) return direct(py, [file], 'python');
    notes.push('python not found on PATH');
    return shell('shell');
  }

  if (ext === '.sh') {
    const bash = findExecutable('bash', { env });
    if (bash) return direct(bash, [file], 'shell');
    notes.push('bash not found on PATH');
    return shell('shell');
  }

  // Extensionless or unknown: sniff a shebang, then fall back to judging by
  // content (batch syntax) before giving up on a shell.
  const shebang = readShebang(file);
  if (shebang) {
    const interp = shebangInterpreter(shebang, env, notes);
    if (interp) return direct(interp, [file, ...shebangArgs(shebang)], 'shebang');
  }
  const head = readHead(file);
  if (/^\s*(@echo|@set|@if|::|rem\s)/i.test(head)) return shell('batch');

  notes.push('unrecognised file type; attempting a direct spawn');
  return direct(file, [], 'native');
}

/** Read a Windows .cmd/.bat shim and extract the real executable + arguments. */
export function unwrapWindowsShim(shimPath, env = process.env) {
  let text;
  try { text = fs.readFileSync(shimPath, 'utf8'); } catch { return null; }
  const dir = path.dirname(shimPath);
  const expand = (s) => s.replace(/%~dp0\\?/gi, dir + path.sep).replace(/%~dp0/gi, dir);

  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('@') || line.startsWith('::') || /^rem\b/i.test(line)) continue;
    if (!/["']|node|\.exe/i.test(line)) continue;

    const tokens = tokenize(line)
      // Drop call-site placeholders (%*, %1..%9); they are replaced by args.
      .filter((t) => !/^%\*$/.test(t) && !/^%\d$/.test(t));
    if (tokens.length === 0) continue;

    const head = path.normalize(expand(tokens[0]));
    const rest = tokens.slice(1).map((t) => path.normalize(expand(t)));

    // "node.exe" "%~dp0\..\lib\cli.js" %*
    if (/(^|[\\/])node\.exe$/i.test(head) && rest.length > 0 && fs.existsSync(rest[0])) {
      // pnpm probes for a local node.exe that often isn't installed.
      const nodeExe = fs.existsSync(head) ? head : process.execPath;
      return { command: nodeExe, prefixArgs: [rest[0], ...rest.slice(1)], via: 'node' };
    }
    // A native binary is invoked directly by the shim.
    if (/\.exe$/i.test(head) && fs.existsSync(head)) {
      return { command: head, prefixArgs: rest, via: 'native' };
    }
    // Bare `node` from PATH + a JS script.
    if (/^node$/i.test(tokens[0]) && rest.length > 0 && fs.existsSync(rest[0])) {
      return { command: process.execPath, prefixArgs: [rest[0], ...rest.slice(1)], via: 'node' };
    }
  }
  return null;
}

function tokenize(line) {
  const out = [];
  const re = /"([^"]+)"|(\S+)/g;
  let m;
  while ((m = re.exec(line)) !== null) out.push(m[1] ?? m[2]);
  return out;
}

function readShebang(file) {
  const head = readHead(file, 200);
  if (!head.startsWith('#!')) return null;
  return head.slice(2).split(/\r?\n/)[0].trim();
}

function shebangArgs(shebang) {
  // "#!/usr/bin/env node" → ['node']; "#!node --experimental-x" → ['--experimental-x']
  const parts = shebang.split(/\s+/).filter(Boolean);
  const idx = parts.findIndex((p) => /(^|[\\/])env$/.test(p));
  return parts.slice(idx >= 0 ? idx + 2 : 1);
}

function shebangInterpreter(shebang, env, notes) {
  const parts = shebang.split(/\s+/).filter(Boolean);
  const envIdx = parts.findIndex((p) => /(^|[\\/])env$/.test(p));
  const name = path.basename(envIdx >= 0 ? (parts[envIdx + 1] ?? '') : (parts[0] ?? '')).toLowerCase();
  if (/^node(js)?(\.exe)?$/.test(name)) return process.execPath;
  if (/^(bash|sh|zsh)(\.exe)?$/.test(name)) {
    const bash = findExecutable('bash', { env });
    if (!bash) notes.push('shebang wants a POSIX shell but bash is not on PATH');
    return bash;
  }
  if (/^python(\d+(\.\d+)?)?(\.exe)?$/.test(name)) {
    return findExecutable(name, { env }) || findExecutable('python', { env });
  }
  if (/^(pwsh|powershell)(\.exe)?$/.test(name)) {
    return findExecutable(name, { env }) || findExecutable('powershell', { env });
  }
  notes.push(`unsupported shebang interpreter: ${name || '(none)'}`);
  return null;
}

/**
 * Async variant used by the daemon. A `.cmd` shim often unwraps to
 * `node <script>`, and that script may itself be a thin forwarder that
 * `execFileSync`s a native binary. Running the forwarder costs a whole extra
 * process AND leaks a console window: the grandchild is a console app whose
 * parent was spawned with CREATE_NO_WINDOW, so Windows allocates a fresh
 * visible conhost for it. Resolving the native binary here lets us spawn it
 * directly with windowsHide, which fixes both problems.
 */
export async function resolveLauncherAsync(command, args = [], opts = {}) {
  const base = resolveLauncher(command, args, opts);
  if (!base || base.via !== 'node' || !base.viaScript) return base;

  const native = await resolveForwardedNative(base.viaScript);
  if (!native) return base;

  const argv = [...native.prefixArgs, ...(base.viaArgs ?? []), ...args];
  return {
    strategy: 'direct',
    command: native.command,
    argv,
    commandLine: buildCommandLine(native.command, argv),
    resolved: base.resolved,
    via: 'native',
    notes: [...base.notes, `unwrapped JS forwarder to native binary: ${native.command}`],
  };
}

/**
 * Find a native executable behind a Node forwarding script. Two shapes are
 * recognised, both common in npm/pnpm-installed toolchains:
 *   1. the script spawns a literal `.exe` path;
 *   2. the package ships `lib/getExePath.js` (used by typescript 7 /
 *      @typescript/native-preview) whose default export returns the real exe.
 * One level of relative import is followed so `bin/x` → `lib/x.js` works.
 */
async function resolveForwardedNative(scriptPath, depth = 0) {
  const src = readHead(scriptPath, 8192);
  if (!src) return null;

  const literal = literalExeInSource(src);
  if (literal && fs.existsSync(literal)) return { command: literal, prefixArgs: [] };

  const pkgRoot = packageRootOf(scriptPath);
  if (pkgRoot) {
    for (const rel of ['lib/getExePath.js', 'lib/getExePath.mjs', 'dist/getExePath.js']) {
      const candidate = path.join(pkgRoot, rel);
      if (!fs.existsSync(candidate)) continue;
      try {
        const mod = await import(url.pathToFileURL(candidate).href);
        const exe = mod.default ? mod.default(NODE_MODULES) : (mod.getExePath?.(NODE_MODULES) ?? null);
        if (typeof exe === 'string' && /\.exe$/i.test(exe) && fs.existsSync(exe)) {
          return { command: exe, prefixArgs: [] };
        }
      } catch { /* not a usable resolver */ }
    }
  }

  if (depth >= 1) return null;
  // Follow `import "../lib/x.js"` / `require("../lib/x.cjs")` once.
  const relImport = src.match(/(?:import|require)\s*\(?\s*["'](\.{1,2}\/[^"']+\.(?:m?js|cjs))["']/);
  if (relImport) {
    const target = path.resolve(path.dirname(scriptPath), relImport[1]);
    if (fs.existsSync(target)) return resolveForwardedNative(target, depth + 1);
  }
  return null;
}

function literalExeInSource(src) {
  // execFileSync("C:\\...\\tool.exe", ...) / spawnSync('...')
  const m = src.match(/(?:execFileSync|spawnSync|execFile|spawn)\s*\(\s*["'`]([A-Za-z]:[\\/][^"'`]+\.exe)["'`]/i);
  return m ? path.normalize(m[1]) : null;
}

function packageRootOf(file) {
  let dir = path.dirname(file);
  for (let i = 0; i < 4; i++) {
    if (fs.existsSync(path.join(dir, 'package.json'))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

function readHead(file, bytes = 512) {
  try {
    const fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(bytes);
    const n = fs.readSync(fd, buf, 0, bytes, 0);
    fs.closeSync(fd);
    return buf.subarray(0, n).toString('utf8');
  } catch {
    return '';
  }
}
