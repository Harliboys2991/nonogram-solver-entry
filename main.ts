// Nonogram solver for make.fun's "Build the best nonogram solver" bounty.
//
// Two engines, both deterministic (fixed work budgets, seeded PRNG, never the
// clock), so two runs on the same set write the same bytes:
//
// 1. Exact search. Every row and column clue is a small automaton (block index
//    x current run length). A forward/backward pass over a line finds every
//    cell value that occurs in some completion of that line; cells with only
//    one possible value are forced, and forcing cascades through a queue of
//    dirty lines. On top of that propagation sits a depth-first search with
//    lookahead probing: candidate cells are tried both ways, a side that
//    contradicts forces the other, and branching picks the cell whose two
//    probes force the most. Dense puzzles (the small tiers) collapse to a
//    handful of unknowns under propagation alone and are solved exactly.
//
// 2. Row-exact simulated annealing for the sparse large tiers, where line
//    propagation forces almost nothing. Each row is placed so it satisfies
//    its clue exactly; a move shifts or repositions one block inside its
//    row (the row stays exact, a few columns change). The cost is the
//    columns' total run-length mismatch against their clues, recomputed
//    only for the touched columns. A geometric cooling schedule over a
//    fixed step budget drives the cost down; cost zero is a grid
//    satisfying every clue.
//
// Instances are read from MAKEFUN_INPUT_DIR (default /input), answers written
// to MAKEFUN_OUTPUT_DIR (default /output) as <id>/solution.txt.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

interface Puzzle {
  w: number;
  h: number;
  rows: number[][];
  cols: number[][];
}

function readPuzzle(text: string): Puzzle {
  const lines = text.trim().split('\n');
  const [w, h] = lines[0]!.split(' ').map(Number) as [number, number];
  const clue = (s: string): number[] =>
    s.trim() === '0' ? [] : s.trim().split(' ').map(Number);
  return {
    w,
    h,
    rows: lines.slice(1, 1 + h).map(clue),
    cols: lines.slice(1 + h, 1 + h + w).map(clue),
  };
}

// ---------- line automaton ----------
interface Line {
  cells: Int32Array;
  clue: number[];
  states: number;
  onEmpty: Int16Array;
  onFilled: Int16Array;
  accept: Uint8Array;
  start: number;
}

function buildLine(cells: Int32Array, clue: number[]): Line {
  const index = new Map<string, number>();
  const blocks: number[] = [];
  const runs: number[] = [];
  for (let b = 0; b < clue.length; b++) {
    for (let r = 0; r <= clue[b]!; r++) {
      index.set(b + ',' + r, blocks.length);
      blocks.push(b);
      runs.push(r);
    }
  }
  index.set(clue.length + ',0', blocks.length);
  blocks.push(clue.length);
  runs.push(0);
  const states = blocks.length;
  const onEmpty = new Int16Array(states).fill(-1);
  const onFilled = new Int16Array(states).fill(-1);
  for (let s = 0; s < states; s++) {
    const b = blocks[s]!;
    const r = runs[s]!;
    if (r === 0) onEmpty[s] = s;
    else if (r === clue[b]) onEmpty[s] = index.get(b + 1 + ',0')!;
    if (b < clue.length && r < clue[b]!) onFilled[s] = index.get(b + ',' + (r + 1))!;
  }
  const accept = new Uint8Array(states);
  accept[index.get(clue.length + ',0')!] = 1;
  if (clue.length > 0) {
    accept[index.get(clue.length - 1 + ',' + clue[clue.length - 1])!] = 1;
  }
  return { cells, clue, states, onEmpty, onFilled, accept, start: index.get('0,0')! };
}

// ---------- exact solver ----------
const UNKNOWN = 0;
const FILLED = 1;
const EMPTY = 2;

class ExactSolver {
  grid: Int8Array;
  lines: Line[] = [];
  cellRow: Int32Array;
  cellCol: Int32Array;
  trail: number[] = [];
  work = 0; // line-DP cells processed, in thousands; the deterministic budget unit
  private fwd: Uint8Array;
  private bwd: Uint8Array;
  private queue: number[] = [];
  private inQueue: Uint8Array;

