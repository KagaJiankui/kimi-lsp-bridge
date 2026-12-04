// Project-level configuration discovery for each language. Produces
// initializationOptions / workspace configuration overlays for the LSP, and
// watches config files for changes (Windows: debounced fs.watch).
'use strict';

import fs from 'node:fs';
import path from 'node:path';
import { detectPythonEnvironment } from './python-env.mjs';

const SUPPORTED = new Set(['python', 'typescript', 'rust', 'markdown', 'toml', 'json', 'cpp']);

export class ProjectConfig {
  /**
   * @param {string} rootPath workspace root
   * @param {string} language
   * @param {{venvAuto?: boolean, venvPath?: string}} [opts]
   */
  constructor(rootPath, language, opts = {}) {
    this.rootPath = rootPath;
    this.language = language;
    this.venvAuto = opts.venvAuto !== false;
    this.venvPath = opts.venvPath ?? '';
    this.watchers = new Map(); // file -> { stat, watcher }
    this._listeners = new Set();
  }

  /** Discover and parse project config; returns initialization options. */
  read() {
    switch (this.language) {
      case 'python': return this._python();
      case 'rust': return this._rust();
      case 'typescript': return this._typescript();
      case 'markdown': return this._markdown();
      case 'toml': return {};
      case 'json': return {};
      case 'cpp': return this._cpp();
      default: return {};
    }
  }

  _readIf(name) {
    const p = path.join(this.rootPath, name);
    try {
      return { path: p, stat: fs.statSync(p) };
    } catch {
      return null;
    }
  }

  _python() {
    const pyproject = this._readIf('pyproject.toml');
    const ruff = this._readIf('ruff.toml') || this._readIf('.ruff.toml');
    const initOpts = {};
    if (ruff) initOpts.ruff = { configuration: ruff.path };
    // ty and ruff discover the interpreter environment through VIRTUAL_ENV;
    // neither accepts a venv path on the `server` command line.
    const venv = detectPythonEnvironment(this.rootPath, {
      venvAuto: this.venvAuto,
      venvPath: this.venvPath,
    });
    this.pythonEnv = venv;
    return {
      initializationOptions: initOpts,
      configFiles: [pyproject, ruff].filter(Boolean),
      env: venv.env,
      pythonEnv: venv,
    };
  }

  _typescript() {
    const tsconfig = this._readIf('tsconfig.json');
    const oxlintrc = this._readIf('.oxlintrc.json') || this._readIf('.oxlintrc.jsonc') || this._readIf('.oxlintrc');
    const biome = this._readIf('biome.json') || this._readIf('biome.jsonc');
    return {
      initializationOptions: {},
      configFiles: [tsconfig, oxlintrc, biome].filter(Boolean),
    };
  }

  _rust() {
    const cargo = this._readIf('Cargo.toml');
    const raToml = this._readIf('rust-analyzer.toml') || this._readIf('.rust-analyzer.toml');
    // rust-analyzer reads rust-analyzer.toml from workspace root itself; we only
    // need to surface the workspace root. Keep inlayHints on for realtime inference.
    const initOpts = { checkOnSave: true };
    if (raToml) initOpts.configPath = raToml.path;
    return { initializationOptions: initOpts, configFiles: [cargo, raToml].filter(Boolean) };
  }

  _markdown() {
    const marksman = this._readIf('.marksman.toml');
    const rumdl = this._readIf('rumdl.toml') || this._readIf('.rumdl.toml');
    return { initializationOptions: {}, configFiles: [marksman, rumdl].filter(Boolean) };
  }

  _cpp() {
    const cc = this._readIf('compile_commands.json');
    const clangd = this._readIf('.clangd');
    const flags = this._readIf('compile_flags.txt');
    return { initializationOptions: {}, configFiles: [cc, clangd, flags].filter(Boolean) };
  }

  /** Watch config files; call cb({file}) on change. Returns unwatch fn. */
  watch(onChange) {
    const files = this.read().configFiles ?? [];
    for (const f of files) this._watchFile(f.path, onChange);
    return () => {
      for (const [, w] of this.watchers) w.close();
      this.watchers.clear();
    };
  }

  _watchFile(file, onChange) {
    if (this.watchers.has(file)) return;
    const stat = fs.statSync(file);
    const watcher = fs.watch(file, (eventType) => {
      // Debounce: on Windows, editors fire multiple events per save.
      clearTimeout(this._debounce);
      this._debounce = setTimeout(() => onChange({ file, eventType }), 120);
    });
    this.watchers.set(file, { stat, watcher });
  }
}

export function isSupportedLanguage(lang) { return SUPPORTED.has(lang); }
