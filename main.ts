// Nonogram solver: exact line DP (forward/backward placement counting) +
// constraint propagation to a fixed point, probing, and depth-first search
// branching on the most constrained line (whole placements when few, else
// the most determined cell). Written from scratch for this bounty.
//
// Design notes:
// - Propagation is incremental: a search node only re-analyses lines whose
//   cells changed (dirty flags), and per-line caches (placement totals,
//   per-cell fill counts, most-determined cell) stay valid for unchanged
//   lines. Probing trials propagate on a grid copy and write their caches
//   into scratch space, so they never disturb the node's caches.
// - A node's caches are only read before it branches, never after a child
//   returns, so no cache restore is needed on backtrack; only the unknown
//   counts are saved and restored around a child or a trial.
// - Deterministic: every budget is counted in work units (line solves /
//   search nodes / probe trials), never wall-clock time, no randomness, no
//   environment input. Two runs write identical bytes.
// - One run answers every puzzle under the input dir and writes
//   solution.txt per puzzle (unknown cells of an unsolved puzzle are
//   written '.').
//
// Usage (as the harness runs it): node main.ts, with /input and /output,
// or MAKEFUN_INPUT_DIR / MAKEFUN_OUTPUT_DIR for local runs.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const UNKNOWN = 0;
const FILLED = 1;
const EMPTY = 2;

// Placement counts are capped: only zero vs non-zero and rough ratios matter.
const CAP = 1e12;
// Branch over whole-line placements when the line has at most this many.
const PLACEMENT_BRANCH_MAX = 96;
// How deep probing is applied. Deep nodes probe little: probing there is
const PROBE_MAX_DEPTH = 2;
// Only probe when the most constrained line has at most this many
// placements (probing a wide-open line proves almost nothing).
const PROBE_TOTAL_MAX = 1e9;
// Max probing trials (cell x value) spent at one search node.
const PROBE_TRIALS_PER_NODE = 200;
// Max cells probed in one probing pass (most determined first).
const PROBE_CELLS_PER_PASS = 64;

type Status = 'solved' | 'stuck' | 'contradiction' | 'abort';

function parsePuzzle(text: string): { width: number; height: number; rows: number[][]; cols: number[][] } {
  const lines = text.trim().split('\n');
  const [width, height] = lines[0]!.split(' ').map(Number);
  const clue = (l: string): number[] => (l.trim() === '0' ? [] : l.trim().split(/\s+/).map(Number));
  return {
    width: width!,
    height: height!,
    rows: lines.slice(1, 1 + height!).map(clue),
    cols: lines.slice(1 + height!, 1 + height! + width!).map(clue),
  };
}

class Solver {
  width: number;
  height: number;
  rowClues: number[][];
  colClues: number[][];
  // Cached per-line analysis, valid for the current grid once propagate()
  // has run to a fixed point (lines whose cells changed get re-analysed).
  rowTotal: Float64Array;
  colTotal: Float64Array;
  rowFill: Float64Array[];
  colFill: Float64Array[];
  rowBest: Float64Array; // max |p - 0.5| over the line's unknown cells
  colBest: Float64Array;
  rowBestCell: Int32Array; // cell position within the line
  colBestCell: Int32Array;
  rowBestFilled: Uint8Array; // guess this value first for the best cell
  colBestFilled: Uint8Array;
  rowUnk: Int32Array;
  colUnk: Int32Array;
  totalUnk: number;
  // Scratch, reused across all line analyses (single-threaded, sequential).
  fwd: Float64Array;
  bwd: Float64Array;
  pf: Int32Array;
  pe: Int32Array;
  diff: Float64Array;
  out: Int8Array;
  rowDirty: Uint8Array;
  colDirty: Uint8Array;
  colBuf: Int8Array;
  scratchFill: Float64Array; // fill counts for probing trials (discarded)
  lastBestCell: number;
  lastBestScore: number;
  lastBestFilled: boolean;
  // Work accounting (deterministic budgets).
  work: number;
  workBudget: number;
  nodes: number;
  nodeBudget: number;
  aborted: boolean;
  solution: Int8Array | null;
  probeTrials: number;

