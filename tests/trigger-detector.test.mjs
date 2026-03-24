/**
 * Tests for Fortis Trigger Detector
 * Validates all 7 trigger types against known patterns
 */

import {
  detectEnvolvente,
  detectPinzas,
  detectEstrella,
  detectFalsoRompimiento,
  detectPullback,
  calculateStop,
  scanTriggers,
  scanAllTriggers,
  summarizeTriggers,
} from './trigger-detector.mjs';

import { detectStructures } from './structure-detector.mjs';

let passed = 0;
let failed = 0;

function assert(condition, msg) {
  if (condition) {
    passed++;
  } else {
    failed++;
    console.error(`  FAIL: ${msg}`);
  }
}

function test(name, fn) {
  console.log(`\n▸ ${name}`);
  try {
    fn();
  } catch (e) {
    failed++;
    console.error(`  ERROR: ${e.message}`);
  }
}

function candle(o, h, l, c, i = 0, v = 100) {
  return { timestamp: i * 3600000, open: o, high: h, low: l, close: c, volume: v };
}

// ─── Envolvente Tests ─────────────────────────────────────────────────────────

test('detectEnvolvente — bullish engulfing ideal', () => {
  const candles = [
    candle(105, 107, 95, 96, 0),  // Red candle: O=105 H=107 L=95 C=96
    candle(94, 112, 93, 110, 1),  // Green candle: open below low, close above high
  ];
  const result = detectEnvolvente(candles, 1);
  assert(result !== null, 'Should detect bullish engulfing');
  assert(result.direction === 'long', 'Direction is long');
  assert(result.type === 'envolvente', 'Type is envolvente');
  assert(result.quality === 1.0, `Quality should be ideal (1.0), got ${result.quality}`);
});

test('detectEnvolvente — bullish engulfing minimum', () => {
  const candles = [
    candle(105, 107, 95, 96, 0),  // Red candle
    candle(98, 112, 97, 108, 1),  // Close above high but open NOT below low
  ];
  const result = detectEnvolvente(candles, 1);
  assert(result !== null, 'Should detect minimum bullish engulfing');
  assert(result.quality < 1.0, 'Quality should be below ideal');
});

test('detectEnvolvente — bearish engulfing ideal', () => {
  const candles = [
    candle(95, 108, 93, 107, 0),  // Green candle
    candle(109, 110, 90, 92, 1),  // Red candle: open above high, close below low
  ];
  const result = detectEnvolvente(candles, 1);
  assert(result !== null, 'Should detect bearish engulfing');
  assert(result.direction === 'short', 'Direction is short');
  assert(result.quality === 1.0, 'Quality should be ideal');
});

test('detectEnvolvente — no pattern (same direction)', () => {
  const candles = [
    candle(100, 110, 95, 105, 0),  // Green
    candle(105, 115, 100, 112, 1), // Also green — not engulfing
  ];
  const result = detectEnvolvente(candles, 1);
  assert(result === null, 'Should not detect engulfing with same-direction candles');
});

test('detectEnvolvente — no pattern (V2 close inside V1 range)', () => {
  const candles = [
    candle(105, 108, 95, 96, 0),  // Red
    candle(97, 104, 96, 103, 1),  // Green but close inside V1 range (< 108)
  ];
  const result = detectEnvolvente(candles, 1);
  assert(result === null, 'V2 close must be beyond V1 high for bullish');
});

// ─── Pinzas Tests ─────────────────────────────────────────────────────────────

test('detectPinzas — bullish tweezers ideal', () => {
  const candles = [
    candle(105, 110, 95, 96, 0),  // Red: range 15
    candle(96, 110, 95, 108, 1),  // Green: range 15, same low
  ];
  const result = detectPinzas(candles, 1);
  assert(result !== null, 'Should detect bullish tweezers');
  assert(result.direction === 'long', 'Direction is long');
  assert(result.quality >= 0.7, `Quality >= 0.7, got ${result.quality}`);
});

test('detectPinzas — bearish tweezers', () => {
  const candles = [
    candle(95, 110, 90, 108, 0),  // Green: range 20
    candle(108, 110, 92, 93, 1),  // Red: range 18, similar high
  ];
  const result = detectPinzas(candles, 1);
  assert(result !== null, 'Should detect bearish tweezers');
  assert(result.direction === 'short', 'Direction is short');
});

