// Token Radar (token-radar-01) 内置 Node 22 单元测试与回归校验（零外部依赖）。

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  MODEL_VERSION,
  ageDays,
  boardIssue,
  buildRadar,
  dataScript,
  isPreToken,
  parseSnapshot,
  type Snapshot,
  type SnapshotProtocol,
} from '../lib/model.ts';
import {
  brierScore,
  evaluatePeerModel,
  evaluateValuationModel,
  fitCategoryLogOdds,
  fitHuberLogLinear,
  median,
  predictHuber,
  predictPeerFromModel,
  quantile,
  rocAuc,
  runJointBootstrap,
  signedLog1p,
  type LiveSample,
  type PeerSample,
} from '../lib/stats.ts';
import { buildDossier } from '../vendor/makefun-board.ts';

const REPO_ROOT = new URL('..', import.meta.url).pathname;

// 构造符合真实分层结构的合成快照，覆盖 watchlist、early、parented、4 类排除与 live 样本
function makeSyntheticSnapshot(): Snapshot {
  const protocols: SnapshotProtocol[] = [];
  const watchlist: string[] = [];

  // 1. 12 个 Watchlist 协议（含 2 个原本属于派生/版本规则、但因在 Watchlist 必须保留的协议）
  for (let i = 0; i < 12; i++) {
    const slug = `watch-${i}`;
    watchlist.push(slug);
    protocols.push({
      slug,
      name: i === 0 ? 'Watch Bridge V2' : `Watch Protocol ${i}`,
      category: i === 0 ? 'Bridge' : i % 2 === 0 ? 'Lending' : 'Dexs',
      chains: i % 3 === 0 ? ['Ethereum', 'Arbitrum'] : ['Solana'],
      tvl_usd: 80_000_000 + i * 25_000_000,
      change_7d: i % 2 === 0 ? 12.5 : -4.2,
      mcap_usd: null,
      listed_at: i === 11 ? null : `2025-0${(i % 9) + 1}-15`,
      gecko_id: null,
      symbol: null,
    });
  }

  // 2. 95 个 Early (< 50M) 与 8 个 Parented (>= 50M) 干净 pre-token 协议，合计 115 行排名（满足 100..4000 约束）
  for (let i = 0; i < 95; i++) {
    protocols.push({
      slug: `early-${i}`,
      name: `Early Alpha ${i}`,
      category: i % 3 === 0 ? 'Yield' : i % 3 === 1 ? 'Derivatives' : 'Lending',
      chains: i % 4 === 0 ? ['Base', 'Optimism'] : ['Arbitrum'],
      tvl_usd: 1_500_000 + i * 450_000,
      change_7d: ((i % 7) - 3) * 5,
      mcap_usd: null,
      listed_at: i % 10 === 0 ? '' : `2026-0${(i % 9) + 1}-10`,
      gecko_id: null,
      symbol: null,
    });
  }
  for (let i = 0; i < 8; i++) {
    protocols.push({
      slug: `parented-${i}`,
      name: `Parented Giant ${i}`,
      category: 'Onchain Capital Allocator',
      chains: ['Ethereum', 'Base'],
      tvl_usd: 60_000_000 + i * 15_000_000,
      change_7d: 3.1,
      mcap_usd: null,
      listed_at: '2025-08-01',
      gecko_id: null,
      symbol: null,
    });
  }

  // 3. 4 类应排除的 pre-token 协议各 2 个（共 8 个）
  protocols.push(
    { slug: 'ex-cex-1', name: 'Ex CEX One', category: 'CEX', chains: ['Ethereum'], tvl_usd: 90_000_000, change_7d: 0, mcap_usd: null, listed_at: null, gecko_id: null, symbol: null },
    { slug: 'ex-cex-2', name: 'Ex CEX Two', category: 'CEX', chains: ['Binance'], tvl_usd: 50_000_000, change_7d: 0, mcap_usd: null, listed_at: null, gecko_id: null, symbol: null },
    { slug: 'ex-der-1', name: 'Ex Bridge One', category: 'Bridge', chains: ['Ethereum'], tvl_usd: 40_000_000, change_7d: 1, mcap_usd: null, listed_at: null, gecko_id: null, symbol: null },
    { slug: 'ex-der-2', name: 'Ex LST One', category: 'Liquid Staking', chains: ['Solana'], tvl_usd: 70_000_000, change_7d: 2, mcap_usd: null, listed_at: null, gecko_id: null, symbol: null },
    { slug: 'ex-ver-1', name: 'Proto V2', category: 'Dexs', chains: ['Ethereum'], tvl_usd: 30_000_000, change_7d: 0, mcap_usd: null, listed_at: null, gecko_id: null, symbol: null },
    { slug: 'ex-ver-2', name: 'Proto 2.0', category: 'Lending', chains: ['Base'], tvl_usd: 20_000_000, change_7d: 0, mcap_usd: null, listed_at: null, gecko_id: null, symbol: null },
    { slug: 'ex-wrap-1', name: 'Wrapped Asset', category: 'Yield', chains: ['Ethereum'], tvl_usd: 15_000_000, change_7d: 0, mcap_usd: null, listed_at: null, gecko_id: null, symbol: null },
    { slug: 'ex-wrap-2', name: 'Liquid Staking Pool', category: 'Yield', chains: ['Ethereum'], tvl_usd: 12_000_000, change_7d: 0, mcap_usd: null, listed_at: null, gecko_id: null, symbol: null },
  );

  // 4. 30 个 Live 协议（含 CEX、零 MCap、正常回归样本与缺失日期样本）
  for (let i = 0; i < 30; i++) {
    const tvl = 5_000_000 * (i + 1);
    const mcap = i === 0 ? null : Math.round(Math.exp(7.5 + 0.5 * Math.log(tvl)) * (i % 5 === 0 ? 1.8 : 0.95));
    protocols.push({
      slug: `live-${i}`,
      name: `Live Token ${i}`,
      category: i === 1 ? 'CEX' : i % 3 === 0 ? 'Dexs' : i % 3 === 1 ? 'Lending' : 'Yield',
      chains: i % 2 === 0 ? ['Ethereum', 'Arbitrum'] : ['Solana'],
      tvl_usd: tvl,
      change_7d: (i % 6) - 2,
      mcap_usd: mcap,
      listed_at: i === 29 ? null : `2024-0${(i % 9) + 1}-05`,
      gecko_id: `gecko-${i}`,
      symbol: `LV${i}`,
    });
  }

  return {
    as_of: '2026-11-14',
    source: 'synthetic-fixture',
    floor_usd: 50_000_000,
    protocols,
    watchlist,
  };
}

