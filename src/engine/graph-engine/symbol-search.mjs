// Symbol search ranking: char-mask prefilter -> hard tier cascade -> weighted
// quality score -> bounded top-K.
//
// Why a cascade instead of one distance metric: on real symbol names the
// categories are qualitatively different. `Ц100` appearing literally at the
// start of a heading is not "slightly better" than the same characters being
// scattered across a sentence — it is a different kind of hit. A single
// normalised score blurs that, and the ordering stops being explainable. So
// tiers dominate (exact >> prefix >> substring >> fuzzy), and a bounded
// weighted score only orders *within* a tier.
//
// Why not a trained ranker: an XGBoost/GBM model needs labelled
// (query, symbol, relevance) triples that this project has no source for;
// fitting one on synthetic labels would encode the author's guesses in opaque
// numbers and be strictly worse than writing the guesses down. What the cascade
// gives up in theoretical optimality it returns in auditability: every rank can
// be traced to one rule, and the weights below are the tunable part. If
// labelled data ever exists, `quality()` is the feature vector to fit — the
// tiers stay as a hard constraint either way.
'use strict';

const TIER = {
  EXACT_CASE: 6,
  EXACT_FOLD: 5,
  PREFIX_WORD: 4,
  PREFIX: 3,
  SUB_WORD: 2,
  SUB: 1,
  FUZZY: 0,
};

// Weights sum to 100, so a tier is worth 1000 points and can never be
// outweighed by quality. Values follow fzf's published bonus ratios (boundary
// and early position dominate, coverage next, adjacency and kind after that)
// with fan-in added as the graph signal.
const W_BOUNDARY = 30;
const W_POSITION = 25;
const W_COVERAGE = 20;
const W_RUN = 10;
const W_KIND = 8;
const W_FANIN = 7;

const KIND_WEIGHT = {
  definition: 1, type: 1, class: 1, struct: 1,
  heading: 0.7, module: 0.4, variable: 0.5, symbol: 0.3, scope: 0,
};

// Fan-in saturates: a symbol referenced 64 times is "central", 640 times is
// not ten times more likely to be the one you meant.
const FANIN_SATURATION = 64;

// A subsequence match is only useful when it looks like the user's shorthand
// for the same thing. Two accepted shapes, both requiring the match to start a
// word:
//   - acronym: most matched chars begin words (`gupb` -> getUserProfileById)
//   - contiguous: two or more adjacent chars (`confg` -> c-o-n-f-i-g-table)
// Neither test alone is enough. Contiguity alone let `яско` match `влияние`
// (its trailing `ие` is adjacent, starting mid-word); acronym shape alone
// rejects every literal-but-reordered query.
const MIN_SUBSEQUENCE_RUN = 2;
const ACRONYM_BOUNDARY_RATIO = 0.6;

/**
 * Two 32-bit masks over a 6-bit hash of each code unit, used as a lossy
 * Bloom-style prefilter. Rejecting a candidate costs one AND; the real match
 * test only runs on survivors.
 *
 * The hash is multiplicative (`* 2654435761 >> 26`) rather than `code & 63`
 * so it spreads uniformly for ANY script. An ASCII-only mask was the first
 * version and it silently disabled the prefilter for this repo's Cyrillic
 * markdown headings — 45k nodes then went through `indexOf` on every miss.
 * Saturating a 64-bit mask costs a few false positives; losing the filter
 * entirely costs an order of magnitude.
 */
export function charMask(s) {
  let lo = 0;
  let hi = 0;
  for (let i = 0; i < s.length; i++) {
    const b = (s.charCodeAt(i) * 2654435761) >>> 26;
    if (b < 32) lo |= 1 << b;
    else hi |= 1 << (b - 32);
  }
  return { lo, hi };
}

/** Code unit that counts as part of a word: ASCII alnum or any non-ASCII. */
function isWordCharAt(s, i) {
  if (i < 0 || i >= s.length) return false;
  const c = s.charCodeAt(i);
  if (c > 127) return true;
  return (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122);
}

/** True when a match starting at `i` begins a word (or the string). */
function isBoundary(s, i) {
  if (i === 0) return true;
  const p = s.charCodeAt(i - 1);
  const c = s.charCodeAt(i);
  // `_` and `-` separate words inside identifiers even though they are
  // word chars in the tokenizer sense: `my_config_holder` must count as a
  // word-boundary hit for `config`, not as a mid-word one.
  if (p === 95 || p === 45) return true;
  if (!isWordCharAt(s, i - 1)) return true;
  // camelCase: lower -> upper
  if (p >= 97 && p <= 122 && c >= 65 && c <= 90) return true;
  // HTTPServer: upper, upper, lower — the last upper starts a word
  if (p >= 65 && p <= 90 && c >= 65 && c <= 90 && i + 1 < s.length) {
    const n = s.charCodeAt(i + 1);
    if (n >= 97 && n <= 122) return true;
  }
  return false;
}