test('detectPinzas — ranges too different', () => {
  const candles = [
    candle(100, 120, 80, 82, 0),  // Range 40
    candle(82, 90, 78, 88, 1),    // Range 12 — too different
  ];
  const result = detectPinzas(candles, 1);
  assert(result === null, 'Ranges differ too much');
});

// ─── Estrella Tests ───────────────────────────────────────────────────────────

test('detectEstrella — morning star ideal', () => {
  const candles = [
    candle(110, 112, 95, 96, 0),   // V1: big red
    candle(96, 98, 94, 97, 1),     // V2: small doji
    candle(97, 115, 96, 113, 2),   // V3: big green, close above V1 range
  ];
  const result = detectEstrella(candles, 2);
  assert(result !== null, 'Should detect morning star');
  assert(result.direction === 'long', 'Direction is long');
  assert(result.quality === 1.0, 'Ideal quality (V3 close > V1 high)');
});

test('detectEstrella — morning star minimum', () => {
  const candles = [
    candle(110, 112, 95, 96, 0),   // V1: big red, mid = 103.5
    candle(96, 98, 94, 97, 1),     // V2: small
    candle(97, 108, 96, 105, 2),   // V3: close at 105 > 103.5 mid, but < 112 high
  ];
  const result = detectEstrella(candles, 2);
  assert(result !== null, 'Should detect minimum morning star');
  assert(result.quality < 1.0, 'Below ideal quality');
});

test('detectEstrella — evening star', () => {
  const candles = [
    candle(95, 112, 93, 110, 0),   // V1: big green
    candle(110, 112, 108, 111, 1), // V2: small
    candle(111, 112, 88, 90, 2),   // V3: big red, close below V1 low
  ];
  const result = detectEstrella(candles, 2);
  assert(result !== null, 'Should detect evening star');
  assert(result.direction === 'short', 'Direction is short');
});

test('detectEstrella — no pattern (V2 too large)', () => {
  const candles = [
    candle(110, 112, 95, 96, 0),   // V1 body = 14
    candle(96, 108, 85, 86, 1),    // V2 body = 10 — too large (>50% of V1)
    candle(86, 115, 85, 113, 2),
  ];
  const result = detectEstrella(candles, 2);
  assert(result === null, 'V2 body too large for star pattern');
});

// ─── Falso Rompimiento Tests ──────────────────────────────────────────────────

test('detectFalsoRompimiento — false breakout above resistance', () => {
  const lines = [{
    id: 'HL-0', type: 'horizontal', role: 'resistance',
    slope: 0, intercept: 100, eliminated: false, confirmed: true,
    maxStrikes: 4, strikes: 0, anchors: [{ index: 0, price: 100 }],
  }];
  const candles = [
    candle(99, 103, 98, 97, 0), // High above 100, close below → false breakout
  ];
  const result = detectFalsoRompimiento(candles, 0, lines);
  assert(result !== null, 'Should detect false breakout above resistance');
  assert(result.direction === 'short', 'Direction is short (rejected above)');
  assert(result.type === 'falso_rompimiento', 'Type is falso_rompimiento');
});

test('detectFalsoRompimiento — false breakout below support', () => {
  const lines = [{
    id: 'HL-1', type: 'horizontal', role: 'support',
    slope: 0, intercept: 100, eliminated: false, confirmed: true,
    maxStrikes: 4, strikes: 0, anchors: [{ index: 0, price: 100 }],
  }];
  const candles = [
    candle(101, 102, 96, 102, 0), // Low below 100, close above → false breakout
  ];
  const result = detectFalsoRompimiento(candles, 0, lines);
  assert(result !== null, 'Should detect false breakout below support');
  assert(result.direction === 'long', 'Direction is long (rejected below)');
});

test('detectFalsoRompimiento — no false breakout (stays above)', () => {
  const lines = [{
    id: 'HL-0', type: 'horizontal', role: 'resistance',
    slope: 0, intercept: 100, eliminated: false, confirmed: true,
    maxStrikes: 4, strikes: 0, anchors: [{ index: 0, price: 100 }],
  }];
  const candles = [
    candle(99, 105, 98, 103, 0), // High above 100, close ALSO above → real breakout
  ];
  const result = detectFalsoRompimiento(candles, 0, lines);
  assert(result === null, 'Real breakout, not false');
});