  constructor(p: Puzzle) {
    const { w, h } = p;
    this.grid = new Int8Array(w * h);
    for (let y = 0; y < h; y++) {
      const cells = new Int32Array(w);
      for (let x = 0; x < w; x++) cells[x] = y * w + x;
      this.lines.push(buildLine(cells, p.rows[y]!));
    }
    for (let x = 0; x < w; x++) {
      const cells = new Int32Array(h);
      for (let y = 0; y < h; y++) cells[y] = y * w + x;
      this.lines.push(buildLine(cells, p.cols[x]!));
    }
    this.cellRow = new Int32Array(w * h);
    this.cellCol = new Int32Array(w * h);
    for (let i = 0; i < w * h; i++) {
      this.cellRow[i] = Math.floor(i / w);
      this.cellCol[i] = h + (i % w);
    }
    const maxN = Math.max(w, h);
    const maxS = Math.max(...this.lines.map((l) => l.states));
    this.fwd = new Uint8Array((maxN + 1) * maxS);
    this.bwd = new Uint8Array((maxN + 1) * maxS);
    this.inQueue = new Uint8Array(this.lines.length);
  }

  unknownCount(): number {
    return this.grid.length - this.trail.length;
  }

  private assign(cell: number, value: number): void {
    this.grid[cell] = value;
    this.trail.push(cell);
  }

  undo(mark: number): void {
    while (this.trail.length > mark) this.grid[this.trail.pop()!] = UNKNOWN;
  }

  // Force every cell of one line that has a single possible value.
  // Returns false when the line has no completion at all.
  private solveLine(li: number, qTail: { n: number }): boolean {
    const line = this.lines[li]!;
    const n = line.cells.length;
    const S = line.states;
    const { fwd, bwd, grid } = this;
    this.work += (n * S) / 1000;
    fwd.fill(0, 0, (n + 1) * S);
    bwd.fill(0, 0, (n + 1) * S);
    fwd[line.start] = 1;
    for (let i = 0; i < n; i++) {
      const v = grid[line.cells[i]!]!;
      const base = i * S;
      const next = (i + 1) * S;
      for (let s = 0; s < S; s++) {
        if (!fwd[base + s]) continue;
        if (v !== FILLED) {
          const t = line.onEmpty[s]!;
          if (t >= 0) fwd[next + t] = 1;
        }
        if (v !== EMPTY) {
          const t = line.onFilled[s]!;
          if (t >= 0) fwd[next + t] = 1;
        }
      }
    }
    for (let s = 0; s < S; s++) if (line.accept[s]) bwd[n * S + s] = 1;
    for (let i = n - 1; i >= 0; i--) {
      const v = grid[line.cells[i]!]!;
      const base = i * S;
      const next = (i + 1) * S;
      for (let s = 0; s < S; s++) {
        let ok = 0;
        if (v !== FILLED) {
          const t = line.onEmpty[s]!;
          if (t >= 0 && bwd[next + t]) ok = 1;
        }
        if (!ok && v !== EMPTY) {
          const t = line.onFilled[s]!;
          if (t >= 0 && bwd[next + t]) ok = 1;
        }
        bwd[base + s] = ok;
      }
    }
    if (!bwd[line.start]) return false;
    for (let i = 0; i < n; i++) {
      const cell = line.cells[i]!;
      if (grid[cell] !== UNKNOWN) continue;
      let canEmpty = 0;
      let canFilled = 0;
      const base = i * S;
      const next = (i + 1) * S;
      for (let s = 0; s < S; s++) {
        if (!fwd[base + s] || !bwd[base + s]) continue;
        const te = line.onEmpty[s]!;
        if (te >= 0 && bwd[next + te]) canEmpty = 1;
        const tf = line.onFilled[s]!;
        if (tf >= 0 && bwd[next + tf]) canFilled = 1;
        if (canEmpty && canFilled) break;
      }
      if (!canEmpty && !canFilled) return false;
      if (canEmpty && canFilled) continue;
      this.assign(cell, canFilled ? FILLED : EMPTY);
      const other = this.cellRow[cell] === li ? this.cellCol[cell]! : this.cellRow[cell]!;
      if (!this.inQueue[other]) {
        this.inQueue[other] = 1;
        this.queue[qTail.n++] = other;
      }
    }
    return true;
  }

