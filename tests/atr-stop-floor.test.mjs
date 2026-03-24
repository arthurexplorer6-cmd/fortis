/**
 * Tests for ATR-based stop floor (signal-monitor v1.3.0)
 * v1.1.0: Initial ATR floors (beat #120)
 * v1.2.0: Raised multipliers + hard 2.0% floor (beat #127)
 * v1.3.0: R4-03 wider stops — hard floor raised to 3.5% (beat #210)
 *   - 1h: 2.5x ATR, 4h: 2.5x ATR, default: 2.5x
 *   - Hard floor: 3.5% of entry price minimum
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { calculateATR, applyATRStopFloor } from './signal-monitor.mjs';

// ─── Helper: generate candles with controlled volatility ──────────────────────

function makeCandles(n, basePrice, atrTarget) {
  const candles = [];
  let price = basePrice;
  for (let i = 0; i < n; i++) {
    const half = atrTarget / 2;
    candles.push({
      open: price,
      high: price + half,
      low: price - half,
      close: price + (Math.random() - 0.5) * half,
    });
    price = candles[i].close;
  }
  return candles;
}

describe('calculateATR', () => {
  it('returns 0 for insufficient candles', () => {
    const candles = makeCandles(5, 100, 2);
    assert.equal(calculateATR(candles, 14), 0);
  });

  it('calculates ATR within expected range', () => {
    const candles = makeCandles(30, 100, 3.0);
    const atr = calculateATR(candles, 14);
    // ATR should be approximately the volatility we injected
    assert.ok(atr > 1.0, `ATR ${atr} too low`);
    assert.ok(atr < 6.0, `ATR ${atr} too high`);
  });

  it('higher volatility = higher ATR', () => {
    const calmCandles = makeCandles(30, 100, 1.0);
    const wildCandles = makeCandles(30, 100, 5.0);
    const atrCalm = calculateATR(calmCandles, 14);
    const atrWild = calculateATR(wildCandles, 14);
    assert.ok(atrWild > atrCalm, `Wild ATR ${atrWild} should exceed calm ATR ${atrCalm}`);
  });
});

describe('applyATRStopFloor', () => {
  it('widens tight stop on 1h (the paper trade bug)', () => {
    const signal = {
      entryPrice: 88.56, stopPrice: 87.83, // 0.82% risk — too tight
      targetPrice: 91.11, direction: 'long', rrRatio: 3.5, riskPct: 0.82,
    };
    const atr = 0.73; // Realistic SOL 1h ATR
    const result = applyATRStopFloor({ ...signal }, atr, '1h');

    assert.equal(result.atrFloorApplied, true);
    assert.ok(result.stopPrice < signal.stopPrice, 'Stop should be widened (lower for long)');
    // v1.3.0 R4-03: 2.5x ATR = 1.825, hard floor 3.5% of 88.56 = 3.0996 → pct floor wins
    const pctFloor = 88.56 * 0.035;
    const expectedStop = 88.56 - pctFloor;
    assert.ok(Math.abs(result.stopPrice - expectedStop) < 0.01,
      `Stop ${result.stopPrice} should be ~${expectedStop.toFixed(2)} (3.5% floor)`);
    assert.equal(result.pctFloorApplied, true, 'Pct floor should win over ATR');
    // Target recalculated to maintain 3.5 R:R
    assert.ok(result.targetPrice > signal.targetPrice, 'Target should widen too');
  });

  it('preserves wide structural stop on 4h', () => {
    const signal = {
      entryPrice: 88.56, stopPrice: 85.00, // 4.02% risk — very wide
      targetPrice: 101.00, direction: 'long', rrRatio: 3.5, riskPct: 4.02,
    };
    const atr = 1.0; // ATR where 2.5*ATR = 2.5 < structural 3.56
    const result = applyATRStopFloor({ ...signal }, atr, '4h');

    assert.equal(result.atrFloorApplied, false);
    assert.equal(result.stopPrice, signal.stopPrice);
  });

  it('works for short signals', () => {
    const signal = {
      entryPrice: 100, stopPrice: 100.5, // 0.5% risk
      targetPrice: 98.25, direction: 'short', rrRatio: 3.5, riskPct: 0.5,
    };
    const atr = 1.2; // 1.5x = 1.8 > 0.5 → should widen
    const result = applyATRStopFloor({ ...signal }, atr, '1h');

    assert.equal(result.atrFloorApplied, true);
    assert.ok(result.stopPrice > signal.stopPrice, 'Short stop should be higher (wider)');
    assert.ok(result.targetPrice < signal.targetPrice, 'Short target should be lower (wider)');
  });

  it('uses default multiplier for unknown timeframe', () => {
    const signal = {
      entryPrice: 100, stopPrice: 99.5, direction: 'long', rrRatio: 3.5, riskPct: 0.5,
    };
    const atr = 1.0;
    const result = applyATRStopFloor({ ...signal }, atr, '15m');
    // Default multiplier is 2.5, ATR floor = 2.5. Hard floor 3.5% of 100 = 3.5 → pct floor wins.
    assert.equal(result.atrFloorApplied, true);
    assert.equal(result.atrMultiplier, 2.5);
  });
});