test('统计基础函数与 Huber 稳健回归边界正确', () => {
  assert.equal(median([]), 0);
  assert.equal(median([3, 1, 2]), 2);
  assert.equal(median([4, 1, 3, 2]), 2.5);
  assert.equal(quantile([], 0.5), 0);
  assert.equal(quantile([10, 20, 30, 40], 0), 10);
  assert.equal(quantile([10, 20, 30, 40], 1), 40);
  assert.equal(signedLog1p(0), 0);
  assert.equal(signedLog1p(-9), -signedLog1p(9));

  // 存在单点极端离群值时，Huber 斜率应保持接近真实对数线性斜率 0.5
  const xs = Array.from({ length: 20 }, (_, i) => 15 + i * 0.4);
  const ys = xs.map((x, i) => (i === 19 ? 28 : 7.5 + 0.5 * x));
  const fit = fitHuberLogLinear(xs, ys);
  assert.ok(Math.abs(fit.slope - 0.5) < 0.05, `unexpected huber slope ${fit.slope}`);
  assert.ok(predictHuber(fit, -100) >= 1);
});

test('evaluateValuationModel 计算同切片 Walk-Forward 基线并保持日期排序一致', () => {
  const samples: LiveSample[] = Array.from({ length: 20 }, (_, i) => {
    const tvl = 1_000_000 * (i + 1);
    const logTvl = Math.log(tvl);
    const logMcap = 7.5 + 0.5 * logTvl + (i >= 13 ? 0.2 : -0.05);
    return {
      slug: `s-${String(i).padStart(2, '0')}`,
      category: i % 2 === 0 ? 'Dexs' : 'Lending',
      tvl,
      mcap: Math.exp(logMcap),
      logTvl,
      logMcap,
      growth: i % 5,
      logAge: Math.log(100 + i * 10),
      logChains: Math.log((i % 3) + 1),
      // 最后一个样本模拟缺失日期且排在末尾
      listedAtKey: i === 19 ? '9999-99-99' : `2025-01-${String(i + 1).padStart(2, '0')}`,
    };
  });

  const summary = evaluateValuationModel(samples);
  assert.equal(summary.sampleCount, 20);
  assert.ok(Number.isFinite(summary.wfMae) && summary.wfMae >= 0);
  assert.ok(Number.isFinite(summary.wfBaselineMae) && summary.wfBaselineMae >= 0);
  assert.ok(Number.isFinite(summary.wfBaselineMedAe) && summary.wfBaselineMedAe >= 0);
  // 同切片下 Huber 误差应显著低于 0.25x TVL 基线
  assert.ok(summary.wfMae < summary.wfBaselineMae);
  assert.ok(summary.cvMedAe < summary.baselineMedAe);
});