  constructor(puzzle: { width: number; height: number; rows: number[][]; cols: number[][] }) {
    this.width = puzzle.width;
    this.height = puzzle.height;
    this.rowClues = puzzle.rows;
    this.colClues = puzzle.cols;
    const W = this.width;
    const H = this.height;
    this.rowTotal = new Float64Array(H);
    this.colTotal = new Float64Array(W);
    this.rowFill = Array.from({ length: H }, () => new Float64Array(W));
    this.colFill = Array.from({ length: W }, () => new Float64Array(H));
    this.rowBest = new Float64Array(H);
    this.colBest = new Float64Array(W);
    this.rowBestCell = new Int32Array(H).fill(-1);
    this.colBestCell = new Int32Array(W).fill(-1);
    this.rowBestFilled = new Uint8Array(H);
    this.colBestFilled = new Uint8Array(W);
    this.rowUnk = new Int32Array(H);
    this.colUnk = new Int32Array(W);
    this.totalUnk = 0;
    let maxK = 0;
    const maxL = Math.max(W, H);
    for (const c of puzzle.rows) maxK = Math.max(maxK, c.length);
    for (const c of puzzle.cols) maxK = Math.max(maxK, c.length);
    const cells = (maxK + 1) * (maxL + 1);
    this.fwd = new Float64Array(cells);
    this.bwd = new Float64Array(cells);
    this.pf = new Int32Array(maxL + 1);
    this.pe = new Int32Array(maxL + 1);
    this.diff = new Float64Array(maxL + 1);
    this.out = new Int8Array(maxL);
    this.rowDirty = new Uint8Array(H);
    this.colDirty = new Uint8Array(W);
    this.colBuf = new Int8Array(H);
    this.scratchFill = new Float64Array(maxL);
    this.lastBestCell = -1;
    this.lastBestScore = -1;
    this.lastBestFilled = true;
    this.work = 0;
    this.workBudget = 0;
    this.nodes = 0;
    this.nodeBudget = 0;
    this.aborted = false;
    this.solution = null;
    this.probeTrials = 0;
  }

