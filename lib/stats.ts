// Empirical statistical modeling for Token Radar (Node 22 stdlib only, 100% deterministic).
// Provides IRLS Huber regression, 5-fold & walk-forward CV, strictly in-fold standardized
// 6-feature L2 logistic regression (IRLS), calibration bins, and joint 200x bootstrap.

export interface HuberFit {
  intercept: number;
  slope: number;
  duanFactor: number;
  medianResidual: number;
}

export interface CovariateCheck {
  name: string;
  kept: boolean;
  cvMedAeDelta: number;
  wfMedAeDelta: number;
  reason: string;
}

export interface RegressionSummary {
  sampleCount: number;
  fit: HuberFit;
  baselineMae: number;
  baselineMedAe: number;
  cvMae: number;
  cvMedAe: number;
  wfMae: number;
  wfMedAe: number;
  // Walk-Forward 同测试切片的 0.25x TVL 基线误差，便于与 wfMae/wfMedAe 同口径对照
  wfBaselineMae: number;
  wfBaselineMedAe: number;
  medAeImprovementPct: number;
  covariates: CovariateCheck[];
}

export interface CalibrationBin {
  label: string;
  meanPred: number;
  obsRate: number;
  count: number;
}

export interface PeerContribs {
  tvl: number;
  growth: number;
  age: number;
  chains: number;
  category: number;
}

export interface LogisticSummary {
  poolSize: number;
  liveCount: number;
  preCount: number;
  weights: number[]; // [intercept, z_tvl, z_growth, z_age, z_age_missing, z_chains, z_cat]
  means: number[];   // 6 feature means
  stds: number[];    // 6 feature stds
  catLogOdds: Record<string, number>;
  cvAuc: number;
  cvBrier: number;
  wfAuc: number;
  wfBrier: number;
  bins: CalibrationBin[];
}

export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function median(arr: number[]): number {
  if (arr.length === 0) return 0;
  const s = [...arr].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
}

export function quantile(sorted: number[], q: number): number {
  if (sorted.length === 0) return 0;
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  if (lo === hi) return sorted[lo]!;
  return sorted[lo]! * (hi - pos) + sorted[hi]! * (pos - lo);
}

export function signedLog1p(x: number): number {
  return Math.sign(x) * Math.log1p(Math.abs(x));
}

/** Fit log(mcap) = a + b * log(tvl) via IRLS Huber loss (delta = 1.345 * MAD). */
export function fitHuberLogLinear(xs: number[], ys: number[], iters = 25): HuberFit {
  const n = xs.length;
  let a = 0;
  let b = 1;
  const w = new Array<number>(n).fill(1);

  for (let iter = 0; iter < iters; iter++) {
    let sw = 0, swx = 0, swy = 0, swxx = 0, swxy = 0;
    for (let i = 0; i < n; i++) {
      const wi = w[i]!;
      const xi = xs[i]!;
      const yi = ys[i]!;
      sw += wi;
      swx += wi * xi;
      swy += wi * yi;
      swxx += wi * xi * xi;
      swxy += wi * xi * yi;
    }
    const denom = sw * swxx - swx * swx;
    if (Math.abs(denom) > 1e-12) {
      b = (sw * swxy - swx * swy) / denom;
      a = (swy - b * swx) / sw;
    }
    const res = ys.map((y, i) => y - (a + b * xs[i]!));
    const absRes = res.map((r) => Math.abs(r));
    const mad = Math.max(1e-4, median(absRes) / 0.6745);
    const delta = 1.345 * mad;
    for (let i = 0; i < n; i++) {
      const ar = absRes[i]!;
      w[i] = ar <= delta ? 1 : delta / ar;
    }
  }

  const residuals = ys.map((y, i) => y - (a + b * xs[i]!));
  const medRes = median(residuals);
  const duanFactor = Math.exp(medRes);
  return { intercept: a, slope: b, duanFactor, medianResidual: medRes };
}

export function predictHuber(fit: HuberFit, logTvl: number): number {
  return Math.max(1, Math.exp(fit.intercept + fit.slope * logTvl) * fit.duanFactor);
}

