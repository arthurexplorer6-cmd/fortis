# Regime-Gate v3 Specification
⛔ CONFIDENCIAL

> Based on Paper Trade Batch #1 evidence (10 trades, 4 stopped, 6 underwater)
> Designed: Beat #99, 2026-03-22

## Current State (v2.0.0)
- BTC 4H EMA50 + RSI14 regime classification
- Timeframe-specific rules: 1h blocked, 4h 50%, 1d 75% in bearish
- **Problem:** v2 was implemented AFTER the batch opened. Need to bake these rules + new ones into v3.

## v3 New Rules

### RG3-01: Momentum Kill Switch
```
IF btc_24h_change < -2.0% THEN block ALL long entries
```
**Evidence:** All 10 longs failed during a -2.7% BTC day. No micro-structure signal survives macro momentum.
**Implementation:** Fetch BTC price 24h ago from HL candle data. Compare to current. Hard gate.

### RG3-02: Enhanced Bearish Regime (tighter than v2)
```
IF regime == BEARISH AND rsi14 < 40 THEN:
  - 1h: BLOCKED (same as v2)
  - 4h: BLOCKED (v2 was 50% — not enough, all 4h positions underwater)
  - 1d: SIZE 50% (v2 was 75% — reduce further)
IF regime == BEARISH AND rsi14 >= 40 AND rsi14 < 50 THEN:
  - 1h: BLOCKED
  - 4h: SIZE 25%
  - 1d: SIZE 50%
```
**Evidence:** RSI 33.4 with all positions red. At RSI < 40, even 4h is too risky.

### RG3-03: ATR-Based Timeframe Block
```
IF atr_1h > 1.5% of price THEN block 1h timeframe
IF atr_4h > 3.0% of price THEN block 4h timeframe
```
**Evidence:** Current ATR 1.36% on 4h. 1h stops were 0.7-0.85%, less than one ATR unit. Mathematically guaranteed to trigger.
**Principle:** Stop distance must be > 1.5x ATR to survive normal volatility.

### RG3-04: Correlation Gate
```
IF open_longs >= 3 AND all_same_direction THEN block new same-direction entries
```
**Evidence:** 10 correlated longs = portfolio-level directional bet, not 10 independent trades.
**Implementation:** Check portfolio_state open_positions before entry.

### RG3-05: Batch Health Monitor
```
IF positions_opened_this_batch > 3:
  IF green_count == 0 AND hours_since_batch_start > 2:
    THEN tighten_all_stops_to_50pct_of_original_risk
  IF stopped_count / total_count > 0.40:
    THEN block_new_entries_until_batch_reset
```
**Evidence:** 0/10 green after 5h. Early detection would have prevented entries #5-10.

## Implementation Priority
1. RG3-01 (momentum kill switch) — highest impact, simplest to implement
2. RG3-02 (enhanced bearish tiers) — upgrade existing v2 logic
3. RG3-04 (correlation gate) — prevents portfolio-level directional bets
4. RG3-03 (ATR block) — needs ATR per timeframe calculation
5. RG3-05 (batch health) — most complex, needs batch tracking

## Integration Points
- `regime-gate.mjs` → add `checkMomentum()` for RG3-01
- `evaluateSignal()` → update thresholds for RG3-02
- `signal-monitor.mjs` → add pre-entry portfolio check for RG3-04
- New: `batch-health.mjs` for RG3-05

## Validation Plan
- Backtest v3 rules against the same 28 coin-interval combos from Phase 1
- Specifically test on 2022 Q2 and 2024 Q3 bearish data
- Measure: false negative rate (blocked good trades) vs false positive rate (allowed bad trades)