  /**
   * Analyse one line exactly. `cells` holds UNKNOWN/FILLED/EMPTY, `clue` the
   * block lengths. Returns the number of consistent placements (capped at
   * CAP), or -1 when no placement fits. `fill` receives, per cell, how many
   * placements fill it (capped); `this.out` receives the forced value per
   * cell (UNKNOWN when both values occur). Also records the line's most
   * determined unknown cell in lastBest*.
   */
  analyzeLine(cells: Int8Array, clue: number[], L: number, fill: Float64Array): number {
    const k = clue.length;
    const stride = L + 1;
    const fwd = this.fwd;
    const bwd = this.bwd;
    const pf = this.pf;
    const pe = this.pe;
    pf[0] = 0;
    pe[0] = 0;
    for (let i = 0; i < L; i++) {
      pf[i + 1] = pf[i] + (cells[i] === FILLED ? 1 : 0);
      pe[i + 1] = pe[i] + (cells[i] === EMPTY ? 1 : 0);
    }
    const noFilled = (a: number, b: number): boolean => pf[b] - pf[a] === 0;
    const noEmpty = (a: number, b: number): boolean => pe[b] - pe[a] === 0;
    // fwd[j][i]: ways to place the first j blocks in the first i cells.
    // Only the boundary entries need zeroing; every other entry is written
    // by the loops below (fwd[0][*] and fwd[j][1..L], bwd[k][*] and
    // bwd[j][0..L-1]).
    for (let j = 1; j <= k; j++) fwd[j * stride] = 0;
    for (let j = 0; j < k; j++) bwd[j * stride + L] = 0;
    for (let i = 0; i <= L; i++) fwd[i] = noFilled(0, i) ? 1 : 0;
    for (let j = 1; j <= k; j++) {
      const len = clue[j - 1]!;
      const base = j * stride;
      const prev = (j - 1) * stride;
      for (let i = 1; i <= L; i++) {
        let v = cells[i - 1] !== FILLED ? fwd[base + i - 1] : 0;
        const s = i - len;
        if (s >= 0 && noEmpty(s, i)) {
          const left = j === 1 ? fwd[s] : s >= 1 && cells[s - 1] !== FILLED ? fwd[prev + s - 1] : 0;
          v += left;
        }
        fwd[base + i] = v >= CAP ? CAP : v;
      }
    }
    const total = fwd[k * stride + L];
    if (total === 0) return -1;
    // bwd[j][i]: ways to place blocks j..k-1 in cells [i, L).
    for (let i = 0; i <= L; i++) bwd[k * stride + i] = noFilled(i, L) ? 1 : 0;
    for (let j = k - 1; j >= 0; j--) {
      const len = clue[j]!;
      const base = j * stride;
      const next = (j + 1) * stride;
      for (let i = L - 1; i >= 0; i--) {
        let v = cells[i] !== FILLED ? bwd[base + i + 1] : 0;
        const e = i + len;
        if (e <= L && noEmpty(i, e)) {
          const right = j === k - 1 ? bwd[k * stride + e] : e < L && cells[e] !== FILLED ? bwd[next + e + 1] : 0;
          v += right;
        }
        bwd[base + i] = v >= CAP ? CAP : v;
      }
    }
    // Per-cell fill counts via a difference array over block placements.
    const diff = this.diff;
    diff.fill(0, 0, L + 1);
    for (let j = 0; j < k; j++) {
      const len = clue[j]!;
      const fbase = j * stride;
      const bbase = (j + 1) * stride;
      for (let s = 0; s + len <= L; s++) {
        if (!noEmpty(s, s + len)) continue;
        const left = j === 0 ? (noFilled(0, s) ? 1 : 0) : s >= 1 && cells[s - 1] !== FILLED ? fwd[fbase + s - 1] : 0;
        if (left === 0) continue;
        const e = s + len;
        const right =
          j === k - 1 ? (noFilled(e, L) ? 1 : 0) : e < L && cells[e] !== FILLED ? bwd[bbase + e + 1] : 0;
        if (right === 0) continue;
        let w = left * right;
        if (w >= CAP) w = CAP;
        diff[s] += w;
        diff[e] -= w;
      }
    }
    const out = this.out;
    let run = 0;
    let bestCell = -1;
    let bestScore = -1;
    let bestFilled = true;
    for (let c = 0; c < L; c++) {
      run += diff[c];
      const f = run >= CAP ? CAP : run;
      fill[c] = f;
      if (cells[c] === FILLED) {
        out[c] = FILLED;
        continue;
      }
      if (cells[c] === EMPTY) {
        out[c] = EMPTY;
        continue;
      }
      // A cell can be empty iff some split of the blocks leaves it out.
      let canEmpty = false;
      for (let j = 0; j <= k; j++) {
        if (fwd[j * stride + c] > 0 && bwd[j * stride + c + 1] > 0) {
          canEmpty = true;
          break;
        }
      }
      if (f === 0 && !canEmpty) return -1;
      out[c] = f === 0 ? EMPTY : !canEmpty ? FILLED : UNKNOWN;
      if (out[c] === UNKNOWN) {
        const p = f / total;
        const score = Math.abs(p - 0.5);
        if (score > bestScore) {
          bestScore = score;
          bestCell = c;
          bestFilled = p >= 0.5;
        }
      }
    }
    this.lastBestCell = bestCell;
    this.lastBestScore = bestScore;
    this.lastBestFilled = bestFilled;
    return total;
  }

  /**
   * Set one cell of `grid` (which must hold UNKNOWN there), updating the
   * unknown counts and the dirty flags.
   */
  setCell(grid: Int8Array, cell: number, v: number, dirtyRow: boolean, dirtyCol: boolean): void {
    grid[cell] = v;
    const y = (cell / this.width) | 0;
    const x = cell % this.width;
    if (dirtyRow) this.rowDirty[y] = 1;
    if (dirtyCol) this.colDirty[x] = 1;
    this.rowUnk[y]--;
    this.colUnk[x]--;
    this.totalUnk--;
  }

  /** Store one analysed row's cache entries. */
  storeRow(y: number, total: number): void {
    this.rowTotal[y] = total;
    this.rowBest[y] = this.lastBestScore;
    this.rowBestCell[y] = this.lastBestCell;
    this.rowBestFilled[y] = this.lastBestFilled ? 1 : 0;
  }

  /** Store one analysed column's cache entries. */
  storeCol(x: number, total: number): void {
    this.colTotal[x] = total;
    this.colBest[x] = this.lastBestScore;
    this.colBestCell[x] = this.lastBestCell;
    this.colBestFilled[x] = this.lastBestFilled ? 1 : 0;
  }

