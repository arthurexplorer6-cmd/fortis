#!/usr/bin/env node
/**
 * Isolate which multi-frame component destroys ZEC/TAO profitability.
 * Tests: ATR floor alone, blocked triggers alone, MF gate alone, combinations.
 */

import { fetchCandles } from './data-fetcher.mjs';
import { runOptimizedBacktest, runMultiFrameBacktest } from './optimized-backtest.mjs';

const COINS = ['BTC', 'ETH', 'SOL', 'ZEC', 'TAO'];

async function main() {
  console.log('═══ COMPONENT ISOLATION TEST ═══');
  console.log('All configs are longs only.\n');

  const summary = [];

  for (const coin of COINS) {
    const [c4h, c1d] = await Promise.all([
      fetchCandles({ coin, interval: '4h', days: 365 }),
      fetchCandles({ coin, interval: '1d', days: 365 }),
    ]);
    if (!c4h || c4h.length < 100 || !c1d || c1d.length < 50) continue;

    console.log(`\n=== ${coin} ===`);

    // We need to test with the raw backtest but with ATR floor only
    // The runOptimizedBacktest has opts for entryFrame to enable ATR floor
    // Let's also test runMultiFrameBacktest with mfGateMode='none' to disable gating

    const configs = [
      {
        label: 'Raw longs only',
        fn: () => runOptimizedBacktest(c4h, { allowShorts: false }),
      },
      {
        label: '+ ATR floor only',
        fn: () => runOptimizedBacktest(c4h, { allowShorts: false, entryFrame: '4h' }),
      },
      {
        label: '+ blocked triggers only',
        fn: () => runOptimizedBacktest(c4h, { allowShorts: false, blockedTriggers: ['pullback_perfecto', 'pullback_corto'] }),
      },
      {
        label: '+ ATR + blocked (no MF)',
        fn: () => runOptimizedBacktest(c4h, { allowShorts: false, entryFrame: '4h', blockedTriggers: ['pullback_perfecto', 'pullback_corto'] }),
      },
      {
        label: '+ MF strict + ATR + blocked',
        fn: () => runMultiFrameBacktest({ candles: c4h, higherCandles: c1d, entryFrame: '4h', higherFrame: '1d', opts: { allowShorts: false, mfGateMode: 'strict' } }),
      },
      {
        label: '+ MF soft + ATR + blocked',
        fn: () => runMultiFrameBacktest({ candles: c4h, higherCandles: c1d, entryFrame: '4h', higherFrame: '1d', opts: { allowShorts: false, mfGateMode: 'soft' } }),
      },
    ];

    for (const config of configs) {
      const result = config.fn();
      const o = result.overall;
      const ok = o.totalPnl > 0 ? '✅' : '❌';
      console.log(`  ${ok} ${config.label.padEnd(30)} n=${String(result.tradeCount).padStart(4)} WR=${String(o.winRate).padStart(5)}% PF=${String(o.pf).padStart(6)} PnL=${String(o.totalPnl).padStart(8)}% DD=${o.maxDD}%`);
      summary.push({ coin, config: config.label, n: result.tradeCount, pnl: o.totalPnl, wr: o.winRate, pf: o.pf });
    }
  }

  // Component impact analysis
  console.log('\n═══ COMPONENT IMPACT (delta from raw longs only) ═══');
  for (const coin of COINS) {
    const coinResults = summary.filter(s => s.coin === coin);
    const raw = coinResults.find(r => r.config === 'Raw longs only');
    if (!raw) continue;
    console.log(`\n  ${coin}:`);
    for (const r of coinResults) {
      if (r.config === 'Raw longs only') continue;
      const delta = (r.pnl - raw.pnl).toFixed(1);
      const arrow = r.pnl > raw.pnl ? '📈' : r.pnl < raw.pnl ? '📉' : '➡️';
      console.log(`    ${arrow} ${r.config.padEnd(30)} Δ=${delta.padStart(8)}% (n: ${raw.n}→${r.n})`);
    }
  }
}

main().catch(err => { console.error(err); process.exit(1); });
