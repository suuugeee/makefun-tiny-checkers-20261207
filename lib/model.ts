// Empirical Token Radar model (Node 22 stdlib only, deterministic).
// Partitions all 758 protocols, fits Huber log(mcap)~log(tvl) + strictly in-fold standardized
// 6-feature L2 logistic Peer Odds, runs joint 200x bootstrap, and ranks by Expected Value
// = max(1, round(value_if_launched_usd * peer_token_rate)).

import {
  evaluatePeerModel,
  evaluateValuationModel,
  predictHuber,
  predictPeerFromModel,
  runJointBootstrap,
  signedLog1p,
  type LiveSample,
  type LogisticSummary,
  type PeerContribs,
  type PeerSample,
  type RegressionSummary,
} from './stats.ts';

export interface SnapshotProtocol {
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  change_7d: number | null;
  mcap_usd: number | null;
  listed_at: string | null;
  gecko_id: string | null;
  symbol: string | null;
}

export interface Snapshot {
  as_of: string;
  source: string;
  floor_usd: number;
  protocols: SnapshotProtocol[];
  watchlist: string[];
}

export type PreTokenTier = 'watchlist' | 'early' | 'parented';

export interface FarmEconomics {
  recommended_capital_usd: number;
  total_gas_usd: number;
  active_minutes: number;
  hold_days: number;
  tvl_share_pct: number;
  example_airdrop_8pct_usd: number;
  breakeven_fdv_usd: number;
}

export interface BoardRow {
  rank: number;
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  change_7d: number | null;
  mcap_usd: number | null;
  listed_at: string | null;
  gecko_id: string | null;
  symbol: string | null;
  token_status: 'pre-token';
  tier: PreTokenTier;
  in_watchlist: boolean;
  age_days: number | null;
  value_if_launched_usd: number;
  launch_low: number;
  launch_high: number;
  peer_token_rate: number;
  peer_contribs: PeerContribs;
  implied_value_usd: number; // Risk-adjusted Expected Value = round(value_if_launched_usd * peer_token_rate)
  val_low: number;
  val_high: number;
  rank_low: number;
  rank_high: number;
  economics: FarmEconomics;
  farm_steps: string[];
}

export interface RadarRow {
  rank: number;
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  change_7d: number | null;
  listed_at: string | null;
  age_days: number | null;
  tier: PreTokenTier;
  in_watchlist: boolean;
  value_if_launched_usd: number;
  launch_low: number;
  launch_high: number;
  peer_token_rate: number;
  peer_contribs: PeerContribs;
  implied_value_usd: number;
  val_low: number;
  val_high: number;
  rank_low: number;
  rank_high: number;
  economics: FarmEconomics;
}

export interface ExcludedRow {
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  exclusion_reason: 'CEX' | 'Derived Category' | 'Versioned Pool' | 'Wrapped/Staked';
}

export interface LiveRow {
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  mcap_usd: number | null;
  change_7d: number | null;
  symbol: string | null;
}

export interface ScatterPoint {
  slug: string;
  name: string;
  tvl_usd: number;
  mcap_usd: number;
}

export interface PartitionCounts {
  total: number;
  ranked: number;
  watchlist: number;
  early: number;
  parented: number;
  excluded: number;
  excluded_cex: number;
  excluded_derived: number;
  excluded_versioned: number;
  excluded_wrapped: number;
  live: number;
}

export interface RadarData {
  as_of: string;
  source: string;
  floor_usd: number;
  model_version: string;
  counts: PartitionCounts;
  regression: RegressionSummary;
  peer_model: LogisticSummary;
  scatter: ScatterPoint[];
  rows: RadarRow[];
  excluded: ExcludedRow[];
  live: LiveRow[];
}

export class SnapshotError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SnapshotError';
  }
}

export const MODEL_VERSION = 'empirical-3';

const DAY_MS = 86_400_000;
// 缺失上线日期的协议统一排在 Walk-Forward 时间切片末尾，避免被当成早期样本
const MISSING_LISTED_AT = '9999-99-99';
const DERIVED_CATS = new Set(['Bridge', 'Canonical Bridge', 'Liquid Staking', 'Liquid Restaking', 'Restaked BTC']);
const VERSIONED = /\s(V\d+(\.\d+)?|v\d+(\.\d+)?|\d+\.\d+)$/;
const WRAPPED_STAKED = /\b(wrapped|staked|staking)\b/i;

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function round4(n: number): number {
  return Math.round(n * 1e4) / 1e4;
}

