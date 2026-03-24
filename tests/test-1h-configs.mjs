#!/usr/bin/env node
/**
 * Test 1h configurations with multi-frame gating by 4h.
 * Same methodology as 4h: sweep ATR floors, test MF modes, find per-coin optimal.
 */

import { fetchCandles } from './data-fetcher.mjs';
import { runOptimizedBacktest, runMultiFrameBacktest } from './optimized-backtest.mjs';

const COINS = ['BTC', 'ETH', 'SOL', 'ZEC', 'TAO'];

async function main() {
  console.log('═══ 1H CONFIGURATION MATRIX ═══\n');

  const summary = [];

  for (const coin of COINS) {
    const [c1h, c4h] = await Promise.all([
      fetchCandles({ coin, interval: '1h', days: 90 }),
      fetchCandles({ coin, interval: '4h', days: 90 }),
    ]);
    if (!c1h || c1h.length < 200 || !c4h || c4h.length < 50) {
      console.log(`  ⚠️  ${coin}: insufficient data (1h=${c1h?.length}, 4h=${c4h?.length})`);
      continue;
    }

    console.log(`\n=== ${coin} (${c1h.length} 1h candles, ${c4h.length} 4h candles) ===`);

    const configs = [
      {
        label: 'Baseline (raw 1h)',
        fn: () => runOptimizedBacktest(c1h, { allowShorts: true }),
      },
      {
        label: 'Longs only',
        fn: () => runOptimizedBacktest(c1h, { allowShorts: false }),
      },
      {
        label: 'Blocked triggers only',
        fn: () => runOptimizedBacktest(c1h, { allowShorts: false, blockedTriggers: ['pullback_perfecto', 'pullback_corto', 'estrella'] }),
      },
      {
        label: 'ATR 1.0x/1.0% + blocked',
        fn: () => runOptimizedBacktest(c1h, { allowShorts: false, entryFrame: '1h', blockedTriggers: ['pullback_perfecto', 'pullback_corto', 'estrella'] }),
      },
      {
        label: 'MF strict + longs',
        fn: () => runMultiFrameBacktest({ candles: c1h, higherCandles: c4h, entryFrame: '1h', higherFrame: '4h', opts: { allowShorts: false, mfGateMode: 'strict' } }),
      },
      {
        label: 'MF soft + longs',
        fn: () => runMultiFrameBacktest({ candles: c1h, higherCandles: c4h, entryFrame: '1h', higherFrame: '4h', opts: { allowShorts: false, mfGateMode: 'soft' } }),
      },
      {
        label: 'MF strict + both dirs',
        fn: () => runMultiFrameBacktest({ candles: c1h, higherCandles: c4h, entryFrame: '1h', higherFrame: '4h', opts: { allowShorts: true, mfGateMode: 'strict' } }),
      },
      // Test different ATR floors for 1h
      {
        label: 'MF + no floor + longs',
        fn: () => runMultiFrameBacktest({ candles: c1h, higherCandles: c4h, entryFrame: '1h', higherFrame: '4h', opts: { allowShorts: false, mfGateMode: 'strict', atrFloorMult: 0, minStopPct: 0 } }),
      },
      {
        label: 'MF + 0.5x/0.5% + longs',
        fn: () => runMultiFrameBacktest({ candles: c1h, higherCandles: c4h, entryFrame: '1h', higherFrame: '4h', opts: { allowShorts: false, mfGateMode: 'strict', atrFloorMult: 0.5, minStopPct: 0.5 } }),
      },
    ];

    for (const config of configs) {
      const result = config.fn();
      const o = result.overall;
      const ok = o.totalPnl > 0 ? '✅' : '❌';
      const mf = result.multiFrame;
      const mfInfo = mf ? ` G=${mf.gatedCount || 0} R=${mf.reducedCount || 0} B=${mf.boostedCount || 0}` : '';
      console.log(`  ${ok} ${config.label.padEnd(28)} n=${String(result.tradeCount).padStart(4)} WR=${String(o.winRate).padStart(5)}% PF=${String(o.pf).padStart(6)} PnL=${String(o.totalPnl).padStart(8)}% DD=${o.maxDD}%${mfInfo}`);

      summary.push({ coin, config: config.label, n: result.tradeCount, wr: o.winRate, pf: o.pf, pnl: o.totalPnl, dd: o.maxDD });
    }
  }

  // Profitable configs
  console.log('\n\n═══ PROFITABLE 1H CONFIGURATIONS ═══');
  const profitable = summary.filter(s => s.pnl > 0);
  if (profitable.length === 0) {
    console.log('  None found.');
  } else {
    for (const s of profitable.sort((a, b) => b.pnl - a.pnl)) {
      console.log(`  ✅ ${s.coin.padEnd(5)} ${s.config.padEnd(28)} n=${String(s.n).padStart(4)} WR=${String(s.wr).padStart(5)}% PF=${String(s.pf).padStart(6)} PnL=${String(s.pnl).padStart(8)}%`);
    }
  }

  // Best per coin
  console.log('\n═══ BEST CONFIG PER COIN ═══');
  for (const coin of COINS) {
    const coinResults = summary.filter(s => s.coin === coin);
    if (coinResults.length === 0) continue;
    const best = coinResults.sort((a, b) => b.pnl - a.pnl)[0];
    const ok = best.pnl > 0 ? '✅' : '❌';
    console.log(`  ${ok} ${coin.padEnd(5)} → ${best.config.padEnd(28)} PnL=${best.pnl}% WR=${best.wr}% PF=${best.pf}`);
  }
}

main().catch(err => { console.error(err); process.exit(1); });