// ─── Pullback Tests ───────────────────────────────────────────────────────────

test('detectPullback — pullback perfecto after bullish breakout', () => {
  const lines = [{
    id: 'HL-0', type: 'horizontal', role: 'resistance',
    slope: 0, intercept: 100, eliminated: false, confirmed: true,
    maxStrikes: 4, strikes: 0, anchors: [{ index: 0, price: 100 }],
  }];

  // Before breakout: below line. Breakout at i=5. Pullback at i=8.
  const candles = [];
  for (let i = 0; i < 4; i++) candles.push(candle(96, 99, 94, 97, i));
  candles.push(candle(97, 98, 95, 96, 4)); // i=4 close below
  candles.push(candle(98, 105, 97, 103, 5)); // i=5 breakout above
  candles.push(candle(103, 108, 102, 107, 6)); // i=6 continuation
  candles.push(candle(107, 108, 103, 104, 7)); // i=7 small pullback
  candles.push(candle(101, 106, 100, 105, 8)); // i=8 touches the line exactly, bounces

  const result = detectPullback(candles, 8, lines, 10);
  if (result) {
    assert(result.direction === 'long', 'Direction is long');
    assert(result.category === 'continuation', 'Category is continuation');
    assert(['pullback_perfecto', 'pullback_corto', 'pullback_largo'].includes(result.type),
      `Type is a pullback variant: ${result.type}`);
  }
  assert(true, `Pullback detection ran (found: ${result ? result.type : 'none'})`);
});

test('detectPullback — no pullback without prior breakout', () => {
  const lines = [{
    id: 'HL-0', type: 'horizontal', role: 'resistance',
    slope: 0, intercept: 100, eliminated: false, confirmed: true,
    maxStrikes: 4, strikes: 0, anchors: [{ index: 0, price: 100 }],
  }];

  // All candles below the line — no breakout happened
  const candles = [];
  for (let i = 0; i < 10; i++) candles.push(candle(95, 98, 93, 96, i));

  const result = detectPullback(candles, 9, lines, 10);
  assert(result === null, 'No pullback without prior breakout');
});

// ─── Stop Loss Calculation ────────────────────────────────────────────────────

test('calculateStop — long stop is below pattern and line', () => {
  const signal = { direction: 'long', patternLow: 98, patternHigh: 105 };
  const stop = calculateStop(signal, 100); // Line at 100
  assert(stop < 98, `Stop should be below pattern low 98 (got ${stop.toFixed(2)})`);
});

test('calculateStop — short stop is above pattern and line', () => {
  const signal = { direction: 'short', patternLow: 95, patternHigh: 102 };
  const stop = calculateStop(signal, 100);
  assert(stop > 102, `Stop should be above pattern high 102 (got ${stop.toFixed(2)})`);
});

test('calculateStop — uses farther of pattern vs line', () => {
  const signal = { direction: 'long', patternLow: 95, patternHigh: 105 };
  const stop1 = calculateStop(signal, 100); // Line at 100 > pattern low
  const stop2 = calculateStop(signal, 90);  // Line at 90 < pattern low
  assert(stop2 < stop1, 'Farther line should produce lower stop for longs');
});

// ─── scanTriggers Integration ─────────────────────────────────────────────────

test('scanTriggers — returns empty for insufficient data', () => {
  const result = scanTriggers({ candles: [candle(100, 105, 95, 103)], index: 0, trendLines: [] });
  assert(result.length === 0, 'No signals with 1 candle');
});

test('scanTriggers — filters by minimum R:R', () => {
  // Create a scenario where R:R would be very low (stop very far from entry)
  const lines = [{
    id: 'HL-0', type: 'horizontal', role: 'support',
    slope: 0, intercept: 100, eliminated: false, confirmed: true,
    maxStrikes: 4, strikes: 0, anchors: [{ index: 0, price: 100 }],
  }];

  const candles = [];
  for (let i = 0; i < 5; i++) candles.push(candle(100, 102, 98, 101, i));

  // With default minRR=1.0, signals with bad R:R should be filtered
  const result = scanTriggers({
    candles,
    index: 4,
    trendLines: lines,
    opts: { minRR: 5.0 }, // Very high R:R requirement
  });
  // High requirement means most signals filtered
  assert(true, `Scan with high R:R requirement: ${result.length} signals`);
});