  /**
   * Line solving to a fixed point, in place. Only lines flagged dirty are
   * (re-)analysed; the unknown counts and per-line caches are maintained.
   * The caller must have seeded the dirty flags for every line whose cache
   * is stale for `grid`, and the unknown counts must describe `grid`.
   * With storeCaches false (probing trials) the analysis results are
   * written to scratch space and discarded, so the node's caches stay
   * untouched.
   */
  propagate(grid: Int8Array, storeCaches: boolean): Status {
    const W = this.width;
    const H = this.height;
    for (let changed = true; changed; ) {
      changed = false;
      for (let y = 0; y < H; y++) {
        if (!this.rowDirty[y]) continue;
        this.rowDirty[y] = 0;
        if (++this.work > this.workBudget) {
          this.aborted = true;
          return 'abort';
        }
        const total = this.analyzeLine(
          grid.subarray(y * W, (y + 1) * W),
          this.rowClues[y]!,
          W,
          storeCaches ? this.rowFill[y]! : this.scratchFill,
        );
        if (total < 0) return 'contradiction';
        if (storeCaches) this.storeRow(y, total);
        const out = this.out;
        for (let x = 0; x < W; x++) {
          const v = out[x]!;
          if (v !== UNKNOWN && grid[y * W + x] === UNKNOWN) {
            this.setCell(grid, y * W + x, v, false, true);
            changed = true;
          }
        }
      }
      for (let x = 0; x < W; x++) {
        if (!this.colDirty[x]) continue;
        this.colDirty[x] = 0;
        const buf = this.colBuf;
        for (let y = 0; y < H; y++) buf[y] = grid[y * W + x]!;
        if (++this.work > this.workBudget) {
          this.aborted = true;
          return 'abort';
        }
        const total = this.analyzeLine(
          buf,
          this.colClues[x]!,
          H,
          storeCaches ? this.colFill[x]! : this.scratchFill,
        );
        if (total < 0) return 'contradiction';
        if (storeCaches) this.storeCol(x, total);
        const out = this.out;
        for (let y = 0; y < H; y++) {
          const v = out[y]!;
          if (v !== UNKNOWN && grid[y * W + x] === UNKNOWN) {
            this.setCell(grid, y * W + x, v, true, false);
            changed = true;
          }
        }
      }
    }
    return this.totalUnk === 0 ? 'solved' : 'stuck';
  }

  /** Enumerate a line's consistent placements (block start positions). */
  enumPlacements(cells: Int8Array, clue: number[], L: number, limit: number): number[][] {
    const out: number[][] = [];
    const starts: number[] = new Array(clue.length).fill(0);
    const pe = this.pe;
    pe[0] = 0;
    for (let i = 0; i < L; i++) pe[i + 1] = pe[i] + (cells[i] === EMPTY ? 1 : 0);
    const noEmpty = (a: number, b: number): boolean => pe[b] - pe[a] === 0;
    const pf = this.pf;
    pf[0] = 0;
    for (let i = 0; i < L; i++) pf[i + 1] = pf[i] + (cells[i] === FILLED ? 1 : 0);
    const noFilled = (a: number, b: number): boolean => pf[b] - pf[a] === 0;
    const rec = (j: number, prevEnd: number): void => {
      if (out.length > limit) return;
      if (j === clue.length) {
        if (noFilled(prevEnd, L)) out.push(starts.slice());
        return;
      }
      const len = clue[j]!;
      const minS = j === 0 ? 0 : prevEnd + 1;
      for (let s = minS; s + len <= L; s++) {
        if (out.length > limit) return;
        if (!noEmpty(s, s + len)) continue;
        // The gap before this block must hold no filled cell; a larger s
        // keeps that cell in the gap, so no later start can fix it.
        if (j === 0 ? !noFilled(0, s) : !noFilled(prevEnd, s)) break;
        // The tail after the last block must hold no filled cell; a larger
        // s may cover such a cell with the block, so only skip this s.
        if (j === clue.length - 1 && !noFilled(s + len, L)) continue;
        starts[j] = s;
        rec(j + 1, s + len);
      }
    };
    rec(0, 0);
    return out;
  }

  /** Most constrained line (fewest placements) with unknown cells, or null. */
  minTotalLine(): { isRow: boolean; idx: number; total: number } | null {
    const H = this.height;
    const W = this.width;
    let best: { isRow: boolean; idx: number; total: number } | null = null;
    for (let y = 0; y < H; y++) {
      if (this.rowUnk[y] > 0 && (best === null || this.rowTotal[y]! < best.total)) {
        best = { isRow: true, idx: y, total: this.rowTotal[y]! };
      }
    }
    for (let x = 0; x < W; x++) {
      if (this.colUnk[x] > 0 && (best === null || this.colTotal[x]! < best.total)) {
        best = { isRow: false, idx: x, total: this.colTotal[x]! };
      }
    }
    return best;
  }