  // Propagate from the given dirty lines to a fixed point.
  propagate(initial: number[]): boolean {
    const qTail = { n: 0 };
    for (const li of initial) {
      if (!this.inQueue[li]) {
        this.inQueue[li] = 1;
        this.queue[qTail.n++] = li;
      }
    }
    let head = 0;
    let ok = true;
    while (head < qTail.n) {
      const li = this.queue[head++]!;
      this.inQueue[li] = 0;
      if (!this.solveLine(li, qTail)) {
        ok = false;
        break;
      }
    }
    while (head < qTail.n) this.inQueue[this.queue[head++]!] = 0;
    return ok;
  }

  // Try one value for a cell and propagate; report forced-cell count, or -1
  // on contradiction. Leaves the grid as it found it.
  private probe(cell: number, value: number): number {
    const mark = this.trail.length;
    this.assign(cell, value);
    const ok = this.propagate([this.cellRow[cell]!, this.cellCol[cell]!]);
    const forced = ok ? this.trail.length - mark : -1;
    this.undo(mark);
    return forced;
  }

  // Depth-first search with lookahead probing. `budget` caps this.work.
  search(budget: number): boolean {
    for (;;) {
      if (this.unknownCount() === 0) return true;
      if (this.work > budget) return false;
      const unknowns: number[] = [];
      for (let i = 0; i < this.grid.length; i++) {
        if (this.grid[i] === UNKNOWN) unknowns.push(i);
      }
      // Probe candidates when there are few enough; otherwise fall back to
      // the most constrained line's cell.
      let branchCell = -1;
      let branchFirst = FILLED;
      if (unknowns.length <= 90) {
        let bestScore = -1;
        let forcedCell = -1;
        let forcedValue = UNKNOWN;
        for (const cell of unknowns) {
          const fF = this.probe(cell, FILLED);
          if (fF < 0) {
            forcedCell = cell;
            forcedValue = EMPTY;
            break;
          }
          const fE = this.probe(cell, EMPTY);
          if (fE < 0) {
            forcedCell = cell;
            forcedValue = FILLED;
            break;
          }
          const score = Math.min(fF, fE) * 1024 + fF + fE;
          if (score > bestScore) {
            bestScore = score;
            branchCell = cell;
            branchFirst = fF >= fE ? FILLED : EMPTY;
          }
          if (this.work > budget) return false;
        }
        if (forcedCell >= 0) {
          const mark = this.trail.length;
          this.assign(forcedCell, forcedValue);
          if (!this.propagate([this.cellRow[forcedCell]!, this.cellCol[forcedCell]!])) {
            this.undo(mark);
            return false;
          }
          continue; // re-probe at the tightened node
        }
      } else {
        // Most constrained line first.
        let bestLine = -1;
        let bestUnknown = Infinity;
        for (let li = 0; li < this.lines.length; li++) {
          let u = 0;
          for (const cell of this.lines[li]!.cells) if (this.grid[cell] === UNKNOWN) u++;
          if (u > 0 && u < bestUnknown) {
            bestUnknown = u;
            bestLine = li;
          }
        }
        let bestPerp = Infinity;
        for (const cell of this.lines[bestLine]!.cells) {
          if (this.grid[cell] !== UNKNOWN) continue;
          const perp = this.cellRow[cell] === bestLine ? this.cellCol[cell]! : this.cellRow[cell]!;
          let u = 0;
          for (const c of this.lines[perp]!.cells) if (this.grid[c] === UNKNOWN) u++;
          if (u < bestPerp) {
            bestPerp = u;
            branchCell = cell;
          }
        }
      }
      if (branchCell < 0) return this.unknownCount() === 0;
      for (const value of [branchFirst, branchFirst === FILLED ? EMPTY : FILLED]) {
        const mark = this.trail.length;
        this.assign(branchCell, value);
        if (
          this.propagate([this.cellRow[branchCell]!, this.cellCol[branchCell]!]) &&
          this.search(budget)
        ) {
          return true;
        }
        this.undo(mark);
        if (this.work > budget) return false;
      }
      return false;
    }
  }
}