test('Peer Odds、分类平滑与联合 Bootstrap 具备确定性与合法区间', () => {
  const pool: PeerSample[] = Array.from({ length: 40 }, (_, i) => ({
    slug: `p-${i}`,
    category: i < 36 ? (i % 2 === 0 ? 'Dexs' : 'Lending') : 'RareCat',
    isLive: i % 2 === 0 ? 1 : 0,
    base5: [16 + (i % 5), (i % 3) - 1, 5 + (i % 3), i % 4 === 0 ? 1 : 0, Math.log((i % 3) + 1)],
    listedAtKey: `2025-02-${String((i % 28) + 1).padStart(2, '0')}`,
  }));

  const catOdds = fitCategoryLogOdds(pool);
  assert.ok('Dexs' in catOdds);
  assert.equal(rocAuc([0.1, 0.9], [1, 1]), 0.5);
  assert.equal(rocAuc([0.2, 0.8], [0, 1]), 1);
  assert.ok(brierScore([0.5, 0.5], [1, 0]) === 0.25);

  const peerSummary = evaluatePeerModel(pool);
  assert.equal(peerSummary.poolSize, 40);
  assert.equal(peerSummary.bins.reduce((sum, b) => sum + b.count, 0), 40);
  const predUnknownCat = predictPeerFromModel(
    pool[0]!.base5,
    'UnseenCategory',
    peerSummary.weights,
    peerSummary.means,
    peerSummary.stds,
    peerSummary.catLogOdds,
  );
  assert.ok(predUnknownCat.prob > 0 && predUnknownCat.prob < 1);

  const liveSamples: LiveSample[] = pool.slice(0, 15).map((p, i) => ({
    slug: p.slug,
    category: p.category,
    tvl: 10_000_000 * (i + 1),
    mcap: 15_000_000 * (i + 1),
    logTvl: Math.log(10_000_000 * (i + 1)),
    logMcap: Math.log(15_000_000 * (i + 1)),
    growth: p.base5[1],
    logAge: p.base5[2],
    logChains: p.base5[4],
    listedAtKey: p.listedAtKey,
  }));
  const targets = pool.slice(0, 5).map((p, i) => ({
    slug: p.slug,
    category: p.category,
    logTvl: Math.log(5_000_000 * (i + 1)),
    base5: p.base5,
  }));

  const bootA = runJointBootstrap(liveSamples, pool, targets, 40);
  const bootB = runJointBootstrap(liveSamples, pool, targets, 40);
  assert.deepEqual([...bootA.entries()], [...bootB.entries()]);
  for (const ci of bootA.values()) {
    assert.ok(ci.valLow <= ci.valHigh);
    assert.ok(ci.launchLow <= ci.launchHigh);
    assert.ok(ci.rankLow >= 1 && ci.rankLow <= ci.rankHigh && ci.rankHigh <= targets.length);
  }
});

test('parseSnapshot、ageDays、isPreToken 与日期兜底一致性校验', () => {
  assert.equal(ageDays('2026-11-14', '2026-11-04'), 10);
  assert.equal(ageDays('2026-11-14', '2026-12-01'), 0);
  assert.equal(ageDays('2026-11-14', null), null);
  assert.equal(ageDays('2026-11-14', 'invalid-date'), null);

  assert.equal(
    isPreToken({
      slug: 'a',
      name: 'A',
      category: null,
      chains: [],
      tvl_usd: 1,
      change_7d: null,
      mcap_usd: null,
      listed_at: null,
      gecko_id: null,
      symbol: null,
    }),
    true,
  );
  assert.equal(
    isPreToken({
      slug: 'b',
      name: 'B',
      category: null,
      chains: [],
      tvl_usd: 1,
      change_7d: null,
      mcap_usd: null,
      listed_at: null,
      gecko_id: 'b-id',
      symbol: null,
    }),
    false,
  );

  assert.throws(() => parseSnapshot('{bad'), /not valid JSON/);
  assert.throws(() => parseSnapshot(JSON.stringify({ as_of: '2026/11/14' })), /as_of/);
  assert.throws(
    () => parseSnapshot(JSON.stringify({ as_of: '2026-11-14', source: 'x', floor_usd: 0, protocols: [], watchlist: [] })),
    /floor_usd/,
  );

  const snap = makeSyntheticSnapshot();
  const parsed = parseSnapshot(JSON.stringify(snap));
  assert.equal(parsed.protocols.length, snap.protocols.length);

  // 回归核验 lib/model.ts 中缺失日期（null 与空字符串）统一映射为 '9999-99-99' 而非 '9999-9-99'
  const modelSrc = readFileSync(join(REPO_ROOT, 'lib/model.ts'), 'utf8');
  assert.equal(modelSrc.includes('9999-9-99'), false);
  assert.equal(modelSrc.includes("MISSING_LISTED_AT = '9999-99-99'"), true);
});