  /**
   * Save the unknown counts and the dirty flags (to restore after a child
   * or a trial). The flags matter: a trial's propagation consumes the
   * flags the main grid's pending sets left behind, and restoring them
   * keeps those sets' cascades from being silently dropped.
   */
  saveCounts(): { ru: Int32Array; cu: Int32Array; tu: number; rd: Uint8Array; cd: Uint8Array } {
    return {
      ru: this.rowUnk.slice(),
      cu: this.colUnk.slice(),
      tu: this.totalUnk,
      rd: this.rowDirty.slice(),
      cd: this.colDirty.slice(),
    };
  }

  restoreCounts(saved: { ru: Int32Array; cu: Int32Array; tu: number; rd: Uint8Array; cd: Uint8Array }): void {
    this.rowUnk.set(saved.ru);
    this.colUnk.set(saved.cu);
    this.totalUnk = saved.tu;
    this.rowDirty.set(saved.rd);
    this.colDirty.set(saved.cd);
  }

  /**
   * One probing pass over the most constrained line's most determined
   * unknown cells: try each cell both ways with propagation; a contradicting
   * value is ruled out, agreements between both trials are kept. Returns
   * 'solved' when a trial solves the puzzle, 'changed' when cells were
   * forced, 'stuck' when the pass moved nothing, 'contradiction' / 'abort'
   * otherwise.
   */
  probePass(grid: Int8Array, depth: number): Status {
    const W = this.width;
    const H = this.height;
    const line = this.minTotalLine();
    if (line === null || line.total > PROBE_TOTAL_MAX) return 'stuck';
    // Probe candidates. At the root, every unknown cell in row-major
    // order: a single assumption can cascade through many lines, and only
    // probing widely collapses a puzzle (probing just the most determined
    // cells leaves most of the collapse on the table). Deeper, the most
    // determined cell of every line (one per row and column), most
    // determined first.
    let candidates: number[];
    if (depth === 0) {
      candidates = [];
      for (let i = 0; i < grid.length; i++) if (grid[i] === UNKNOWN) candidates.push(i);
    } else {
      const scored: { cell: number; score: number }[] = [];
      const seen = new Uint8Array(W * H);
      for (let y = 0; y < H; y++) {
        if (this.rowUnk[y] > 0 && this.rowBestCell[y]! >= 0) {
          const cell = y * W + this.rowBestCell[y]!;
          if (!seen[cell]) {
            seen[cell] = 1;
            scored.push({ cell, score: this.rowBest[y]! });
          }
        }
      }
      for (let x = 0; x < W; x++) {
        if (this.colUnk[x] > 0 && this.colBestCell[x]! >= 0) {
          const cell = this.colBestCell[x]! * W + x;
          if (!seen[cell]) {
            seen[cell] = 1;
            scored.push({ cell, score: this.colBest[x]! });
          }
        }
      }
      scored.sort((a, b) => b.score - a.score);
      candidates = scored.map((s) => s.cell);
    }
    let changed = false;
    const cellsPerPass = depth === 0 ? candidates.length : PROBE_CELLS_PER_PASS;
    const trialBudget = depth === 0 ? 20000 : PROBE_TRIALS_PER_NODE;
    for (let n = 0; n < candidates.length && n < cellsPerPass; n++) {
      if (this.probeTrials >= trialBudget || this.aborted) break;
      const cell = candidates[n]!;
      if (grid[cell] !== UNKNOWN) continue;
      const saved = this.saveCounts();
      let gFill: Int8Array | null = null;
      let sFill: Status = 'stuck';
      let gEmpty: Int8Array | null = null;
      let sEmpty: Status = 'stuck';
      this.probeTrials++;
      gFill = grid.slice();
      this.setCell(gFill, cell, FILLED, true, true);
      sFill = this.propagate(gFill, false);
      this.restoreCounts(saved);
      if (sFill === 'solved') {
        this.solution = gFill;
        return 'solved';
      }
      if (sFill === 'abort') return 'abort';
      this.probeTrials++;
      gEmpty = grid.slice();
      this.setCell(gEmpty, cell, EMPTY, true, true);
      sEmpty = this.propagate(gEmpty, false);
      this.restoreCounts(saved);
      if (sEmpty === 'solved') {
        this.solution = gEmpty;
        return 'solved';
      }
      if (sEmpty === 'abort') return 'abort';
      if (sFill === 'contradiction' && sEmpty === 'contradiction') return 'contradiction';
      if (sFill === 'contradiction') {
        this.setCell(grid, cell, EMPTY, true, true);
      } else if (sEmpty === 'contradiction') {
        this.setCell(grid, cell, FILLED, true, true);
      } else {
        // Both trials stuck: keep the cells they agree on.
        for (let i = 0; i < grid.length; i++) {
          if (grid[i] === UNKNOWN && gFill[i] !== UNKNOWN && gFill[i] === gEmpty[i]) {
            this.setCell(grid, i, gFill[i]!, true, true);
          }
        }
      }
      // Absorb the cascade at once: propagate the main grid to its
      // fixpoint before the next candidate, so later trials build on the
      // collapsed grid instead of re-discovering the same cascade.
      const st = this.propagate(grid, true);
      if (st === 'solved') {
        this.solution = grid.slice();
        return 'solved';
      }
      if (st === 'contradiction') return 'contradiction';
      if (st === 'abort') return 'abort';
      changed = true;
    }
    return changed ? 'changed' : 'stuck';
  }

