// Empirical statistical modeling for Token Radar (Node 22 stdlib only, 100% deterministic).
// Provides IRLS Huber regression, 5-fold & walk-forward CV, L2 logistic regression (IRLS),
// ROC-AUC / Brier / calibration bins, and seeded bootstrap confidence & rank intervals.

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
  medAeImprovementPct: number;
  covariates: CovariateCheck[];
}

export interface CalibrationBin {
  label: string;
  meanPred: number;
  obsRate: number;
  count: number;
}

export interface LogisticSummary {
  poolSize: number;
  liveCount: number;
  preCount: number;
  weights: number[]; // [intercept, logTvl, growth, logAge, logChains]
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
  // Neutral median residual back-transform minimizes relative error (MedAE) without right-tail outlier inflation.
  const duanFactor = Math.exp(medRes);
  return { intercept: a, slope: b, duanFactor, medianResidual: medRes };
}

export function predictHuber(fit: HuberFit, logTvl: number): number {
  return Math.max(1, Math.exp(fit.intercept + fit.slope * logTvl) * fit.duanFactor);
}

/** Fit OLS on arbitrary design matrix X (with intercept in col 0) via normal equations + small ridge. */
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

  // 5-fold deterministic CV (sorted by slug so fold assignment is invariant)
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

  // Walk-forward validation ordered by listedAtKey (oldest 65% train -> newest 35% test)
  const wfSorted = [...samples].sort((a, b) => (a.listedAtKey < b.listedAtKey ? -1 : a.listedAtKey > b.listedAtKey ? 1 : a.slug < b.slug ? -1 : 1));
  const split = Math.floor(n * 0.65);
  const wfTrain = wfSorted.slice(0, split);
  const wfTest = wfSorted.slice(split);
  const wfFit = fitHuberLogLinear(wfTrain.map((s) => s.logTvl), wfTrain.map((s) => s.logMcap));
  const wfErrs = wfTest.map((t) => Math.abs(Math.log(predictHuber(wfFit, t.logTvl)) - t.logMcap));

  const cvMae = cvErrs.reduce((a, b) => a + b, 0) / cvErrs.length;
  const cvMedAe = median(cvErrs);
  const baselineMae = baseErrs.reduce((a, b) => a + b, 0) / baseErrs.length;
  const baselineMedAe = median(baseErrs);
  const wfMae = wfErrs.reduce((a, b) => a + b, 0) / wfErrs.length;
  const wfMedAe = median(wfErrs);
  const medAeImprovementPct = ((baselineMedAe - cvMedAe) / baselineMedAe) * 100;

  // Test candidate covariates individually against base log(TVL) model via 5-fold CV & walk-forward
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

    // Walk-forward check for covariate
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
        ? 'Improves both 5-fold CV and walk-forward MedAE'
        : `Dropped: degrades/fails held-out MedAE (CV ${cvDelta >= 0 ? '+' : ''}${(cvDelta * 100).toFixed(2)}%, WF ${wfDelta >= 0 ? '+' : ''}${(wfDelta * 100).toFixed(2)}%)`,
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
    medAeImprovementPct,
    covariates,
  };
}

export interface PeerSample {
  slug: string;
  isLive: number; // 1 = live, 0 = pre-token
  features: number[]; // [1, logTvl, growth, logAge, logChains]
  listedAtKey: string;
}

function sigmoid(z: number): number {
  if (z > 20) return 1 - 1e-9;
  if (z < -20) return 1e-9;
  return 1 / (1 + Math.exp(-z));
}