function solveLinear(A: number[][], b: number[]): number[] {
  const n = b.length;
  const M = A.map((r, i) => [...r, b[i]!]);
  for (let col = 0; col < n; col++) {
    let pivot = col;
    for (let r = col + 1; r < n; r++) {
      if (Math.abs(M[r]![col]!) > Math.abs(M[pivot]![col]!)) pivot = r;
    }
    const tmp = M[col]!;
    M[col] = M[pivot]!;
    M[pivot] = tmp;
    const div = Math.abs(M[col]![col]!) < 1e-12 ? 1e-12 : M[col]![col]!;
    for (let j = col; j <= n; j++) M[col]![j]! /= div;
    for (let r = 0; r < n; r++) {
      if (r === col) continue;
      const f = M[r]![col]!;
      for (let j = col; j <= n; j++) M[r]![j]! -= f * M[col]![j]!;
    }
  }
  return M.map((r) => r[n]!);
}

function fitRidgeOls(X: number[][], y: number[], ridge = 1e-4): number[] {
  const n = X.length;
  const p = X[0]!.length;
  const A: number[][] = Array.from({ length: p }, () => new Array<number>(p).fill(0));
  const rhs = new Array<number>(p).fill(0);
  for (let i = 0; i < n; i++) {
    const row = X[i]!;
    const yi = y[i]!;
    for (let j = 0; j < p; j++) {
      rhs[j]! += row[j]! * yi;
      for (let k = 0; k < p; k++) {
        A[j]![k]! += row[j]! * row[k]!;
      }
    }
  }
  for (let j = 1; j < p; j++) A[j]![j]! += ridge;
  return solveLinear(A, rhs);
}

export interface LiveSample {
  slug: string;
  category: string | null;
  logTvl: number;
  tvl: number;
  mcap: number;
  logMcap: number;
  growth: number;
  logAge: number;
  logChains: number;
  listedAtKey: string;
}