  /** Depth-first search from `grid` (mutated in place on the way down). */
  dfs(grid: Int8Array, depth: number): boolean {
    if (++this.nodes > this.nodeBudget || this.aborted) {
      this.aborted = true;
      return false;
    }
    if (depth > 4000) {
      this.aborted = true;
      return false;
    }
    let probePasses = 0;
    for (;;) {
      const st = this.propagate(grid, true);
      if (st === 'solved') {
        this.solution = grid.slice();
        return true;
      }
      if (st !== 'stuck') return false;
      if (depth <= PROBE_MAX_DEPTH && probePasses < 16) {
        const unkBefore = this.totalUnk;
        probePasses++;
        this.probeTrials = 0;
        const pr = this.probePass(grid, depth);
        if (pr === 'solved') return true;
        if (pr === 'abort' || pr === 'contradiction') return false;
        if (pr === 'changed') {
          // Stop probing when a pass barely moves: its cost is no longer
          // repaid, and the remaining work is better spent on search.
          // (Collapsing puzzles reduce by hundreds per pass, so they keep
          // going; stalling ones stop after a pass or two.)
          const reduced = unkBefore - this.totalUnk;
          if (reduced < Math.max(5, unkBefore * 0.005)) break;
          continue;
        }
      }
      break;
    }
    if (this.aborted) return false;

    const W = this.width;
    const H = this.height;
    const line = this.minTotalLine();
    if (line !== null && line.total <= PLACEMENT_BRANCH_MAX) {
      // Branch over whole-line placements.
      const cells = new Int8Array(line.isRow ? W : H);
      const clue = line.isRow ? this.rowClues[line.idx]! : this.colClues[line.idx]!;
      const L = cells.length;
      if (line.isRow) {
        for (let x = 0; x < W; x++) cells[x] = grid[line.idx * W + x]!;
      } else {
        for (let y = 0; y < H; y++) cells[y] = grid[y * W + line.idx]!;
      }
      const placements = this.enumPlacements(cells, clue, L, PLACEMENT_BRANCH_MAX);
      if (placements.length > 0 && placements.length <= PLACEMENT_BRANCH_MAX) {
        for (const starts of placements) {
          const saved = this.saveCounts();
          const g = grid.slice();
          const vals = new Int8Array(L).fill(EMPTY);
          for (let j = 0; j < clue.length; j++) {
            const s = starts[j]!;
            for (let c = s; c < s + clue[j]!; c++) vals[c] = FILLED;
          }
          if (line.isRow) {
            for (let x = 0; x < W; x++) {
              const cell = line.idx * W + x;
              if (g[cell] === UNKNOWN) this.setCell(g, cell, vals[x]!, true, true);
            }
          } else {
            for (let y = 0; y < H; y++) {
              const cell = y * W + line.idx;
              if (g[cell] === UNKNOWN) this.setCell(g, cell, vals[y]!, true, true);
            }
          }
          const ok = this.dfs(g, depth + 1);
          this.restoreCounts(saved);
          if (ok) return true;
          if (this.aborted) return false;
        }
        return false;
      }
      // Too many placements to enumerate: fall through to cell branching.
    }

    // Branch on the globally most determined unknown cell.
    let bestCell = -1;
    let bestScore = -1;
    let bestFilled = true;
    for (let y = 0; y < H; y++) {
      if (this.rowUnk[y] > 0 && this.rowBest[y]! > bestScore) {
        bestScore = this.rowBest[y]!;
        bestCell = y * W + this.rowBestCell[y]!;
        bestFilled = this.rowBestFilled[y] === 1;
      }
    }
    for (let x = 0; x < W; x++) {
      if (this.colUnk[x] > 0 && this.colBest[x]! > bestScore) {
        bestScore = this.colBest[x]!;
        bestCell = this.colBestCell[x]! * W + x;
        bestFilled = this.colBestFilled[x] === 1;
      }
    }
    if (bestCell < 0) return false;
    const order = bestFilled ? [FILLED, EMPTY] : [EMPTY, FILLED];
    for (const v of order) {
      const saved = this.saveCounts();
      const g = grid.slice();
      this.setCell(g, bestCell, v, true, true);
      const ok = this.dfs(g, depth + 1);
      this.restoreCounts(saved);
      if (ok) return true;
      if (this.aborted) return false;
    }
    return false;
  }

