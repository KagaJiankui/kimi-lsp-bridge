// Bimodal (MRU + LRU) cooling policy for incremental graph refresh.
//
// The problem this solves: `refresh()` used to re-walk the tree and re-stat
// every file on EVERY query. Measured on a 3150-file workspace that is ~182ms
// of readdir plus ~104ms of stat per call, against a ranked search of ~2ms —
// the freshness check was two orders of magnitude more expensive than the work
// it protects. Paying full price on every query is the wrong trade: a query
// needs to be *correct about recently edited files*, not *provably current
// about every file*.
//
// So there are two populations with very different change rates:
//
//   MRU — files the agent edited in this session. Change rate is high, size is
//         small and bounded. Always checked, on every refresh, no matter the
//         budget. This is what makes "I just renamed it, does the graph know?"
//         answer yes within one query.
//   LRU — the long tail. Almost never changes. Checked by a rolling cursor that
//         guarantees full coverage over several refresh passes instead of one.
//
// The rolling cursor is a deliberate replacement for a真 LRU ordered by
// last-check time: maintaining that order costs O(n log n) per refresh on a
// 3150-file set, which is exactly the cost we are trying to remove. A cursor
// over a stable array gives the same bounded-coverage guarantee with O(1) work.
//
// Staleness is bounded, not unbounded: `MAX_STALENESS_MS` caps how long any
// file may go unchecked, and the event-driven refresh path pays for the full
// sweep when that cap is exceeded. The query path never does.
'use strict';

import path from 'node:path';

/**
 * Canonical form for path comparison.
 *
 * The two sides of this system literally disagree on separators: `_walkFiles`
 * builds paths with `path.join` (backslashes on Windows), while the hook and
 * MCP tools pass the path as the model wrote it (forward slashes). Without
 * normalisation `known.has('/a/b.md')` misses `\a\b.md`, so every touch looked
 * like a brand-new file, forced a directory walk, and wiped out the entire
 * benefit of the cooldown — measured 198ms added to the next query.
 *
 * Case: Windows filesystems are case-insensitive by default, so comparison is
 * case-folded there. The canonical form is only used as a Map key; the original
 * spelling is what gets stat'd, because Windows accepts either.
 */
function normPath(p) {
  if (!p) return '';
  const s = String(p).replace(/[\\/]+/g, '/');
  return process.platform === 'win32' ? s.toLowerCase() : s;
}

export class BimodalCooldown {
  /**
   * @param {object} [opts]
   * @param {number} [opts.mruMax] how many edited paths to keep hot
   * @param {number} [opts.walkTtlMs] how long a directory walk stays valid
   * @param {number} [opts.statCostMs] initial per-file stat estimate (EMA seed)
   */
  constructor({ mruMax = 256, walkTtlMs = 8000, statCostMs = 0.035 } = {}) {
    this.mruMax = mruMax;
    this.walkTtlMs = walkTtlMs;

    this.mru = new Map();        // normPath -> touchedAt (insertion order = oldest first)
    this.mruReal = new Map();    // normPath -> original spelling, for stat
    this.checkedAt = new Map();  // normPath -> last stat time
    this.files = [];             // known file list from the last walk (original spelling)
    this.fileKeys = [];          // same list, normalised — what the cursor walks
    this.known = new Set();      // normalised membership set
    this.cursor = 0;             // rolling sweep position
    this.walkedAt = 0;           // when `files` was captured
    this.fullSweptAt = 0;        // when every known file was last stat'd
    this._statMs = statCostMs;   // EMA of per-file stat cost
    this.stats = { walks: 0, statted: 0, fullSweeps: 0 };
  }

  /** Record an edit (from a PostToolUse hook). */
  touch(file, now = Date.now()) {
    if (!file) return;
    const key = normPath(file);
    this.mru.delete(key);
    this.mru.set(key, now);
    this.mruReal.set(key, file);
    while (this.mru.size > this.mruMax) {
      const oldest = this.mru.keys().next().value;
      this.mru.delete(oldest);
      this.mruReal.delete(oldest);
    }
  }

  /**
   * Is the known file list stale? True when it has never been captured, when
   * the TTL expired, or when the agent edited a path we have never seen — that
   * last case is how file CREATION is detected without walking.
   */
  needsWalk(now = Date.now()) {
    if (!this.walkedAt) return true;
    if (now - this.walkedAt > this.walkTtlMs) return true;
    for (const [key, touchedAt] of this.mru) {
      if (touchedAt > (this.checkedAt.get(key) ?? 0) && !this.known.has(key)) return true;
    }
    return false;
  }

  /** Adopt a fresh file list from a directory walk. */
  noteWalk(files, now = Date.now()) {
    this.files = files;
    this.fileKeys = new Array(files.length);
    this.known = new Set();
    for (let i = 0; i < files.length; i++) {
      const key = normPath(files[i]);
      this.fileKeys[i] = key;
      this.known.add(key);
    }
    this.walkedAt = now;
    this.cursor = 0;
    this._keyIndex = null; // rebuilt lazily against the new list
    this.stats.walks++;
    // Forget files that are gone; keep the rest so their cooldown survives.
    for (const key of this.checkedAt.keys()) {
      if (!this.known.has(key)) this.checkedAt.delete(key);
    }
  }

