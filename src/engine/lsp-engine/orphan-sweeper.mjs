// Orphan sweeper for detached language servers.
//
// The daemon spawns servers with `detached: true` (the only way to keep Windows
// from giving each CONSOLE-subsystem server its own visible conhost). The cost
// is that such a server is not killed when its engine dies abnormally: it
// survives as an orphan holding a port, memory, and — once its conhost is gone —
// nothing else. Normal shutdown still calls taskkill /T, so this is the crash
// path only.
//
// Safety first. A pid can be recycled, so "the pid in the registry is alive" is
// not a reason to kill anything. Before touching a process we require all of:
//
//   1. its full command line (via ntdll) matches the recorded command + argv;
//   2. its parent is either gone, or is not a live engine of this workspace;
//   3. it was recorded by this plugin (the record lives in our registry).
//
// Without koffi we cannot read a foreign command line, so the sweeper reports
// that it is unavailable and kills nothing.
'use strict';

import { spawnSync } from 'node:child_process';
import { isAlive, readChildren, removeChild } from '../../lib/registry.mjs';
import { getProcessInfo, commandLineMatches, available, unavailableReason, terminateProcess } from '../../lib/process-info.mjs';

/**
 * @param {object} opts
 * @param {string} opts.engineName
 * @param {string} opts.workspace
 * @param {number} [opts.selfPid] the calling engine, never swept
 * @param {(level: string, msg: string) => void} [opts.onLog]
 * @param {boolean} [opts.dryRun] report what would happen without killing
 * @returns {{scanned: number, killed: number[], kept: number[], unavailable?: string}}
 */
export function sweepOrphans({ engineName, workspace, selfPid = process.pid, onLog = () => {}, dryRun = false }) {
  const records = readChildren(engineName, workspace);
  const result = { scanned: records.length, killed: [], kept: [] };

  if (records.length === 0) return result;
  if (!available()) {
    result.unavailable = unavailableReason();
    onLog('warn', `orphan sweep skipped (${result.unavailable}); ${records.length} record(s) left alone`);
    return result;
  }

  for (const rec of records) {
    const pid = rec.pid;
    if (pid === selfPid) { result.kept.push(pid); continue; }

    if (!isAlive(pid)) {
      // Already gone: drop the record.
      if (!dryRun) removeChild(engineName, workspace, pid);
      continue;
    }

    const info = getProcessInfo(pid);
    if (!info || !info.commandLine) {
      result.kept.push(pid);
      onLog('warn', `orphan sweep: cannot read command line of ${pid}; leaving it alone`);
      continue;
    }

    // (1) Identity check — guards against a recycled pid.
    if (!commandLineMatches(info.commandLine, rec)) {
      result.kept.push(pid);
      onLog('info', `orphan sweep: pid ${pid} no longer matches the recorded server; keeping it`);
      if (!dryRun) removeChild(engineName, workspace, pid); // the record is stale
      continue;
    }

    // (2) Ownership check. A server is only an orphan when the parent that
    // spawned it is gone. Note the case parentPid === selfPid: that means THIS
    // engine spawned it, so it is very much in use and must never be swept —
    // the previous version excluded that case from the guard and killed servers
    // the engine itself had just started.
    if (info.parentPid) {
      if (info.parentPid === selfPid || isAlive(info.parentPid)) {
        result.kept.push(pid);
        onLog('info', `orphan sweep: ${pid} is still owned by live pid ${info.parentPid}`);
        continue;
      }
    } else {
      // Without a readable ppid we cannot prove it is orphaned.
      result.kept.push(pid);
      onLog('warn', `orphan sweep: ${pid} has no readable parent pid; leaving it alone`);
      continue;
    }

    // Orphaned and positively identified: kill it.
    if (dryRun) {
      result.killed.push(pid);
      onLog('info', `orphan sweep (dry-run): would kill orphan ${pid} (${rec.command})`);
      continue;
    }
    const ok = killTree(pid);
    if (ok) {
      result.killed.push(pid);
      removeChild(engineName, workspace, pid);
      onLog('info', `orphan sweep: killed orphan ${pid} (${rec.command})`);
    } else {
      result.kept.push(pid);
      onLog('warn', `orphan sweep: failed to kill orphan ${pid}`);
    }
  }

  return result;
}

/**
 * Kill a process without spawning anything.
 *
 * Deliberately not `taskkill.exe`: it is a console-subsystem binary, so each
 * spawn allocates a fresh conhost — the exact black-window problem this module
 * exists to prevent, reintroduced on the cleanup path. `TerminateProcess` from
 * kernel32 does the same job in-process.
 *
 * The `/T` (tree) behaviour is not needed in practice: launcher unwraps .cmd
 * shims, so a language server is a direct child with no intermediary process.
 */
function killTree(pid) {
  if (terminateProcess(pid)) return true;
  // Fallback only when koffi is unavailable. windowsHide keeps taskkill from
  // popping a console window of its own, which reads as a stray flash.
  try {
    const r = spawnSync('taskkill', ['/F', '/PID', String(pid)], { windowsHide: true, stdio: 'ignore' });
    if (r.status === 0) return true;
  } catch { /* fall through */ }
  try { process.kill(pid); return true; } catch { return false; }
}