  /** Solve one puzzle; returns the grid (unknowns left as UNKNOWN). */
  solve(workBudget: number, nodeBudget: number): Int8Array {
    this.workBudget = workBudget;
    this.nodeBudget = nodeBudget;
    this.work = 0;
    this.nodes = 0;
    this.aborted = false;
    this.solution = null;
    const W = this.width;
    const H = this.height;
    const grid = new Int8Array(W * H);
    this.totalUnk = 0;
    for (let y = 0; y < H; y++) {
      this.rowUnk[y] = W;
      this.totalUnk += W;
    }
    for (let x = 0; x < W; x++) this.colUnk[x] = H;
    this.rowDirty.fill(1);
    this.colDirty.fill(1);
    this.dfs(grid, 0);
    const solved = this.solution !== null;
    const work = this.work;
    const nodes = this.nodes;
    const aborted = this.aborted;
    if (solved) return this.solution!;
    // Best-effort answer: a fresh line-solve of the empty grid.
    const g = new Int8Array(W * H);
    this.work = 0;
    this.aborted = false;
    this.totalUnk = 0;
    for (let y = 0; y < H; y++) {
      this.rowUnk[y] = W;
      this.totalUnk += W;
    }
    for (let x = 0; x < W; x++) this.colUnk[x] = H;
    this.rowDirty.fill(1);
    this.colDirty.fill(1);
    this.propagate(g, true);
    this.work = work;
    this.nodes = nodes;
    this.aborted = aborted;
    return g;
  }
}

function gridText(grid: Int8Array, W: number, H: number): string {
  const lines: string[] = [];
  for (let y = 0; y < H; y++) {
    let s = '';
    for (let x = 0; x < W; x++) s += grid[y * W + x] === FILLED ? '#' : '.';
    lines.push(s);
  }
  return lines.join('\n') + '\n';
}

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

const ids = readdirSync(I).sort();
for (const id of ids) {
  const puzzle = parsePuzzle(readFileSync(join(I, id, 'puzzle.txt'), 'utf8'));
  const solver = new Solver(puzzle);
  // Work budgets scale with puzzle size (deterministic, no clock), with
  // caps so an unsolvable puzzle cannot eat the whole 60 s wall: the
  // four 60-70-cell puzzles do not solve even at millions of work units,
  // and a mid-size puzzle that solves does so within ~75k work units
  // (practice i005: 74,763), so the caps keep the total wall near 20 s
  // on one core with ample headroom for a slower server sandbox.
  const cells = puzzle.width * puzzle.height;
  const workBudget = cells > 2500 ? 80000 : Math.min(60000 + 120 * cells, 120000);
  const nodeBudget = 20000 + 8 * cells;
  let grid: Int8Array;
  let solved = false;
  try {
    grid = solver.solve(workBudget, nodeBudget);
    solved = solver.solution !== null;
  } catch (e) {
    console.error(`${id}: solver error, writing empty grid: ${e}`);
    grid = new Int8Array(cells);
  }
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'solution.txt'), gridText(grid, puzzle.width, puzzle.height));
  console.error(
    `${id}: ${puzzle.width}x${puzzle.height} ${solved ? 'SOLVED' : 'unsolved'} work=${solver.work} nodes=${solver.nodes} aborted=${solver.aborted}`,
  );
}