function kindWeight(kind) {
  return KIND_WEIGHT[kind] ?? 0.3;
}

/**
 * Split a name into word tokens using the same boundary rules as `isBoundary`:
 * non-word chars, `_`/`-`, and camelCase bumps. Fuzzy matching runs over these,
 * so a typo in one word of a long prose title is still one edit away.
 */
function tokenize(s) {
  const out = [];
  let start = 0;
  for (let i = 1; i <= s.length; i++) {
    const cut = i === s.length || isBoundary(s, i);
    if (!cut) continue;
    if (i > start) out.push(s.slice(start, i));
    start = i;
  }
  return out;
}

/**
 * Best edit distance between the query and any word of the name, or `max + 1`.
 * Returns the winning word too — callers use its position to score.
 */
function bestWordDistance(name, lcTokens, q, max) {
  let best = max + 1;
  let bestAt = -1;
  for (let i = 0; i < lcTokens.length; i++) {
    const tok = lcTokens[i];
    if (Math.abs(tok.length - q.length) > max) continue;
    const d = boundedEditDistance(tok, q, max);
    if (d < best) { best = d; bestAt = i; }
    if (best === 0) break;
  }
  return { dist: best, index: bestAt };
}

// Reused row buffers for the edit-distance DP. Module-level because the
// function is called sequentially (token sweep, no reentrancy, no awaits), and
// at 45k nodes x ~5 tokens the per-call allocation was the dominant cost —
// measured 4x slower than the same algorithm on flat buffers. 64 is enough:
// tokens longer than 63 chars are prose, not identifiers.
const ED_ROW_A = new Int32Array(64);
const ED_ROW_B = new Int32Array(64);
const ED_ROW_C = new Int32Array(64);

/**
 * Bounded Damerau-Levenshtein (optimal string alignment) over reused buffers.
 * Returns the distance, or `max + 1` once it provably exceeds `max`.
 *
 * Transposition counts as ONE edit, and that is the whole reason this is not
 * plain Levenshtein. At `max = 1` — the budget for queries of 4 chars or less
 * — a plain Levenshtein literally cannot express a swapped pair: `st3m2` vs
 * `stm32` and `ulrta-` vs `ultra-` both need 2. Measured on this corpus's real
 * tokens, plain Levenshtein found 0% of adjacent-transposition typos at
 * max=1 and Damerau found 100%. At max>=2 both find 100%, which is why this
 * only shows up for short queries — exactly where users type fastest.
 *
 * Cost: ~15-33% more than plain Levenshtein on the same inputs (one extra
 * compare per cell). In absolute terms the whole DP pass is 0.13-0.50ms of a
 * 1.0-1.6ms ranked search, so the delta is ~0.05ms — noise next to the
 * per-query index refresh.
 *
 * Deliberately NOT weighted (different costs per operation, keyboard distance,
 * phonetic classes): there is no labelled data here to calibrate weights
 * against, and an uncalibrated weight vector is just a hideable constant.
 */
function boundedEditDistance(a, b, max) {
  const la = a.length;
  const lb = b.length;
  if (Math.abs(la - lb) > max || lb >= 63) return max + 1;
  let prev2 = ED_ROW_A;
  let prev = ED_ROW_B;
  let curr = ED_ROW_C;
  for (let j = 0; j <= lb; j++) prev[j] = j;
  for (let i = 1; i <= la; i++) {
    curr[0] = i;
    let rowMin = i;
    const ca = a.charCodeAt(i - 1);
    const caPrev = i > 1 ? a.charCodeAt(i - 2) : -1;
    for (let j = 1; j <= lb; j++) {
      const cb = b.charCodeAt(j - 1);
      const cost = ca === cb ? 0 : 1;
      let v = prev[j] + 1;
      const del = curr[j - 1] + 1;
      if (del < v) v = del;
      const sub = prev[j - 1] + cost;
      if (sub < v) v = sub;
      if (i > 1 && j > 1 && ca === b.charCodeAt(j - 2) && caPrev === cb) {
        const tr = prev2[j - 2] + 1;
        if (tr < v) v = tr;
      }
      curr[j] = v;
      if (v < rowMin) rowMin = v;
    }
    if (rowMin > max) return max + 1;
    const t = prev2; prev2 = prev; prev = curr; curr = t;
  }
  const r = prev[lb];
  return r > max ? max + 1 : r;
}