// ---------- row-exact simulated annealing ----------
function hashPuzzle(p: Puzzle): number {
  let hash = 2166136261 >>> 0;
  const mix = (n: number): void => {
    hash ^= n + 0x9e3779b9;
    hash = Math.imul(hash, 16777619) >>> 0;
  };
  mix(p.w);
  mix(p.h);
  for (const clue of [...p.rows, ...p.cols]) {
    mix(clue.length + 1);
    for (const n of clue) mix(n);
  }
  return hash >>> 0;
}

class Rng {
  private state: number;
  constructor(seed: number) {
    this.state = seed === 0 ? 0x2545f491 : seed >>> 0;
  }
  next(): number {
    let s = this.state;
    s ^= s << 13;
    s ^= s >>> 17;
    s ^= s << 5;
    this.state = s >>> 0;
    return this.state / 4294967296;
  }
  int(n: number): number {
    return Math.floor(this.next() * n);
  }
}

// Anneal a row-exact grid against the column clues. Returns the best grid
// found (Uint8Array of 0/1) and its column cost; cost 0 solves the puzzle.
function anneal(p: Puzzle, steps: number, seed: number): { grid: Uint8Array; cost: number } {
  const { w, h } = p;
  const rng = new Rng(seed);
  const grid = new Uint8Array(w * h);
  // block start/length per row, kept in step with the grid
  const blocks: [number, number][][] = [];
  for (let y = 0; y < h; y++) {
    const clue = p.rows[y]!;
    const filled = clue.reduce((a, b) => a + b, 0);
    let slack = w - filled - Math.max(0, clue.length - 1);
    const gaps = new Array<number>(clue.length + 1).fill(0);
    while (slack-- > 0) gaps[rng.int(gaps.length)]!++;
    const rowBlocks: [number, number][] = [];
    let x = gaps[0]!;
    clue.forEach((len, bi) => {
      rowBlocks.push([x, len]);
      for (let k = 0; k < len; k++) grid[y * w + x++] = 1;
      x += 1 + gaps[bi + 1]!;
    });
    blocks.push(rowBlocks);
  }
  const colPenalty = (x: number): number => {
    const clue = p.cols[x]!;
    let pen = 0;
    let idx = 0;
    let run = 0;
    for (let y = 0; y < h; y++) {
      if (grid[y * w + x]) run++;
      else if (run) {
        pen += Math.abs(run - (clue[idx] ?? 0));
        idx++;
        run = 0;
      }
    }
    if (run) {
      pen += Math.abs(run - (clue[idx] ?? 0));
      idx++;
    }
    for (; idx < clue.length; idx++) pen += clue[idx]!;
    return pen;
  };
  const colPen = new Int32Array(w);
  let cost = 0;
  for (let x = 0; x < w; x++) {
    colPen[x] = colPenalty(x);
    cost += colPen[x]!;
  }
  let best = cost;
  let bestGrid = grid.slice();
  const temp0 = 2.5;
  const temp1 = 0.02;
  for (let step = 0; step < steps && cost > 0; step++) {
    const temp = temp0 * Math.pow(temp1 / temp0, step / steps);
    const y = rng.int(h);
    const rowBlocks = blocks[y]!;
    if (rowBlocks.length === 0) continue;
    const bi = rng.int(rowBlocks.length);
    const [start, len] = rowBlocks[bi]!;
    // Move mix: mostly one-cell shifts, sometimes a longer jump, sometimes
    // a fresh placement of the block inside the span its neighbours allow.
    // Every move keeps the row clue exact.
    const kind = rng.next();
    let newStart: number;
    if (kind < 0.75) {
      newStart = start + (rng.next() < 0.5 ? -1 : 1);
    } else if (kind < 0.9) {
      newStart = start + (rng.next() < 0.5 ? -1 : 1) * (2 + rng.int(3));
    } else {
      const lo = bi === 0 ? 0 : rowBlocks[bi - 1]![0] + rowBlocks[bi - 1]![1] + 1;
      const hi = (bi === rowBlocks.length - 1 ? w : rowBlocks[bi + 1]![0] - 1) - len;
      if (hi <= lo) continue;
      newStart = lo + rng.int(hi - lo + 1);
    }
    if (newStart === start || newStart < 0 || newStart + len > w) continue;
    if (bi > 0 && newStart < rowBlocks[bi - 1]![0] + rowBlocks[bi - 1]![1] + 1) continue;
    if (bi < rowBlocks.length - 1 && newStart + len > rowBlocks[bi + 1]![0] - 1) continue;
    const changed: number[] = [];
    for (let x = Math.min(start, newStart); x < Math.max(start + len, newStart + len); x++) {
      const was = x >= start && x < start + len;
      const is = x >= newStart && x < newStart + len;
      if (was !== is) changed.push(x);
    }
    let oldSum = 0;
    for (const x of changed) oldSum += colPen[x]!;
    for (const x of changed) grid[y * w + x] ^= 1;
    let newSum = 0;
    const newPens = changed.map((x) => {
      const v = colPenalty(x);
      newSum += v;
      return v;
    });
    const delta = newSum - oldSum;
    if (delta <= 0 || rng.next() < Math.exp(-delta / temp)) {
      changed.forEach((x, i) => {
        colPen[x] = newPens[i]!;
      });
      cost += delta;
      rowBlocks[bi] = [newStart, len];
      if (cost < best) {
        best = cost;
        bestGrid = grid.slice();
      }
    } else {
      for (const x of changed) grid[y * w + x] ^= 1;
    }
  }
  return { grid: bestGrid, cost: best };
}

