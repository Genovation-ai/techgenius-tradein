/**
 * A small gradient-boosted regression tree learner, written here so the price model trains on
 * the server with no native dependency.
 *
 * Histogram method (as in LightGBM / scikit-learn's HistGradientBoosting): each feature is cut
 * into at most `bins` quantile bins once, and every split search scans bin totals instead of
 * sorting rows. Squared loss on log price, L2-regularised leaves, row subsampling per tree.
 * Each split also learns which side missing values (NaN) go to, so "unknown" (no CPU on a
 * phone, no storage on a watch) is routed wherever it fits best.
 *
 * Training yields to the event loop between trees, so a weekly retrain does not stall
 * requests on the live server.
 */

export interface GbmParams {
  trees: number;
  learningRate: number;
  maxDepth: number;
  minLeaf: number; // minimum (weighted) samples in a leaf
  lambda: number; // L2 on leaf values
  subsample: number; // fraction of rows per tree
  bins: number;
  seed: number;
}

export const DEFAULT_PARAMS: GbmParams = {
  trees: 400,
  learningRate: 0.06,
  maxDepth: 6,
  minLeaf: 8,
  lambda: 1,
  subsample: 0.8,
  bins: 63,
  seed: 7,
};

/** Flat tree: node i is a leaf when feature[i] < 0. Goes left when x <= threshold; NaN goes left when nanLeft[i] is 1. */
export interface Tree {
  feature: number[];
  threshold: number[];
  nanLeft: number[];
  left: number[];
  right: number[];
  value: number[];
}

export interface GbmModel {
  base: number;
  learningRate: number;
  features: string[];
  trees: Tree[];
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Upper edges of up to `bins` quantile bins over the non-missing values. */
function binEdges(col: Float64Array, bins: number): number[] {
  const vals = Array.from(col).filter((v) => !Number.isNaN(v)).sort((a, b) => a - b);
  if (!vals.length) return [];
  const uniq: number[] = [];
  for (const v of vals) if (!uniq.length || uniq[uniq.length - 1] !== v) uniq.push(v);
  if (uniq.length <= bins) return uniq.slice(0, -1).map((v, i) => (v + uniq[i + 1]) / 2);
  const edges: number[] = [];
  for (let b = 1; b < bins; b++) {
    const q = vals[Math.floor((b / bins) * (vals.length - 1))];
    if (!edges.length || q > edges[edges.length - 1]) edges.push(q);
  }
  return edges;
}

function toBin(v: number, edges: number[]): number {
  if (Number.isNaN(v)) return edges.length + 1; // missing bin, after the top bin
  let lo = 0;
  let hi = edges.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (v <= edges[mid]) hi = mid;
    else lo = mid + 1;
  }
  return lo;
}

const tick = () => new Promise<void>((r) => setImmediate(r));

/**
 * @param X  one Float64Array per feature (column-major), NaN = missing
 * @param y  targets (log price)
 * @param w  sample weights
 */