/**
 * Subsequence match: every query char appears in order. Returns the first
 * match offset and the longest consecutive run, or null when not a
 * subsequence. Greedy leftmost is optimal for "is it a subsequence" and gives
 * the earliest possible start, which is the tie-break we want.
 *
 * Both returned values gate acceptance, not just ranking: see
 * MIN_SUBSEQUENCE_RUN in `rankSymbols`. A 90-character Cyrillic paper title
 * contains almost any 4-letter query as a subsequence, so "it matched" alone
 * carries no signal on prose titles.
 */
/**
 * Subsequence match over the folded name, with boundary detection taken from
 * the ORIGINAL name: camelCase boundaries exist only in the original, and
 * `toLowerCase()` erases them (`getUserProfileById` -> `getuserprofilebyid`).
 * Lowercasing first and then testing boundaries silently reduces every
 * acronym to a mid-word scramble.
 *
 * Reports how many matched positions sit on a word boundary, which is what
 * distinguishes an acronym (4/4) from accidental letters inside one word
 * (1/4 — only the first).
 */
function subsequence(name, lc, query) {
  let qi = 0;
  let first = -1;
  let run = 0;
  let bestRun = 0;
  let prevMatched = -2;
  let onBoundary = 0;
  for (let i = 0; i < lc.length && qi < query.length; i++) {
    if (lc.charCodeAt(i) !== query.charCodeAt(qi)) continue;
    if (first < 0) first = i;
    // Same length as `name` unless a char folds to different length, which
    // only happens for a handful of code points; guard the index anyway.
    if (i < name.length && isBoundary(name, i)) onBoundary++;
    if (i === prevMatched + 1) run++;
    else run = 1;
    if (run > bestRun) bestRun = run;
    prevMatched = i;
    qi++;
  }
  if (qi < query.length) return null;
  return { first, run: bestRun, onBoundary };
}

/** Longest consecutive run of `query` chars starting at every position; used
 *  to score substring hits where the query is contiguous by construction. */
function quality({ node, name, first, run, queryLen, fanIn }) {
  const len = name.length || 1;
  const boundary = isBoundary(name, first) ? 1 : 0;
  const position = 1 - first / len;
  const coverage = Math.min(1, queryLen / len);
  const runScore = Math.min(1, run / queryLen);
  const kind = kindWeight(node.kind);
  const fan = Math.min(1, Math.log1p(fanIn) / Math.log1p(FANIN_SATURATION));
  return (
    W_BOUNDARY * boundary +
    W_POSITION * position +
    W_COVERAGE * coverage +
    W_RUN * runScore +
    W_KIND * kind +
    W_FANIN * fan
  );
}

/**
 * Rank `entries` against `query`.
 * @param {string} query raw user query
 * @param {Array<{node:object, lc:string, mask:{lo:number,hi:number}|null}>} entries
 * @param {{limit?:number, fanIn?:(key:string)=>number}} opts
 * @returns {{nodes:object[], total:number, truncated:boolean}}
 */
