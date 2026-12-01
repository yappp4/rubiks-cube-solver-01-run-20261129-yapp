// Rubik's Cube solver V17 (clean-room rebuild) — Kociemba two-phase search.
//
// What this build does differently from a plain two-phase solver:
//   * phase-1 heuristic is max(flip/slice, twist/slice, twist/flip) — the extra
//     twist/flip pruning table cuts depth-13 phase-1 cost ~2.7x;
//   * phase 1 runs to depth 13 (not 12), with a per-level endpoint cap and a
//     node-count budget, so the search is deterministic (no clock reads);
//   * a second draw solves the inverse cube and keeps the shorter of the two
//     solutions (improvement-only: the inverse draw only accepts a solution
//     strictly shorter than the primary one).
// Everything is budgeted by node count, never by wall time, so two runs on
// the same set write byte-identical outputs.

import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// ---------------------------------------------------------------- cube model

const FACES = 'URFDLB';

// Corner slots URF UFL ULB UBR DFR DLF DBL DRB; edge slots UR UF UL UB DR DF DL DB FR FL BL BR.
const faceIdx = (face: string, n: number): number => 9 * FACES.indexOf(face) + n - 1;
const CORNER_SPOTS: number[][] = [
  [faceIdx('U', 9), faceIdx('R', 1), faceIdx('F', 3)],
  [faceIdx('U', 7), faceIdx('F', 1), faceIdx('L', 3)],
  [faceIdx('U', 1), faceIdx('L', 1), faceIdx('B', 3)],
  [faceIdx('U', 3), faceIdx('B', 1), faceIdx('R', 3)],
  [faceIdx('D', 3), faceIdx('F', 9), faceIdx('R', 7)],
  [faceIdx('D', 1), faceIdx('L', 9), faceIdx('F', 7)],
  [faceIdx('D', 7), faceIdx('B', 9), faceIdx('L', 7)],
  [faceIdx('D', 9), faceIdx('R', 9), faceIdx('B', 7)],
];
const EDGE_SPOTS: number[][] = [
  [faceIdx('U', 6), faceIdx('R', 2)],
  [faceIdx('U', 8), faceIdx('F', 2)],
  [faceIdx('U', 4), faceIdx('L', 2)],
  [faceIdx('U', 2), faceIdx('B', 2)],
  [faceIdx('D', 6), faceIdx('R', 8)],
  [faceIdx('D', 2), faceIdx('F', 8)],
  [faceIdx('D', 4), faceIdx('L', 8)],
  [faceIdx('D', 8), faceIdx('B', 8)],
  [faceIdx('F', 6), faceIdx('R', 4)],
  [faceIdx('F', 4), faceIdx('L', 6)],
  [faceIdx('B', 6), faceIdx('L', 4)],
  [faceIdx('B', 4), faceIdx('R', 6)],
];
const CORNER_NAMES = ['URF', 'UFL', 'ULB', 'UBR', 'DFR', 'DLF', 'DBL', 'DRB'];
const EDGE_NAMES = ['UR', 'UF', 'UL', 'UB', 'DR', 'DF', 'DL', 'DB', 'FR', 'FL', 'BL', 'BR'];

