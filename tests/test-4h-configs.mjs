#!/usr/bin/env node
/**
 * Test different 4h configurations to find what makes each coin profitable.
 * v2: Includes MF v3 (soft gating) vs MF v2 (strict gating) comparison.
 */

import { fetchCandles } from './data-fetcher.mjs';
import { runOptimizedBacktest, runMultiFrameBacktest } from './optimized-backtest.mjs';

const COINS = ['BTC', 'ETH', 'SOL', 'ZEC', 'TAO'];

async function main() {
  console.log('═══ 4H CONFIGURATION MATRIX v2 ═══\n');

  const summary = [];

  for (const coin of COINS) {
    const [c4h, c1d] = await Promise.all([
      fetchCandles({ coin, interval: '4h', days: 365 }),
      fetchCandles({ coin, interval: '1d', days: 365 }),
    ]);
    if (!c4h || c4h.length < 100 || !c1d || c1d.length < 50) continue;

    console.log(`\n=== ${coin} ===`);

    const configs = [
      {
        label: 'Baseline (raw 4h)',
        fn: () => runOptimizedBacktest(c4h, { allowShorts: true })
      },
      {
        label: 'Longs only',
        fn: () => runOptimizedBacktest(c4h, { allowShorts: false })
      },
      {
        label: 'MF strict + ATR + blocked',
        fn: () => runMultiFrameBacktest({ candles: c4h, higherCandles: c1d, entryFrame: '4h', higherFrame: '1d', opts: { allowShorts: true, mfGateMode: 'strict' } })
      },
      {
        label: 'MF soft + ATR + blocked',
        fn: () => runMultiFrameBacktest({ candles: c4h, higherCandles: c1d, entryFrame: '4h', higherFrame: '1d', opts: { allowShorts: true, mfGateMode: 'soft' } })
      },
      {
        label: 'MF soft + longs only',
        fn: () => runMultiFrameBacktest({ candles: c4h, higherCandles: c1d, entryFrame: '4h', higherFrame: '1d', opts: { allowShorts: false, mfGateMode: 'soft' } })
      },
      {
        label: 'MF strict + longs only',
        fn: () => runMultiFrameBacktest({ candles: c4h, higherCandles: c1d, entryFrame: '4h', higherFrame: '1d', opts: { allowShorts: false, mfGateMode: 'strict' } })
      },
    ];

    for (const config of configs) {
      const result = config.fn();
      const o = result.overall;
      const profitable = o.totalPnl > 0 ? '✅' : '❌';
      const mf = result.multiFrame;
      const mfInfo = mf ? ` G=${mf.gatedCount || 0} R=${mf.reducedCount || 0} B=${mf.boostedCount || 0}` : '';
      console.log(`  ${profitable} ${config.label.padEnd(30)} n=${String(result.tradeCount).padStart(4)} WR=${String(o.winRate).padStart(5)}% PF=${String(o.pf).padStart(6)} PnL=${String(o.totalPnl).padStart(8)}% DD=${o.maxDD}%${mfInfo}`);

      summary.push({ coin, config: config.label, n: result.tradeCount, wr: o.winRate, pf: o.pf, pnl: o.totalPnl, dd: o.maxDD });
    }
  }

  // Find profitable combos
  console.log('\n\n═══ PROFITABLE CONFIGURATIONS ═══');
  const profitable = summary.filter(s => s.pnl > 0);
  if (profitable.length === 0) {
    console.log('  None found.');
  } else {
    for (const s of profitable.sort((a, b) => b.pnl - a.pnl)) {
      console.log(`  ✅ ${s.coin.padEnd(5)} ${s.config.padEnd(30)} n=${String(s.n).padStart(4)} WR=${String(s.wr).padStart(5)}% PF=${String(s.pf).padStart(6)} PnL=${String(s.pnl).padStart(8)}%`);
    }
  }

  // Verdict per coin
  console.log('\n═══ BEST CONFIG PER COIN ═══');
  for (const coin of COINS) {
    const coinResults = summary.filter(s => s.coin === coin);
    const best = coinResults.sort((a, b) => b.pnl - a.pnl)[0];
    if (best) {
      const ok = best.pnl > 0 ? '✅' : '❌';
      console.log(`  ${ok} ${coin.padEnd(5)} → ${best.config.padEnd(30)} PnL=${best.pnl}% WR=${best.wr}% PF=${best.pf}`);
    }
  }
}

main().catch(err => { console.error(err); process.exit(1); });