export function rankSymbols(query, entries, { limit = 100, fanIn = () => 0 } = {}) {
  const raw = String(query ?? '');
  const q = raw.toLowerCase();
  if (!q) return { nodes: [], total: 0, truncated: false };
  const qLen = q.length;
  const qMask = charMask(q);

  // Bounded top-K: `ranked` stays sorted best-first and no longer than
  // `limit`. Most candidates are rejected by the score compare before any
  // shifting, so this is linear in practice.
  const ranked = [];
  let worst = -Infinity;
  const keyOf = (n) => n.key ?? `${n.file}#${n.name}#${n.line}`;

  const push = (node, score) => {
    if (ranked.length >= limit && score <= worst) return;
    let lo = 0;
    let hi = ranked.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      const m = ranked[mid];
      if (m.score > score || (m.score === score && keyOf(m.node) < keyOf(node))) lo = mid + 1;
      else hi = mid;
    }
    ranked.splice(lo, 0, { node, score });
    if (ranked.length > limit) ranked.pop();
    worst = ranked.length >= limit ? ranked[ranked.length - 1].score : -Infinity;
  };

  // Pass 1 — substring tiers. Skipped entirely for entries with no substring,
  // so fuzzy candidates are only considered when substring hits are scarce.
  let substringHits = 0;
  for (const e of entries) {
    if ((e.mask.lo & qMask.lo) !== qMask.lo || (e.mask.hi & qMask.hi) !== qMask.hi) continue;
    if (e.node.name === raw) { push(e.node, TIER.EXACT_CASE * 1000 + 100); substringHits++; continue; }
    if (e.lc === q) { push(e.node, TIER.EXACT_FOLD * 1000 + 100); substringHits++; continue; }
    const at = e.lc.indexOf(q);
    if (at >= 0) {
      substringHits++;
      // `at` indexes the folded string; length can differ from the original for
      // a few chars (İ, ligatures), so guard before probing the raw name.
      const boundary = isBoundary(e.lc, at) || (at < e.node.name.length && isBoundary(e.node.name, at)) ? 1 : 0;
      let tier;
      if (at === 0) tier = boundary ? TIER.PREFIX_WORD : TIER.PREFIX;
      else tier = boundary ? TIER.SUB_WORD : TIER.SUB;
      const score = tier * 1000 + quality({
        node: e.node, name: e.node.name, first: at, run: qLen, queryLen: qLen, fanIn: fanIn(keyOf(e.node)),
      });
      push(e.node, score);
    }
  }

  // Pass 2 — fuzzy tiers, only to fill a short result set. A typo'd query
  // should reach the near-miss; a query with plenty of literal hits should not
  // have its tail diluted with noise.
  let total = substringHits;
  if (substringHits < limit) {
    // A short query can only afford one edit: at 4 letters, distance 2 admits
    // unrelated words that happen to share the alphabet (`яско` ~ `условия`).
    // The budget grows with the query because a longer string carries more
    // signal per edit.
    const maxDist = qLen <= 4 ? 1 : qLen <= 7 ? 2 : 3;
    for (const e of entries) {
      if ((e.mask.lo & qMask.lo) !== qMask.lo || (e.mask.hi & qMask.hi) !== qMask.hi) continue;
      if (e.lc.indexOf(q) >= 0) continue; // already handled in pass 1
      const name = e.node.name;

      // Typo tier: the query is one or two edits away from a whole word. This
      // is what makes `САПОДД` find `САПОД` inside a 90-char Russian title —
      // measured against the title it is hopeless, measured against the word
      // it is one edit.
      const near = bestWordDistance(name, e.tokens, q, maxDist);
      if (near.dist <= maxDist) {
        total++;
        const closeness = 1 - near.dist / (maxDist + 1);
        const score = TIER.FUZZY * 1000 + 20 * closeness + quality({
          node: e.node, name, first: 0, run: 0, queryLen: qLen, fanIn: fanIn(keyOf(e.node)),
        });
        push(e.node, score);
        continue;
      }

      // Abbreviation tier: accept when the match is acronym-shaped (most
      // matched chars start words) or genuinely contiguous. Neither test alone
      // works: `яско` matches `влияние` contiguously (the trailing `ие`) but
      // starts mid-word, and an acronym necessarily spans many characters.
      const sub = subsequence(name, e.lc, q);
      if (!sub) continue;
      const acronym = sub.onBoundary >= qLen * ACRONYM_BOUNDARY_RATIO && isBoundary(name, sub.first);
      // The contiguous rule exists for code identifiers (`confg` ->
      // `c-o-n-f-i-g-table`), where a two-char adjacency is meaningful. In
      // dense-script prose (Cyrillic) almost any short query finds an adjacent
      // pair inside one word, so contiguity is only trusted for ASCII names.
      // Acronym shape needs no such restriction — it is scale-free.
      const contiguous = sub.run >= MIN_SUBSEQUENCE_RUN && isBoundary(name, sub.first) && e.ascii;
      if (!acronym && !contiguous) continue;
      total++;
      const score = TIER.FUZZY * 1000 + quality({
        node: e.node, name, first: sub.first, run: sub.run, queryLen: qLen, fanIn: fanIn(keyOf(e.node)),
      });
      push(e.node, score);
    }
  }

  const nodes = ranked.map((r) => r.node);
  return { nodes, total, truncated: total > nodes.length };
}

/** Build the search entry for a node; computed once per node at index time. */
export function makeEntry(node) {
  const name = String(node.name ?? '');
  const lc = name.toLowerCase();
  // `ascii` gates the contiguity rule in the fuzzy tier — see rankSymbols.
  let ascii = true;
  for (let i = 0; i < name.length; i++) {
    if (name.charCodeAt(i) > 127) { ascii = false; break; }
  }
  return { node, lc, ascii, mask: charMask(lc), tokens: tokenize(name).map((t) => t.toLowerCase()) };
}