export function ageDays(asOf: string, listedAt: string | null): number | null {
  if (listedAt === null) return null;
  const a = Date.parse(`${asOf}T00:00:00Z`);
  const b = Date.parse(`${listedAt}T00:00:00Z`);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return null;
  return Math.max(0, Math.floor((a - b) / DAY_MS));
}

export function isPreToken(p: SnapshotProtocol): boolean {
  return p.mcap_usd === null && p.gecko_id === null && p.symbol === null;
}

function exclusionReason(p: SnapshotProtocol): ExcludedRow['exclusion_reason'] | null {
  if (p.category === 'CEX') return 'CEX';
  if (p.category !== null && DERIVED_CATS.has(p.category)) return 'Derived Category';
  if (VERSIONED.test(p.name)) return 'Versioned Pool';
  if (WRAPPED_STAKED.test(p.name)) return 'Wrapped/Staked';
  return null;
}

function base5Features(p: SnapshotProtocol, asOf: string): [number, number, number, number, number] {
  const logTvl = Math.log(Math.max(p.tvl_usd, 1));
  const growth = signedLog1p(Math.min(200, Math.max(-90, p.change_7d ?? 0)));
  const age = ageDays(asOf, p.listed_at);
  const ageMissing = age === null ? 1 : 0;
  const logAge = Math.log((age ?? 365) + 1);
  const logChains = Math.log(Math.max(p.chains.length, 1));
  return [logTvl, growth, logAge, ageMissing, logChains];
}

function chainOf(p: SnapshotProtocol): string {
  return p.chains.length > 0 ? p.chains[0]! : 'its primary chain';
}

function gasTierFor(chain: string): { setup: number; weekly: number; exit: number } {
  const c = chain.toLowerCase();
  if (c === 'ethereum') return { setup: 10, weekly: 4, exit: 6 };
  if (c === 'solana' || c === 'sui' || c === 'aptos' || c === 'ton') return { setup: 1, weekly: 1, exit: 1 };
  return { setup: 3, weekly: 1.5, exit: 2 };
}

function capitalFor(p: SnapshotProtocol): number {
  if (p.tvl_usd >= 1_000_000_000) return 500;
  if (p.tvl_usd >= 250_000_000) return 300;
  if (p.tvl_usd >= 50_000_000) return 200;
  if (p.tvl_usd >= 15_000_000) return 100;
  return 50;
}

function holdDaysFor(age: number | null): number {
  if (age === null) return 45;
  if (age < 180) return 60;
  if (age < 365) return 45;
  return 30;
}

function computeEconomics(p: SnapshotProtocol, age: number | null, expectedUsd: number): FarmEconomics {
  const capital = capitalFor(p);
  const hold = holdDaysFor(age);
  const gas = gasTierFor(chainOf(p));
  const weeks = Math.max(1, Math.ceil(hold / 7));
  const totalGas = round2(gas.setup + weeks * gas.weekly + gas.exit);
  const activeMinutes = 30 + weeks * 8;
  const tvl = Math.max(p.tvl_usd, 1);
  const tvlShare = capital / tvl;
  const exampleAirdrop = round2(tvlShare * expectedUsd * 0.08);
  const breakevenFdv = Math.round(totalGas / Math.max(tvlShare * 0.08, 1e-12));
  return {
    recommended_capital_usd: capital,
    total_gas_usd: totalGas,
    active_minutes: activeMinutes,
    hold_days: hold,
    tvl_share_pct: Number((tvlShare * 100).toFixed(6)),
    example_airdrop_8pct_usd: exampleAirdrop,
    breakeven_fdv_usd: breakevenFdv,
  };
}