export function fitLogisticIrlS(X: number[][], y: number[], l2 = 2.0, iters = 20): number[] {
  const n = X.length;
  const p = X[0]!.length;
  let w = new Array<number>(p).fill(0);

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

export function predictLogistic(w: number[], features: number[]): number {
  let z = 0;
  for (let j = 0; j < w.length; j++) z += w[j]! * features[j]!;
  return sigmoid(z);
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

export function evaluatePeerModel(pool: PeerSample[]): LogisticSummary {
  const ordered = [...pool].sort((a, b) => (a.slug < b.slug ? -1 : 1));
  const cvProbs: number[] = [];
  const cvLabels: number[] = [];

  for (let fold = 0; fold < 5; fold++) {
    const tr = ordered.filter((_, i) => i % 5 !== fold);
    const te = ordered.filter((_, i) => i % 5 === fold);
    const w = fitLogisticIrlS(tr.map((s) => s.features), tr.map((s) => s.isLive));
    for (const t of te) {
      cvProbs.push(predictLogistic(w, t.features));
      cvLabels.push(t.isLive);
    }
  }

  const wfSorted = [...pool].sort((a, b) => (a.listedAtKey < b.listedAtKey ? -1 : a.listedAtKey > b.listedAtKey ? 1 : a.slug < b.slug ? -1 : 1));
  const split = Math.floor(wfSorted.length * 0.65);
  const wfTr = wfSorted.slice(0, split);
  const wfTe = wfSorted.slice(split);
  const wWf = fitLogisticIrlS(wfTr.map((s) => s.features), wfTr.map((s) => s.isLive));
  const wfProbs = wfTe.map((t) => predictLogistic(wWf, t.features));
  const wfLabels = wfTe.map((t) => t.isLive);

  // 5 equal-count calibration bins from 5-fold CV out-of-fold probabilities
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

  const fullW = fitLogisticIrlS(ordered.map((s) => s.features), ordered.map((s) => s.isLive));
  const liveCount = pool.filter((s) => s.isLive === 1).length;

  return {
    poolSize: pool.length,
    liveCount,
    preCount: pool.length - liveCount,
    weights: fullW.map((v) => Math.round(v * 1e6) / 1e6),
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
  rankLow: number;
  rankHigh: number;
}

/** Deterministic 200-iteration bootstrap on live samples -> 90% value & rank intervals for each ranked protocol. */
export function runBootstrap(
  samples: LiveSample[],
  rankedLogTvls: { slug: string; logTvl: number }[],
  iterations = 200,
): Map<string, BootstrapInterval> {
  const rng = mulberry32(20261114);
  const n = samples.length;
  const m = rankedLogTvls.length;
  const valSamples: number[][] = Array.from({ length: m }, () => []);
  const rankSamples: number[][] = Array.from({ length: m }, () => []);

  for (let b = 0; b < iterations; b++) {
    const xs = new Array<number>(n);
    const ys = new Array<number>(n);
    for (let i = 0; i < n; i++) {
      const pick = samples[Math.floor(rng() * n)]!;
      xs[i] = pick.logTvl;
      ys[i] = pick.logMcap;
    }
    const fit = fitHuberLogLinear(xs, ys, 15);
    const preds = rankedLogTvls.map((r, idx) => ({
      idx,
      val: Math.max(1, Math.round(predictHuber(fit, r.logTvl))),
    }));
    preds.sort((a, b2) => b2.val - a.val || a.idx - b2.idx);
    for (let rnk = 0; rnk < m; rnk++) {
      const item = preds[rnk]!;
      valSamples[item.idx]!.push(item.val);
      rankSamples[item.idx]!.push(rnk + 1);
    }
  }

  const out = new Map<string, BootstrapInterval>();
  for (let i = 0; i < m; i++) {
    const vs = valSamples[i]!.sort((a, b) => a - b);
    const rs = rankSamples[i]!.sort((a, b) => a - b);
    out.set(rankedLogTvls[i]!.slug, {
      valLow: Math.max(1, Math.round(quantile(vs, 0.05))),
      valHigh: Math.max(1, Math.round(quantile(vs, 0.95))),
      rankLow: Math.max(1, Math.round(quantile(rs, 0.05))),
      rankHigh: Math.min(m, Math.round(quantile(rs, 0.95))),
    });
  }
  return out;
}