export function evaluateValuationModel(samples: LiveSample[]): RegressionSummary {
  const n = samples.length;
  const xs = samples.map((s) => s.logTvl);
  const ys = samples.map((s) => s.logMcap);
  const fullFit = fitHuberLogLinear(xs, ys);

  const ordered = [...samples].sort((a, b) => (a.slug < b.slug ? -1 : 1));
  const baseErrs: number[] = [];
  const cvErrs: number[] = [];

  for (let fold = 0; fold < 5; fold++) {
    const train = ordered.filter((_, i) => i % 5 !== fold);
    const test = ordered.filter((_, i) => i % 5 === fold);
    const f = fitHuberLogLinear(train.map((s) => s.logTvl), train.map((s) => s.logMcap));
    for (const t of test) {
      const logPred = Math.log(predictHuber(f, t.logTvl));
      const logBase = Math.log(0.25 * t.tvl);
      cvErrs.push(Math.abs(logPred - t.logMcap));
      baseErrs.push(Math.abs(logBase - t.logMcap));
    }
  }

  const wfSorted = [...samples].sort((a, b) => (a.listedAtKey < b.listedAtKey ? -1 : a.listedAtKey > b.listedAtKey ? 1 : a.slug < b.slug ? -1 : 1));
  const split = Math.floor(n * 0.65);
  const wfTrain = wfSorted.slice(0, split);
  const wfTest = wfSorted.slice(split);
  const wfFit = fitHuberLogLinear(wfTrain.map((s) => s.logTvl), wfTrain.map((s) => s.logMcap));
  const wfErrs = wfTest.map((t) => Math.abs(Math.log(predictHuber(wfFit, t.logTvl)) - t.logMcap));
  // 计算同一 Walk-Forward 测试集上的 0.25x TVL 基线误差，避免拿末尾 35% 切片直接对比全量基线
  const wfBaseErrs = wfTest.map((t) => Math.abs(Math.log(0.25 * t.tvl) - t.logMcap));

  const cvMae = cvErrs.reduce((a, b) => a + b, 0) / cvErrs.length;
  const cvMedAe = median(cvErrs);
  const baselineMae = baseErrs.reduce((a, b) => a + b, 0) / baseErrs.length;
  const baselineMedAe = median(baseErrs);
  const wfMae = wfErrs.length > 0 ? wfErrs.reduce((a, b) => a + b, 0) / wfErrs.length : 0;
  const wfMedAe = median(wfErrs);
  const wfBaselineMae = wfBaseErrs.length > 0 ? wfBaseErrs.reduce((a, b) => a + b, 0) / wfBaseErrs.length : 0;
  const wfBaselineMedAe = median(wfBaseErrs);
  const medAeImprovementPct = ((baselineMedAe - cvMedAe) / baselineMedAe) * 100;

  const covDefs: { name: string; extract: (s: LiveSample, catMap?: Map<string, number>) => number }[] = [
    { name: 'change_7d', extract: (s) => s.growth / 100 },
    { name: 'log(age_days)', extract: (s) => s.logAge },
    { name: 'log(chains.length)', extract: (s) => s.logChains },
    { name: 'shrunk_category_residual', extract: (s, m) => m?.get(s.category ?? '') ?? 0 },
  ];

  const covariates: CovariateCheck[] = covDefs.map((cov) => {
    const foldErrs: number[] = [];
    for (let fold = 0; fold < 5; fold++) {
      const tr = ordered.filter((_, i) => i % 5 !== fold);
      const te = ordered.filter((_, i) => i % 5 === fold);
      const fBase = fitHuberLogLinear(tr.map((s) => s.logTvl), tr.map((s) => s.logMcap));
      const catMap = new Map<string, number>();
      if (cov.name === 'shrunk_category_residual') {
        const grouped = new Map<string, number[]>();
        for (const s of tr) {
          const k = s.category ?? '';
          const r = s.logMcap - (fBase.intercept + fBase.slope * s.logTvl);
          if (!grouped.has(k)) grouped.set(k, []);
          grouped.get(k)!.push(r);
        }
        for (const [k, rs] of grouped) {
          const meanR = rs.reduce((a, b) => a + b, 0) / rs.length;
          catMap.set(k, (rs.length / (rs.length + 8)) * meanR);
        }
      }
      const w = fitRidgeOls(tr.map((s) => [1, s.logTvl, cov.extract(s, catMap)]), tr.map((s) => s.logMcap), 1e-2);
      const trRes = tr.map((s) => s.logMcap - (w[0]! + w[1]! * s.logTvl + w[2]! * cov.extract(s, catMap)));
      const sm = median(trRes);
      for (const t of te) {
        const logPred = w[0]! + w[1]! * t.logTvl + w[2]! * cov.extract(t, catMap) + sm;
        foldErrs.push(Math.abs(logPred - t.logMcap));
      }
    }

    const wfCatMap = new Map<string, number>();
    if (cov.name === 'shrunk_category_residual') {
      const grouped = new Map<string, number[]>();
      for (const s of wfTrain) {
        const k = s.category ?? '';
        const r = s.logMcap - (wfFit.intercept + wfFit.slope * s.logTvl);
        if (!grouped.has(k)) grouped.set(k, []);
        grouped.get(k)!.push(r);
      }
      for (const [k, rs] of grouped) {
        const meanR = rs.reduce((a, b) => a + b, 0) / rs.length;
        wfCatMap.set(k, (rs.length / (rs.length + 8)) * meanR);
      }
    }
    const wWf = fitRidgeOls(wfTrain.map((s) => [1, s.logTvl, cov.extract(s, wfCatMap)]), wfTrain.map((s) => s.logMcap), 1e-2);
    const wfTrRes = wfTrain.map((s) => s.logMcap - (wWf[0]! + wWf[1]! * s.logTvl + wWf[2]! * cov.extract(s, wfCatMap)));
    const wfSm = median(wfTrRes);
    const wfCovErrs = wfTest.map((t) => {
      const logPred = wWf[0]! + wWf[1]! * t.logTvl + wWf[2]! * cov.extract(t, wfCatMap) + wfSm;
      return Math.abs(logPred - t.logMcap);
    });

    const cvDelta = median(foldErrs) - cvMedAe;
    const wfDelta = median(wfCovErrs) - wfMedAe;
    const kept = cvDelta < -0.005 && wfDelta < -0.005;
    return {
      name: cov.name,
      kept,
      cvMedAeDelta: Math.round(cvDelta * 1e4) / 1e4,
      wfMedAeDelta: Math.round(wfDelta * 1e4) / 1e4,
      reason: kept
        ? 'Improves both 5-fold CV and walk-forward Log MedAE'
        : `Dropped: fails >0.005 Log MedAE gain (CV ${cvDelta >= 0 ? '+' : ''}${cvDelta.toFixed(3)}, WF ${wfDelta >= 0 ? '+' : ''}${wfDelta.toFixed(3)})`,
    };
  });

  return {
    sampleCount: n,
    fit: fullFit,
    baselineMae,
    baselineMedAe,
    cvMae,
    cvMedAe,
    wfMae,
    wfMedAe,
    wfBaselineMae,
    wfBaselineMedAe,
    medAeImprovementPct,
    covariates,
  };
}