function actionFor(p: SnapshotProtocol, capital: number, chain: string): string {
  const c = (p.category ?? '').toLowerCase();
  const name = p.name;
  if (c.includes('lend') || c.includes('cdp') || c.includes('collateral')) {
    return `Supply $${capital} of USDC or blue-chip collateral to ${name} on ${chain} and borrow 25% against it to register both sides.`;
  }
  if (c.includes('dex') || c.includes('yield') || c.includes('farm')) {
    return `Provide $${capital} of balanced liquidity to ${name}'s top pool on ${chain} and stake the LP receipt if offered.`;
  }
  if (c.includes('bridge')) {
    return `Bridge $${capital} of USDC via ${name} to ${chain} across two transfers and swap 10% on arrival.`;
  }
  if (c.includes('stak')) {
    return `Stake $${capital} of the native asset through ${name} on ${chain} and retain the receipt token in the same wallet.`;
  }
  if (c.includes('perpetual') || c.includes('derivative') || c.includes('options')) {
    return `Deposit $${capital} USDC margin on ${name} (${chain}) and execute at least 3 hedged trades.`;
  }
  if (c.includes('prediction')) {
    return `Fund $${capital} on ${name} (${chain}) and open positions across 3 distinct active markets.`;
  }
  if (c.includes('curator') || c.includes('allocator')) {
    return `Deposit $${capital} into ${name}'s flagship curated vault on ${chain} and hold the vault shares.`;
  }
  if (c.includes('stable') || c.includes('rwa')) {
    return `Mint or deposit $${capital} of ${name}'s yield-bearing asset on ${chain} and hold it on-chain.`;
  }
  return `Deposit $${capital} of USDC into ${name}'s core pool on ${chain} and keep the position active across snapshots.`;
}

function clampStep(s: string): string {
  const t = s.trim();
  if (t.length > 600) return `${t.slice(0, 596)}...`;
  if (t.length < 20) return `${t} Verify on the official app.`;
  return t;
}

export function buildFarmSteps(p: SnapshotProtocol, econ: FarmEconomics): string[] {
  const chain = chainOf(p);
  const gas = gasTierFor(chain);
  const cap = econ.recommended_capital_usd;
  const cadence = (p.change_7d ?? 0) >= 15 ? 'twice weekly' : 'weekly';
  const sec = p.chains.length > 1 ? p.chains[1]! : null;
  const shareStr = econ.tvl_share_pct >= 0.0001 ? `${econ.tvl_share_pct.toFixed(4)}%` : `${econ.tvl_share_pct.toExponential(2)}%`;

  return [
    clampStep(
      `Provision an isolated wallet on ${chain} with $${cap} principal + $${econ.total_gas_usd} total gas buffer. Cost: $${gas.setup} setup gas. Time: 5 min.`,
    ),
    clampStep(
      `${actionFor(p, cap, chain)} Cost: $${cap} capital + $${gas.setup} gas. Time: 15 min.`,
    ),
    clampStep(
      sec
        ? `Maintain organic cadence ${cadence} between ${chain} and ${sec} (rebalance or claim). Cost: ~$${gas.weekly}/wk gas. Time: 8 min/wk.`
        : `Maintain organic cadence ${cadence} on ${p.name} (top-up, swap, or vote). Cost: ~$${gas.weekly}/wk gas. Time: 8 min/wk.`,
    ),
    clampStep(
      `Hold for ${econ.hold_days} days (~${shareStr} TVL share; 8% community scenario ~$${econ.example_airdrop_8pct_usd}, breakeven FDV ~$${(econ.breakeven_fdv_usd / 1e6).toFixed(1)}M). Cost: $${cap} locked. Time: ${econ.hold_days} days.`,
    ),
    clampStep(
      `Check ${p.name}'s official points page biweekly and revoke unused token approvals. Cost: $0 to check. Time: 5 min/2wk.`,
    ),
    clampStep(
      `Log entry tx hashes, wallet, and exit date before unwinding (${econ.active_minutes} min total active effort). Cost: ~$${gas.exit} exit gas. Time: 10 min.`,
    ),
  ];
}