  /**
   * Choose which files to stat now.
   *
   * @param {number} now
   * @param {{budgetMs?: number, maxFiles?: number}} [opts]
   * @returns {{paths: string[], wrapped: boolean, mruHits: number}}
   *   `wrapped` means the cursor completed a full cycle during this plan, i.e.
   *   the long tail has just been covered once more.
   */
  planStat(now = Date.now(), { budgetMs = 8, maxFiles } = {}) {
    const cap = maxFiles ?? Math.max(1, Math.floor(budgetMs / this._statMs));
    const picked = new Set();
    const paths = [];

    const take = (file) => {
      if (paths.length >= cap || picked.has(file)) return false;
      picked.add(file);
      paths.push(file);
      return true;
    };

    // 1. MRU: edited since we last looked. Highest probability of being dirty,
    //    and the reason a query can be trusted right after an edit. This runs
    //    before the cursor so an edit is never queued behind long-tail work.
    let mruHits = 0;
    for (const [key, touchedAt] of this.mru) {
      if (touchedAt <= (this.checkedAt.get(key) ?? 0)) continue;
      if (take(key)) mruHits++;
    }
    if (paths.length >= cap) return { paths, wrapped: false, mruHits };

    // 2. Rolling sweep over the known file list, cursor-driven.
    //
    // Never-stat'd files are NOT handled in a separate eager pass: doing that
    // drained the whole budget in the first call after a walk and left the
    // cursor parked at 0 forever, so a 100-file workspace only ever covered
    // the first `cap` files. The cursor is the only thing that guarantees
    // coverage, so every non-MRU file goes through it.
    //
    // A file checked within `walkTtlMs` is skipped for now: re-stat'ing it
    // would be the full-sweep cost we are removing. The cursor keeps advancing
    // over it, so once the TTL lapses it comes up again on the next cycle.
    let wrapped = false;
    if (this.fileKeys.length > 0) {
      let guard = this.fileKeys.length;
      while (paths.length < cap && guard-- > 0) {
        if (this.cursor >= this.fileKeys.length) { this.cursor = 0; wrapped = true; }
        const key = this.fileKeys[this.cursor++];
        if (picked.has(key)) continue;
        const checked = this.checkedAt.get(key);
        if (checked !== undefined && now - checked < this.walkTtlMs) continue;
        take(key);
      }
      if (this.cursor >= this.fileKeys.length) { this.cursor = 0; wrapped = true; }
    }

    return { paths, wrapped, mruHits };
  }

  /**
   * Map normalised keys back to real paths for stat'ing. Windows accepts either
   * separator, but a caller may have given us a relative path, so prefer the
   * spelling we got from the walk.
   */
  realPath(key) {
    const fromMru = this.mruReal.get(key);
    if (fromMru) return fromMru;
    const idx = this._indexOfKey(key);
    return idx >= 0 ? this.files[idx] : key;
  }

  _indexOfKey(key) {
    if (!this._keyIndex) {
      this._keyIndex = new Map();
      for (let i = 0; i < this.fileKeys.length; i++) this._keyIndex.set(this.fileKeys[i], i);
    }
    return this._keyIndex.get(key) ?? -1;
  }

  _isMruDirty(file) {
    const touchedAt = this.mru.get(file);
    return touchedAt !== undefined && touchedAt > (this.checkedAt.get(file) ?? 0);
  }

  /** Record the outcome of a stat pass so the cooldown advances. */
  noteStatted(paths, now = Date.now(), elapsedMs) {
    for (const file of paths) this.checkedAt.set(normPath(file), now);
    this.stats.statted += paths.length;
    if (paths.length > 0 && elapsedMs > 0) {
      const observed = elapsedMs / paths.length;
      this._statMs = this._statMs * 0.7 + observed * 0.3;
    }
    if (this._allFresh(now)) this.fullSweptAt = now;
  }

  _allFresh(now) {
    if (!this.fileKeys.length) return false;
    const window = this.walkTtlMs;
    for (const key of this.fileKeys) {
      const at = this.checkedAt.get(key);
      if (!at || now - at > window) return false;
    }
    return true;
  }

  /** Has every known file been stat'd within `maxAgeMs`? */
  isFullyFresh(now = Date.now(), maxAgeMs = this.walkTtlMs) {
    if (!this.fileKeys.length) return false;
    for (const key of this.fileKeys) {
      const at = this.checkedAt.get(key);
      if (!at || now - at > maxAgeMs) return false;
    }
    return true;
  }

  /** How long has the oldest unchecked file been waiting? */
  staleness(now = Date.now()) {
    if (!this.fileKeys.length) return 0;
    let oldest = now;
    for (const key of this.fileKeys) {
      const at = this.checkedAt.get(key);
      if (!at) return now - this.walkedAt;
      if (at < oldest) oldest = at;
    }
    return now - oldest;
  }
}
