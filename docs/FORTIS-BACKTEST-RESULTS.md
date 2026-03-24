# Fortis Backtest Results — v0.4.0 (Trigger Mode)
## ⛔ CONFIDENCIAL — NO DIVULGAR

> Timestamp: 2026-03-22
> System: Fortis Structure Detector v0.3.0 + Trigger Detector v0.1.0
> Data: Hyperliquid perps, 1yr lookback (4h/1d/1w), ~52 days (1h)
> R:R target: 2:1 | Min R:R: 1:1

---

## Executive Summary

**Falso rompimiento (false breakout) is the clear edge.** Profitable across ALL timeframes.
Pullback triggers need parameter optimization. Daily timeframe shows best overall consistency.

---

## Interval Comparison

| Interval | Coins | Trades | Avg WR | Avg PF | Avg Return |
|----------|-------|--------|--------|--------|------------|
| 1h       | 7     | 585    | 32.2%  | 0.94   | -6.11%     |
| 4h       | 7     | 1345   | 34.4%  | 0.92   | -37.00%    |
| 1d       | 7     | 182    | 32.1%  | 1.01   | +2.92%     |
| 1w       | 4     | 6      | 75.0%  | 1.59   | +22.11%    |

**Key insight**: Daily timeframe has the best edge with positive PF. Weekly is best but
statistically insignificant (6 trades). 4h generates most trades but worst performance.

---

## Trigger Type Performance (ALL TIME, ALL COINS)

### 1H Timeframe
| Trigger | Trades | Win Rate | PnL |
|---------|--------|----------|-----|
| falso_rompimiento | 143 | 32.9% | **+62.22%** |
| envolvente | 52 | 38.5% | +2.96% |
| pullback_largo | 50 | 30.0% | -13.47% |
| estrella | 44 | 22.7% | -20.52% |
| pullback_corto | 128 | 32.0% | -20.91% |
| pinzas | 26 | 34.6% | -25.17% |
| pullback_perfecto | 142 | 32.4% | -27.86% |

### 4H Timeframe
| Trigger | Trades | Win Rate | PnL |
|---------|--------|----------|-----|
| falso_rompimiento | 463 | 36.1% | **+112.43%** |
| pinzas | 60 | 43.3% | +24.67% |
| pullback_largo | 91 | 36.3% | +0.72% |
| envolvente | 59 | 33.9% | -30.46% |
| estrella | 76 | 32.9% | -65.18% |
| pullback_perfecto | 303 | 30.4% | -140.54% |
| pullback_corto | 293 | 33.4% | -160.58% |

### 1D Timeframe
| Trigger | Trades | Win Rate | PnL |
|---------|--------|----------|-----|
| falso_rompimiento | 73 | 37.0% | **+53.60%** |
| envolvente | 4 | 75.0% | +26.73% |
| pinzas | 5 | 40.0% | +22.21% |
| pullback_perfecto | 46 | 34.8% | +14.32% |
| estrella | 5 | 40.0% | +4.16% |
| pullback_largo | 15 | 26.7% | -21.94% |
| pullback_corto | 34 | 23.5% | -78.68% |

---

## Top Performers (by coin-interval)

| Combo | Return | Win Rate | PF | Trades |
|-------|--------|----------|----|--------|
| SOL-1d | +55.58% | 42.9% | 1.51 | 35 |
| SUI-4h | +39.76% | 38.9% | 1.13 | 162 |
| TAO-1d | +30.98% | 40.0% | 1.23 | 30 |
| ETH-4h | +29.26% | 38.2% | 1.09 | 191 |
| TAO-1h | +19.78% | 35.9% | 1.27 | 78 |

## Worst Performers

| Combo | Return | Win Rate | PF | Trades |
|-------|--------|----------|----|--------|
| ZEC-4h | -154.81% | 30.1% | 0.75 | 183 |
| SOL-4h | -69.25% | 34.4% | 0.83 | 195 |
| HYPE-4h | -66.46% | 31.1% | 0.87 | 219 |
| ZEC-1d | -49.91% | 23.5% | 0.50 | 17 |
| BTC-4h | -42.54% | 34.5% | 0.79 | 168 |

---

## Key Findings

### 1. Falso rompimiento is THE edge
- Profitable across ALL timeframes (1h, 4h, 1d)
- Works because crypto markets have frequent liquidity grabs (stop hunts)
- This aligns with Fortis theory: false breakouts trap early entries

### 2. Pullback triggers need work
- `pullback_corto` (shallow pullback) is consistently the worst
- `pullback_perfecto` underperforms expectations — possibly too strict
- `pullback_largo` (deep pullback) breaks even or slight loss
- **Autoresearch target**: optimize pullback tolerances and confirmation criteria

### 3. Daily timeframe is the sweet spot
- Positive PF (1.01), reasonable trade count (182)
- Less noise than 1h/4h, enough data unlike weekly
- SOL-1d is standout: +55.58% return, 1.51 PF

