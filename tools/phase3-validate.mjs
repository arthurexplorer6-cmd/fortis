/**
 * Fortis Phase 3 Validation — Compare baseline vs enhanced rules
 * Tests Qwen3.5-Plus recommended refinements against backtest data
 *
 * CONFIDENTIAL — Fortis backtesting infrastructure
 */

import { detectStructures } from './structure-detector.mjs';
import { runParameterizedBacktest, runPhase3Backtest } from './autoresearch.mjs';
import { loadFromFile } from './data-fetcher.mjs';

const PAIRS = [
  { coin: 'SOL', interval: '4h' },
  { coin: 'SOL', interval: '1d' },
  { coin: 'ZEC', interval: '4h' },
  { coin: 'ETH', interval: '4h' },
  { coin: 'SUI', interval: '4h' },
  { coin: 'TAO', interval: '4h' },
  { coin: 'TAO', interval: '1d' },
  { coin: 'HYPE', interval: '1d' },
  { coin: 'BTC', interval: '4h' },
];

// Baseline: Phase 2 optimized params (current production config)
const BASELINE_PARAMS = {
  rTarget: 3.5, timeoutCandles: 30, minQuality: 0.7, zoneTolerance: 0.015,
};

// Phase 3 configs to test
const PHASE3_CONFIGS = {
  'P3a: +volFilter(5%)': {
    ...BASELINE_PARAMS,
    maxAvgRangePct: 5,
  },
  'P3b: +volFilter(4%)': {
    ...BASELINE_PARAMS,
    maxAvgRangePct: 4,
  },
  'P3c: +breakeven(1.5%)': {
    ...BASELINE_PARAMS,
    breakevenThresholdPct: 1.5,
  },
  'P3d: +breakeven(2%)': {
    ...BASELINE_PARAMS,
    breakevenThresholdPct: 2.0,
  },
  'P3e: +disablePullbacks': {
    ...BASELINE_PARAMS,
    disabledTriggers: ['pullback_corto', 'pullback_perfecto'],
  },
  'P3f: +volFilter(5%)+breakeven(1.5%)+noPullbacks': {
    ...BASELINE_PARAMS,
    maxAvgRangePct: 5,
    breakevenThresholdPct: 1.5,
    disabledTriggers: ['pullback_corto', 'pullback_perfecto'],
  },
  'P3g: +volFilter(4%)+breakeven(2%)+noPullbacks': {
    ...BASELINE_PARAMS,
    maxAvgRangePct: 4,
    breakevenThresholdPct: 2.0,
    disabledTriggers: ['pullback_corto', 'pullback_perfecto'],
  },
  'P3h: +minQuality(0.85)': {
    ...BASELINE_PARAMS,
    minQuality: 0.85,
  },
};

async function main() {
  const results = {};

  for (const { coin, interval } of PAIRS) {
    const key = `${coin}-${interval}`;
    const dataPath = `/workspace/group/data/fortis/${key}.json`;

    let candles;
    try {
      candles = await loadFromFile(dataPath);
    } catch {
      console.warn(`[${key}] No data, skipping`);
      continue;
    }

    if (candles.length < 50) continue;

    console.log(`\n=== ${key}: ${candles.length} candles ===`);
    const structures = detectStructures(candles);

    // Baseline
    const baseline = runParameterizedBacktest(candles, structures, BASELINE_PARAMS);
    results[key] = { baseline: baseline.overall };

    // Phase 3 configs
    for (const [name, params] of Object.entries(PHASE3_CONFIGS)) {
      const result = runPhase3Backtest(candles, structures, params);
      if (!results[key].phase3) results[key].phase3 = {};
      results[key].phase3[name] = result.overall;
    }

    // Print comparison
    console.log(`  Baseline: ${baseline.overall.n} trades, WR ${baseline.overall.winRate}%, PF ${baseline.overall.pf}, PnL ${baseline.overall.totalPnl}%`);
    for (const [name, metrics] of Object.entries(results[key].phase3)) {
      const delta = metrics.totalPnl - baseline.overall.totalPnl;
      const tradeReduction = baseline.overall.n - metrics.n;
      const marker = delta > 0 ? '✅' : delta < -5 ? '❌' : '➖';
      console.log(`  ${marker} ${name}: ${metrics.n} trades (-${tradeReduction}), WR ${metrics.winRate}%, PF ${metrics.pf}, PnL ${metrics.totalPnl}% (Δ${delta >= 0 ? '+' : ''}${delta.toFixed(1)}%)`);
    }
  }

  // Aggregate results
  console.log('\n\n========== AGGREGATE RESULTS ==========\n');

  const configNames = ['baseline', ...Object.keys(PHASE3_CONFIGS)];
  const aggregates = {};

  for (const name of configNames) {
    let totalPnl = 0, totalTrades = 0, totalWins = 0, pairs = 0;
    for (const [pair, data] of Object.entries(results)) {
      const metrics = name === 'baseline' ? data.baseline : data.phase3?.[name];
      if (!metrics) continue;
      totalPnl += metrics.totalPnl;
      totalTrades += metrics.n;
      totalWins += Math.round(metrics.n * metrics.winRate / 100);
      pairs++;
    }
    const wr = totalTrades > 0 ? +(totalWins / totalTrades * 100).toFixed(1) : 0;
    aggregates[name] = { totalPnl: +totalPnl.toFixed(1), totalTrades, winRate: wr, pairs };
  }

  // Sort by totalPnl
  const sorted = Object.entries(aggregates).sort((a, b) => b[1].totalPnl - a[1].totalPnl);

  console.log('| Config | Trades | WR | Total PnL | vs Baseline |');
  console.log('|--------|--------|----|-----------|-------------|');
  for (const [name, agg] of sorted) {
    const delta = name === 'baseline' ? '—' : `${(agg.totalPnl - aggregates.baseline.totalPnl) >= 0 ? '+' : ''}${(agg.totalPnl - aggregates.baseline.totalPnl).toFixed(1)}%`;
    const marker = name === 'baseline' ? '📊' : (agg.totalPnl > aggregates.baseline.totalPnl ? '✅' : '❌');
    console.log(`| ${marker} ${name} | ${agg.totalTrades} | ${agg.winRate}% | ${agg.totalPnl}% | ${delta} |`);
  }
}

main().catch(err => {
  console.error('Error:', err.message);
  process.exit(1);
});
