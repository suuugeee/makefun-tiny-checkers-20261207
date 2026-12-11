// Deterministic valuation model and farm plan generator for Token Radar (token-radar-01).
//
// Scores pre-token protocols strictly from sealed snapshot metrics:
//   base         = tvl_usd * base_multiple * category_factor(category)
//   growth_mult  = 1 + (clamp(change_7d ?? 0, -60, 120) / 100) * growth_weight
//   maturity     = maturity_floor + (min(age_days ?? unknown_age_days, maturity_days) / maturity_days) * maturity_range
//   chain_mult   = 1 + min(max(chains.length - 1, 0), 5) * chain_bonus
//   implied_usd  = max(1, round(base * growth_mult * maturity * chain_mult))
//
// Live-token protocols (mcap_usd, gecko_id, or symbol present) are kept strictly separate as market benchmarks.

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

export interface ModelConstants {
  base_multiple: number;
  growth_weight: number;
  growth_floor: number;
  growth_cap: number;
  maturity_floor: number;
  maturity_range: number;
  maturity_days: number;
  unknown_age_days: number;
  chain_bonus: number;
}

export const MODEL: ModelConstants = {
  base_multiple: 0.25,
  growth_weight: 0.5,
  growth_floor: -60,
  growth_cap: 120,
  maturity_floor: 0.6,
  maturity_range: 0.4,
  maturity_days: 1095,
  unknown_age_days: 365,
  chain_bonus: 0.03,
};

export const MODEL_VERSION = 'radar-2';
export const EARLY_ROWS = 160;
export const LIVE_ROWS = 30;

export interface FarmStep {
  text: string;
  cost: string;
  time: string;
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
  in_watchlist: boolean;
  age_days: number | null;
  radar_score: number;
  implied_value_usd: number;
  model: {
    base_multiple: number;
    category_factor: number;
    growth_pct: number;
    growth_multiplier: number;
    maturity_multiplier: number;
    chain_multiplier: number;
    age_days: number | null;
  };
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
  in_watchlist: boolean;
  radar_score: number;
  implied_value_usd: number;
  category_factor: number;
  growth_multiplier: number;
  maturity_multiplier: number;
  chain_multiplier: number;
}

export interface LiveRow {
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  mcap_usd: number | null;
  change_7d: number | null;
  mcap_tvl_ratio: number | null;
}

export interface RadarData {
  as_of: string;
  source: string;
  floor_usd: number;
  model: ModelConstants;
  model_version: string;
  watchlist_size: number;
  board_size: number;
  early_size: number;
  live_size: number;
  rows: RadarRow[];
  live: LiveRow[];
}

export class SnapshotError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SnapshotError';
  }
}

const DAY_MS = 86_400_000;
const VERSIONED = /\s(V\d+(\.\d+)?|v\d+(\.\d+)?|\d+\.\d+)$/;