export function buildRadar(snapshot: Snapshot): { board: BoardRow[]; radar: RadarData } {
  const watchlistSet = new Set(snapshot.watchlist);
  const liveProtocols: SnapshotProtocol[] = [];
  const excludedRows: ExcludedRow[] = [];
  const rankedCandidates: { p: SnapshotProtocol; tier: PreTokenTier }[] = [];

  let exclCex = 0, exclDerived = 0, exclVersioned = 0, exclWrapped = 0;
  let countWatchlist = 0, countEarly = 0, countParented = 0;

  for (const p of snapshot.protocols) {
    if (!isPreToken(p)) {
      liveProtocols.push(p);
      continue;
    }
    if (watchlistSet.has(p.slug)) {
      rankedCandidates.push({ p, tier: 'watchlist' });
      countWatchlist++;
      continue;
    }
    const reason = exclusionReason(p);
    if (reason !== null) {
      if (reason === 'CEX') exclCex++;
      else if (reason === 'Derived Category') exclDerived++;
      else if (reason === 'Versioned Pool') exclVersioned++;
      else exclWrapped++;
      excludedRows.push({
        slug: p.slug,
        name: p.name,
        category: p.category,
        chains: p.chains,
        tvl_usd: p.tvl_usd,
        exclusion_reason: reason,
      });
      continue;
    }
    if (p.tvl_usd < snapshot.floor_usd) {
      rankedCandidates.push({ p, tier: 'early' });
      countEarly++;
    } else {
      rankedCandidates.push({ p, tier: 'parented' });
      countParented++;
    }
  }

  if (rankedCandidates.length + excludedRows.length + liveProtocols.length !== snapshot.protocols.length) {
    throw new SnapshotError('Protocol partition sum mismatch');
  }

  const liveSamples: LiveSample[] = liveProtocols
    .filter((p) => p.category !== 'CEX' && (p.mcap_usd ?? 0) > 0 && p.tvl_usd > 0)
    .map((p) => ({
      slug: p.slug,
      category: p.category,
      tvl: p.tvl_usd,
      mcap: p.mcap_usd!,
      logTvl: Math.log(p.tvl_usd),
      logMcap: Math.log(p.mcap_usd!),
      growth: Math.min(120, Math.max(-60, p.change_7d ?? 0)),
      logAge: Math.log(Math.max(ageDays(snapshot.as_of, p.listed_at) ?? 365, 1)),
      logChains: Math.log(Math.max(p.chains.length, 1)),
      listedAtKey: p.listed_at || MISSING_LISTED_AT,
    }));

  const regression = evaluateValuationModel(liveSamples);

  const peerPool: PeerSample[] = [
    ...liveProtocols
      .filter((p) => exclusionReason(p) === null)
      .map((p) => ({
        slug: p.slug,
        category: p.category,
        isLive: 1,
        base5: base5Features(p, snapshot.as_of),
        listedAtKey: p.listed_at || MISSING_LISTED_AT,
      })),
    ...rankedCandidates.map(({ p }) => ({
      slug: p.slug,
      category: p.category,
      isLive: 0,
      base5: base5Features(p, snapshot.as_of),
      listedAtKey: p.listed_at || MISSING_LISTED_AT,
    })),
  ];

  const peerModel = evaluatePeerModel(peerPool);

  const bootstrapMap = runJointBootstrap(
    liveSamples,
    peerPool,
    rankedCandidates.map(({ p }) => ({
      slug: p.slug,
      category: p.category,
      logTvl: Math.log(Math.max(p.tvl_usd, 1)),
      base5: base5Features(p, snapshot.as_of),
    })),
    200,
  );

  const scored = rankedCandidates.map(({ p, tier }) => {
    const age = ageDays(snapshot.as_of, p.listed_at);
    const valIfLaunched = Math.max(1, Math.round(predictHuber(regression.fit, Math.log(Math.max(p.tvl_usd, 1)))));
    const b5 = base5Features(p, snapshot.as_of);
    const { prob, contribs } = predictPeerFromModel(
      b5,
      p.category,
      peerModel.weights,
      peerModel.means,
      peerModel.stds,
      peerModel.catLogOdds,
    );
    const peerRate = round4(prob);
    const expectedVal = Math.max(1, Math.round(valIfLaunched * prob));
    const ci = bootstrapMap.get(p.slug)!;
    const econ = computeEconomics(p, age, expectedVal);
    return { p, tier, age, valIfLaunched, peerRate, contribs, expectedVal, ci, econ };
  });

  scored.sort(
    (a, b) =>
      b.expectedVal - a.expectedVal ||
      b.p.tvl_usd - a.p.tvl_usd ||
      (a.p.slug < b.p.slug ? -1 : a.p.slug > b.p.slug ? 1 : 0),
  );

  const board: BoardRow[] = scored.map((s, i) => ({
    rank: i + 1,
    slug: s.p.slug,
    name: s.p.name,
    category: s.p.category,
    chains: s.p.chains,
    tvl_usd: s.p.tvl_usd,
    change_7d: s.p.change_7d,
    mcap_usd: s.p.mcap_usd,
    listed_at: s.p.listed_at,
    gecko_id: s.p.gecko_id,
    symbol: s.p.symbol,
    token_status: 'pre-token',
    tier: s.tier,
    in_watchlist: s.tier === 'watchlist',
    age_days: s.age,
    value_if_launched_usd: s.valIfLaunched,
    launch_low: s.ci.launchLow,
    launch_high: s.ci.launchHigh,
    peer_token_rate: s.peerRate,
    peer_contribs: s.contribs,
    implied_value_usd: s.expectedVal,
    val_low: s.ci.valLow,
    val_high: s.ci.valHigh,
    rank_low: s.ci.rankLow,
    rank_high: s.ci.rankHigh,
    economics: s.econ,
    farm_steps: buildFarmSteps(s.p, s.econ),
  }));

  const liveSorted: LiveRow[] = liveProtocols
    .slice()
    .sort((a, b) => (b.mcap_usd ?? 0) - (a.mcap_usd ?? 0) || b.tvl_usd - a.tvl_usd || (a.slug < b.slug ? -1 : 1))
    .map((p) => ({
      slug: p.slug,
      name: p.name,
      category: p.category,
      chains: p.chains,
      tvl_usd: p.tvl_usd,
      mcap_usd: p.mcap_usd,
      change_7d: p.change_7d,
      symbol: p.symbol,
    }));

  excludedRows.sort((a, b) => b.tvl_usd - a.tvl_usd || (a.slug < b.slug ? -1 : 1));

  const radar: RadarData = {
    as_of: snapshot.as_of,
    source: snapshot.source,
    floor_usd: snapshot.floor_usd,
    model_version: MODEL_VERSION,
    counts: {
      total: snapshot.protocols.length,
      ranked: board.length,
      watchlist: countWatchlist,
      early: countEarly,
      parented: countParented,
      excluded: excludedRows.length,
      excluded_cex: exclCex,
      excluded_derived: exclDerived,
      excluded_versioned: exclVersioned,
      excluded_wrapped: exclWrapped,
      live: liveSorted.length,
    },
    regression,
    peer_model: peerModel,
    scatter: liveSamples.map((s) => ({
      slug: s.slug,
      name: snapshot.protocols.find((p) => p.slug === s.slug)!.name,
      tvl_usd: s.tvl,
      mcap_usd: s.mcap,
    })),
    rows: board.map((r) => ({
      rank: r.rank,
      slug: r.slug,
      name: r.name,
      category: r.category,
      chains: r.chains,
      tvl_usd: r.tvl_usd,
      change_7d: r.change_7d,
      listed_at: r.listed_at,
      age_days: r.age_days,
      tier: r.tier,
      in_watchlist: r.in_watchlist,
      value_if_launched_usd: r.value_if_launched_usd,
      launch_low: r.launch_low,
      launch_high: r.launch_high,
      peer_token_rate: r.peer_token_rate,
      peer_contribs: r.peer_contribs,
      implied_value_usd: r.implied_value_usd,
      val_low: r.val_low,
      val_high: r.val_high,
      rank_low: r.rank_low,
      rank_high: r.rank_high,
      economics: r.economics,
    })),
    excluded: excludedRows,
    live: liveSorted,
  };

  return { board, radar };
}

