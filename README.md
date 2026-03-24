# Fortis

Multi-frame technical analysis engine for crypto markets.

## Architecture

```
src/           Core engine modules
  orchestrator.mjs       Main engine — 4 timeframes (1d/4h/1h/15m), 9 coins, 7 triggers
  pattern-detector.mjs   Candlestick pattern detection (20+ patterns)
  structure-detector.mjs Market structure (S/R, trendlines, channels)
  trigger-detector.mjs   Trade trigger detection (7 trigger types)
  convergence-scorer.mjs Multi-signal convergence scoring
  regime-gate.mjs        Market regime classification & signal gating
  multi-frame.mjs        Higher-frame context analysis (§6)
  trailing-stop.mjs      Position management & trailing stops
  capital-manager.mjs    Position sizing & portfolio management
  data-fetcher.mjs       Hyperliquid candle data fetcher
  signal-monitor.mjs     Real-time signal monitoring

tools/         Backtesting, grid search, diagnostics
tests/         Unit tests
data/          Grid search results & backtest outputs
docs/          System documentation
```

## Trigger Types

| Trigger | Description |
|---------|-------------|
| falso_rompimiento | False breakout reversal |
| envolvente | Engulfing pattern |
| pinzas | Tweezer top/bottom |
| estrella | Morning/evening star |
| pullback_perfecto | Perfect pullback to structure |
| pullback_largo | Long pullback (deep retracement) |
| pullback_corto | Short pullback (shallow retracement) |

## Timeframes

- **1d** — Daily (base frame)
- **4h** — Gated by 1d context
- **1h** — Gated by 4h context
- **15m** — Gated by 1h context (most selective)

## Grid Search

Each trigger × coin × frame combination has been individually optimized via 3-phase grid search:
1. **Phase 1**: Direction (both/longs_only) + minimum convergence (0-3)
2. **Phase 2**: ATR floor multiplier + minimum stop %
3. **Phase 3**: R:R target (2.0-4.0x) + timeout (15-50 candles)

Results in `data/grid-search-results/`.

## Usage

```bash
node src/orchestrator.mjs --init      # Full initialization
node src/orchestrator.mjs --analyst   # Run analyst cycle
node src/orchestrator.mjs --operator  # Monitor open positions
node src/orchestrator.mjs --manager   # Daily portfolio review
node src/orchestrator.mjs --status    # Show current state
```

## Data Source

All market data from [Hyperliquid](https://hyperliquid.xyz) via REST API.

## Universe (v3.1)

9 coins: SOL, DOGE, NEAR, ARB, TIA, BTC, ETH, ZEC, TAO
34 active pairs across 4 timeframes (selective per coin/frame based on grid search profitability).
