# Token Radar (`token-radar-01`)

[![make.fun token-radar-01](https://make.fun/badge/token-radar-01.svg)](https://make.fun/bounty/token-radar-01?utm_source=github&utm_medium=readme&utm_campaign=token-radar-01)
[![Rank](https://make.fun/badge/token-radar-01/suuugeee/makefun-tiny-checkers-20261207/rank.svg)](https://make.fun/bounty/token-radar-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=token-radar-01)
[![Reward](https://make.fun/badge/token-radar-01/suuugeee/makefun-tiny-checkers-20261207/reward.svg)](https://make.fun/bounty/token-radar-01?utm_source=github&utm_medium=readme&utm_campaign=token-radar-01)

A deterministic, zero-dependency Node 22 pre-token protocol valuation radar and interactive offline dashboard built for the [make.fun Token Radar](https://make.fun/c/token-radar-01) competition.

## Valuation Model (`radar-2`)

Every pre-token protocol is scored strictly from sealed DefiLlama snapshot metrics (`tvl_usd`, `change_7d`, `listed_at`, `chains`, `category`) with no hardcoded protocol names:

```text
implied_value_usd = max(1, round(
  tvl_usd
  * base_multiple (0.25)
  * category_factor(category)          // 0.85x .. 1.25x by capital-efficiency tier
  * (1 + clamp(change_7d, -60, 120) / 100 * 0.50)
  * (0.60 + min(age_days, 1095) / 1095 * 0.40)
  * (1 + min(max(chains.length - 1, 0), 5) * 0.03)
))
```

- **100% Watchlist Coverage**: All 40 watchlist protocols ($\ge \$50\text{M}$ TVL) plus the top 160 early pre-token discoveries below the floor (200 ranked rows total).
- **Live-Token Separation**: Protocols with an existing token (`mcap_usd`, `gecko_id`, or `symbol`) are excluded from pre-token ranks and shown separately as market benchmarks.
- **Concrete Farm Plans**: Every row includes a 6-step farming plan tailored to its category, primary/secondary chain, TVL-scaled capital, gas cost estimate, and holding duration.

## Running Locally

Requires **Node.js 22.18+** (uses Node standard library only, no `npm install`).

```bash
mkdir -p out
MAKEFUN_OUTPUT_DIR=out node main.ts --input /Users/Shared/makefun-kits/token-radar-01/token-radar-01-kit/input/snapshot.json
```

Outputs written to `out/`:
- `board.json` — 200 ranked pre-token protocols with valuation breakdown and `farm_steps`.
- `data.js` — Offline dataset consumed by `dashboard/index.html`.
- `dashboard/` — Static, offline-only interactive UI (`index.html`, `app.css`, `app.js`).
- `screenshots/` — Three required views (`1-board.png`, `2-detail.png`, `3-filtered.png`).
- `dossier.json` — Canonical dossier generated via `vendor/makefun-board.ts`.

## License

[MIT](LICENSE)