export interface PeerSample {
  slug: string;
  category: string | null;
  isLive: number; // 1 = live, 0 = pre-token
  base5: [number, number, number, number, number]; // [log(tvl), signedLog1p(change_7d), log(age+1), age_missing, log(chains)]
  listedAtKey: string;
}

function sigmoid(z: number): number {
  if (z > 20) return 1 - 1e-9;
  if (z < -20) return 1e-9;
  return 1 / (1 + Math.exp(-z));
}

/** Fit shrunk category log-odds strictly on a training slice (zero fold leakage). */
export function fitCategoryLogOdds(train: PeerSample[], smoothing = 8): Record<string, number> {
  const total = train.length;
  const totalPos = train.reduce((a, s) => a + s.isLive, 0);
  const prior = Math.min(0.99, Math.max(0.01, totalPos / Math.max(1, total)));
  const priorLogit = Math.log(prior / (1 - prior));

  const counts = new Map<string, { n: number; pos: number }>();
  for (const s of train) {
    const k = s.category ?? 'Uncategorized';
    const cur = counts.get(k) ?? { n: 0, pos: 0 };
    cur.n++;
    cur.pos += s.isLive;
    counts.set(k, cur);
  }
  const out: Record<string, number> = {};
  for (const [k, v] of counts) {
    const p = (v.pos + smoothing * prior) / (v.n + smoothing);
    out[k] = Math.log(p / (1 - p)) - priorLogit;
  }
  return out;
}

function raw6Features(s: PeerSample, catOdds: Record<string, number>): number[] {
  const catVal = catOdds[s.category ?? 'Uncategorized'] ?? 0;
  return [s.base5[0], s.base5[1], s.base5[2], s.base5[3], s.base5[4], catVal];
}

function fitScaler(rows: number[][]): { means: number[]; stds: number[] } {
  const n = rows.length;
  const d = rows[0]!.length;
  const means = new Array<number>(d).fill(0);
  const stds = new Array<number>(d).fill(1);
  for (const r of rows) {
    for (let j = 0; j < d; j++) means[j]! += r[j]!;
  }
  for (let j = 0; j < d; j++) means[j]! /= Math.max(1, n);
  const vars = new Array<number>(d).fill(0);
  for (const r of rows) {
    for (let j = 0; j < d; j++) {
      const diff = r[j]! - means[j]!;
      vars[j]! += diff * diff;
    }
  }
  for (let j = 0; j < d; j++) {
    stds[j] = Math.max(1e-6, Math.sqrt(vars[j]! / Math.max(1, n)));
  }
  return { means, stds };
}

function applyScaler(raw: number[], means: number[], stds: number[]): number[] {
  return [1, ...raw.map((v, j) => (v - means[j]!) / stds[j]!)];
}

export function fitLogisticIrlS(X: number[][], y: number[], l2 = 4.0, iters = 16): number[] {
  const n = X.length;
  const p = X[0]!.length;
  const w = new Array<number>(p).fill(0);

  for (let iter = 0; iter < iters; iter++) {
    const g = new Array<number>(p).fill(0);
    const H: number[][] = Array.from({ length: p }, () => new Array<number>(p).fill(0));
    for (let i = 0; i < n; i++) {
      const row = X[i]!;
      let z = 0;
      for (let j = 0; j < p; j++) z += row[j]! * w[j]!;
      const prob = sigmoid(z);
      const err = prob - y[i]!;
      const wt = Math.max(1e-6, prob * (1 - prob));
      for (let j = 0; j < p; j++) {
        g[j]! += err * row[j]!;
        for (let k = 0; k < p; k++) {
          H[j]![k]! += wt * row[j]! * row[k]!;
        }
      }
    }
    for (let j = 1; j < p; j++) {
      g[j]! += l2 * w[j]!;
      H[j]![j]! += l2;
    }
    const step = solveLinear(H, g);
    for (let j = 0; j < p; j++) w[j]! -= step[j]!;
  }
  return w;
}