### 4. ZEC is toxic
- Negative across all timeframes
- Consider excluding from Fortis universe

### 5. TAO is the most consistent
- Positive across 1h (+19.78%), 4h (+5.07%), 1d (+30.98%)
- Only asset profitable on all measured frames

---

## Autoresearch Phase 1: Grid Search (Completed)

### Falso Rompimiento Optimization
Universal optimal params (100% cross-pair agreement on zoneTolerance):
- **rTarget: 3.5** (52% agreement)
- **timeoutCandles: 30** (33% agreement)
- **minQuality: 0.7** (57% agreement)
- **zoneTolerance: 0.015** (100% agreement — definitive)

### Pullback Optimization
- **rTarget: 3.0** (48% agreement)
- **timeoutCandles: 30** (43% agreement)
- **minQuality: 0.5** (62% — pullbacks need looser quality filter)
- **zoneTolerance: 0.015** (100% — same as falso)
- **pullbackLookback: 8** (29% — most variable param)

---

## Autoresearch Phase 2: Optimized + Convergence (2026-03-22)

### The Convergence Effect

| Metric | Unoptimized | Optimized + Convergence | Delta |
|--------|------------|------------------------|-------|
| Trades | 1,736 | 1,418 | -18% |
| Win Rate | 25.6% | 28.8% | +3.2pp |
| Profit Factor | 0.84 | 1.15 | +0.31 |
| Total PnL | **-598%** | **+391%** | **+989%** |
| Max DD | 640% | 114% | -82% reduction |

### Strategy Tiers
- **Tier 1** (always trade): falso_rompimiento — no convergence minimum needed
- **Tier 2** (convergence ≥ 2): envolvente, pinzas
- **Tier 3** (convergence ≥ 3): pullback_perfecto, pullback_largo, pullback_corto, estrella

### By Trigger (Optimized)
| Trigger | Trades | WR | PF | PnL |
|---------|--------|-----|------|------|
| falso_rompimiento | 797 | 28.7% | 1.23 | **+412%** |
| envolvente | 183 | 35.0% | 1.35 | **+90%** |
| pullback_largo | 38 | 34.2% | 1.73 | **+28%** |
| pinzas | 126 | 31.0% | 1.01 | +2% |
| estrella | 27 | 25.9% | 0.74 | -15% |
| pullback_corto | 105 | 27.6% | 0.78 | -49% |
| pullback_perfecto | 142 | 19.7% | 0.54 | -78% |

### By Convergence Score
| Score | Trades | WR | PF | PnL |
|-------|--------|------|------|------|
| 1 | 228 | 28.1% | 1.11 | +76% |
| 2 | 662 | 30.2% | 1.19 | **+225%** |
| 3 | 499 | 27.5% | 1.11 | +85% |
| 4 | 29 | 27.6% | 1.15 | +5% |

### Top Pairs (Optimized)
| Pair | Trades | WR | PF | PnL |
|------|--------|------|------|------|
| ZEC-4h | 81 | 37.0% | 1.66 | **+143%** |
| HYPE-1d | 16 | 43.8% | 2.60 | **+93%** |
| SOL-1d | 19 | 42.1% | 2.41 | **+85%** |
| TAO-1d | 20 | 35.0% | 1.93 | **+75%** |
| ZEC-1h | 60 | 20.0% | 1.23 | +33% |
| TAO-1h | 73 | 32.9% | 1.45 | +29% |

---

## Optimal Parameter Config (for paper trading)

```json
{
  "falso_rompimiento": { "rTarget": 3.5, "timeout": 30, "minQuality": 0.7, "zone": 0.015 },
  "envolvente": { "rTarget": 3.0, "timeout": 30, "minQuality": 0.6, "zone": 0.015 },
  "pinzas": { "rTarget": 3.0, "timeout": 50, "minQuality": 0.6, "zone": 0.015 },
  "pullback_largo": { "rTarget": 3.0, "timeout": 75, "minQuality": 0.5, "zone": 0.015, "lookback": 20 },
  "pullback_corto": { "rTarget": 3.0, "timeout": 30, "minQuality": 0.5, "zone": 0.015, "lookback": 8 },
  "pullback_perfecto": { "rTarget": 3.0, "timeout": 30, "minQuality": 0.5, "zone": 0.015, "lookback": 20 }
}
```

**Convergence gates**: Tier 1 = 0, Tier 2 = 2, Tier 3 = 3

---

## Autoresearch Phase 3: Model-Driven Refinements (2026-03-22)

### Methodology
1. Built trade-analyzer.mjs — extracts individual trades with MAE/MFE/duration/context
2. Sent failure patterns to Qwen3.5-Plus for analysis (3 pairs: SOL-4h, SOL-1d, ZEC-4h)
3. Implemented 7 refinement configs + validated across 9 coin-interval pairs