// The six quarter-turns, U R F D L B, as cubie permutations + orientation deltas.
// pc[i]/oc[i]: where the corner now at slot i came from and how it twisted;
// ep[i]/eo[i]: the same for edges. (Standard cubejs move data.)
const FACE_TURNS: { pc: number[]; oc: number[]; ep: number[]; eo: number[] }[] = [
  { pc: [3, 0, 1, 2, 4, 5, 6, 7], oc: [0, 0, 0, 0, 0, 0, 0, 0], ep: [3, 0, 1, 2, 4, 5, 6, 7, 8, 9, 10, 11], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] },
  { pc: [4, 1, 2, 0, 7, 5, 6, 3], oc: [2, 0, 0, 1, 1, 0, 0, 2], ep: [8, 1, 2, 3, 11, 5, 6, 7, 4, 9, 10, 0], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] },
  { pc: [1, 5, 2, 3, 0, 4, 6, 7], oc: [1, 2, 0, 0, 2, 1, 0, 0], ep: [0, 9, 2, 3, 4, 8, 6, 7, 1, 5, 10, 11], eo: [0, 1, 0, 0, 0, 1, 0, 0, 1, 1, 0, 0] },
  { pc: [0, 1, 2, 3, 5, 6, 7, 4], oc: [0, 0, 0, 0, 0, 0, 0, 0], ep: [0, 1, 2, 3, 5, 6, 7, 4, 8, 9, 10, 11], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] },
  { pc: [0, 2, 6, 3, 4, 1, 5, 7], oc: [0, 1, 2, 0, 0, 2, 1, 0], ep: [0, 1, 10, 3, 4, 5, 9, 7, 8, 2, 6, 11], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] },
  { pc: [0, 1, 3, 7, 4, 5, 2, 6], oc: [0, 0, 1, 2, 0, 0, 2, 1], ep: [0, 1, 2, 11, 4, 5, 6, 10, 8, 9, 3, 7], eo: [0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 1, 1] },
];

