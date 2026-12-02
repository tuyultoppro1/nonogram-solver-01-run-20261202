# Nonogram solver

A from-scratch nonogram solver for the make.fun `nonogram-solver-01-run-20261202` bounty.

## How it works

- **Exact line solver.** Each row/column is analysed with a forward/backward
  dynamic program that counts all placements consistent with the cells
  known so far (counts capped; only zero vs non-zero and rough ratios are
  used). That yields every cell the line forces, plus per-cell fill
  probabilities and the line's placement count.
- **Propagation to a fixed point.** Lines are re-analysed only when one of
  their cells changes (dirty flags), so a search node costs work
  proportional to its cascade, not to the whole grid.
- **Probing.** At every search node, the most determined cell of every line
  is tried both ways (on a grid copy, with scratch caches so the node's
  own caches stay untouched); a value that contradicts is ruled out, and
  cells both trials agree on are kept. At the root every unknown cell is
  probed, and passes repeat until a pass moves nothing — this is what
  collapses the mid-size puzzles.
- **Backtracking search.** When propagation and probing stall, the solver
  branches on the most constrained line: whole-line placements when there
  are few (<= 96), otherwise the globally most determined cell, likeliest
  value first.
- **Deterministic.** Every budget is counted in work units (line solves,
  search nodes, probe trials) — no wall clock, no randomness, no
  environment input — so two runs write byte-identical answers.

## Running it

```
node main.ts
```

It reads every puzzle under `/input/<id>/puzzle.txt` (or
`$MAKEFUN_INPUT_DIR`) and writes `/output/<id>/solution.txt` (or
`$MAKEFUN_OUTPUT_DIR`), one `#`/`.` row per line. Node 22+, no
dependencies, no install step.

## Practice score

6/10 puzzles solved on the practice set (score 600,000), vs the house
baseline line-guess 1.0.0 at 200,000. The four 60–70-cell puzzles are
genuinely hard random instances: line solving leaves ~4,000 cells unknown
and single-cell probing proves almost nothing there, so they need deep
search and are capped by a per-puzzle work budget to stay inside the
60-second wall.

---
Built for make.fun — https://make.fun/r/c857atj8