export function predictPeerFromModel(
  base5: [number, number, number, number, number],
  category: string | null,
  weights: number[],
  means: number[],
  stds: number[],
  catLogOdds: Record<string, number>,
): { prob: number; contribs: PeerContribs } {
  const catVal = catLogOdds[category ?? 'Uncategorized'] ?? 0;
  const raw = [base5[0], base5[1], base5[2], base5[3], base5[4], catVal];
  const z = applyScaler(raw, means, stds);
  let logit = weights[0]!;
  for (let j = 1; j < z.length; j++) logit += weights[j]! * z[j]!;
  const contribs: PeerContribs = {
    tvl: Math.round(weights[1]! * z[1]! * 1e4) / 1e4,
    growth: Math.round(weights[2]! * z[2]! * 1e4) / 1e4,
    age: Math.round((weights[3]! * z[3]! + weights[4]! * z[4]!) * 1e4) / 1e4,
    chains: Math.round(weights[5]! * z[5]! * 1e4) / 1e4,
    category: Math.round(weights[6]! * z[6]! * 1e4) / 1e4,
  };
  return { prob: sigmoid(logit), contribs };
}

export function rocAuc(probs: number[], labels: number[]): number {
  const pairs = probs.map((p, i) => ({ p, y: labels[i]! })).sort((a, b) => a.p - b.p);
  let pos = 0, neg = 0, rankSum = 0;
  for (let i = 0; i < pairs.length; i++) {
    if (pairs[i]!.y === 1) {
      pos++;
      rankSum += i + 1;
    } else {
      neg++;
    }
  }
  if (pos === 0 || neg === 0) return 0.5;
  return (rankSum - (pos * (pos + 1)) / 2) / (pos * neg);
}

export function brierScore(probs: number[], labels: number[]): number {
  let s = 0;
  for (let i = 0; i < probs.length; i++) {
    const d = probs[i]! - labels[i]!;
    s += d * d;
  }
  return s / Math.max(1, probs.length);
}

function fitPeerSlice(train: PeerSample[], l2 = 4.0) {
  const catOdds = fitCategoryLogOdds(train);
  const rawTrain = train.map((s) => raw6Features(s, catOdds));
  const { means, stds } = fitScaler(rawTrain);
  const X = rawTrain.map((r) => applyScaler(r, means, stds));
  const y = train.map((s) => s.isLive);
  const weights = fitLogisticIrlS(X, y, l2);
  return { weights, means, stds, catOdds };
}

export function evaluatePeerModel(pool: PeerSample[]): LogisticSummary {
  const ordered = [...pool].sort((a, b) => (a.slug < b.slug ? -1 : 1));
  const cvProbs: number[] = [];
  const cvLabels: number[] = [];

  for (let fold = 0; fold < 5; fold++) {
    const tr = ordered.filter((_, i) => i % 5 !== fold);
    const te = ordered.filter((_, i) => i % 5 === fold);
    const slice = fitPeerSlice(tr, 4.0);
    for (const t of te) {
      const { prob } = predictPeerFromModel(t.base5, t.category, slice.weights, slice.means, slice.stds, slice.catOdds);
      cvProbs.push(prob);
      cvLabels.push(t.isLive);
    }
  }

  const wfSorted = [...pool].sort((a, b) => (a.listedAtKey < b.listedAtKey ? -1 : a.listedAtKey > b.listedAtKey ? 1 : a.slug < b.slug ? -1 : 1));
  const split = Math.floor(wfSorted.length * 0.65);
  const wfTr = wfSorted.slice(0, split);
  const wfTe = wfSorted.slice(split);
  const wfSlice = fitPeerSlice(wfTr, 4.0);
  const wfProbs = wfTe.map((t) => predictPeerFromModel(t.base5, t.category, wfSlice.weights, wfSlice.means, wfSlice.stds, wfSlice.catOdds).prob);
  const wfLabels = wfTe.map((t) => t.isLive);

  const indexed = cvProbs.map((p, i) => ({ p, y: cvLabels[i]! })).sort((a, b) => a.p - b.p);
  const bins: CalibrationBin[] = [];
  const binCount = 5;
  for (let b = 0; b < binCount; b++) {
    const start = Math.floor((b * indexed.length) / binCount);
    const end = Math.floor(((b + 1) * indexed.length) / binCount);
    const slice = indexed.slice(start, end);
    const meanPred = slice.reduce((acc, v) => acc + v.p, 0) / slice.length;
    const obsRate = slice.reduce((acc, v) => acc + v.y, 0) / slice.length;
    bins.push({
      label: `Q${b + 1}`,
      meanPred: Math.round(meanPred * 1e4) / 1e4,
      obsRate: Math.round(obsRate * 1e4) / 1e4,
      count: slice.length,
    });
  }

  const full = fitPeerSlice(ordered, 4.0);
  const liveCount = pool.filter((s) => s.isLive === 1).length;
  const roundedCat: Record<string, number> = {};
  for (const [k, v] of Object.entries(full.catOdds)) roundedCat[k] = Math.round(v * 1e6) / 1e6;

  return {
    poolSize: pool.length,
    liveCount,
    preCount: pool.length - liveCount,
    weights: full.weights.map((v) => Math.round(v * 1e6) / 1e6),
    means: full.means.map((v) => Math.round(v * 1e6) / 1e6),
    stds: full.stds.map((v) => Math.round(v * 1e6) / 1e6),
    catLogOdds: roundedCat,
    cvAuc: Math.round(rocAuc(cvProbs, cvLabels) * 1e4) / 1e4,
    cvBrier: Math.round(brierScore(cvProbs, cvLabels) * 1e4) / 1e4,
    wfAuc: Math.round(rocAuc(wfProbs, wfLabels) * 1e4) / 1e4,
    wfBrier: Math.round(brierScore(wfProbs, wfLabels) * 1e4) / 1e4,
    bins,
  };
}

