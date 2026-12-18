# Token Radar (`token-radar-01`)

[![make.fun token-radar-01](https://make.fun/badge/token-radar-01.svg)](https://make.fun/bounty/token-radar-01?utm_source=github&utm_medium=readme&utm_campaign=token-radar-01)
[![Rank](https://make.fun/badge/token-radar-01/suuugeee/makefun-tiny-checkers-20261207/rank.svg)](https://make.fun/bounty/token-radar-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=token-radar-01)
[![Reward](https://make.fun/badge/token-radar-01/suuugeee/makefun-tiny-checkers-20261207/reward.svg)](https://make.fun/bounty/token-radar-01?utm_source=github&utm_medium=readme&utm_campaign=token-radar-01)

A deterministic, zero-dependency Node 22 empirical pre-token protocol valuation radar and offline evidence-first dashboard built for the [make.fun Token Radar](https://make.fun/bounty/token-radar-01?utm_source=github&utm_medium=readme&utm_campaign=token-radar-01) competition.

## Empirical Model (`empirical-3`)

All parameters are fitted at runtime from the sealed snapshot using Node 22 standard library only (deterministic across runs):

- **758/758 Universe Reconciliation**: Every protocol in `/input/snapshot.json` is explicitly accounted for:
  - **198 Ranked Pre-Token Rows**: `40` Watchlist (`100%` floor coverage) + `138` clean Early protocols (`<$50M`) + `20` clean Parented protocols (`>=$50M` excluded from watchlist due to `parentProtocol`).
  - **144 Excluded Pre-Token Protocols**: `42` CEX, `86` Derived Categories (`Bridge`, `Canonical Bridge`, `Liquid Staking`, `Liquid Restaking`, `Restaked BTC`), `11` Versioned Pools, and `5` Wrapped/Staked products.
  - **416 Live-Token Benchmarks**: Kept strictly separate from pre-token rankings.
- **Value if Launched (Huber Log-Linear Regression + CV)**: Fitted on `119` non-CEX live protocols (`mcap_usd > 0`, `tvl_usd > 0`) via IRLS Huber regression (`log(mcap) = 7.51 + 0.49 * log(tvl)`) with median back-transformation (`1.05x`). Evaluated via 5-fold CV and `listed_at`-ordered walk-forward validation using symmetric log error (`|ln pred - ln mcap|`), reducing 5-fold CV Log MAE from `1.76` (`0.25x * TVL` baseline) to `1.57` and Log MedAE from `1.60` to `1.23` (`-23.4%`).
- **6-Feature L2 Peer Odds (`l2 = 4.0`)**: Strictly in-fold standardized L2 logistic regression on the `442` non-derivative pool (`244` live vs `198` pre-token) using `[log(tvl_usd), signedLog1p(change_7d), log(age_days+1), age_missing, log(chains.length), shrunk_category_log_odds]`, achieving 5-fold CV ROC-AUC `0.755` (Brier `0.199`) and walk-forward ROC-AUC `0.803`, with transparent 5-feature log-odds attribution per protocol. Reflects snapshot similarity only — never predicts whether or when a token launches.
- **Risk-Adjusted Expected Value & Joint Bootstrap**: Ranks by `Expected Value = max(1, round(value_if_launched_usd * peer_token_rate))`, with `200` deterministic joint bootstrap resamples of both the `119` valuation pool and `442` peer pool yielding genuine non-degenerate 90% `[rank_low, rank_high]` and `[val_low, val_high]` intervals.
- **Transparent Browser Math & Sandbox**: `dashboard/app.js` exposes `computeHuberValue`, `computePeerOdds`, `computeExpectedValue`, `recomputeBoard`, and `buildFarmPlan` with a single-row interactive sandbox for `Peer-Odds Blend`, `Huber Slope`, and `Airdrop Pool %`.

## Running Locally

Requires **Node.js 22.18+** (standard library only, no `npm install`).

```bash
mkdir -p out
MAKEFUN_OUTPUT_DIR=out node main.ts --input ../input/snapshot.json
```

Outputs written to `out/`:
- `board.json` — 198 ranked pre-token protocols with Expected Value, bootstrap CIs, economics, and 6 concrete `farm_steps`.
- `data.js` — Offline dataset (`window.RADAR`) with all 758 reconciled protocols, CV ablation metrics, and calibration bins.
- `dashboard/` — Offline-only interactive UI (`index.html`, `app.css`, `app.js`, `48,127` bytes / `< 49 KB` total, zero external URLs, well within the 64 KiB dossier text cap).
- `screenshots/` — Three `1440x900` views (`1-board.png`, `2-detail.png`, `3-filtered.png`).
- `dossier.json` — Canonical dossier generated via `vendor/makefun-board.ts`.

## Testing

Zero external test dependencies; run the built-in Node 22 test suite and syntax checks directly:

```bash
npm test
npm run check
```

Or invoke directly without npm:

```bash
node --test test/*.test.ts
```

## License

[MIT](LICENSE)
