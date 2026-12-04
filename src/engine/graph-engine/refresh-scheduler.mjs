// Monostable refresh scheduler for the code graph.
//
// Graph refresh is expensive enough to be worth coalescing, but it must not be
// dropped: a hook fires at session end or subagent start, and if that refresh
// is swallowed the graph silently serves stale symbols. A plain debounce would
// do exactly that; a plain throttle would fire once and discard the rest.
//
// The shape here is a monostable multivibrator: every trigger restarts a fixed
// "unstable" window. While the window is open, additional triggers only mark
// work as pending; when it closes, pending work runs once and re-arms. So:
//
//   idle + trigger      -> run now (leading edge)
//   running + trigger   -> mark pending, run again right after this pass
//   cooling + trigger   -> mark pending, run once when the window closes
//
// Query paths do NOT go through the coalescing window (a reader must see the
// current file state), but they share the same single-flight lock, so a query
// and a hook trigger can never refresh the same graph concurrently.
'use strict';

export class MonostableRefresher {
  /**
   * @param {object} opts
   * @param {number} [opts.intervalMs] length of the unstable window
   * @param {(workspace: string) => Promise<any>} opts.refresh actual work
   * @param {(level: string, msg: string) => void} [opts.onLog]
   */
  constructor({ intervalMs = 2000, refresh, onLog = () => {} }) {
    this.intervalMs = intervalMs;
    this._refresh = refresh;
    this.onLog = onLog;

    this._pending = new Set();   // workspaces queued by a trigger
    this._running = null;        // promise of the in-flight pass
    this._coolUntil = 0;         // end of the unstable window
    this._timer = null;
    this._runs = 0;
    this._coalesced = 0;
  }

  get stats() {
    return {
      running: Boolean(this._running),
      pending: [...this._pending],
      cooling: Math.max(0, this._coolUntil - Date.now()),
      runs: this._runs,
      coalesced: this._coalesced,
    };
  }

  /**
   * Event-driven trigger: never blocks the caller and never drops the work.
   * @param {string} workspace
   */
  trigger(workspace) {
    if (!workspace) return;
    if (this._pending.has(workspace)) {
      // Already queued: this trigger folds into the pending one.
      this._coalesced++;
      return;
    }
    this._pending.add(workspace);

    if (this._running) {
      // A pass is in flight; the pending set is picked up when it finishes.
      this._coalesced++;
      return;
    }

    const wait = this._coolUntil - Date.now();
    if (wait > 0) {
      // Inside the unstable window: coalesce, then fire once at the close.
      this._coalesced++;
      this._arm(wait);
      return;
    }

    // Leading edge: run immediately.
    void this._drain();
  }

  /**
   * Query-driven refresh: the caller needs current data, so this bypasses the
   * coalescing window. It still shares the single-flight lock, so it waits for
   * (and satisfies itself from) any pass already in progress.
   * @param {string} workspace
   */
  async ensureFresh(workspace) {
    this._pending.delete(workspace);
    if (this._running) {
      await this._running.catch(() => {});
      return;
    }
    const p = this._drain([workspace], { keepCool: true });
    await p;
  }

  _arm(ms) {
    if (this._timer) return;
    this._timer = setTimeout(() => {
      this._timer = null;
      void this._drain();
    }, ms);
    // Never keep the engine process alive just for a pending refresh.
    this._timer.unref?.();
  }

  async _drain(only = null, { keepCool = false } = {}) {
    if (this._running) return this._running;

    const batch = only ?? [...this._pending];
    if (only) for (const ws of only) this._pending.delete(ws);
    else this._pending.clear();
    if (batch.length === 0) return;

    this._running = (async () => {
      for (const ws of batch) {
        try {
          const stats = await this._refresh(ws);
          this._runs++;
          const s = stats ? ` nodes=${stats.nodes} edges=${stats.edges}` : '';
          this.onLog('info', `monostable refresh done for ${ws}${s}`);
        } catch (e) {
          this.onLog('warn', `monostable refresh failed for ${ws}: ${e.message}`);
        }
      }
    })();

    try {
      await this._running;
    } finally {
      this._running = null;
      // Every pass re-arms the window, whether it came from a trigger or a
      // query — that is what makes the whole thing monostable.
      this._coolUntil = Date.now() + this.intervalMs;
      if (!keepCool && this._pending.size > 0) this._arm(this.intervalMs);
    }
  }
}