export interface BootstrapInterval {
  valLow: number;
  valHigh: number;
  launchLow: number;
  launchHigh: number;
  rankLow: number;
  rankHigh: number;
}

export interface BootstrapTarget {
  slug: string;
  category: string | null;
  logTvl: number;
  base5: [number, number, number, number, number];
}

/** Joint 200x bootstrap resampling BOTH 119 live valuation samples & 442 peer pool samples. */
export function runJointBootstrap(
  liveSamples: LiveSample[],
  peerPool: PeerSample[],
  targets: BootstrapTarget[],
  iterations = 200,
): Map<string, BootstrapInterval> {
  const rng = mulberry32(20261114);
  const nL = liveSamples.length;
  const nP = peerPool.length;
  const m = targets.length;

  const valSamples: number[][] = Array.from({ length: m }, () => []);
  const launchSamples: number[][] = Array.from({ length: m }, () => []);
  const rankSamples: number[][] = Array.from({ length: m }, () => []);

  for (let b = 0; b < iterations; b++) {
    const xs = new Array<number>(nL);
    const ys = new Array<number>(nL);
    for (let i = 0; i < nL; i++) {
      const pick = liveSamples[Math.floor(rng() * nL)]!;
      xs[i] = pick.logTvl;
      ys[i] = pick.logMcap;
    }
    const fit = fitHuberLogLinear(xs, ys, 14);

    const pBoot = new Array<PeerSample>(nP);
    for (let i = 0; i < nP; i++) {
      pBoot[i] = peerPool[Math.floor(rng() * nP)]!;
    }
    const pSlice = fitPeerSlice(pBoot, 4.0);

    const preds = targets.map((t, idx) => {
      const launched = Math.max(1, Math.round(predictHuber(fit, t.logTvl)));
      const { prob } = predictPeerFromModel(t.base5, t.category, pSlice.weights, pSlice.means, pSlice.stds, pSlice.catOdds);
      const expected = Math.max(1, Math.round(launched * prob));
      return { idx, launched, expected };
    });

    preds.sort((a, b2) => b2.expected - a.expected || a.idx - b2.idx);
    for (let rnk = 0; rnk < m; rnk++) {
      const item = preds[rnk]!;
      valSamples[item.idx]!.push(item.expected);
      launchSamples[item.idx]!.push(item.launched);
      rankSamples[item.idx]!.push(rnk + 1);
    }
  }

  const out = new Map<string, BootstrapInterval>();
  for (let i = 0; i < m; i++) {
    const vs = valSamples[i]!.sort((a, b) => a - b);
    const ls = launchSamples[i]!.sort((a, b) => a - b);
    const rs = rankSamples[i]!.sort((a, b) => a - b);
    out.set(targets[i]!.slug, {
      valLow: Math.max(1, Math.round(quantile(vs, 0.05))),
      valHigh: Math.max(1, Math.round(quantile(vs, 0.95))),
      launchLow: Math.max(1, Math.round(quantile(ls, 0.05))),
      launchHigh: Math.max(1, Math.round(quantile(ls, 0.95))),
      rankLow: Math.max(1, Math.round(quantile(rs, 0.05))),
      rankHigh: Math.min(m, Math.round(quantile(rs, 0.95))),
    });
  }
  return out;
}