export function parseSnapshot(text: string): Snapshot {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new SnapshotError('snapshot.json is not valid JSON');
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new SnapshotError('snapshot.json must be a JSON object');
  }
  const o = raw as Record<string, unknown>;
  if (typeof o.as_of !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(o.as_of)) {
    throw new SnapshotError('snapshot.json missing valid as_of date');
  }
  if (typeof o.source !== 'string') throw new SnapshotError('snapshot.json missing source');
  if (typeof o.floor_usd !== 'number' || !Number.isSafeInteger(o.floor_usd) || o.floor_usd <= 0) {
    throw new SnapshotError('snapshot.json missing positive integer floor_usd');
  }
  if (!Array.isArray(o.protocols)) throw new SnapshotError('snapshot.json missing protocols array');
  if (!Array.isArray(o.watchlist) || o.watchlist.some((s) => typeof s !== 'string')) {
    throw new SnapshotError('snapshot.json missing watchlist string array');
  }
  const protocols = o.protocols.map((v, i) => {
    if (typeof v !== 'object' || v === null || Array.isArray(v)) {
      throw new SnapshotError(`snapshot.json protocol[${i}] is not an object`);
    }
    const p = v as Record<string, unknown>;
    if (typeof p.slug !== 'string' || typeof p.name !== 'string' || typeof p.tvl_usd !== 'number' || !Number.isFinite(p.tvl_usd)) {
      throw new SnapshotError(`snapshot.json protocol[${i}] lacks slug, name, or tvl_usd`);
    }
    return {
      slug: p.slug,
      name: p.name,
      category: typeof p.category === 'string' ? p.category : null,
      chains: Array.isArray(p.chains) ? p.chains.filter((c): c is string => typeof c === 'string') : [],
      tvl_usd: p.tvl_usd,
      change_7d: typeof p.change_7d === 'number' && Number.isFinite(p.change_7d) ? p.change_7d : null,
      mcap_usd: typeof p.mcap_usd === 'number' && Number.isFinite(p.mcap_usd) ? p.mcap_usd : null,
      listed_at: typeof p.listed_at === 'string' ? p.listed_at : null,
      gecko_id: typeof p.gecko_id === 'string' ? p.gecko_id : null,
      symbol: typeof p.symbol === 'string' ? p.symbol : null,
    };
  });
  return {
    as_of: o.as_of,
    source: o.source,
    floor_usd: o.floor_usd,
    protocols,
    watchlist: o.watchlist as string[],
  };
}

