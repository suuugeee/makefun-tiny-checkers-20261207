(() => {
  'use strict';

  const D = window.RADAR;
  const app = document.getElementById('app');
  if (!D || !Array.isArray(D.rows)) {
    app.innerHTML = '<div class="empty">Missing RADAR dataset (../data.js). Run <code>node main.ts</code> first.</div>';
    return;
  }

  const hash = (location.hash || '').toLowerCase();
  const state = {
    scope: hash === '#filtered' ? 'early' : 'all',
    search: '',
    category: 'ALL',
    chain: 'ALL',
    sortKey: 'rank',
    sortDir: 'asc',
    selectedSlug: hash === '#board' || hash === '#filtered' ? null : (D.rows[0] ? D.rows[0].slug : null),
    sandboxOpen: hash === '#filtered',
    evidenceOpen: false,
    params: {
      peerBlendPct: 100,
      huberSlope: Number(D.regression.fit.slope.toFixed(2)),
      airdropPct: 8,
    },
  };

  function esc(v) {
    return String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  function fmtUsd(n) {
    if (n === null || n === undefined || !Number.isFinite(n)) return '—';
    const a = Math.abs(n);
    if (a >= 1e9) return `$${(n / 1e9).toFixed(2)}B`;
    if (a >= 1e6) return `$${(n / 1e6).toFixed(2)}M`;
    if (a >= 1e3) return `$${(n / 1e3).toFixed(1)}K`;
    return `$${Math.round(n)}`;
  }

  function fmtPct(n) {
    if (n === null || n === undefined || !Number.isFinite(n)) return '<span class="flat">—</span>';
    const cls = n > 0.05 ? 'pos' : n < -0.05 ? 'neg' : 'flat';
    return `<span class="${cls}">${n > 0 ? '+' : ''}${n.toFixed(1)}%</span>`;
  }

  function tierTag(tier) {
    if (tier === 'watchlist') return '<span class="tag tag-watchlist">Watchlist</span>';
    if (tier === 'parented') return '<span class="tag tag-parented">Parented ≥$50M</span>';
    return '<span class="tag tag-early">Early &lt;$50M</span>';
  }

  // --- Pure modeling functions exposed in dashboard source for transparent auditability ---

  function computeHuberValue(tvlUsd, slope, fit) {
    const defaultSlope = fit.slope;
    const pivotLogTvl = Math.log(50_000_000);
    const adjIntercept = fit.intercept + (defaultSlope - slope) * pivotLogTvl;
    return Math.max(1, Math.round(Math.exp(adjIntercept + slope * Math.log(Math.max(tvlUsd, 1))) * fit.duanFactor));
  }

  function computePeerOdds(row, peerModel) {
    const pm = peerModel;
    if (!pm || !Array.isArray(pm.weights)) return row.peer_token_rate;
    const logTvl = Math.log(Math.max(row.tvl_usd, 1));
    const g = Math.min(200, Math.max(-90, row.change_7d ?? 0));
    const sLogG = Math.sign(g) * Math.log1p(Math.abs(g));
    const ageMissing = row.age_days === null ? 1 : 0;
    const logAge = Math.log((row.age_days ?? 365) + 1);
    const logChains = Math.log(Math.max((row.chains || []).length, 1));
    const catOdds = (pm.catLogOdds && pm.catLogOdds[row.category || 'Uncategorized']) || 0;
    const raw = [logTvl, sLogG, logAge, ageMissing, logChains, catOdds];
    let z = pm.weights[0];
    for (let j = 0; j < 6; j++) {
      z += pm.weights[j + 1] * ((raw[j] - pm.means[j]) / pm.stds[j]);
    }
    return z > 20 ? 1 : z < -20 ? 0 : 1 / (1 + Math.exp(-z));
  }

  function computeExpectedValue(launchedUsd, peerOdds, blendPct) {
    const w = blendPct / 100;
    const factor = (1 - w) + w * peerOdds;
    return Math.max(1, Math.round(launchedUsd * factor));
  }

  function recomputeBoard(rows, params) {
    const fit = D.regression.fit;
    const defaultSlope = Number(fit.slope.toFixed(2));
    const isDefault = params.peerBlendPct === 100 && params.huberSlope === defaultSlope && params.airdropPct === 8;
    if (isDefault) return rows;

    const out = rows.map((r) => {
      const launched = params.huberSlope === defaultSlope
        ? r.value_if_launched_usd
        : computeHuberValue(r.tvl_usd, params.huberSlope, fit);
      const odds = computePeerOdds(r, D.peer_model);
      const expected = computeExpectedValue(launched, odds, params.peerBlendPct);
      const scale = r.implied_value_usd > 0 ? expected / r.implied_value_usd : 1;
      const share = r.economics.tvl_share_pct / 100;
      const airRatio = params.airdropPct / 100;
      return {
        ...r,
        value_if_launched_usd: launched,
        implied_value_usd: expected,
        val_low: Math.max(1, Math.round(r.val_low * scale)),
        val_high: Math.max(1, Math.round(r.val_high * scale)),
        economics: {
          ...r.economics,
          example_airdrop_8pct_usd: Math.round(share * expected * airRatio * 100) / 100,
          breakeven_fdv_usd: Math.round(r.economics.total_gas_usd / Math.max(share * airRatio, 1e-12)),
        },
      };
    });
    out.sort((a, b) => b.implied_value_usd - a.implied_value_usd || b.tvl_usd - a.tvl_usd || (a.slug < b.slug ? -1 : 1));
    out.forEach((r, i) => { r.rank = i + 1; });
    return out;
  }

  function buildFarmPlan(r, airdropPct) {
    const e = r.economics;
    const ch = r.chains && r.chains.length > 0 ? r.chains[0] : 'its primary chain';
    const cl = ch.toLowerCase();
    const gasSetup = cl === 'ethereum' ? 10 : (cl === 'solana' || cl === 'sui' || cl === 'aptos' || cl === 'ton') ? 1 : 3;
    const gasWeek = cl === 'ethereum' ? 4 : (cl === 'solana' || cl === 'sui' || cl === 'aptos' || cl === 'ton') ? 1 : 1.5;
    const gasExit = cl === 'ethereum' ? 6 : (cl === 'solana' || cl === 'sui' || cl === 'aptos' || cl === 'ton') ? 1 : 2;
    const cadence = (r.change_7d || 0) >= 15 ? 'twice weekly' : 'weekly';
    const sec = r.chains && r.chains.length > 1 ? r.chains[1] : null;
    const cat = (r.category || '').toLowerCase();
    let act = `Deposit $${e.recommended_capital_usd} of USDC into ${r.name}'s core pool on ${ch} and keep the position active.`;
    if (cat.includes('lend') || cat.includes('cdp') || cat.includes('collateral')) {
      act = `Supply $${e.recommended_capital_usd} of USDC or blue-chip collateral to ${r.name} on ${ch} and borrow 25% against it.`;
    } else if (cat.includes('dex') || cat.includes('yield') || cat.includes('farm')) {
      act = `Provide $${e.recommended_capital_usd} of balanced liquidity to ${r.name}'s top pool on ${ch} and stake LP receipt.`;
    } else if (cat.includes('perpetual') || cat.includes('derivative') || cat.includes('options')) {
      act = `Deposit $${e.recommended_capital_usd} USDC margin on ${r.name} (${ch}) and execute at least 3 hedged trades.`;
    } else if (cat.includes('curator') || cat.includes('allocator')) {
      act = `Deposit $${e.recommended_capital_usd} into ${r.name}'s flagship curated vault on ${ch} and hold the vault shares.`;
    }
    const shareStr = e.tvl_share_pct >= 0.0001 ? `${e.tvl_share_pct.toFixed(4)}%` : `${e.tvl_share_pct.toExponential(2)}%`;
    return [
      `Provision an isolated wallet on ${ch} with $${e.recommended_capital_usd} principal + $${e.total_gas_usd} gas buffer. Cost: $${gasSetup} setup. Time: 5 min.`,
      `${act} Cost: $${e.recommended_capital_usd} + $${gasSetup} gas. Time: 15 min.`,
      sec
        ? `Maintain organic cadence ${cadence} between ${ch} and ${sec} (rebalance or claim). Cost: ~$${gasWeek}/wk. Time: 8 min/wk.`
        : `Maintain organic cadence ${cadence} on ${r.name} (top-up, swap, or vote). Cost: ~$${gasWeek}/wk. Time: 8 min/wk.`,
      `Hold ${e.hold_days} days (~${shareStr} TVL share; ${airdropPct}% scenario ~$${e.example_airdrop_8pct_usd}, breakeven FDV ${fmtUsd(e.breakeven_fdv_usd)}). Cost: $${e.recommended_capital_usd} locked. Time: ${e.hold_days}d.`,
      `Check ${r.name}'s official points page biweekly and revoke unused approvals. Cost: $0. Time: 5 min/2wk.`,
      `Log tx hashes, wallet, and exit date (${e.active_minutes} min total active effort). Cost: ~$${gasExit} exit gas. Time: 10 min.`,
    ];
  }

  function renderScatterSvg() {
    const W = 640, H = 178, padL = 46, padR = 14, padT = 12, padB = 24;
    const iw = W - padL - padR, ih = H - padT - padB;
    const pts = D.scatter || [];
    const minX = 15.2, maxX = 24.0;
    const minY = 12.5, maxY = 25.0;
    const sx = (lx) => padL + ((Math.min(maxX, Math.max(minX, lx)) - minX) / (maxX - minX)) * iw;
    const sy = (ly) => padT + ih - ((Math.min(maxY, Math.max(minY, ly)) - minY) / (maxY - minY)) * ih;

    const fit = D.regression.fit;
    const x1 = minX, x2 = maxX;
    const slope = state.params.huberSlope;
    const adjInt = fit.intercept + (fit.slope - slope) * Math.log(50_000_000);
    const y1 = adjInt + slope * x1 + Math.log(fit.duanFactor);
    const y2 = adjInt + slope * x2 + Math.log(fit.duanFactor);
    const by1 = Math.log(0.25) + x1;
    const by2 = Math.log(0.25) + x2;

    const dots = pts.map((p) => {
      const cx = sx(Math.log(Math.max(p.tvl_usd, 1))).toFixed(1);
      const cy = sy(Math.log(Math.max(p.mcap_usd, 1))).toFixed(1);
      return `<circle cx="${cx}" cy="${cy}" r="2.5" fill="#38bdf8" fill-opacity="0.62"/>`;
    }).join('');

    const ticks = [
      { lx: Math.log(1e7), lbl: '$10M' },
      { lx: Math.log(1e8), lbl: '$100M' },
      { lx: Math.log(1e9), lbl: '$1B' },
      { lx: Math.log(1e10), lbl: '$10B' },
    ];

    return `
      <svg class="chart-svg" viewBox="0 0 ${W} ${H}" role="img" aria-label="Live TVL vs MCap Huber regression">
        ${ticks.map((t) => `<line x1="${sx(t.lx).toFixed(1)}" y1="${padT}" x2="${sx(t.lx).toFixed(1)}" y2="${padT + ih}" stroke="#223044" stroke-dasharray="2,3"/><text x="${sx(t.lx).toFixed(1)}" y="${H - 6}" fill="#60728b" font-size="10" text-anchor="middle" font-family="monospace">${t.lbl}</text>`).join('')}
        <line x1="${padL}" y1="${padT + ih}" x2="${W - padR}" y2="${padT + ih}" stroke="#354966"/>
        <line x1="${padL}" y1="${padT}" x2="${padL}" y2="${padT + ih}" stroke="#354966"/>
        <text x="${padL - 5}" y="${padT + 9}" fill="#60728b" font-size="9.5" text-anchor="end" font-family="monospace">$10B+</text>
        <text x="${padL - 5}" y="${padT + ih}" fill="#60728b" font-size="9.5" text-anchor="end" font-family="monospace">$1M</text>
        <line x1="${sx(x1).toFixed(1)}" y1="${sy(by1).toFixed(1)}" x2="${sx(x2).toFixed(1)}" y2="${sy(by2).toFixed(1)}" stroke="#60728b" stroke-width="1.5" stroke-dasharray="5,4"/>
        ${dots}
        <line x1="${sx(x1).toFixed(1)}" y1="${sy(y1).toFixed(1)}" x2="${sx(x2).toFixed(1)}" y2="${sy(y2).toFixed(1)}" stroke="#f59e0b" stroke-width="2.4"/>
        <rect x="${padL + 8}" y="${padT + 4}" width="252" height="34" rx="5" fill="#0a0f16" fill-opacity="0.82" stroke="#223044"/>
        <line x1="${padL + 16}" y1="${padT + 15}" x2="${padL + 34}" y2="${padT + 15}" stroke="#f59e0b" stroke-width="2.2"/>
        <text x="${padL + 40}" y="${padT + 18}" fill="#e6edf5" font-size="10" font-family="monospace">Huber Fit (CV Log MAE ${D.regression.cvMae.toFixed(2)})</text>
        <line x1="${padL + 16}" y1="${padT + 29}" x2="${padL + 34}" y2="${padT + 29}" stroke="#60728b" stroke-width="1.5" stroke-dasharray="4,3"/>
        <text x="${padL + 40}" y="${padT + 32}" fill="#8b9cb3" font-size="10" font-family="monospace">0.25x TVL Baseline (Log MAE ${D.regression.baselineMae.toFixed(2)})</text>
      </svg>
    `;
  }

  function renderCalibrationAndCiSvg(computed) {
    const W = 640, H = 178;
    const cx0 = 36, cw = 190, cy0 = 14, ch = 136;
    const bins = D.peer_model.bins || [];
    const px = (v) => cx0 + v * cw;
    const py = (v) => cy0 + ch - v * ch;
    const polyPts = bins.map((b) => `${px(b.meanPred).toFixed(1)},${py(b.obsRate).toFixed(1)}`).join(' ');

    const top8 = computed.slice(0, 8);
    const maxV = Math.max(...top8.map((r) => r.val_high), 1);
    const minV = Math.min(...top8.map((r) => r.val_low), 1e6);
    const logMin = Math.log10(Math.max(minV, 1e5)) - 0.1;
    const logMax = Math.log10(Math.max(maxV, 1e6)) + 0.05;
    const bx0 = 365, bw = 258, by0 = 12, rowH = 18;
    const bScale = (v) => bx0 + ((Math.log10(Math.max(v, 1e5)) - logMin) / Math.max(0.1, logMax - logMin)) * bw;

    return `
      <svg class="chart-svg" viewBox="0 0 ${W} ${H}" role="img" aria-label="Peer calibration and Top 8 Expected Value 90% bootstrap intervals">
        <line x1="${cx0}" y1="${cy0}" x2="${cx0}" y2="${cy0 + ch}" stroke="#354966"/>
        <line x1="${cx0}" y1="${cy0 + ch}" x2="${cx0 + cw}" y2="${cy0 + ch}" stroke="#354966"/>
        <line x1="${cx0}" y1="${cy0 + ch}" x2="${cx0 + cw}" y2="${cy0}" stroke="#60728b" stroke-dasharray="4,3"/>
        <polyline fill="none" stroke="#10b981" stroke-width="2" points="${polyPts}"/>
        ${bins.map((b) => `<circle cx="${px(b.meanPred).toFixed(1)}" cy="${py(b.obsRate).toFixed(1)}" r="3.5" fill="#10b981" stroke="#0a0f16"/>`).join('')}
        <text x="${cx0 + cw / 2}" y="${H - 6}" fill="#8b9cb3" font-size="9.5" text-anchor="middle" font-family="monospace">Peer Calibration (AUC ${D.peer_model.cvAuc.toFixed(3)} · Brier ${D.peer_model.cvBrier.toFixed(3)})</text>
        <text x="${cx0 - 4}" y="${cy0 + 8}" fill="#60728b" font-size="9" text-anchor="end" font-family="monospace">1.0</text>
        <text x="${cx0 - 4}" y="${cy0 + ch}" fill="#60728b" font-size="9" text-anchor="end" font-family="monospace">0.0</text>

        <line x1="${bx0 - 6}" y1="${by0}" x2="${bx0 - 6}" y2="${by0 + 8 * rowH}" stroke="#223044"/>
        ${top8.map((r, i) => {
          const y = by0 + i * rowH + 9;
          const xL = Math.max(bx0, bScale(r.val_low)).toFixed(1);
          const xH = Math.min(bx0 + bw, bScale(r.val_high)).toFixed(1);
          const xM = Math.max(bx0, Math.min(bx0 + bw, bScale(r.implied_value_usd))).toFixed(1);
          const lbl = r.name.length > 13 ? `${r.name.slice(0, 12)}…` : r.name;
          return `
            <text x="${bx0 - 10}" y="${y + 3}" fill="#8b9cb3" font-size="9.5" text-anchor="end" font-family="monospace">#${r.rank} [${r.rank_low}-${r.rank_high}] ${esc(lbl)}</text>
            <line x1="${xL}" y1="${y}" x2="${xH}" y2="${y}" stroke="#f59e0b" stroke-opacity="0.55" stroke-width="4" stroke-linecap="round"/>
            <circle cx="${xM}" cy="${y}" r="3" fill="#f59e0b"/>
          `;
        }).join('')}
        <text x="${bx0 + bw / 2}" y="${H - 6}" fill="#8b9cb3" font-size="9.5" text-anchor="middle" font-family="monospace">Top-8 Expected Value 90% CI &amp; Rank CI (200x)</text>
      </svg>
    `;
  }

  const allCats = ['ALL', ...Array.from(new Set(D.rows.map((r) => r.category || 'Uncategorized'))).sort()];
  const allChains = ['ALL', ...Array.from(new Set(D.rows.flatMap((r) => r.chains || []))).sort()];

  function getVisible(computed) {
    const q = state.search.trim().toLowerCase();
    const matchQ = (r) => !q || `${r.name} ${r.slug} ${r.category || ''} ${(r.chains || []).join(' ')}`.toLowerCase().includes(q);
    const matchCat = (r) => state.category === 'ALL' || (r.category || 'Uncategorized') === state.category;
    const matchChain = (r) => state.chain === 'ALL' || (r.chains || []).includes(state.chain);

    if (state.scope === 'live') return D.live.filter((r) => matchQ(r) && matchCat(r) && matchChain(r));
    if (state.scope === 'excluded') return D.excluded.filter((r) => matchQ(r) && matchCat(r) && matchChain(r));

    const filtered = computed.filter((r) => {
      if (state.scope === 'watchlist' && r.tier !== 'watchlist') return false;
      if (state.scope === 'early' && r.tier !== 'early') return false;
      if (state.scope === 'parented' && r.tier !== 'parented') return false;
      return matchQ(r) && matchCat(r) && matchChain(r);
    });
    const dir = state.sortDir === 'asc' ? 1 : -1;
    filtered.sort((a, b) => {
      const k = state.sortKey;
      if (k === 'name' || k === 'category') return String(a[k] || '').localeCompare(String(b[k] || '')) * dir;
      const va = a[k] ?? -Infinity;
      const vb = b[k] ?? -Infinity;
      return (va - vb) * dir || a.rank - b.rank;
    });
    return filtered;
  }

  function render() {
    const c = D.counts;
    const reg = D.regression;
    const pm = D.peer_model;
    const computed = recomputeBoard(D.rows, state.params);
    const visible = getVisible(computed);
    const isRankedScope = state.scope !== 'live' && state.scope !== 'excluded';
    const selected = isRankedScope && state.selectedSlug ? (computed.find((r) => r.slug === state.selectedSlug) || null) : null;

    const th = (key, label, num = false, opt = false) => {
      const active = state.sortKey === key;
      const arrow = active ? (state.sortDir === 'asc' ? ' ▲' : ' ▼') : '';
      return `<th class="${num ? 'num' : ''} ${opt ? 'col-opt' : ''}" data-sort="${key}">${label}${arrow}</th>`;
    };

    app.innerHTML = `
      <header class="topbar">
        <div class="brand">
          <h1><span class="brand-dot"></span>Token Radar <span class="pill pill-amber">${esc(D.model_version)}</span></h1>
          <p class="brand-sub">Risk-adjusted Expected Value (Huber Launch Value × 6-Feature L2 Peer Odds) &amp; Pro-Rata Farm Economics.</p>
        </div>
        <div class="meta-pills">
          <span class="pill">As of <strong>${esc(D.as_of)}</strong></span>
          <span class="pill pill-sky">Watchlist <strong>${c.watchlist}/${c.watchlist}</strong></span>
          <span class="pill pill-emerald">Fit Pool <strong>${reg.sampleCount} Live</strong></span>
        </div>
      </header>

      <div class="recon">
        <div class="recon-eq">Universe <b>${c.total}/${c.total}</b> = <b>${c.ranked}</b> Ranked + <b>${c.excluded}</b> Excluded + <b>${c.live}</b> Live</div>
        <div class="recon-segs">
          <span class="seg-w">Watchlist: ${c.watchlist}</span>
          <span class="seg-e">Early &lt;$50M: ${c.early}</span>
          <span class="seg-p">Parented ≥$50M: ${c.parented}</span>
          <span class="seg-x">Excluded: ${c.excluded_cex} CEX / ${c.excluded_derived} Derived / ${c.excluded_versioned} Ver / ${c.excluded_wrapped} Wrap</span>
          <span class="seg-l">Live: ${c.live}</span>
        </div>
      </div>

      <section class="kpis">
        <div class="kpi"><div class="kpi-label">Ranked Pre-Token</div><div class="kpi-val">${c.ranked}</div><div class="kpi-note">${c.watchlist} Watchlist + ${c.early} Early + ${c.parented} Parented</div></div>
        <div class="kpi"><div class="kpi-label">Huber Slope (n=${reg.sampleCount})</div><div class="kpi-val">${state.params.huberSlope.toFixed(2)}</div><div class="kpi-note">log(MCap) = ${reg.fit.intercept.toFixed(2)} + ${reg.fit.slope.toFixed(2)}·log(TVL)</div></div>
        <div class="kpi"><div class="kpi-label">CV Log MAE (|ln p−ln y|)</div><div class="kpi-val emerald">${reg.cvMae.toFixed(2)}</div><div class="kpi-note">Base ${reg.baselineMae.toFixed(2)} · MedAE ${reg.cvMedAe.toFixed(2)} vs ${reg.baselineMedAe.toFixed(2)} (-${reg.medAeImprovementPct.toFixed(1)}%)</div></div>
        <div class="kpi"><div class="kpi-label">6-Feat Peer AUC (l2=4)</div><div class="kpi-val">${pm.cvAuc.toFixed(3)}</div><div class="kpi-note">WF AUC ${pm.wfAuc.toFixed(3)} · Brier ${pm.cvBrier.toFixed(3)} (${pm.poolSize} pool)</div></div>
        <div class="kpi"><div class="kpi-label">Top Expected Value</div><div class="kpi-val amber">${fmtUsd(computed[0].implied_value_usd)}</div><div class="kpi-note">${esc(computed[0].name)} [${fmtUsd(computed[0].val_low)}–${fmtUsd(computed[0].val_high)}]</div></div>
      </section>

      ${selected ? '' : `
      <section class="charts">
        <div class="chart-card">
          <div class="chart-head">
            <span class="chart-title">Empirical Valuation Fit: Live log(TVL) vs log(MCap)</span>
            <span class="chart-sub">119 non-CEX live · Median Back-Transform ${reg.fit.duanFactor.toFixed(2)}x</span>
          </div>
          ${renderScatterSvg()}
        </div>
        <div class="chart-card">
          <div class="chart-head">
            <span class="chart-title">Peer Calibration &amp; Top-8 Joint Bootstrap 90% CI</span>
            <span class="chart-sub">200x joint resample (119 live + 442 peer pool)</span>
          </div>
          ${renderCalibrationAndCiSvg(computed)}
        </div>
      </section>
      `}

      <section class="sandbox ${state.sandboxOpen ? 'open' : ''}">
        <span class="sb-title">Model &amp; Econ Sandbox</span>
        <div class="sb-item">
          <label>Peer-Odds Blend</label>
          <input type="range" id="sl-blend" min="0" max="100" step="5" value="${state.params.peerBlendPct}">
          <span>${state.params.peerBlendPct}%</span>
        </div>
        <div class="sb-item">
          <label>Huber Slope</label>
          <input type="range" id="sl-slope" min="0.30" max="0.75" step="0.01" value="${state.params.huberSlope}">
          <span>${state.params.huberSlope.toFixed(2)}</span>
        </div>
        <div class="sb-item">
          <label>Airdrop Pool</label>
          <input type="range" id="sl-air" min="5" max="15" step="1" value="${state.params.airdropPct}">
          <span>${state.params.airdropPct}%</span>
        </div>
        <button class="btn" id="reset-sb">Reset</button>
      </section>

      <section class="evidence ${state.evidenceOpen ? 'open' : ''}">
        <div class="ev-grid">
          <div>
            <h3 class="ev-h">Covariate Cross-Validation Ablation (Symmetric Log MedAE)</h3>
            <table class="ev-table">
              <thead><tr><th>Candidate Feature</th><th class="num">CV Log MedAE Δ</th><th class="num">WF Log MedAE Δ</th><th>Decision</th></tr></thead>
              <tbody>
                ${reg.covariates.map((cv) => `
                  <tr>
                    <td><code>${esc(cv.name)}</code></td>
                    <td class="num">${cv.cvMedAeDelta >= 0 ? '+' : ''}${cv.cvMedAeDelta.toFixed(3)}</td>
                    <td class="num">${cv.wfMedAeDelta >= 0 ? '+' : ''}${cv.wfMedAeDelta.toFixed(3)}</td>
                    <td>${cv.kept ? '<span class="pos">Kept</span>' : '<span class="flat">Dropped</span>'}</td>
                  </tr>
                `).join('')}
              </tbody>
            </table>
            <p class="ev-note">Symmetric error |ln pred − ln mcap|; valuation uses parsimonious Huber curve, while 7d/Age/Chains/Category enter via Peer Odds.</p>
          </div>
          <div>
            <h3 class="ev-h">Peer Token-Rate Calibration Bins (442 Pool: 244 Live / 198 Pre)</h3>
            <table class="ev-table">
              <thead><tr><th>Quintile</th><th class="num">n</th><th class="num">Mean Pred</th><th class="num">Observed Live</th></tr></thead>
              <tbody>
                ${pm.bins.map((b) => `
                  <tr><td>${esc(b.label)}</td><td class="num">${b.count}</td><td class="num">${(b.meanPred * 100).toFixed(1)}%</td><td class="num">${(b.obsRate * 100).toFixed(1)}%</td></tr>
                `).join('')}
              </tbody>
            </table>
            <p class="ev-note">Strict in-fold standardized 6-feature L2 logistic regression (l2=4.0); never predicts whether or when a token launches.</p>
          </div>
        </div>
      </section>

      <section class="controls">
        <div class="tabs">
          <button class="tab ${state.scope === 'all' ? 'active' : ''}" data-scope="all">Ranked (${c.ranked})</button>
          <button class="tab ${state.scope === 'watchlist' ? 'active' : ''}" data-scope="watchlist">Watchlist (${c.watchlist})</button>
          <button class="tab ${state.scope === 'early' ? 'active' : ''}" data-scope="early">Early &lt;$50M (${c.early})</button>
          <button class="tab ${state.scope === 'parented' ? 'active' : ''}" data-scope="parented">Parented ≥$50M (${c.parented})</button>
          <button class="tab ${state.scope === 'live' ? 'active' : ''}" data-scope="live">Live (${c.live})</button>
          <button class="tab ${state.scope === 'excluded' ? 'active' : ''}" data-scope="excluded">Excluded (${c.excluded})</button>
        </div>
        <input class="input input-search" id="search-input" type="search" placeholder="Filter protocol, slug, chain ( / )" value="${esc(state.search)}">
        <select class="select" id="cat-select">
          ${allCats.map((cat) => `<option value="${esc(cat)}" ${state.category === cat ? 'selected' : ''}>${cat === 'ALL' ? 'All Categories' : esc(cat)}</option>`).join('')}
        </select>
        <select class="select" id="chain-select">
          ${allChains.map((ch) => `<option value="${esc(ch)}" ${state.chain === ch ? 'selected' : ''}>${ch === 'ALL' ? 'All Chains' : esc(ch)}</option>`).join('')}
        </select>
        <button class="btn ${state.sandboxOpen ? 'btn-active' : ''}" id="toggle-sb">Sandbox</button>
        <button class="btn ${state.evidenceOpen ? 'btn-active' : ''}" id="toggle-ev">CV Evidence</button>
        <span class="count-note">${visible.length} shown</span>
      </section>

      <div class="layout ${selected ? 'with-detail' : ''}">
        <div class="table-wrap">${renderTable(visible, selected, th)}</div>
        ${selected ? renderDetail(selected) : ''}
      </div>
    `;

    bindEvents();
  }

  function renderTable(visible, selected, th) {
    if (state.scope === 'live') {
      return `
        <table>
          <thead><tr><th>Protocol</th><th>Category</th><th>Chains</th><th class="num">TVL</th><th class="num">7d</th><th class="num">Market Cap</th></tr></thead>
          <tbody>
            ${visible.length === 0 ? '<tr><td colspan="6" class="empty">No live protocols match filters.</td></tr>' : visible.slice(0, 120).map((r) => `
              <tr>
                <td><div class="proto-name">${esc(r.name)} <span class="tag tag-live">${esc(r.symbol || 'LIVE')}</span></div><div class="proto-slug">${esc(r.slug)}</div></td>
                <td>${esc(r.category || '—')}</td>
                <td><div class="chain-list">${(r.chains || []).slice(0, 2).map((c) => `<span class="chain-chip">${esc(c)}</span>`).join('')}</div></td>
                <td class="num">${fmtUsd(r.tvl_usd)}</td>
                <td class="num">${fmtPct(r.change_7d)}</td>
                <td class="num val-strong">${fmtUsd(r.mcap_usd)}</td>
              </tr>
            `).join('')}
          </tbody>
        </table>
      `;
    }
    if (state.scope === 'excluded') {
      return `
        <table>
          <thead><tr><th>Protocol</th><th>Category</th><th>Chains</th><th class="num">TVL</th><th>Exclusion Reason</th></tr></thead>
          <tbody>
            ${visible.length === 0 ? '<tr><td colspan="5" class="empty">No excluded protocols match filters.</td></tr>' : visible.map((r) => `
              <tr>
                <td><div class="proto-name">${esc(r.name)}</div><div class="proto-slug">${esc(r.slug)}</div></td>
                <td>${esc(r.category || '—')}</td>
                <td><div class="chain-list">${(r.chains || []).slice(0, 2).map((c) => `<span class="chain-chip">${esc(c)}</span>`).join('')}</div></td>
                <td class="num">${fmtUsd(r.tvl_usd)}</td>
                <td><span class="tag tag-excl">${esc(r.exclusion_reason)}</span></td>
              </tr>
            `).join('')}
          </tbody>
        </table>
      `;
    }
    return `
      <table>
        <thead>
          <tr>
            ${th('rank', '#', true)}
            ${th('name', 'Protocol')}
            ${th('category', 'Category', false, true)}
            <th class="col-opt">Chains</th>
            ${th('tvl_usd', 'TVL', true)}
            ${th('change_7d', '7d', true)}
            ${th('peer_token_rate', 'Peer Odds', true)}
            ${th('value_if_launched_usd', 'Launched', true, true)}
            ${th('implied_value_usd', 'Expected Value (90% CI)', true)}
          </tr>
        </thead>
        <tbody>
          ${visible.length === 0 ? '<tr><td colspan="9" class="empty">No ranked protocols match filters.</td></tr>' : visible.map((r) => `
            <tr class="${selected && selected.slug === r.slug ? 'selected' : ''}" data-slug="${esc(r.slug)}">
              <td class="num rank-num ${r.rank <= 10 ? 'rank-top' : ''}">${r.rank}<span class="rank-ci">[${r.rank_low}–${r.rank_high}]</span></td>
              <td><div class="proto-name">${esc(r.name)} ${tierTag(r.tier)}</div><div class="proto-slug">${esc(r.slug)}</div></td>
              <td class="col-opt">${esc(r.category || '—')}</td>
              <td class="col-opt"><div class="chain-list">${(r.chains || []).slice(0, 2).map((c) => `<span class="chain-chip">${esc(c)}</span>`).join('')}${(r.chains || []).length > 2 ? `<span class="chain-chip">+${r.chains.length - 2}</span>` : ''}</div></td>
              <td class="num">${fmtUsd(r.tvl_usd)}</td>
              <td class="num">${fmtPct(r.change_7d)}</td>
              <td class="num">${(r.peer_token_rate * 100).toFixed(1)}%</td>
              <td class="num col-opt">${fmtUsd(r.value_if_launched_usd)}</td>
              <td class="num val-strong">${fmtUsd(r.implied_value_usd)}<span class="sub-ci">[${fmtUsd(r.val_low)}–${fmtUsd(r.val_high)}]</span></td>
            </tr>
          `).join('')}
        </tbody>
      </table>
    `;
  }

  function renderDetail(r) {
    const e = r.economics;
    const pc = r.peer_contribs || { tvl: 0, growth: 0, age: 0, chains: 0, category: 0 };
    const fmtC = (v) => `<strong class="${v >= 0 ? 'pos' : 'neg'}">${v >= 0 ? '+' : ''}${v.toFixed(2)}</strong>`;
    const steps = buildFarmPlan(r, state.params.airdropPct);
    return `
      <aside class="detail" aria-label="Protocol Detail">
        <div class="detail-head">
          <div>
            <h2 class="detail-title">${esc(r.name)} ${tierTag(r.tier)}</h2>
            <div class="detail-sub">#${r.rank} (90% Rank CI [${r.rank_low}–${r.rank_high}]) · ${esc(r.slug)} · ${esc(r.category || '—')}</div>
          </div>
          <button class="btn" id="close-detail">Close</button>
        </div>

        <div class="detail-metrics">
          <div class="d-box">
            <div class="d-box-label">Expected Value</div>
            <div class="d-box-val val-strong">${fmtUsd(r.implied_value_usd)}</div>
            <div class="d-box-sub">90% CI [${fmtUsd(r.val_low)}–${fmtUsd(r.val_high)}]</div>
          </div>
          <div class="d-box">
            <div class="d-box-label">Value if Launched</div>
            <div class="d-box-val">${fmtUsd(r.value_if_launched_usd)}</div>
            <div class="d-box-sub">90% CI [${fmtUsd(r.launch_low)}–${fmtUsd(r.launch_high)}]</div>
          </div>
          <div class="d-box">
            <div class="d-box-label">Peer Odds</div>
            <div class="d-box-val">${(r.peer_token_rate * 100).toFixed(1)}%</div>
            <div class="d-box-sub">TVL ${fmtUsd(r.tvl_usd)} · 7d ${r.change_7d === null ? '—' : `${r.change_7d.toFixed(1)}%`}</div>
          </div>
        </div>

        <div class="contribs">
          <div class="c-pill"><span>TVL</span>${fmtC(pc.tvl)}</div>
          <div class="c-pill"><span>7d</span>${fmtC(pc.growth)}</div>
          <div class="c-pill"><span>Age</span>${fmtC(pc.age)}</div>
          <div class="c-pill"><span>Chains</span>${fmtC(pc.chains)}</div>
          <div class="c-pill"><span>Category</span>${fmtC(pc.category)}</div>
        </div>

        <div class="disclaimer">Peer Odds reflects standardized log-odds feature similarity in this snapshot; it does not predict whether or when a token will launch.</div>

        <div class="section-h">Pro-Rata Farm Economics (${state.params.airdropPct}% Illustrative Pool)</div>
        <div class="econ-grid">
          <div class="e-chip"><span>Rec. Capital</span><strong>$${e.recommended_capital_usd}</strong></div>
          <div class="e-chip"><span>Total Gas</span><strong>$${e.total_gas_usd}</strong></div>
          <div class="e-chip"><span>Effort / Hold</span><strong>${e.active_minutes}m / ${e.hold_days}d</strong></div>
          <div class="e-chip"><span>TVL Share</span><strong>${e.tvl_share_pct >= 0.0001 ? `${e.tvl_share_pct.toFixed(4)}%` : e.tvl_share_pct.toExponential(2) + '%'}</strong></div>
          <div class="e-chip"><span>${state.params.airdropPct}% Scenario</span><strong>~$${e.example_airdrop_8pct_usd}</strong></div>
          <div class="e-chip"><span>Breakeven FDV</span><strong>${fmtUsd(e.breakeven_fdv_usd)}</strong></div>
        </div>

        <div class="section-h">Concrete 6-Step Farm Plan</div>
        <ol class="steps">
          ${steps.map((s, i) => `<li class="step"><span class="step-num">${i + 1}</span>${esc(s)}</li>`).join('')}
        </ol>
      </aside>
    `;
  }

  function bindEvents() {
    document.querySelectorAll('[data-scope]').forEach((el) => {
      el.addEventListener('click', () => { state.scope = el.getAttribute('data-scope'); render(); });
    });
    const searchEl = document.getElementById('search-input');
    if (searchEl) {
      searchEl.addEventListener('input', (e) => {
        state.search = e.target.value;
        const pos = e.target.selectionStart;
        render();
        const next = document.getElementById('search-input');
        if (next) { next.focus(); next.setSelectionRange(pos, pos); }
      });
    }
    const catEl = document.getElementById('cat-select');
    if (catEl) catEl.addEventListener('change', (e) => { state.category = e.target.value; render(); });
    const chainEl = document.getElementById('chain-select');
    if (chainEl) chainEl.addEventListener('change', (e) => { state.chain = e.target.value; render(); });

    const sbBtn = document.getElementById('toggle-sb');
    if (sbBtn) sbBtn.addEventListener('click', () => { state.sandboxOpen = !state.sandboxOpen; render(); });
    const evBtn = document.getElementById('toggle-ev');
    if (evBtn) evBtn.addEventListener('click', () => { state.evidenceOpen = !state.evidenceOpen; render(); });

    const resetSb = document.getElementById('reset-sb');
    if (resetSb) {
      resetSb.addEventListener('click', () => {
        state.params = { peerBlendPct: 100, huberSlope: Number(D.regression.fit.slope.toFixed(2)), airdropPct: 8 };
        render();
      });
    }
    const bindRange = (id, key) => {
      const el = document.getElementById(id);
      if (el) el.addEventListener('input', (e) => { state.params[key] = parseFloat(e.target.value); render(); });
    };
    bindRange('sl-blend', 'peerBlendPct');
    bindRange('sl-slope', 'huberSlope');
    bindRange('sl-air', 'airdropPct');

    document.querySelectorAll('thead th[data-sort]').forEach((el) => {
      el.addEventListener('click', () => {
        const k = el.getAttribute('data-sort');
        if (state.sortKey === k) state.sortDir = state.sortDir === 'asc' ? 'desc' : 'asc';
        else { state.sortKey = k; state.sortDir = k === 'rank' || k === 'name' || k === 'category' ? 'asc' : 'desc'; }
        render();
      });
    });

    document.querySelectorAll('tbody tr[data-slug]').forEach((el) => {
      el.addEventListener('click', () => { state.selectedSlug = el.getAttribute('data-slug'); render(); });
    });

    const closeBtn = document.getElementById('close-detail');
    if (closeBtn) closeBtn.addEventListener('click', () => { state.selectedSlug = null; render(); });
  }

  document.addEventListener('keydown', (e) => {
    if (e.key === '/' && document.activeElement.tagName !== 'INPUT') {
      e.preventDefault();
      const s = document.getElementById('search-input');
      if (s) s.focus();
    } else if (e.key === 'Escape' && state.selectedSlug) {
      state.selectedSlug = null;
      render();
    }
  });

  render();
})();