// ---------- driver ----------
function gridText(p: Puzzle, filled: (cell: number) => boolean): string {
  const rows: string[] = [];
  for (let y = 0; y < p.h; y++) {
    let row = '';
    for (let x = 0; x < p.w; x++) row += filled(y * p.w + x) ? '#' : '.';
    rows.push(row);
  }
  return rows.join('\n') + '\n';
}

function solveAll(puzzles: Puzzle[]): string[] {
  const answers: (string | null)[] = puzzles.map(() => null);
  const unsolved: number[] = [];
  // Pass 1: exact search on every puzzle. Propagation alone leaves the
  // dense tiers nearly finished; the sparse tiers still get a bounded
  // search, which sometimes collapses a medium puzzle outright.
  puzzles.forEach((p, i) => {
    const solver = new ExactSolver(p);
    const ok = solver.propagate(solver.lines.map((_, li) => li));
    const unknown = ok ? solver.unknownCount() : Infinity;
    // Work budget (thousands of DP cells), by unknown count after
    // propagation. Small counts finish far inside their budget.
    const budget =
      unknown <= 160 ? 120000 : unknown <= 420 ? 90000 : 120000;
    if (ok && budget > 0 && solver.search(solver.work + budget)) {
      answers[i] = gridText(p, (cell) => solver.grid[cell] === FILLED);
    } else {
      unsolved.push(i);
      // Keep the propagated partial grid as a fallback answer.
      answers[i] = gridText(p, (cell) => solver.grid[cell] === FILLED);
    }
  });
  // Pass 2: anneal the rest, splitting a fixed step budget evenly so the
  // whole set stays well inside the wall budget on one core.
  if (unsolved.length > 0) {
    const totalSteps = 12000000;
    unsolved.forEach((i) => {
      const p = puzzles[i]!;
      const steps = Math.max(400000, Math.floor(totalSteps / unsolved.length));
      const { grid } = anneal(p, steps, hashPuzzle(p));
      answers[i] = gridText(p, (cell) => grid[cell] === 1);
    });
  }
  return answers as string[];
}

const inputDir = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const outputDir = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
const ids = readdirSync(inputDir).sort();
const puzzles = ids.map((id) => readPuzzle(readFileSync(join(inputDir, id, 'puzzle.txt'), 'utf8')));
const answers = solveAll(puzzles);
ids.forEach((id, i) => {
  mkdirSync(join(outputDir, id), { recursive: true });
  writeFileSync(join(outputDir, id, 'solution.txt'), answers[i]!);
});
