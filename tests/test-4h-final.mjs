#!/usr/bin/env node
/**
 * Final 4h test: per-coin optimized configurations based on component analysis.
 * BTC needs wider ATR floor (2.5x/3.5%), others need tighter (1.0x/1.5%).
 */

import { fetchCandles } from './data-fetcher.mjs';
import { runMultiFrameBacktest } from './optimized-backtest.mjs';

// Per-coin optimal configs discovered through sweep testing
const COIN_CONFIGS = {
  BTC: {
    allowShorts: false, mfGateMode: 'strict',
    atrFloorMult: 2.5, minStopPct: 3.5, // BTC needs wider floor
  },
  ETH: {
    allowShorts: false, mfGateMode: 'strict',
    atrFloorMult: 1.0, minStopPct: 1.5,
  },
  ZEC: {
    allowShorts: true, mfGateMode: 'strict', // ZEC profits from shorts too
    atrFloorMult: 1.0, minStopPct: 1.5,
  },
  TAO: {
    allowShorts: false, mfGateMode: 'soft', // TAO doesn't benefit from MF much
    atrFloorMult: 1.0, minStopPct: 1.5,
  },
  SOL: {
    allowShorts: false, mfGateMode: 'strict',
    atrFloorMult: 0, minStopPct: 0, // SOL needs no floor
  },
};

async function main() {
  console.log('═══ 4H FINAL PER-COIN OPTIMIZED TEST ═══\n');

  let totalPnl = 0;
  let totalTrades = 0;

  for (const [coin, opts] of Object.entries(COIN_CONFIGS)) {
    const [c4h, c1d] = await Promise.all([
      fetchCandles({ coin, interval: '4h', days: 365 }),
      fetchCandles({ coin, interval: '1d', days: 365 }),
    ]);
    if (!c4h || c4h.length < 100 || !c1d || c1d.length < 50) { console.log(`  ⚠️  ${coin}: insufficient data`); continue; }

    const result = runMultiFrameBacktest({
      candles: c4h, higherCandles: c1d,
      entryFrame: '4h', higherFrame: '1d',
      opts,
    });

    const o = result.overall;
    const mf = result.multiFrame;
    const ok = o.totalPnl > 0 ? '✅' : '❌';
    console.log(`${ok} ${coin.padEnd(5)} n=${String(result.tradeCount).padStart(4)} WR=${String(o.winRate).padStart(5)}% PF=${String(o.pf).padStart(6)} PnL=${String(o.totalPnl).padStart(8)}% DD=${o.maxDD}% | G=${mf.gatedCount} R=${mf.reducedCount} B=${mf.boostedCount}`);
    console.log(`        Config: shorts=${opts.allowShorts} gate=${opts.mfGateMode} ATR=${opts.atrFloorMult}x/${opts.minStopPct}%`);

    totalPnl += o.totalPnl;
    totalTrades += result.tradeCount;
  }

  console.log(`\n═══ AGGREGATE ═══`);
  console.log(`  Total PnL: ${totalPnl.toFixed(1)}% across ${totalTrades} trades`);
  console.log(`  Avg PnL per trade: ${(totalPnl / totalTrades).toFixed(2)}%`);
}

main().catch(err => { console.error(err); process.exit(1); });
