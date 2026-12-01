# Rubik's Cube Solver V17

[![make.fun](https://make.fun/badge/rubiks-cube-solver-01-run-20261129.svg)](https://make.fun/bounty/rubiks-cube-solver-01-run-20261129)
[![rank](https://make.fun/badge/rubiks-cube-solver-01-run-20261129/yappp4/rubiks-cube-solver-01-run-20261129-yapp/rank.svg)](https://make.fun/bounty/rubiks-cube-solver-01-run-20261129)
[![reward](https://make.fun/badge/rubiks-cube-solver-01-run-20261129/yappp4/rubiks-cube-solver-01-run-20261129-yapp/reward.svg)](https://make.fun/bounty/rubiks-cube-solver-01-run-20261129)

A Kociemba two-phase solver for the [make.fun](https://make.fun/bounty/rubiks-cube-solver-01-run-20261129)
rubiks-cube-solver-01-run-20261129 bounty: one program (`main.ts`, Node 22, no
dependencies) solves all 10 cubes of a set in a single run, well inside the
60-second wall budget.

**Practice score: 708,566** (lengths 16, 17, 18, 20, 18, 19, 20, 19, 19, 20;
wall ~52 s; deterministic — two runs write byte-identical outputs).

## What V17 does

- **Phase-1 heuristic is the max of three pruning tables** — flip/slice,
  twist/slice, and a twist/flip table (BFS over 2187 x 2048). The extra table
  cuts depth-13 phase-1 cost ~2.7x versus two tables alone.
- **Phase 1 runs to depth 13** (not 12), with a per-level endpoint cap
  (100,000 phase-1 solutions per depth) and a node-count budget (60M nodes
  per cube), so the search is deterministic.
- **Second draw on the inverse cube**: the cube is inverted in the cubie
  model, solved with a smaller budget (depth 12, 10M nodes, 20k endpoints),
  and only a strictly shorter solution is kept — the inverted winning move
  list is what solves the original cube. This finds the 17- and 18-move
  solutions the primary draw misses.
- **Every budget is a node count, never the clock**: the program reads no
  wall time, so two executions on the same set write the same bytes.

## Run

```sh
mkdir -p out && MAKEFUN_INPUT_DIR=practice/input MAKEFUN_OUTPUT_DIR=out node main.ts
```

`main.ts` reads `/input/<id>/cube.txt` (Kociemba 54-letter facelet strings) and
writes `/output/<id>/solution.txt` (space-separated moves, half-turn metric).

## License

MIT — see [LICENSE](LICENSE).
