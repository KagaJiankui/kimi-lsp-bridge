// Python environment discovery for the Python language servers.
//
// A terminal that has a venv/conda env activated exports VIRTUAL_ENV or
// CONDA_PREFIX, and the daemons inherit process.env, so activated environments
// need no help. Project-local environments are the hard case: uv writes
// `.venv/` and never touches the terminal, so the server would otherwise fall
// back to whatever interpreter the host process happens to use.
//
// Precedence (first match wins):
//   1. explicit `venv_path` from config
//   2. VIRTUAL_ENV inherited from the parent, when it points inside the workspace
//      (an activation that clearly belongs to this project)
//   3. a project-local venv: .venv / venv / env / .env, validated by pyvenv.cfg
//   4. inherited VIRTUAL_ENV or CONDA_PREFIX (already in process.env, no overlay)
'use strict';

import fs from 'node:fs';
import path from 'node:path';

const WIN = process.platform === 'win32';
const CANDIDATE_DIRS = ['.venv', 'venv', 'env', '.env'];

/** Join with the platform separator; `forWin` keeps tests platform-independent. */
function scriptsDirOf(venvPath, forWin = WIN) {
  return path.join(venvPath, forWin ? 'Scripts' : 'bin');
}

function interpreterOf(venvPath, forWin = WIN) {
  return path.join(scriptsDirOf(venvPath, forWin), forWin ? 'python.exe' : 'python');
}

/** A directory is a virtual environment when pyvenv.cfg sits at its root. */
function isVenv(venvPath) {
  try {
    if (!fs.statSync(venvPath).isDirectory()) return false;
  } catch { return false; }
  if (fs.existsSync(path.join(venvPath, 'pyvenv.cfg'))) return true;
  // Some tools omit pyvenv.cfg; accept a real interpreter as proof.
  return fs.existsSync(interpreterOf(venvPath));
}

/** True when `child` is inside `parent` (both resolved). */
function isInside(child, parent) {
  const rel = path.relative(path.resolve(parent), path.resolve(child));
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

/** uv marks a project with uv.lock, or [tool.uv] in pyproject.toml. */
function looksUvManaged(workspace) {
  if (fs.existsSync(path.join(workspace, 'uv.lock'))) return true;
  try {
    const pyproject = fs.readFileSync(path.join(workspace, 'pyproject.toml'), 'utf8');
    return /^\s*\[tool\.uv(\.[^\]]*)?\]/m.test(pyproject);
  } catch { return false; }
}

function envOverlayFor(venvPath, parentEnv) {
  const scripts = scriptsDirOf(venvPath);
  const parentPath = parentEnv.PATH ?? parentEnv.Path ?? '';
  const env = {
    VIRTUAL_ENV: venvPath,
    PATH: parentPath ? scripts + path.delimiter + parentPath : scripts,
    // A project venv supersedes an inherited conda env. null tells the daemon
    // to drop the variable instead of setting it to an empty string.
    CONDA_PREFIX: null,
    CONDA_DEFAULT_ENV: null,
  };
  return env;
}

/**
 * @param {string} workspace project root
 * @param {{parentEnv?: NodeJS.ProcessEnv, venvAuto?: boolean, venvPath?: string}} [opts]
 * @returns {{kind: 'venv'|'uv'|'conda'|'inherited'|'none', path: string|null,
 *   interpreter: string|null, scriptsDir: string|null,
 *   env: Record<string, string|null>, notes: string[]}}
 */
export function detectPythonEnvironment(workspace, opts = {}) {
  const parentEnv = opts.parentEnv ?? process.env;
  const venvAuto = opts.venvAuto !== false;
  const notes = [];
  const none = {
    kind: 'none', path: null, interpreter: null, scriptsDir: null, env: {}, notes,
  };

  // 1. Explicit configuration wins outright.
  const configured = (opts.venvPath ?? '').trim();
  if (configured) {
    const resolved = path.isAbsolute(configured) ? configured : path.resolve(workspace, configured);
    if (isVenv(resolved)) {
      return {
        kind: 'venv', path: resolved, interpreter: interpreterOf(resolved),
        scriptsDir: scriptsDirOf(resolved), env: envOverlayFor(resolved, parentEnv), notes,
      };
    }
    notes.push(`configured venv_path is not a virtual environment: ${resolved}`);
  }

  if (venvAuto) {
    // 2. An activation that points into this workspace is unambiguous.
    const activated = (parentEnv.VIRTUAL_ENV ?? '').trim();
    if (activated && isVenv(activated) && isInside(activated, workspace)) {
      notes.push(`using VIRTUAL_ENV from the parent process: ${activated}`);
      return {
        kind: 'venv', path: activated, interpreter: interpreterOf(activated),
        scriptsDir: scriptsDirOf(activated), env: envOverlayFor(activated, parentEnv), notes,
      };
    }

    // 3. Project-local venv, uv first because it always writes `.venv`.
    for (const dir of CANDIDATE_DIRS) {
      const candidate = path.join(workspace, dir);
      if (!isVenv(candidate)) continue;
      const kind = dir === '.venv' && looksUvManaged(workspace) ? 'uv' : 'venv';
      notes.push(`detected ${kind} environment: ${candidate}`);
      return {
        kind, path: candidate, interpreter: interpreterOf(candidate),
        scriptsDir: scriptsDirOf(candidate), env: envOverlayFor(candidate, parentEnv), notes,
      };
    }
  }

  // 4. Nothing project-local: inherited activations already reach the daemon.
  const inheritedVenv = (parentEnv.VIRTUAL_ENV ?? '').trim();
  if (inheritedVenv && isVenv(inheritedVenv)) {
    notes.push(`inheriting VIRTUAL_ENV: ${inheritedVenv}`);
    return {
      kind: 'inherited', path: inheritedVenv, interpreter: interpreterOf(inheritedVenv),
      scriptsDir: scriptsDirOf(inheritedVenv), env: {}, notes,
    };
  }
  const condaPrefix = (parentEnv.CONDA_PREFIX ?? '').trim();
  if (condaPrefix) {
    notes.push(`inheriting conda environment: ${condaPrefix}`);
    return {
      kind: 'conda', path: condaPrefix, interpreter: interpreterOf(condaPrefix),
      scriptsDir: scriptsDirOf(condaPrefix), env: {}, notes,
    };
  }

  return none;
}