export async function trainGbm(
  features: string[],
  X: Float64Array[],
  y: Float64Array,
  w: Float64Array,
  params: Partial<GbmParams> = {},
): Promise<GbmModel> {
  const p = { ...DEFAULT_PARAMS, ...params };
  const n = y.length;
  const F = X.length;
  const rand = mulberry32(p.seed);
  const edges = X.map((col) => binEdges(col, p.bins));
  const nb = edges.map((e) => e.length + 2); // bins + missing
  const B = X.map((col, f) => {
    const out = new Uint8Array(n);
    for (let i = 0; i < n; i++) out[i] = toBin(col[i], edges[f]);
    return out;
  });

  let sw = 0;
  let swy = 0;
  for (let i = 0; i < n; i++) {
    sw += w[i];
    swy += w[i] * y[i];
  }
  const base = sw > 0 ? swy / sw : 0;
  const pred = new Float64Array(n).fill(base);
  const grad = new Float64Array(n);
  const trees: Tree[] = [];

  for (let t = 0; t < p.trees; t++) {
    for (let i = 0; i < n; i++) grad[i] = pred[i] - y[i];
    const rows: number[] = [];
    for (let i = 0; i < n; i++) if (rand() < p.subsample) rows.push(i);
    const tree: Tree = { feature: [], threshold: [], nanLeft: [], left: [], right: [], value: [] };

    const grow = (idx: number[], depth: number): number => {
      let G = 0;
      let H = 0;
      for (const i of idx) {
        G += w[i] * grad[i];
        H += w[i];
      }
      const node = tree.feature.length;
      tree.feature.push(-1);
      tree.threshold.push(0);
      tree.nanLeft.push(0);
      tree.left.push(-1);
      tree.right.push(-1);
      tree.value.push(-G / (H + p.lambda));
      if (depth >= p.maxDepth || H < 2 * p.minLeaf) return node;

      const parentScore = (G * G) / (H + p.lambda);
      let bestGain = 1e-12;
      let bestF = -1;
      let bestBin = -1;
      let bestNanLeft = 0;
      for (let f = 0; f < F; f++) {
        const k = nb[f];
        if (k <= 2) continue;
        const hg = new Float64Array(k);
        const hh = new Float64Array(k);
        const bf = B[f];
        for (const i of idx) {
          hg[bf[i]] += w[i] * grad[i];
          hh[bf[i]] += w[i];
        }
        const gm = hg[k - 1]; // missing-value bin
        const hm = hh[k - 1];
        let gl = 0;
        let hl = 0;
        // split after bin b (b < last real bin); try missing values on each side
        for (let b = 0; b < k - 2; b++) {
          gl += hg[b];
          hl += hh[b];
          for (let side = 0; side < (hm > 0 ? 2 : 1); side++) {
            const gL = side ? gl + gm : gl;
            const hL = side ? hl + hm : hl;
            const hR = H - hL;
            if (hL < p.minLeaf || hR < p.minLeaf) continue;
            const gR = G - gL;
            const gain = (gL * gL) / (hL + p.lambda) + (gR * gR) / (hR + p.lambda) - parentScore;
            if (gain > bestGain) {
              bestGain = gain;
              bestF = f;
              bestBin = b;
              bestNanLeft = side;
            }
          }
        }
      }
      if (bestF < 0) return node;
      const L: number[] = [];
      const R: number[] = [];
      const bf = B[bestF];
      const missingBin = nb[bestF] - 1;
      for (const i of idx) {
        const goLeft = bf[i] === missingBin ? bestNanLeft === 1 : bf[i] <= bestBin;
        (goLeft ? L : R).push(i);
      }
      tree.feature[node] = bestF;
      tree.threshold[node] = edges[bestF][bestBin];
      tree.nanLeft[node] = bestNanLeft;
      tree.left[node] = grow(L, depth + 1);
      tree.right[node] = grow(R, depth + 1);
      return node;
    };

    grow(rows, 0);
    // update all rows (not just the subsample)
    for (let i = 0; i < n; i++) {
      pred[i] += p.learningRate * leafValue(tree, (f) => X[f][i]);
    }
    trees.push(roundTree(tree));
    if (t % 10 === 9) await tick();
  }
  return { base, learningRate: p.learningRate, features, trees };
}

function roundTree(t: Tree): Tree {
  const r = (v: number) => Math.round(v * 1e6) / 1e6;
  return { ...t, threshold: t.threshold.map(r), value: t.value.map(r) };
}

function leafValue(tree: Tree, get: (f: number) => number): number {
  let i = 0;
  while (tree.feature[i] >= 0) {
    const v = get(tree.feature[i]);
    const left = Number.isNaN(v) ? tree.nanLeft?.[i] === 1 : v <= tree.threshold[i];
    i = left ? tree.left[i] : tree.right[i];
  }
  return tree.value[i];
}

export function predictGbm(model: GbmModel, row: Record<string, number>): number {
  const vals = model.features.map((f) => {
    const v = row[f];
    return typeof v === "number" ? v : NaN;
  });
  let s = model.base;
  for (const t of model.trees) s += model.learningRate * leafValue(t, (f) => vals[f]);
  return s;
}