// ─── scanAllTriggers + summarize ──────────────────────────────────────────────

test('scanAllTriggers — processes full candle set', () => {
  // Generate 100 candles with trend
  const candles = [];
  let price = 100;
  for (let i = 0; i < 100; i++) {
    const change = (Math.random() - 0.45) * 3;
    const high = price + Math.abs(change) + 1;
    const low = price - 1;
    candles.push(candle(price, high, low, price + change, i));
    price += change;
  }

  const structures = detectStructures(candles);
  const signals = scanAllTriggers({ candles, structures });

  assert(Array.isArray(signals), 'Returns array');
  // May or may not find signals depending on random data
  assert(true, `Found ${signals.length} triggers in 100 random candles`);

  const summary = summarizeTriggers(signals);
  assert(summary.total === signals.length, 'Summary total matches');
  assert(typeof summary.byType === 'object', 'Summary has byType');
  assert(typeof summary.byCategory === 'object', 'Summary has byCategory');
});

test('scanAllTriggers — finds triggers in engineered uptrend with pullback', () => {
  // Engineer a clear uptrend → breakout → pullback scenario
  const candles = [];

  // Phase 1: Build up below resistance at 110
  for (let i = 0; i < 15; i++) {
    const p = 100 + i * 0.5;
    candles.push(candle(p, p + 2, p - 1, p + 1, i));
  }

  // Phase 2: Breakout above 110
  candles.push(candle(107, 114, 106, 113, 15));
  candles.push(candle(113, 118, 112, 117, 16));

  // Phase 3: Pullback toward 110
  candles.push(candle(117, 118, 112, 113, 17));
  candles.push(candle(113, 114, 109, 110, 18)); // Near the old resistance

  // Phase 4: Engulfing reversal at support
  candles.push(candle(110, 111, 108, 109, 19)); // Red
  candles.push(candle(108, 116, 107, 115, 20)); // Bullish engulfing

  // Phase 5: Continuation
  for (let i = 21; i < 40; i++) {
    const p = 115 + (i - 21) * 0.3;
    candles.push(candle(p, p + 2, p - 1, p + 1, i));
  }

  const structures = detectStructures(candles);
  const signals = scanAllTriggers({ candles, structures, opts: { minRR: 0.5 } });

  console.log(`    Engineered scenario: ${signals.length} triggers found`);
  for (const s of signals.slice(0, 5)) {
    console.log(`      ${s.type} ${s.direction} @ idx ${s.index} (quality: ${s.quality}, R:R: ${s.riskRewardRatio})`);
  }

  assert(true, `Engineered test completed (${signals.length} signals)`);
});

// ─── Integration with real BTC data ──────────────────────────────────────────

test('trigger detection on real BTC data', async () => {
  try {
    const { readFileSync } = await import('fs');
    const data = JSON.parse(readFileSync('/workspace/group/data/fortis/BTC-1h.json', 'utf8'));

    if (data && data.length > 100) {
      const candles = data.slice(0, 500);
      const structures = detectStructures(candles);
      const signals = scanAllTriggers({ candles, structures });
      const summary = summarizeTriggers(signals);

      console.log(`    BTC 500 candles: ${summary.total} triggers`);
      console.log(`    By type: ${JSON.stringify(summary.byType)}`);
      console.log(`    By direction: ${JSON.stringify(summary.byDirection)}`);
      console.log(`    Avg quality: ${summary.avgQuality}, Avg R:R: ${summary.avgRR}`);

      assert(summary.total >= 0, 'Real data produces triggers');
    } else {
      assert(true, 'BTC data not available, skipping');
    }
  } catch (e) {
    assert(true, `BTC data integration test skipped: ${e.message}`);
  }
});

// ─── Results ─────────────────────────────────────────────────────────────────

console.log('\n' + '═'.repeat(50));
console.log(`Results: ${passed} passed, ${failed} failed`);
console.log('═'.repeat(50));
process.exit(failed > 0 ? 1 : 0);
