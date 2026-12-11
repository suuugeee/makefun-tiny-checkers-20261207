(() => {
  'use strict';

  const D = window.RADAR;
  const app = document.getElementById('app');
  if (!D || !Array.isArray(D.rows)) {
    app.innerHTML = '<div class="empty">Missing RADAR dataset (../data.js). Run <code>node main.ts</code> first.</div>';
    return;
  }

  const h = (location.hash || '').toLowerCase();
  const state = {
    scope: h === '#filtered' ? 'early' : 'all', // all | watchlist | early | live
    search: '',
    category: 'ALL',
    chain: h === '#filtered' ? 'Ethereum' : 'ALL',
    sortKey: 'rank',
    sortDir: 'asc',
    selectedSlug: h === '#board' || h === '#filtered' ? null : (D.rows[0] ? D.rows[0].slug : null),
    sandboxOpen: h === '#filtered',
    params: { ...D.model },
  };

  function esc(v) {
    return String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  function fmtUsd(n) {
    if (n === null || n === undefined || !Number.isFinite(n)) return '—';
    const abs = Math.abs(n);
    if (abs >= 1e9) return `$${(n / 1e9).toFixed(2)}B`;
    if (abs >= 1e6) return `$${(n / 1e6).toFixed(2)}M`;
    if (abs >= 1e3) return `$${(n / 1e3).toFixed(1)}K`;
    return `$${Math.round(n)}`;
  }

  function fmtPct(n) {
    if (n === null || n === undefined || !Number.isFinite(n)) return '<span class="flat">—</span>';
    const cls = n > 0.05 ? 'pos' : n < -0.05 ? 'neg' : 'flat';
    const sign = n > 0 ? '+' : '';
    return `<span class="${cls}">${sign}${n.toFixed(1)}%</span>`;
  }

  function fmtAge(days) {
    if (days === null || days === undefined) return 'Unknown';
    if (days >= 365) return `${(days / 365).toFixed(1)}y`;
    return `${days}d`;
  }

  function recomputeRows() {
    const p = state.params;
    const computed = D.rows.map((r) => {
      const rawGrowth = typeof r.change_7d === 'number' && Number.isFinite(r.change_7d) ? r.change_7d : 0;
      const growthPct = Math.min(p.growth_cap, Math.max(p.growth_floor, rawGrowth));
      const growthMult = 1 + (growthPct / 100) * p.growth_weight;
      const ageForModel = r.age_days ?? p.unknown_age_days;
      const maturityMult = p.maturity_floor + (Math.min(Math.max(ageForModel, 0), p.maturity_days) / p.maturity_days) * p.maturity_range;
      const extraChains = Math.min(Math.max((r.chains || []).length - 1, 0), 5);
      const chainMult = 1 + extraChains * p.chain_bonus;
      const base = r.tvl_usd * p.base_multiple * (r.category_factor || 1);
      const implied = Math.max(1, Math.round(base * growthMult * maturityMult * chainMult));
      return {
        ...r,
        implied_value_usd: implied,
        growth_multiplier: growthMult,
        maturity_multiplier: maturityMult,
        chain_multiplier: chainMult,
      };
    });
    computed.sort((a, b) => b.implied_value_usd - a.implied_value_usd || b.tvl_usd - a.tvl_usd || (a.slug < b.slug ? -1 : 1));
    computed.forEach((r, idx) => { r.rank = idx + 1; });
    return computed;
  }

  function buildFarmPlan(r) {
    const chain = r.chains && r.chains.length > 0 ? r.chains[0] : 'its primary chain';
    const cap = r.tvl_usd >= 5e9 ? 300 : r.tvl_usd >= 1e9 ? 200 : r.tvl_usd >= 1e8 ? 100 : 50;
    const hold = r.age_days === null ? 30 : r.age_days < 180 ? 60 : r.age_days < 365 ? 45 : 30;
    const cl = chain.toLowerCase();
    const gasSetup = cl === 'ethereum' ? 12 : (cl === 'solana' || cl === 'sui' || cl === 'aptos' || cl === 'ton') ? 1 : 3;
    const gasWeek = cl === 'ethereum' ? 5 : (cl === 'solana' || cl === 'sui' || cl === 'aptos' || cl === 'ton') ? 1 : 2;
    const cat = (r.category || '').toLowerCase();
    let action = `Deposit $${cap} of USDC into ${r.name}'s core pool on ${chain} and keep the position active.`;
    if (cat.includes('lend') || cat.includes('cdp') || cat.includes('collateral')) {
      action = `Supply $${cap} of USDC or blue-chip collateral to ${r.name} on ${chain} and borrow 25% to register both sides.`;
    } else if (cat.includes('dex') || cat.includes('yield') || cat.includes('farm')) {
      action = `Provide $${cap} of balanced liquidity to ${r.name}'s top pool on ${chain} and stake the LP receipt if offered.`;
    } else if (cat.includes('bridge')) {
      action = `Bridge $${cap} of USDC via ${r.name} to ${chain} across two transfers and swap 10% on arrival.`;
    } else if (cat.includes('stak')) {
      action = `Stake $${cap} of the native asset through ${r.name} on ${chain} and retain the receipt token.`;
    } else if (cat.includes('perpetual') || cat.includes('derivative') || cat.includes('options')) {
      action = `Deposit $${cap} USDC margin on ${r.name} (${chain}) and execute 3+ hedged trades.`;
    } else if (cat.includes('prediction')) {
      action = `Fund $${cap} on ${r.name} (${chain}) and open positions across 3 distinct active markets.`;
    } else if (cat.includes('curator') || cat.includes('allocator')) {
      action = `Deposit $${cap} into ${r.name}'s flagship vault on ${chain} and hold the vault shares.`;
    }
    const cadence = (r.change_7d || 0) >= 15 ? 'twice weekly' : 'weekly';
    const sec = r.chains && r.chains.length > 1 ? r.chains[1] : null;
    return [
      { text: `Provision an isolated farming wallet on ${chain} funded with $${cap + gasSetup * 3} equivalent.`, cost: `$${gasSetup} setup gas`, time: '5 min' },
      { text: action, cost: `$${cap} capital + $${gasSetup} gas`, time: '15 min' },
      { text: sec ? `Maintain organic activity ${cadence}: rebalance or check cross-chain between ${chain} and ${sec}.` : `Maintain organic activity ${cadence}: top up, swap, or vote on ${r.name}.`, cost: `~$${gasWeek}/wk gas`, time: '10 min/wk' },
      { text: `Hold continuously for at least ${hold} days so multiple epoch and TVL snapshots capture your address.`, cost: `$${cap} locked`, time: `${hold} days` },
      { text: `Check ${r.name}'s official points or rewards page biweekly and verify contract approvals.`, cost: '$0 to check', time: '5 min/2wk' },
      { text: `Log entry tx hashes, wallet, and exit date before unwinding to keep Sybil hygiene clean.`, cost: '~$2 exit gas', time: '10 min' },
    ];
  }

  const allCategories = ['ALL', ...Array.from(new Set(D.rows.map((r) => r.category || 'Uncategorized'))).sort()];
  const allChains = ['ALL', ...Array.from(new Set(D.rows.flatMap((r) => r.chains || []))).sort()];

  function getVisibleRows(computed) {
    if (state.scope === 'live') {
      const q = state.search.trim().toLowerCase();
      return D.live.filter((r) => {
        if (state.category !== 'ALL' && (r.category || 'Uncategorized') !== state.category) return false;
        if (state.chain !== 'ALL' && !(r.chains || []).includes(state.chain)) return false;
        if (q && !r.name.toLowerCase().includes(q) && !r.slug.toLowerCase().includes(q) && !(r.chains || []).some((c) => c.toLowerCase().includes(q))) return false;
        return true;
      });
    }
    const q = state.search.trim().toLowerCase();
    const filtered = computed.filter((r) => {
      if (state.scope === 'watchlist' && !r.in_watchlist) return false;
      if (state.scope === 'early' && r.in_watchlist) return false;
      if (state.category !== 'ALL' && (r.category || 'Uncategorized') !== state.category) return false;
      if (state.chain !== 'ALL' && !(r.chains || []).includes(state.chain)) return false;
      if (q) {
        const hay = `${r.name} ${r.slug} ${r.category || ''} ${(r.chains || []).join(' ')}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    const dir = state.sortDir === 'asc' ? 1 : -1;
    filtered.sort((a, b) => {
      const k = state.sortKey;
      let va = a[k];
      let vb = b[k];
      if (k === 'name' || k === 'category') {
        va = String(va || '');
        vb = String(vb || '');
        return va.localeCompare(vb) * dir;
      }
      va = va === null || va === undefined ? -Infinity : va;
      vb = vb === null || vb === undefined ? -Infinity : vb;
      return (va - vb) * dir || a.rank - b.rank;
    });
    return filtered;
  }

  function render() {
    const computed = recomputeRows();
    const visible = getVisibleRows(computed);
    const isLive = state.scope === 'live';
    const selected = !isLive && state.selectedSlug ? (computed.find((r) => r.slug === state.selectedSlug) || null) : null;
    const topImplied = computed[0] ? computed[0].implied_value_usd : 0;

    const th = (key, label, isNum = false) => {
      const active = state.sortKey === key;
      const arrow = active ? (state.sortDir === 'asc' ? ' ▲' : ' ▼') : '';
      return `<th class="${isNum ? 'num' : ''}" data-sort="${key}">${label}${arrow}</th>`;
    };

    app.innerHTML = `
      <header class="topbar">
        <div class="brand">
          <h1><span class="brand-dot"></span>Token Radar <span class="pill pill-amber">${esc(D.model_version)}</span></h1>
          <p class="brand-sub">Deterministic pre-token protocol valuation &amp; concrete farming plans from sealed DefiLlama snapshot.</p>
        </div>
        <div class="meta-pills">
          <span class="pill">As of <strong>${esc(D.as_of)}</strong></span>
          <span class="pill pill-sky">Watchlist <strong>${D.watchlist_size}/${D.watchlist_size}</strong></span>
          <span class="pill pill-emerald">Floor <strong>${fmtUsd(D.floor_usd)}</strong></span>
        </div>
      </header>

      <section class="kpis">
        <div class="kpi"><div class="kpi-label">Ranked Pre-Token</div><div class="kpi-val">${D.board_size}</div><div class="kpi-note">All watchlist + early discoveries</div></div>
        <div class="kpi"><div class="kpi-label">Watchlist (≥$50M)</div><div class="kpi-val">${D.watchlist_size}</div><div class="kpi-note">100% floor coverage</div></div>
        <div class="kpi"><div class="kpi-label">Early Radar (&lt;$50M)</div><div class="kpi-val">${D.early_size}</div><div class="kpi-note">Pre-token protocols below floor</div></div>
        <div class="kpi"><div class="kpi-label">Top Implied FDV</div><div class="kpi-val amber">${fmtUsd(topImplied)}</div><div class="kpi-note">${computed[0] ? esc(computed[0].name) : '—'}</div></div>
        <div class="kpi"><div class="kpi-label">Live Benchmarks</div><div class="kpi-val">${D.live_size}</div><div class="kpi-note">Kept separate from pre-token</div></div>
      </section>

      <div class="formula-bar">
        <div class="formula-code">Implied = TVL × ${state.params.base_multiple.toFixed(2)} × CatFactor × (1 + Growth × ${state.params.growth_weight.toFixed(2)}) × Maturity × ChainBonus</div>
        <button class="btn ${state.sandboxOpen ? 'btn-active' : ''}" id="toggle-sandbox">${state.sandboxOpen ? 'Hide Model Sandbox' : 'Model Sandbox'}</button>
      </div>

      <section class="sandbox ${state.sandboxOpen ? 'open' : ''}">
        <div class="sandbox-head">
          <span class="sandbox-title">Interactive Valuation Sandbox — adjust model weights to test ranking sensitivity</span>
          <button class="btn" id="reset-sandbox">Reset Defaults</button>
        </div>
        <div class="sandbox-grid">
          <div class="slider-box">
            <label>Base TVL Multiple <span>${state.params.base_multiple.toFixed(2)}x</span></label>
            <input type="range" id="sl-base" min="0.10" max="0.60" step="0.05" value="${state.params.base_multiple}">
          </div>
          <div class="slider-box">
            <label>7d Growth Weight <span>${state.params.growth_weight.toFixed(2)}x</span></label>
            <input type="range" id="sl-growth" min="0.00" max="1.00" step="0.05" value="${state.params.growth_weight}">
          </div>
          <div class="slider-box">
            <label>Maturity Floor <span>${state.params.maturity_floor.toFixed(2)}x</span></label>
            <input type="range" id="sl-mat" min="0.30" max="0.90" step="0.05" value="${state.params.maturity_floor}">
          </div>
          <div class="slider-box">
            <label>Multi-Chain Bonus <span>+${(state.params.chain_bonus * 100).toFixed(0)}%/chain</span></label>
            <input type="range" id="sl-chain" min="0.00" max="0.08" step="0.01" value="${state.params.chain_bonus}">
          </div>
        </div>
      </section>

      <section class="controls">
        <div class="tabs">
          <button class="tab ${state.scope === 'all' ? 'active' : ''}" data-scope="all">All Ranked (${D.board_size})</button>
          <button class="tab ${state.scope === 'watchlist' ? 'active' : ''}" data-scope="watchlist">Watchlist (${D.watchlist_size})</button>
          <button class="tab ${state.scope === 'early' ? 'active' : ''}" data-scope="early">Early Radar (${D.early_size})</button>
          <button class="tab ${state.scope === 'live' ? 'active' : ''}" data-scope="live">Live Tokens (${D.live_size})</button>
        </div>
        <input class="input input-search" id="search-input" type="search" placeholder="Filter by protocol, slug, or chain ( / )" value="${esc(state.search)}">
        <select class="select" id="cat-select">
          ${allCategories.map((c) => `<option value="${esc(c)}" ${state.category === c ? 'selected' : ''}>${c === 'ALL' ? 'All Categories' : esc(c)}</option>`).join('')}
        </select>
        <select class="select" id="chain-select">
          ${allChains.map((c) => `<option value="${esc(c)}" ${state.chain === c ? 'selected' : ''}>${c === 'ALL' ? 'All Chains' : esc(c)}</option>`).join('')}
        </select>
        <span class="count-note">${visible.length} shown</span>
      </section>

      <div class="layout ${selected ? 'with-detail' : ''}">
        <div class="table-wrap">
          ${isLive ? `
            <table>
              <thead>
                <tr>
                  <th>Protocol</th>
                  <th>Category</th>
                  <th>Chains</th>
                  <th class="num">TVL</th>
                  <th class="num">7d</th>
                  <th class="num">Market Cap</th>
                  <th class="num">MCap / TVL</th>
                </tr>
              </thead>
              <tbody>
                ${visible.length === 0 ? '<tr><td colspan="7" class="empty">No live-token protocols match filters.</td></tr>' : visible.map((r) => `
                  <tr>
                    <td><div class="proto-name">${esc(r.name)} <span class="tag tag-live">Live</span></div><div class="proto-slug">${esc(r.slug)}</div></td>
                    <td>${esc(r.category || '—')}</td>
                    <td><div class="chain-list">${(r.chains || []).slice(0, 3).map((c) => `<span class="chain-chip">${esc(c)}</span>`).join('')}</div></td>
                    <td class="num">${fmtUsd(r.tvl_usd)}</td>
                    <td class="num">${fmtPct(r.change_7d)}</td>
                    <td class="num val-strong">${fmtUsd(r.mcap_usd)}</td>
                    <td class="num">${r.mcap_tvl_ratio !== null ? `${r.mcap_tvl_ratio.toFixed(2)}x` : '—'}</td>
                  </tr>
                `).join('')}
              </tbody>
            </table>
          ` : `
            <table>
              <thead>
                <tr>
                  ${th('rank', '#', true)}
                  ${th('name', 'Protocol')}
                  ${th('category', 'Category')}
                  <th>Chains</th>
                  ${th('tvl_usd', 'TVL', true)}
                  ${th('change_7d', '7d', true)}
                  ${th('age_days', 'Age', true)}
                  ${th('radar_score', 'Score', true)}
                  ${th('implied_value_usd', 'Implied Value', true)}
                </tr>
              </thead>
              <tbody>
                ${visible.length === 0 ? '<tr><td colspan="9" class="empty">No protocols match current filters.</td></tr>' : visible.map((r) => `
                  <tr class="${selected && selected.slug === r.slug ? 'selected' : ''}" data-slug="${esc(r.slug)}">
                    <td class="num rank-num ${r.rank <= 10 ? 'rank-top' : ''}">${r.rank}</td>
                    <td>
                      <div class="proto-name">
                        ${esc(r.name)}
                        <span class="tag ${r.in_watchlist ? 'tag-watch' : 'tag-early'}">${r.in_watchlist ? 'Watchlist' : 'Early'}</span>
                      </div>
                      <div class="proto-slug">${esc(r.slug)}</div>
                    </td>
                    <td>${esc(r.category || '—')}</td>
                    <td><div class="chain-list">${(r.chains || []).slice(0, 2).map((c) => `<span class="chain-chip">${esc(c)}</span>`).join('')}${(r.chains || []).length > 2 ? `<span class="chain-chip">+${r.chains.length - 2}</span>` : ''}</div></td>
                    <td class="num">${fmtUsd(r.tvl_usd)}</td>
                    <td class="num">${fmtPct(r.change_7d)}</td>
                    <td class="num">${fmtAge(r.age_days)}</td>
                    <td class="num">
                      <div class="score-bar">
                        <div class="score-track"><div class="score-fill" style="width:${r.radar_score}%"></div></div>
                        <span>${r.radar_score}</span>
                      </div>
                    </td>
                    <td class="num val-strong">${fmtUsd(r.implied_value_usd)}</td>
                  </tr>
                `).join('')}
              </tbody>
            </table>
          `}
        </div>

        ${selected ? renderDetail(selected) : ''}
      </div>
    `;

    bindEvents(visible);
  }

  function renderDetail(r) {
    const plan = buildFarmPlan(r);
    return `
      <aside class="detail" aria-label="Protocol Detail">
        <div class="detail-head">
          <div>
            <h2 class="detail-title">${esc(r.name)}</h2>
            <div class="detail-sub">#${r.rank} · ${esc(r.slug)} · ${esc(r.category || 'Uncategorized')}</div>
          </div>
          <button class="btn" id="close-detail">Close</button>
        </div>

        <div class="detail-metrics">
          <div class="d-box"><div class="d-box-label">Implied Value</div><div class="d-box-val val-strong">${fmtUsd(r.implied_value_usd)}</div></div>
          <div class="d-box"><div class="d-box-label">Total Value Locked</div><div class="d-box-val">${fmtUsd(r.tvl_usd)}</div></div>
          <div class="d-box"><div class="d-box-label">7d TVL Change</div><div class="d-box-val">${fmtPct(r.change_7d)}</div></div>
          <div class="d-box"><div class="d-box-label">Pre-Token Age</div><div class="d-box-val">${fmtAge(r.age_days)}${r.listed_at ? ` (${esc(r.listed_at)})` : ''}</div></div>
        </div>

        <div class="factors">
          <div class="f-chip"><span>Category</span><strong>${r.category_factor.toFixed(2)}x</strong></div>
          <div class="f-chip"><span>Growth</span><strong>${r.growth_multiplier.toFixed(2)}x</strong></div>
          <div class="f-chip"><span>Maturity</span><strong>${r.maturity_multiplier.toFixed(2)}x</strong></div>
          <div class="f-chip"><span>Chains (${(r.chains || []).length})</span><strong>${r.chain_multiplier.toFixed(2)}x</strong></div>
        </div>

        <div class="chain-list" style="margin-bottom:10px">
          ${(r.chains || []).map((c) => `<span class="chain-chip">${esc(c)}</span>`).join('')}
        </div>

        <div class="section-h">Concrete Farm Plan (6 Steps)</div>
        <ol class="steps">
          ${plan.map((s, idx) => `
            <li class="step">
              <div class="step-top">
                <span class="step-num">${idx + 1}</span>
                <div class="step-text">${esc(s.text)}</div>
              </div>
              <div class="step-meta">
                <span class="meta-tag">Cost: ${esc(s.cost)}</span>
                <span class="meta-tag">Time: ${esc(s.time)}</span>
              </div>
            </li>
          `).join('')}
        </ol>
      </aside>
    `;
  }

  function bindEvents(visible) {
    document.querySelectorAll('[data-scope]').forEach((el) => {
      el.addEventListener('click', () => {
        state.scope = el.getAttribute('data-scope');
        render();
      });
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

    document.querySelectorAll('thead th[data-sort]').forEach((el) => {
      el.addEventListener('click', () => {
        const k = el.getAttribute('data-sort');
        if (state.sortKey === k) {
          state.sortDir = state.sortDir === 'asc' ? 'desc' : 'asc';
        } else {
          state.sortKey = k;
          state.sortDir = k === 'rank' || k === 'name' || k === 'category' ? 'asc' : 'desc';
        }
        render();
      });
    });

    document.querySelectorAll('tbody tr[data-slug]').forEach((el) => {
      el.addEventListener('click', () => {
        state.selectedSlug = el.getAttribute('data-slug');
        render();
      });
    });

    const closeBtn = document.getElementById('close-detail');
    if (closeBtn) closeBtn.addEventListener('click', () => { state.selectedSlug = null; render(); });

    const sbBtn = document.getElementById('toggle-sandbox');
    if (sbBtn) sbBtn.addEventListener('click', () => { state.sandboxOpen = !state.sandboxOpen; render(); });

    const resetBtn = document.getElementById('reset-sandbox');
    if (resetBtn) resetBtn.addEventListener('click', () => { state.params = { ...D.model }; render(); });

    const bindSlider = (id, key) => {
      const el = document.getElementById(id);
      if (el) el.addEventListener('input', (e) => { state.params[key] = parseFloat(e.target.value); render(); });
    };
    bindSlider('sl-base', 'base_multiple');
    bindSlider('sl-growth', 'growth_weight');
    bindSlider('sl-mat', 'maturity_floor');
    bindSlider('sl-chain', 'chain_bonus');

    window._radarVisible = visible;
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