function finite(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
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

/** Category capital-efficiency / fee-capture factor derived strictly from protocol category. */
export function categoryFactor(category: string | null): number {
  const c = (category ?? '').toLowerCase();
  if (c.includes('derivative') || c.includes('perpetual') || c.includes('prediction') || c.includes('options')) return 1.25;
  if (c.includes('dex') || c.includes('ai') || c.includes('privacy')) return 1.15;
  if (c.includes('lending') || c.includes('cdp') || c.includes('rwa') || c.includes('stablecoin')) return 1.05;
  if (c.includes('yield') || c.includes('restak') || c.includes('curator') || c.includes('allocator')) return 0.95;
  if (c.includes('bridge') || c.includes('farm')) return 0.85;
  return 1.0;
}

export function impliedValue(
  protocol: SnapshotProtocol,
  asOf: string,
  model: ModelConstants,
): {
  implied: number;
  catFactor: number;
  growthPct: number;
  growthMult: number;
  maturityMult: number;
  chainMult: number;
  age: number | null;
} {
  const age = ageDays(asOf, protocol.listed_at);
  const catFactor = categoryFactor(protocol.category);
  const rawGrowth = finite(protocol.change_7d, 0);
  const growthPct = Math.min(model.growth_cap, Math.max(model.growth_floor, rawGrowth));
  const growthMult = 1 + (growthPct / 100) * model.growth_weight;
  const ageForModel = age ?? model.unknown_age_days;
  const maturityMult =
    model.maturity_floor +
    (Math.min(Math.max(ageForModel, 0), model.maturity_days) / model.maturity_days) * model.maturity_range;
  const extraChains = Math.min(Math.max(protocol.chains.length - 1, 0), 5);
  const chainMult = 1 + extraChains * model.chain_bonus;
  const base = protocol.tvl_usd * model.base_multiple * catFactor;
  const implied = Math.max(1, Math.round(base * growthMult * maturityMult * chainMult));
  return { implied, catFactor, growthPct, growthMult, maturityMult, chainMult, age };
}

/** Deterministic 0-100 conviction score combining TVL scale, 7d growth, maturity, and watchlist status. */
function computeRadarScore(
  tvlUsd: number,
  growthPct: number,
  maturityMult: number,
  inWatchlist: boolean,
): number {
  const tvlScore = Math.min(45, Math.max(0, (Math.log10(Math.max(tvlUsd, 1)) - 6.5) * 15));
  const growthScore = Math.min(25, Math.max(0, ((growthPct + 20) / 100) * 25));
  const maturityScore = Math.min(20, Math.max(0, ((maturityMult - 0.6) / 0.4) * 20));
  const floorBonus = inWatchlist ? 10 : 0;
  return Math.min(100, Math.max(1, Math.round(tvlScore + growthScore + maturityScore + floorBonus)));
}

export function isPreToken(p: SnapshotProtocol): boolean {
  return p.mcap_usd === null && p.gecko_id === null && p.symbol === null;
}

export function isRankable(p: SnapshotProtocol): boolean {
  return isPreToken(p) && p.category !== 'CEX' && !VERSIONED.test(p.name);
}

export function buildBoard(snapshot: Snapshot, model: ModelConstants = MODEL): BoardRow[] {
  const index = new Map(snapshot.protocols.map((p) => [p.slug, p]));
  const watchlistSet = new Set(snapshot.watchlist);
  const chosen = new Map<string, SnapshotProtocol>();

  for (const slug of snapshot.watchlist) {
    const p = index.get(slug);
    if (p !== undefined) chosen.set(slug, p);
  }

  const early = snapshot.protocols
    .filter((p) => !chosen.has(p.slug) && isRankable(p) && p.tvl_usd < snapshot.floor_usd)
    .sort((a, b) => b.tvl_usd - a.tvl_usd || (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0))
    .slice(0, EARLY_ROWS);

  for (const p of early) chosen.set(p.slug, p);

  const scored = [...chosen.values()].map((p) => {
    const res = impliedValue(p, snapshot.as_of, model);
    const inWatchlist = watchlistSet.has(p.slug);
    const radarScore = computeRadarScore(p.tvl_usd, res.growthPct, res.maturityMult, inWatchlist);
    return { p, inWatchlist, radarScore, ...res };
  });

  scored.sort(
    (a, b) =>
      b.implied - a.implied ||
      b.p.tvl_usd - a.p.tvl_usd ||
      (a.p.slug < b.p.slug ? -1 : a.p.slug > b.p.slug ? 1 : 0),
  );

  return scored.map((s, i) => ({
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
    in_watchlist: s.inWatchlist,
    age_days: s.age,
    radar_score: s.radarScore,
    implied_value_usd: s.implied,
    model: {
      base_multiple: model.base_multiple,
      category_factor: round4(s.catFactor),
      growth_pct: s.growthPct,
      growth_multiplier: round4(s.growthMult),
      maturity_multiplier: round4(s.maturityMult),
      chain_multiplier: round4(s.chainMult),
      age_days: s.age,
    },
    farm_steps: farmSteps(s.p, s.age).map(stepText),
  }));
}

export function stepText(step: FarmStep): string {
  let s = `${step.text} Cost: ${step.cost}. Time: ${step.time}.`;
  if (s.length > 600) s = `${s.slice(0, 596)}...`;
  if (s.length < 20) s = `${s} Hold the position and verify on the protocol app.`;
  return s;
}

function chainOf(p: SnapshotProtocol): string {
  return p.chains.length > 0 ? p.chains[0]! : 'its primary chain';
}

function gasEstimateFor(chain: string): { setup: number; weekly: number } {
  const c = chain.toLowerCase();
  if (c === 'ethereum') return { setup: 12, weekly: 5 };
  if (c === 'solana' || c === 'sui' || c === 'aptos' || c === 'ton') return { setup: 1, weekly: 1 };
  return { setup: 3, weekly: 2 };
}

function capitalFor(p: SnapshotProtocol): number {
  if (p.tvl_usd >= 5_000_000_000) return 300;
  if (p.tvl_usd >= 1_000_000_000) return 200;
  if (p.tvl_usd >= 100_000_000) return 100;
  return 50;
}

function holdDaysFor(age: number | null): number {
  if (age === null) return 30;
  if (age < 180) return 60;
  if (age < 365) return 45;
  return 30;
}

function actionFor(p: SnapshotProtocol, capital: number, chain: string): string {
  const c = (p.category ?? '').toLowerCase();
  const name = p.name;
  if (c.includes('lend') || c.includes('cdp') || c.includes('collateral')) {
    return `Supply $${capital} of USDC or blue-chip collateral to ${name} on ${chain} and borrow 25% against it to register both sides.`;
  }
  if (c.includes('dex') || c.includes('yield') || c.includes('leveraged farm')) {
    return `Provide $${capital} of balanced liquidity to ${name}'s highest-volume pool on ${chain} and stake the LP receipt if offered.`;
  }
  if (c.includes('bridge')) {
    return `Bridge $${capital} of USDC to ${chain} via ${name} in two separate transfers and swap 10% inside the destination app.`;
  }
  if (c.includes('staking') || c.includes('restak')) {
    return `Restake $${capital} of the native staking asset through ${name} on ${chain} and hold the receipt token in the same wallet.`;
  }
  if (c.includes('perpetual') || c.includes('derivative') || c.includes('options')) {
    return `Deposit $${capital} of USDC margin on ${name} (${chain}) and execute at least 3 delta-neutral or hedged trades.`;
  }
  if (c.includes('prediction')) {
    return `Fund $${capital} on ${name} (${chain}) and take positions across 3 distinct active markets to build volume.`;
  }
  if (c.includes('curator') || c.includes('allocator')) {
    return `Deposit $${capital} into ${name}'s flagship curated vault on ${chain} and keep the vault shares unstaked or in-protocol.`;
  }
  if (c.includes('stable') || c.includes('rwa')) {
    return `Mint or deposit $${capital} of ${name}'s yield-bearing stable or RWA asset on ${chain} and hold it on-chain.`;
  }
  return `Deposit $${capital} of USDC into ${name}'s core pool on ${chain} and keep the position active across snapshots.`;
}

export function farmSteps(p: SnapshotProtocol, age: number | null): FarmStep[] {
  const chain = chainOf(p);
  const capital = capitalFor(p);
  const hold = holdDaysFor(age);
  const gas = gasEstimateFor(chain);
  const action = actionFor(p, capital, chain);
  const cadence = (p.change_7d ?? 0) >= 15 ? 'twice a week' : 'once a week';
  const secondaryChain = p.chains.length > 1 ? p.chains[1]! : null;

  return [
    {
      text: `Provision a dedicated farming wallet on ${chain} funded with $${capital + gas.setup * 3} equivalent so principal and gas stay isolated.`,
      cost: `$${gas.setup} initial gas + $${capital} principal`,
      time: '5 minutes',
    },
    {
      text: action,
      cost: `$${capital} capital + ~$${gas.setup} ${chain} gas`,
      time: '15 minutes',
    },
    {
      text: secondaryChain
        ? `Maintain organic cadence ${cadence}: execute one rebalance, claim, or cross-chain check between ${chain} and ${secondaryChain}.`
        : `Maintain organic cadence ${cadence}: execute one deposit top-up, swap, or governance check on ${p.name}.`,
      cost: `~$${gas.weekly} gas per week`,
      time: '10 minutes per week',
    },
    {
      text: `Hold the active position continuously for at least ${hold} days so multiple epoch and TVL snapshots record your address.`,
      cost: `$${capital} locked principal (0% fee to hold)`,
      time: `${hold} days`,
    },
    {
      text: `Track points or referral multipliers on ${p.name}'s official app each fortnight and verify contract approvals before interacting.`,
      cost: '$0 to check (revoke unused approvals ~$1)',
      time: '5 minutes biweekly',
    },
    {
      text: `Record entry tx hashes, wallet address, and exit date in a farm ledger before unwinding so Sybil checks and taxes stay clean.`,
      cost: '$0 (~$2 exit gas when unwinding)',
      time: '10 minutes at exit',
    },
  ];
}

export function liveRows(snapshot: Snapshot): LiveRow[] {
  return snapshot.protocols
    .filter((p) => !isPreToken(p) && p.category !== 'CEX')
    .sort((a, b) => (b.mcap_usd ?? 0) - (a.mcap_usd ?? 0) || b.tvl_usd - a.tvl_usd)
    .slice(0, LIVE_ROWS)
    .map((p) => ({
      slug: p.slug,
      name: p.name,
      category: p.category,
      chains: p.chains,
      tvl_usd: p.tvl_usd,
      mcap_usd: p.mcap_usd,
      change_7d: p.change_7d,
      mcap_tvl_ratio: p.mcap_usd !== null && p.tvl_usd > 0 ? round4(p.mcap_usd / p.tvl_usd) : null,
    }));
}

export function radarRow(row: BoardRow): RadarRow {
  return {
    rank: row.rank,
    slug: row.slug,
    name: row.name,
    category: row.category,
    chains: row.chains,
    tvl_usd: row.tvl_usd,
    change_7d: row.change_7d,
    listed_at: row.listed_at,
    age_days: row.age_days,
    in_watchlist: row.in_watchlist,
    radar_score: row.radar_score,
    implied_value_usd: row.implied_value_usd,
    category_factor: row.model.category_factor,
    growth_multiplier: row.model.growth_multiplier,
    maturity_multiplier: row.model.maturity_multiplier,
    chain_multiplier: row.model.chain_multiplier,
  };
}

export function buildRadar(snapshot: Snapshot, model: ModelConstants = MODEL): { board: BoardRow[]; radar: RadarData } {
  const board = buildBoard(snapshot, model);
  const live = liveRows(snapshot);
  const watchlistSet = new Set(snapshot.watchlist);
  const early = board.filter((r) => !watchlistSet.has(r.slug)).length;
  const radar: RadarData = {
    as_of: snapshot.as_of,
    source: snapshot.source,
    floor_usd: snapshot.floor_usd,
    model,
    model_version: MODEL_VERSION,
    watchlist_size: snapshot.watchlist.length,
    board_size: board.length,
    early_size: early,
    live_size: live.length,
    rows: board.map(radarRow),
    live,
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
