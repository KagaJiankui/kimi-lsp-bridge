// ctags adapter: generate a tags file with universal-ctags and read it via
// readtags. Pure Node stdlib; both tools are optional (falls back to empty).
'use strict';

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

export class CtagsIndex {
  /**
   * @param {string} rootPath workspace root
   * @param {string[]} [languages] e.g. ['python','rust'] to restrict --languages
   */
  constructor(rootPath, languages = []) {
    this.rootPath = rootPath;
    this.languages = languages;
    this.tagsFile = path.join(rootPath, '.lsp-bridge.tags');
  }

  get available() {
    return Boolean(this._which('ctags') && this._which('readtags'));
  }

  _which(cmd) {
    const exts = process.platform === 'win32' ? (process.env.PATHEXT || '.EXE;.CMD;.BAT').split(';') : [''];
    for (const dir of (process.env.PATH || '').split(path.delimiter)) {
      for (const ext of exts) {
        const c = path.join(dir, cmd + ext.toLowerCase());
        if (fs.existsSync(c)) return c;
      }
    }
    return null;
  }

  /**
   * (Re)build the tags file. Returns number of tags or -1 if unavailable.
   * @param {{extraArgs?: string[], files?: string[], skipIfFresh?: string[]}} [opts]
   *   files       — restrict the scan to exactly these paths. ctags -R walks the
   *                 whole tree and happily descends into node_modules/.git
   *                 (measured: 138k tags, 96% of them from one vendored
   *                 directory, 2358ms vs 169ms for the same set via -L).
   *   skipIfFresh — reuse the existing tags file when it is newer than all of these.
   */
  build({ extraArgs = [], files = null, skipIfFresh = null } = {}) {
    if (!this.available) return -1;
    if (skipIfFresh && this._isFreshFor(skipIfFresh)) return this.count();

    const ctags = this._which('ctags');
    const args = ['--output-format=u-ctags', '-f', this.tagsFile];
    if (this.languages.length) args.push('--languages=' + this.languages.join(','));

    let listFile = null;
    if (files && files.length) {
      listFile = path.join(os.tmpdir(), `lsp-bridge-ctags-${process.pid}.lst`);
      try {
        fs.writeFileSync(listFile, files.join('\n'));
      } catch {
        listFile = null;
      }
    }

    if (listFile) args.push('-L', listFile);
    else args.push('-R', this.rootPath);

    args.push(...extraArgs);
    const r = spawnSync(ctags, args, { cwd: this.rootPath, windowsHide: true, maxBuffer: 64 * 1024 * 1024 });
    if (listFile) { try { fs.rmSync(listFile, { force: true }); } catch { /* ignore */ } }
    return r.status === 0 ? this.count() : -1;
  }

  /** True when the existing tags file is newer than every given source file. */
  _isFreshFor(files) {
    let mtime;
    try { mtime = fs.statSync(this.tagsFile).mtimeMs; } catch { return false; }
    for (const f of files) {
      try {
        if (fs.statSync(f).mtimeMs > mtime) return false;
      } catch { /* vanished; not a staleness signal */ }
    }
    return true;
  }

  count() {
    try {
      if (!fs.existsSync(this.tagsFile)) return 0;
      // quick line count of tags (a tag line does not start with '!')
      const text = fs.readFileSync(this.tagsFile, 'utf8');
      return text.split('\n').filter((l) => l && !l.startsWith('!')).length;
    } catch { return 0; }
  }

  /**
   * Query tags by symbol name via readtags -e (echo mode). Returns a list of
   * { name, file, line, kind, pattern }.
   */
  query(symbol, { kind = null } = {}) {
    if (!this.available || !fs.existsSync(this.tagsFile)) return [];
    const readtags = this._which('readtags');
    const args = ['-e', '-t', this.tagsFile];
    if (kind) args.push('-K', kind);
    args.push(symbol);
    const r = spawnSync(readtags, args, { windowsHide: true, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
    if (r.status !== 0 || !r.stdout) return [];
    const out = [];
    for (const line of r.stdout.split('\n')) {
      if (!line.trim()) continue;
      // echo format: name<TAB>file<TAB>line<TAB>kind<TAB>pattern (approximate)
      const parts = line.split('\t');
      if (parts.length < 4) continue;
      out.push({
        name: parts[0],
        file: parts[1],
        line: parseInt(parts[2], 10) || 0,
        kind: parts[3],
        pattern: parts[4] ?? '',
      });
    }
    return out;
  }

  /** List all tags (streaming not needed; bounded workspace). */
  all() {
    if (!this.available || !fs.existsSync(this.tagsFile)) return [];
    const text = fs.readFileSync(this.tagsFile, 'utf8');
    const out = [];
    for (const line of text.split('\n')) {
      if (!line || line.startsWith('!')) continue;
      const parts = line.split('\t');
      if (parts.length < 4) continue;
      out.push({ name: parts[0], file: parts[1], line: parseInt(parts[2], 10) || 0, kind: parts[3] });
    }
    return out;
  }

  cleanup() {
    try { fs.rmSync(this.tagsFile, { force: true }); } catch { /* ignore */ }
  }
}