test('buildRadar 全量对账、Watchlist 保护与 boardIssue 反向拦截', () => {
  const snap = makeSyntheticSnapshot();
  const { board, radar } = buildRadar(snap);

  assert.equal(radar.model_version, MODEL_VERSION);
  assert.equal(radar.counts.total, snap.protocols.length);
  assert.equal(radar.counts.ranked + radar.counts.excluded + radar.counts.live, radar.counts.total);
  assert.equal(radar.counts.watchlist, snap.watchlist.length);
  assert.equal(radar.counts.excluded_cex, 2);
  assert.equal(radar.counts.excluded_derived, 2);
  assert.equal(radar.counts.excluded_versioned, 2);
  assert.equal(radar.counts.excluded_wrapped, 2);
  assert.equal(boardIssue(board, snap), null);

  // 验证 dataScript 可反序列化回一致对象
  const script = dataScript(radar);
  assert.ok(script.startsWith('window.RADAR='));
  const roundTrip = JSON.parse(script.slice('window.RADAR='.length, -2));
  assert.equal(roundTrip.rows.length, board.length);

  // 反向输入：缺失 watchlist 或排序反转必须被 boardIssue 拦截
  const missingWatch = board.filter((r) => r.slug !== snap.watchlist[0]);
  assert.match(boardIssue(missingWatch, snap) ?? '', /watchlist/);

  const swapped = board.map((r) => ({ ...r }));
  swapped[1]!.implied_value_usd = swapped[0]!.implied_value_usd + 100;
  assert.match(boardIssue(swapped, snap) ?? '', /outranks/);

  assert.match(boardIssue(board.slice(0, 10), snap) ?? '', /must be 100\.\.4000/);
});

test('main.ts 端到端输出 dossier.json 且前端离线产物合规', (t) => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'token-radar-test-'));
  t.after(() => rmSync(tmpDir, { recursive: true, force: true }));

  const snapPath = join(tmpDir, 'snapshot.json');
  const outDir = join(tmpDir, 'out');
  writeFileSync(snapPath, JSON.stringify(makeSyntheticSnapshot()));

  const okRun = spawnSync(process.execPath, ['main.ts', '--input', snapPath, '--output', outDir], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
  });
  assert.equal(okRun.status, 0, okRun.stderr);
  assert.equal(existsSync(join(outDir, 'board.json')), true);
  assert.equal(existsSync(join(outDir, 'data.js')), true);
  assert.equal(existsSync(join(outDir, 'dossier.json')), true);

  // 验证生成的 dossier.json 与 buildDossier 字节级一致
  const expectedDossier = buildDossier(outDir, {
    text_max_bytes: 65_536,
    screenshots: { max: 4, max_bytes: 524_288 },
    dashboard: { max_files: 400, max_bytes: 4_194_304 },
  });
  const actualDossier = readFileSync(join(outDir, 'dossier.json'));
  assert.equal(Buffer.compare(expectedDossier, actualDossier), 0);

  // 缺失输入文件时应返回退出码 2
  const missRun = spawnSync(process.execPath, ['main.ts', '--input', join(tmpDir, 'missing.json')], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
  });
  assert.equal(missRun.status, 2);

  // 验证前端静态资源零外链且总字节在 64 KiB 上限内
  const dashFiles = ['index.html', 'app.css', 'app.js'];
  let totalBytes = 0;
  for (const f of dashFiles) {
    const buf = readFileSync(join(REPO_ROOT, 'dashboard', f));
    totalBytes += buf.length;
    const text = buf.toString('utf8');
    assert.equal(/https?:\/\//i.test(text), false, `${f} contains external URL`);
  }
  assert.ok(totalBytes < 65_536, `dashboard size ${totalBytes} exceeds 65536`);
});