export function boardIssue(board: BoardRow[], snapshot: Snapshot): string | null {
  if (board.length < 100 || board.length > 4000) {
    return `board has ${board.length} rows (must be 100..4000)`;
  }
  const slugs = new Set(board.map((r) => r.slug));
  if (slugs.size !== board.length) return 'duplicate slug in board';
  const missing = snapshot.watchlist.filter((s) => !slugs.has(s));
  if (missing.length > 0) return `misses ${missing.length} watchlist slug(s): ${missing.slice(0, 5).join(', ')}`;
  const ranks = board.map((r) => r.rank).sort((a, b) => a - b);
  for (let i = 0; i < ranks.length; i++) {
    if (ranks[i] !== i + 1) return `rank ${i + 1} is ${ranks[i]}`;
  }
  for (let i = 1; i < board.length; i++) {
    if (board[i]!.implied_value_usd > board[i - 1]!.implied_value_usd) {
      return `row ${i + 1} outranks row ${i} on implied_value_usd`;
    }
  }
  if (board.length >= 2 && board[0]!.implied_value_usd === board[board.length - 1]!.implied_value_usd) {
    return `all ${board.length} rows share identical implied_value_usd`;
  }
  for (const r of board) {
    if (r.farm_steps.length < 3 || r.farm_steps.length > 12) return `${r.slug} has ${r.farm_steps.length} farm_steps`;
    for (const s of r.farm_steps) {
      const t = s.trim();
      if (t.length < 20 || t.length > 600) return `${r.slug} farm_step length ${t.length} out of 20..600`;
    }
    if (!Number.isSafeInteger(r.implied_value_usd) || r.implied_value_usd <= 0 || r.implied_value_usd > 100_000_000_000_000) {
      return `${r.slug} has invalid implied_value_usd ${r.implied_value_usd}`;
    }
  }
  return null;
}

export function dataScript(radar: RadarData): string {
  return `window.RADAR=${JSON.stringify(radar)};\n`;
}