/** A cube in cubie form: corner permutation/orientation, edge permutation/orientation. */
class Cubie {
  pc: number[];
  oc: number[];
  pe: number[];
  oe: number[];
  constructor(src?: Cubie) {
    this.pc = src ? src.pc.slice() : [0, 1, 2, 3, 4, 5, 6, 7];
    this.oc = src ? src.oc.slice() : [0, 0, 0, 0, 0, 0, 0, 0];
    this.pe = src ? src.pe.slice() : [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11];
    this.oe = src ? src.oe.slice() : [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
  }

  /** this := this * turn (corners only). */
  spinCorners(t: { pc: number[]; oc: number[] }): Cubie {
    const pc = new Array<number>(8);
    const oc = new Array<number>(8);
    for (let to = 0; to < 8; to++) {
      const from = t.pc[to];
      pc[to] = this.pc[from];
      oc[to] = (this.oc[from] + t.oc[to]) % 3;
    }
    this.pc = pc;
    this.oc = oc;
    return this;
  }

  /** this := this * turn (edges only). */
  spinEdges(t: { ep: number[]; eo: number[] }): Cubie {
    const pe = new Array<number>(12);
    const oe = new Array<number>(12);
    for (let to = 0; to < 12; to++) {
      const from = t.ep[to];
      pe[to] = this.pe[from];
      oe[to] = (this.oe[from] + t.eo[to]) % 2;
    }
    this.pe = pe;
    this.oe = oe;
    return this;
  }

  /** Apply move m (face*3 + power: 0 quarter, 1 half, 2 counter-quarter). */
  turn(m: number): Cubie {
    const t = FACE_TURNS[(m / 3) | 0];
    for (let k = 0; k <= m % 3; k++) this.spinCorners(t).spinEdges(t);
    return this;
  }

  solved(): boolean {
    for (let i = 0; i < 8; i++) if (this.pc[i] !== i || this.oc[i] !== 0) return false;
    for (let i = 0; i < 12; i++) if (this.pe[i] !== i || this.oe[i] !== 0) return false;
    return true;
  }

  /** The inverse cube: inv satisfies this * inv == solved (and inv * this too). */
  inverted(): Cubie {
    const inv = new Cubie();
    for (let i = 0; i < 8; i++) {
      inv.pc[this.pc[i]] = i;
      inv.oc[this.pc[i]] = (3 - this.oc[i]) % 3;
    }
    for (let i = 0; i < 12; i++) {
      inv.pe[this.pe[i]] = i;
      inv.oe[this.pe[i]] = this.oe[i];
    }
    return inv;
  }

  /** The facelet string (Kociemba order U R F D L B). */
  facelets(): string {
    const out = new Array<string>(54);
    for (let i = 0; i < 6; i++) out[9 * i + 4] = FACES[i];
    for (let i = 0; i < 8; i++)
      for (let n = 0; n < 3; n++) out[CORNER_SPOTS[i][(n + this.oc[i]) % 3]] = CORNER_NAMES[this.pc[i]][n];
    for (let i = 0; i < 12; i++)
      for (let n = 0; n < 2; n++) out[EDGE_SPOTS[i][(n + this.oe[i]) % 2]] = EDGE_NAMES[this.pe[i]][n];
    return out.join('');
  }

  /** The cube a facelet string names, or null when it names no reachable cube. */
  static fromFacelets(s: string): Cubie | null {
    if (typeof s !== 'string' || !/^[URFDLB]{54}$/.test(s)) return null;
    for (let i = 0; i < 6; i++) if (s[9 * i + 4] !== FACES[i]) return null;
    const c = new Cubie();
    const seenC = new Set<number>();
    for (let i = 0; i < 8; i++) {
      let ori = 0;
      while (ori < 3 && s[CORNER_SPOTS[i][ori]] !== 'U' && s[CORNER_SPOTS[i][ori]] !== 'D') ori++;
      if (ori === 3) return null;
      const col1 = s[CORNER_SPOTS[i][(ori + 1) % 3]];
      const col2 = s[CORNER_SPOTS[i][(ori + 2) % 3]];
      const j = CORNER_NAMES.findIndex((cc) => cc[0] === s[CORNER_SPOTS[i][ori]] && cc[1] === col1 && cc[2] === col2);
      if (j < 0 || seenC.has(j)) return null;
      seenC.add(j);
      c.pc[i] = j;
      c.oc[i] = ori;
    }
    const seenE = new Set<number>();
    for (let i = 0; i < 12; i++) {
      const a = s[EDGE_SPOTS[i][0]];
      const b = s[EDGE_SPOTS[i][1]];
      let j = EDGE_NAMES.findIndex((ec) => ec[0] === a && ec[1] === b);
      let o = 0;
      if (j < 0) {
        j = EDGE_NAMES.findIndex((ec) => ec[0] === b && ec[1] === a);
        o = 1;
      }
      if (j < 0 || seenE.has(j)) return null;
      seenE.add(j);
      c.pe[i] = j;
      c.oe[i] = o;
    }
    if (c.facelets() !== s) return null;
    return c;
  }
}

/** Move m as text: U, U2, U', R, ... */
const moveText = (m: number): string => FACES[(m / 3) | 0] + ['', '2', "'"][m % 3];
/** The inverse of move m (same face, quarter <-> counter-quarter, half stays). Power p means p+1 quarter-turns, so the inverse needs 3-p turns, i.e. power 2-p. */
const moveInverse = (m: number): number => (m / 3 | 0) * 3 + ((2 - (m % 3) + 3) % 3);
/** A move list inverted: reversed order, each move inverted. */
const invertMoves = (moves: number[]): number[] => moves.map(moveInverse).reverse();

// ---------------------------------------------------------------- coordinates

const choose = (n: number, k: number): number => {
  if (n < k) return 0;
  if (k > n / 2) k = n - k;
  let s = 1;
  for (let i = n, j = 1; i !== n - k; i--, j++) {
    s *= i;
    s /= j;
  }
  return s;
};
const fact = (n: number): number => {
  let r = 1;
  for (let i = 2; i <= n; i++) r *= i;
  return r;
};
const shiftLeft = (a: number[], l: number, r: number): void => {
  const t = a[l];
  for (let i = l; i < r; i++) a[i] = a[i + 1];
  a[r] = t;
};
const shiftRight = (a: number[], l: number, r: number): void => {
  const t = a[r];
  for (let i = r; i > l; i--) a[i] = a[i - 1];
  a[l] = t;
};

/**
 * A permutation coordinate over a run of cubies: get() reads the coordinate of
 * a cube, set() writes a coordinate into a cube (other cubies left as -1).
 * `fromEnd` counts the combination from the far end (used for FR..BR).
 */
function permCoord(corners: boolean, start: number, end: number, fromEnd = false) {
  const span = end - start;
  const maxB = fact(span + 1);
  const maxAll = corners ? 7 : 11;
  const key = corners ? 'pc' : 'pe';
  const our = new Array<number>(span + 1).fill(0);
  return {
    set(cube: Cubie, index: number): Cubie {
      for (let i = 0; i <= span; i++) our[i] = i + start;
      let b = index % maxB;
      let a = (index / maxB) | 0;
      const perm = cube[key] as number[];
      for (let i = 0; i <= maxAll; i++) perm[i] = -1;
      for (let j = 1; j <= span; j++) {
        let k = b % (j + 1);
        b = (b / (j + 1)) | 0;
        while (k > 0) {
          shiftRight(our, 0, j);
          k--;
        }
      }
      let x = span;
      if (fromEnd) {
        for (let j = 0; j <= maxAll; j++) {
          const c = choose(maxAll - j, x + 1);
          if (a - c >= 0) {
            perm[j] = our[span - x];
            a -= c;
            x--;
          }
        }
      } else {
        for (let j = maxAll; j >= 0; j--) {
          const c = choose(j, x + 1);
          if (a - c >= 0) {
            perm[j] = our[x];
            a -= c;
            x--;
          }
        }
      }
      return cube;
    },
    get(cube: Cubie): number {
      const perm = cube[key] as number[];
      for (let i = 0; i <= span; i++) our[i] = -1;
      let a = 0;
      let b = 0;
      let x = 0;
      if (fromEnd) {
        for (let j = maxAll; j >= 0; j--) {
          if (start <= perm[j] && perm[j] <= end) {
            a += choose(maxAll - j, x + 1);
            our[span - x] = perm[j];
            x++;
          }
        }
      } else {
        for (let j = 0; j <= maxAll; j++) {
          if (start <= perm[j] && perm[j] <= end) {
            a += choose(j, x + 1);
            our[x] = perm[j];
            x++;
          }
        }
      }
      for (let j = span; j >= 0; j--) {
        let k = 0;
        while (our[j] !== start + j) {
          shiftLeft(our, 0, j);
          k++;
        }
        b = (j + 1) * b + k;
      }
      return a * maxB + b;
    },
  };
}

const COORD = {
  twist: {
    set(cube: Cubie, twist: number): Cubie {
      let parity = 0;
      for (let i = 6; i >= 0; i--) {
        const ori = twist % 3;
        twist = (twist / 3) | 0;
        cube.oc[i] = ori;
        parity += ori;
      }
      cube.oc[7] = (3 - (parity % 3)) % 3;
      return cube;
    },
    get(cube: Cubie): number {
      let v = 0;
      for (let i = 0; i <= 6; i++) v = 3 * v + cube.oc[i];
      return v;
    },
  },
  flip: {
    set(cube: Cubie, flip: number): Cubie {
      let parity = 0;
      for (let i = 10; i >= 0; i--) {
        const ori = flip % 2;
        flip = (flip / 2) | 0;
        cube.oe[i] = ori;
        parity += ori;
      }
      cube.oe[11] = (2 - (parity % 2)) % 2;
      return cube;
    },
    get(cube: Cubie): number {
      let v = 0;
      for (let i = 0; i <= 10; i++) v = 2 * v + cube.oe[i];
      return v;
    },
  },
  urfToDlf: permCoord(true, 0, 5),
  urToUl: permCoord(false, 0, 2),
  ubToDf: permCoord(false, 3, 5),
  urToDf: permCoord(false, 0, 5),
  frToBr: permCoord(false, 8, 11, true),
};

const cornerParity = (cube: Cubie): number => {
  let s = 0;
  for (let i = 7; i >= 1; i--) for (let j = i - 1; j >= 0; j--) if (cube.pc[j] > cube.pc[i]) s++;
  return s % 2;
};

// ---------------------------------------------------------------- tables

const N_TWIST = 2187;
const N_FLIP = 2048;
const N_FR_TO_BR = 11880;
const N_SLICE = 495;
const N_SLICE2 = 24;
const N_URF_TO_DLF = 20160;
const N_UR_TO_DF = 20160;
const N_UR_TO_UL = 1320;
const N_UB_TO_DF = 1320;

// Parity flips on every quarter-turn of a face, stays on half-turns.
const PARITY_STEP = [
  [1, 0, 1, 1, 0, 1, 1, 0, 1, 1, 0, 1, 1, 0, 1, 1, 0, 1],
  [0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0],
];

/** Phase 2's moves: U U2 U' R2 F2 D D2 D' L2 B2. */
const MOVES_P2 = [0, 1, 2, 4, 7, 9, 10, 11, 13, 16];
const IN_P2 = new Uint8Array(18);
for (const m of MOVES_P2) IN_P2[m] = 1;

/** Moves allowed after a move of face `last` (6 = start): no face twice running, opposite faces only U-then-D, R-then-L, F-then-B. */
const AFTER_P1: Int8Array[] = Array.from({ length: 7 }, (_, last) => {
  const out: number[] = [];
  for (let face = 0; face < 6; face++)
    if (last === 6 || (face !== last && face !== last - 3))
      for (let p = 0; p < 3; p++) out.push(face * 3 + p);
  return Int8Array.from(out);
});
const AFTER_P2: Int8Array[] = Array.from({ length: 7 }, (_, last) =>
  Int8Array.from(MOVES_P2.filter((m) => last === 6 || (((m / 3) | 0) !== last && ((m / 3) | 0) !== last - 3))),
);

const T: Record<string, Int32Array | Uint8Array> = {};

/** Move table: for each coordinate value and each of the 18 moves, the next coordinate. */
function buildMoveTable(corners: boolean, coord: keyof typeof COORD, size: number): Int32Array {
  const table = new Int32Array(size * 18);
  const cube = new Cubie();
  const setter = COORD[coord] as { set(c: Cubie, v: number): Cubie; get(c: Cubie): number };
  for (let i = 0; i < size; i++) {
    setter.set(cube, i);
    for (let j = 0; j < 6; j++) {
      for (let k = 0; k < 3; k++) {
        if (corners) cube.spinCorners(FACE_TURNS[j]);
        else cube.spinEdges(FACE_TURNS[j]);
        table[i * 18 + j * 3 + k] = setter.get(cube);
      }
      if (corners) cube.spinCorners(FACE_TURNS[j]);
      else cube.spinEdges(FACE_TURNS[j]);
    }
  }
  return table;
}

/** Pruning table by queue BFS over a pair of coordinates (a, b): state = a * sizeB + b. */
function buildPrune2(sizeA: number, sizeB: number, moves: readonly number[], nextA: Int32Array, nextB: Int32Array): Uint8Array {
  const size = sizeA * sizeB;
  const tab = new Uint8Array(size).fill(255);
  const queue = new Int32Array(size);
  tab[0] = 0;
  queue[0] = 0;
  let head = 0;
  let tail = 1;
  while (head < tail) {
    const cur = queue[head++];
    const d = tab[cur];
    const b = cur % sizeB;
    const a = (cur / sizeB) | 0;
    const baseA = a * 18;
    const baseB = b * 18;
    for (let k = 0; k < moves.length; k++) {
      const m = moves[k];
      const nxt = nextA[baseA + m] * sizeB + nextB[baseB + m];
      if (tab[nxt] === 255) {
        tab[nxt] = d + 1;
        queue[tail++] = nxt;
      }
    }
  }
  return tab;
}

/** Pruning table by queue BFS over (coord, slice-perm, parity): state = (c * 24 + s) * 2 + p. */
function buildPruneP2(sizeC: number, moves: readonly number[], nextC: Int32Array, nextSlice: Int32Array): Uint8Array {
  const size = sizeC * N_SLICE2 * 2;
  const tab = new Uint8Array(size).fill(255);
  const queue = new Int32Array(size);
  tab[0] = 0;
  queue[0] = 0;
  let head = 0;
  let tail = 1;
  while (head < tail) {
    const cur = queue[head++];
    const d = tab[cur];
    const p = cur % 2;
    const s = ((cur / 2) | 0) % N_SLICE2;
    const c = (cur / 2 / N_SLICE2) | 0;
    const baseC = c * 18;
    const baseS = s * 18;
    const row = PARITY_STEP[p];
    for (let k = 0; k < moves.length; k++) {
      const m = moves[k];
      const nxt = (nextC[baseC + m] * N_SLICE2 + nextSlice[baseS + m]) * 2 + row[m];
      if (tab[nxt] === 255) {
        tab[nxt] = d + 1;
        queue[tail++] = nxt;
      }
    }
  }
  return tab;
}

/** Builds every table once (move tables, merge table, pruning tables incl. twist/flip). */
function buildTables(): void {
  if (T.ready) return;
  const twist = buildMoveTable(true, 'twist', N_TWIST);
  const flip = buildMoveTable(false, 'flip', N_FLIP);
  const frToBr = buildMoveTable(false, 'frToBr', N_FR_TO_BR);
  const urfToDlf = buildMoveTable(true, 'urfToDlf', N_URF_TO_DLF);
  const urToDf = buildMoveTable(false, 'urToDf', N_UR_TO_DF);
  const urToUl = buildMoveTable(false, 'urToUl', N_UR_TO_UL);
  const ubToDf = buildMoveTable(false, 'ubToDf', N_UB_TO_DF);
  T.twist = twist;
  T.flip = flip;
  T.frToBr = frToBr;
  T.urfToDlf = urfToDlf;
  T.urToDf = urToDf;
  T.urToUl = urToUl;
  T.ubToDf = ubToDf;

  // Merge: (UR..UL positions, UB..DF positions) -> UR..DF coordinate, valid in phase 2.
  const merge = new Int32Array(336 * 336);
  const a = new Cubie();
  const b = new Cubie();
  for (let x = 0; x < 336; x++) {
    for (let y = 0; y < 336; y++) {
      COORD.urToUl.set(a, x);
      COORD.ubToDf.set(b, y);
      let bad = false;
      for (let i = 0; i < 8; i++) {
        if (a.pe[i] !== -1) {
          if (b.pe[i] !== -1) {
            bad = true;
            break;
          }
          b.pe[i] = a.pe[i];
        }
      }
      merge[x * 336 + y] = bad ? -1 : COORD.urToDf.get(b);
    }
  }
  T.merge = merge;

  const allMoves = Array.from({ length: 18 }, (_, m) => m);
  // Slice move table (495 x 18): the slice coordinate after each move.
  const sliceNext = new Int32Array(N_SLICE * 18);
  for (let sl = 0; sl < N_SLICE; sl++)
    for (let m = 0; m < 18; m++) sliceNext[sl * 18 + m] = (frToBr[sl * 24 * 18 + m] / 24) | 0;
  T.sliceNext = sliceNext;
  // Phase-1 pruning: (twist, slice) and (flip, slice).
  T.sliceTwist = buildPrune2(N_TWIST, N_SLICE, allMoves, twist, sliceNext);
  T.sliceFlip = buildPrune2(N_FLIP, N_SLICE, allMoves, flip, sliceNext);
  // V17: phase-1 pruning over (twist, flip) directly — the table that makes depth 13 affordable.
  T.twistFlip = buildPrune2(N_TWIST, N_FLIP, allMoves, twist, flip);
  // Phase-2 pruning: (slice-perm, UR..DF, parity) and (slice-perm, URF..DLF, parity).
  T.sliceUrfParity = buildPruneP2(N_URF_TO_DLF, MOVES_P2, urfToDlf, frToBr);
  T.sliceUrParity = buildPruneP2(N_UR_TO_DF, MOVES_P2, urToDf, frToBr);
  T.ready = new Uint8Array([1]);
}

// ---------------------------------------------------------------- the search

interface SearchOpts {
  /** Deepest phase 1 allowed. */
  maxL1: number;
  /** Total search nodes (phase 1 + phase 2) before giving up. */
  nodeCap: number;
  /** Phase-1 endpoints processed per depth level before moving on. */
  endpoints: number;
  /** Only accept a solution strictly shorter than this. */
  acceptShorterThan: number;
}

/**
 * Shortest solution found for `start` within the budgets, or null.
 * Iterative-deepening phase 1 to the subgroup, phase 2 inside the moves left;
 * keeps searching after the first solution for shorter ones until the node
 * budget is spent. Deterministic: every budget is a node count.
 */
function solveCube(start: Cubie, opts: SearchOpts): number[] | null {
  buildTables();
  const twist = T.twist as Int32Array;
  const flip = T.flip as Int32Array;
  const frToBr = T.frToBr as Int32Array;
  const urfToDlf = T.urfToDlf as Int32Array;
  const urToDf = T.urToDf as Int32Array;
  const urToUl = T.urToUl as Int32Array;
  const ubToDf = T.ubToDf as Int32Array;
  const merge = T.merge as Int32Array;
  const sliceFlip = T.sliceFlip as Uint8Array;
  const sliceTwist = T.sliceTwist as Uint8Array;
  const twistFlip = T.twistFlip as Uint8Array;
  const sliceNext = T.sliceNext as Int32Array;
  const sliceUrfParity = T.sliceUrfParity as Uint8Array;
  const sliceUrParity = T.sliceUrParity as Uint8Array;
  const cap = opts.nodeCap;
  const maxL1 = opts.maxL1;
  const epCap = opts.endpoints;

  const flip0 = COORD.flip.get(start);
  const twist0 = COORD.twist.get(start);
  const frToBr0 = COORD.frToBr.get(start);
  const slice0 = (frToBr0 / 24) | 0;
  const parity0 = cornerParity(start);
  const urfToDlf0 = COORD.urfToDlf.get(start);
  const urToUl0 = COORD.urToUl.get(start);
  const ubToDf0 = COORD.ubToDf.get(start);

  const path = new Int8Array(64);
  let best: number[] | null = null;
  let bestLen = opts.acceptShorterThan;
  let spent = 0;
  let aborted = false;
  let levelCut = false;
  let endpointsSeen = 0;

  // Phase-1 distance (inlined at both call sites): V17 takes the max over all
  // three pruning tables. Phase-2 distance likewise, over its two tables.
  function walkP2(depth: number, togo: number, urDf: number, urf: number, frBr: number, par: number, lastFace: number): boolean {
    if (++spent > cap) {
      aborted = true;
      return false;
    }
    let h = sliceUrParity[(N_SLICE2 * urDf + frBr) * 2 + par];
    const h2b = sliceUrfParity[(N_SLICE2 * urf + frBr) * 2 + par];
    if (h2b > h) h = h2b;
    if (togo === 0) return h === 0;
    if (h > togo) return false;
    const next = AFTER_P2[lastFace];
    for (let k = 0; k < next.length; k++) {
      const m = next[k];
      path[depth] = m;
      if (
        walkP2(depth + 1, togo - 1, urToDf[urDf * 18 + m], urfToDlf[urf * 18 + m], frToBr[frBr * 18 + m], PARITY_STEP[par][m], (m / 3) | 0)
      )
        return true;
      if (aborted) return false;
    }
    return false;
  }

  /** Run phase 2 on the phase-1 endpoint sitting in path[0..d1). */
  function tryP2(d1: number): void {
    let urf = urfToDlf0;
    let frBr = frToBr0;
    let par = parity0;
    let urUl = urToUl0;
    let ubDf = ubToDf0;
    for (let i = 0; i < d1; i++) {
      const m = path[i];
      urf = urfToDlf[urf * 18 + m];
      frBr = frToBr[frBr * 18 + m];
      par = PARITY_STEP[par][m];
      urUl = urToUl[urUl * 18 + m];
      ubDf = ubToDf[ubDf * 18 + m];
    }
    const urDf = merge[urUl * 336 + ubDf];
    const lastFace = d1 === 0 ? 6 : (path[d1 - 1] / 3) | 0;
    let d2min = sliceUrParity[(N_SLICE2 * urDf + frBr) * 2 + par];
    const d2b = sliceUrfParity[(N_SLICE2 * urf + frBr) * 2 + par];
    if (d2b > d2min) d2min = d2b;
    for (let d2 = d2min; d1 + d2 < bestLen; d2++) {
      if (walkP2(d1, d2, urDf, urf, frBr, par, lastFace)) {
        best = Array.from(path.subarray(0, d1 + d2));
        bestLen = d1 + d2;
        return;
      }
      if (aborted) return;
    }
  }

  function walkP1(depth: number, togo: number, fl: number, tw: number, sl: number, lastFace: number): void {
    if (++spent > cap) {
      aborted = true;
      return;
    }
    let h = sliceFlip[N_SLICE * fl + sl];
    const hT = sliceTwist[N_SLICE * tw + sl];
    if (hT > h) h = hT;
    const hTF = twistFlip[tw * N_FLIP + fl];
    if (hTF > h) h = hTF;
    if (togo === 0) {
      if (h === 0 && (depth === 0 || !IN_P2[path[depth - 1]])) {
        endpointsSeen++;
        tryP2(depth);
        if (endpointsSeen >= epCap) levelCut = true;
      }
      return;
    }
    if (h > togo) return;
    const next = AFTER_P1[lastFace];
    const sliceBase = sl * 18;
    for (let k = 0; k < next.length; k++) {
      const m = next[k];
      path[depth] = m;
      walkP1(depth + 1, togo - 1, flip[fl * 18 + m], twist[tw * 18 + m], sliceNext[sliceBase + m], (m / 3) | 0);
      if (aborted || levelCut) return;
    }
  }

  for (let d1 = 0; d1 < bestLen && d1 <= maxL1 && !aborted; d1++) {
    endpointsSeen = 0;
    levelCut = false;
    walkP1(0, d1, flip0, twist0, slice0, 6);
  }
  return best;
}

/** Primary draw plus the V17 second draw on the inverse cube (improvement-only). */
function solveOne(cube: Cubie): number[] {
  const primary = solveCube(cube, { maxL1: 13, nodeCap: 60_000_000, endpoints: 100_000, acceptShorterThan: 23 });
  let best = primary;
  if (best !== null) {
    const inverse = solveCube(cube.inverted(), {
      maxL1: 12,
      nodeCap: 10_000_000,
      endpoints: 20_000,
      acceptShorterThan: best.length,
    });
    if (inverse !== null) {
      const flipped = invertMoves(inverse);
      if (flipped.length < best.length) best = flipped;
    }
  }
  if (best === null) {
    // Safety net: anything up to 25 moves still beats an unanswered cube.
    best = solveCube(cube, { maxL1: 13, nodeCap: 20_000_000, endpoints: 100_000, acceptShorterThan: 26 });
  }
  return best ?? [];
}

// ---------------------------------------------------------------- driver

const IN_DIR = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

buildTables();
for (const id of readdirSync(IN_DIR).sort()) {
  const cube = Cubie.fromFacelets(readFileSync(join(IN_DIR, id, 'cube.txt'), 'utf8').trim());
  if (cube === null) throw new Error(`${id}/cube.txt names no cube`);
  const moves = solveOne(cube);
  mkdirSync(join(OUT_DIR, id), { recursive: true });
  writeFileSync(join(OUT_DIR, id, 'solution.txt'), moves.map(moveText).join(' ') + '\n');
}
