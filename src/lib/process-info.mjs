// Cross-process inspection on Windows via ntdll, used by the orphan sweeper.
//
// A detached LSP server outlives its engine if the engine is killed rather than
// shut down, and then it holds a port, memory, and a conhost. Cleaning those up
// needs two facts about an arbitrary pid:
//
//   - its full command line, so a recycled pid is never killed by mistake;
//   - its parent pid, to tell "still owned by a live engine" from "orphaned".
//
// Both come from NtQueryInformationProcess:
//   ProcessCommandLineInformation (60) -> UNICODE_STRING with the command line
//   ProcessBasicInformation      (0)  -> PROCESS_BASIC_INFORMATION, ppid at 0x28
//
// koffi is an optional dependency; without it this module reports itself as
// unavailable and the sweeper refuses to act rather than guess.
'use strict';

let koffi = null;
let ntdll = null;
let kernel32 = null;
let api = null;
let loadError = null;

const PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
const ProcessBasicInformation = 0;
const ProcessCommandLineInformation = 60;
// x64 PROCESS_BASIC_INFORMATION: ExitStatus(4)+pad, Peb(8), Affinity(8),
// BasePriority(4)+pad, UniqueProcessId(8), InheritedFromUniqueProcessId(8).
const PPID_OFFSET = 0x28;
const PBI_SIZE = 0x30;

function load() {
  if (api !== null || loadError !== null) return api;
  try {
    koffi = koffi ?? globalThis.__koffi ?? null;
    if (!koffi) {
      // ESM import is async; the module probes eagerly below and falls back
      // here only if that failed.
      loadError = 'koffi not loaded';
      return null;
    }
    if (process.platform !== 'win32') {
      loadError = 'win32 only';
      return null;
    }
    ntdll = koffi.load('ntdll.dll');
    kernel32 = koffi.load('kernel32.dll');
    api = {
      NtQueryInformationProcess: ntdll.func(
        'long NtQueryInformationProcess(void* ProcessHandle, int ProcessInformationClass, void* ProcessInformation, uint32 ProcessInformationLength, _Out_ uint32* ReturnLength)',
      ),
      OpenProcess: kernel32.func('void* OpenProcess(uint32 dwDesiredAccess, int bInheritHandle, uint32 dwProcessId)'),
      CloseHandle: kernel32.func('int CloseHandle(void* hObject)'),
      TerminateProcess: kernel32.func('int TerminateProcess(void* hProcess, uint32 uExitCode)'),
    };
    return api;
  } catch (e) {
    loadError = e.message;
    return null;
  }
}

/** Eagerly resolve koffi so `available()` is synchronous afterwards. */
export async function initProcessInfo() {
  if (api || loadError === 'win32 only') return Boolean(api);
  if (!koffi) {
    try {
      const mod = await import('koffi');
      koffi = mod.default ?? mod;
    } catch (e) {
      loadError = `koffi unavailable: ${e.code ?? e.message}`;
      return false;
    }
  }
  load();
  return Boolean(api);
}

// Resolve koffi at import time when possible, so synchronous entry points
// (terminateProcess on a shutdown path) work without an explicit init call.
if (process.platform === 'win32') {
  await initProcessInfo();
}

export function available() {
  return Boolean(api);
}

export function unavailableReason() {
  return loadError ?? 'not initialised';
}

/** Read { commandLine, parentPid } for a pid, or null when it cannot be read. */
export function getProcessInfo(pid) {
  const a = load();
  if (!a || !pid || pid <= 0) return null;

  const h = a.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
  if (!h) return null;
  try {
    const info = { pid, commandLine: null, parentPid: null };

    // --- command line ---
    let len = [0];
    a.NtQueryInformationProcess(h, ProcessCommandLineInformation, Buffer.alloc(0), 0, len);
    const need = (len[0] ?? 0) || 0;
    const buf = Buffer.alloc(Math.max(need, 4096) + 64);
    const ret = [0];
    const st = a.NtQueryInformationProcess(h, ProcessCommandLineInformation, buf, buf.length, ret);
    if (st === 0) {
      const ulen = buf.readUInt16LE(0);
      if (ulen > 0) info.commandLine = buf.subarray(16, 16 + ulen).toString('utf16le');
    }

    // --- parent pid ---
    const pbi = Buffer.alloc(PBI_SIZE);
    const pret = [0];
    const pst = a.NtQueryInformationProcess(h, ProcessBasicInformation, pbi, PBI_SIZE, pret);
    if (pst === 0) {
      const ppid = Number(pbi.readBigUInt64LE(PPID_OFFSET));
      if (ppid > 0) info.parentPid = ppid;
    }

    return info.commandLine === null && info.parentPid === null ? null : info;
  } finally {
    a.CloseHandle(h);
  }
}

/**
 * Terminate a process via TerminateProcess. Deliberately not `taskkill.exe`:
 * that is a console-subsystem binary, so every spawn allocates a conhost — the
 * very black window this codebase works to avoid, on the cleanup path.
 * @returns {boolean} whether the process was terminated
 */
export function terminateProcess(pid, exitCode = 1) {
  // Callers may not have gone through initProcessInfo() (only the engine entry
  // does). Resolve koffi lazily here too; without it we return false and the
  // caller falls back.
  if (!api && !loadError) {
    if (koffi) load();
    else return false;
  }
  const a = api;
  if (!a || !pid || pid <= 0) return false;
  const PROCESS_TERMINATE = 0x0001;
  const PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
  const h = a.OpenProcess(PROCESS_TERMINATE | PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
  if (!h) return false;
  try {
    return a.TerminateProcess(h, exitCode) !== 0;
  } finally {
    a.CloseHandle(h);
  }
}

/**
 * Does this command line belong to the server we recorded?
 * Compares the executable and every recorded argument, ignoring quoting and
 * case, so a recycled pid pointing at an unrelated program never matches.
 */
export function commandLineMatches(commandLine, recorded) {
  if (!commandLine || !recorded?.command) return false;
  // Normalise both sides identically: drop quotes, unify separators, lowercase.
  const norm = (s) => String(s).replace(/["']/g, '').replace(/\\/g, '/').toLowerCase();
  const hay = norm(commandLine);
  const exeName = norm(recorded.command).split('/').filter(Boolean).pop();
  if (!exeName || !hay.includes(exeName)) return false;
  for (const arg of recorded.argv ?? []) {
    const needle = norm(arg);
    if (needle && !hay.includes(needle)) return false;
  }
  return true;
}