### Key Qwen Recommendations (tested)
- **Volatility filter**: Reject entries when 14-period ATR% exceeds threshold
- **Breakeven stop**: Move stop to entry when MFE reaches threshold %
- **Disable pullbacks**: Remove pullback_corto and pullback_perfecto triggers
- **Quality floor raise**: Increase minQuality from 0.7 to 0.85

### Results (9 pairs aggregate)

| Config | Trades | WR | Total PnL | vs Baseline |
|--------|--------|----|-----------|-------------|
| **P3e: +disablePullbacks** | 795 | 28.1% | **+133%** | **+415%** |
| P3g: vol(4%)+BE(2%)+noPB | 851 | 15.9% | -14.7% | +267% |
| P3a: volFilter(5%) | 858 | 27.9% | -60.1% | +222% |
| P3h: minQuality(0.85) | 865 | 27.4% | -102.2% | +180% |
| baseline (Phase 2) | 980 | 26.8% | -282.1% | — |

### Critical Finding: Pullbacks Destroy The Edge

**Disabling pullback_corto and pullback_perfecto is the single highest-impact change.**
Turns aggregate PnL from -282% to +133% — a 415% swing.

### But: SUI-4h Exception
SUI-4h pullbacks are PROFITABLE (+43.74% baseline). Disabling them drops to -41.74%.
→ **Recommendation: per-pair pullback enable/disable, not global ban.**

### Pair-Level P3e (disable pullbacks) Results
| Pair | Baseline PnL | P3e PnL | Delta |
|------|-------------|---------|-------|
| TAO-1d | -21.61% | **+107.28%** | +128.9% |
| HYPE-1d | -62.47% | **+66.22%** | +128.7% |
| ZEC-4h | -125.42% | **+106.31%** | +231.7% |
| BTC-4h | -17.72% | **+20.94%** | +38.7% |
| SOL-4h | -104.65% | **-67.35%** | +37.3% |
| SOL-1d | -28.92% | -4.51% | +24.4% |
| ETH-4h | +3.19% | -25.16% | -28.4% |
| TAO-4h | +31.80% | -28.95% | -60.8% |
| SUI-4h | **+43.74%** | -41.74% | **-85.5%** |

### Updated Trading Rules (Phase 3)
- **Default: disable pullback_corto and pullback_perfecto globally**
- **Exception: SUI-4h, TAO-4h may keep pullbacks** (need per-pair config)
- **ETH-4h pullbacks borderline** — monitor during paper trading
- **Volatility filter (5% ATR cap) adds +222% aggregate** — implement as secondary filter
- **minQuality 0.85 adds +180%** — worth testing on live signals

### Implementation Status
- [x] `runPhase3Backtest()` function added to autoresearch.mjs
- [x] trade-analyzer.mjs built for individual trade extraction
- [x] phase3-validate.mjs validation script
- [ ] Per-pair config system for signal-monitor
- [ ] Update paper trade params with Phase 3 rules
- [ ] Integrate volatility filter into live signal scanner

---

## Next Steps

1. ~~Filter by trigger type~~ ✅ Done via tiered strategy
2. ~~Optimize pullback parameters~~ ✅ Grid search complete
3. ~~Add convergence filter~~ ✅ Implemented and validated
4. ~~Test with different R:R targets~~ ✅ Swept 1.5-3.5
5. **Paper trade Fortis — Batch #1 RESULTS (beat #139)**
   - 10 longs placed 2026-03-22 03:49-05:47 UTC (falso_rompimiento T1)
   - **3/10 stopped by T+13.5h**: ETH (-1.85%), BTC (-0.76%), DOGE (-1.13%) — all 1h signals
   - **4/10 critical** (within 0.5% of stop): AAVE, ATOM, AVAX, SUI
   - **3/10 losing** (1-2% above stop): LINK, SOL, UNI
   - **0/10 profitable at any point**
   - Regime-gate v3 would have blocked all 10 signals (bearish momentum)
   - Key findings:
     - BTC/ETH (large cap) failed first → systemic bearish, not idiosyncratic
     - Asset correlation ≈ 1.0 → diversification provided zero hedge
     - 1h longs confirmed as permanently disabled (3/3 stopped first)
     - Batch invalidation threshold upgraded to ≥30% + Critical Mass clause (v0.2.0)
   - **Verdict: Regime-gate v3 is the primary alpha generator. No signal should bypass it.**
6. ~~**Autoresearch Phase 3**~~ ✅ Model-driven analysis complete
7. ~~**Re-fetch 1h data with proper pagination**~~ ✅ Fixed (beat #81)
8. **Test 15min timeframe** — need API data
9. ~~**Add Etapa 2 pattern detection**~~ ✅ (beat #79)
10. **Per-pair config system** — enable/disable triggers per coin-interval
11. **Integrate Phase 3 filters into signal-monitor** — volatility gate + pullback ban

---

*Generated by Arthur. Confidential. Based on Fortis system rules.*
