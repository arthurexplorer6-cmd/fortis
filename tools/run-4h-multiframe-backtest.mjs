#!/usr/bin/env node
/**
 * Run 4h Multi-Frame Backtest — Validates §6 integration
 *
 * For each coin, fetches both 4h and 1d data, then runs:
 *   1. Standard backtest (4h only, no multi-frame) — control
 *   2. Multi-frame backtest (4h gated by 1d) — test
 *   3. Comparison of results
 *
 * Usage: node run-4h-multiframe-backtest.mjs [coin]
 */

import { fetchCandles, saveToFile } from './data-fetcher.mjs';
import { runOptimizedBacktest, runMultiFrameBacktest } from './optimized-backtest.mjs';

const COINS = process.argv[2] ? [process.argv[2]] : ['ZEC', 'TAO', 'BTC', 'ETH', 'SOL'];

async function main() {
  console.log('╔═══════════════════════════════════════════════════════════════╗');
  console.log('║   FORTIS 4H MULTI-FRAME BACKTEST — §6 Validation            ║');
  console.log('║   v2.1: trailing from entry + higher-frame gating            ║');
  console.log('╚═══════════════════════════════════════════════════════════════╝\n');

  const results = {};

  for (const coin of COINS) {
    console.log(`\n${'═'.repeat(50)}`);
    console.log(`  ${coin} — Fetching data...`);
    console.log('═'.repeat(50));

    try {
      // Fetch both frames
      const [candles4h, candles1d] = await Promise.all([
        fetchCandles({ coin, interval: '4h', days: 365 }),
        fetchCandles({ coin, interval: '1d', days: 365 }),
      ]);

      if (!candles4h || candles4h.length < 100) {
        console.log(`  SKIP: insufficient 4h data (${candles4h?.length || 0})`);
        continue;
      }
      if (!candles1d || candles1d.length < 50) {
        console.log(`  SKIP: insufficient 1d data (${candles1d?.length || 0})`);
        continue;
      }

      console.log(`  4h: ${candles4h.length} candles | 1d: ${candles1d.length} candles\n`);

      // Control: standard backtest (4h only)
      console.log(`  [A] Standard 4h (no multi-frame):`);
      const controlOpts = {
        minConvergenceTier1: 0,
        minConvergenceTier2: 2,
        minConvergenceTier3: 3,
        allowShorts: true,
      };
      const control = runOptimizedBacktest(candles4h, controlOpts);
      printResult(control, '      ');

      // Test: multi-frame backtest (4h gated by 1d)
      console.log(`  [B] Multi-frame 4h (gated by 1d):`);
      const mf = runMultiFrameBacktest({
        candles: candles4h,
        higherCandles: candles1d,
        entryFrame: '4h',
        higherFrame: '1d',
        opts: controlOpts,
      });
      printResult(mf, '      ');
      console.log(`      MF: gated=${mf.multiFrame.gatedCount} boosted=${mf.multiFrame.boostedCount} bias=${mf.multiFrame.higherBias}`);

      // Comparison
      const pnlDelta = mf.overall.totalPnl - control.overall.totalPnl;
      const wrDelta = mf.overall.winRate - control.overall.winRate;
      const pfDelta = (mf.overall.pf || 0) - (control.overall.pf || 0);
      const ddDelta = control.overall.maxDD - mf.overall.maxDD; // positive = improvement

      console.log(`\n  [C] COMPARISON (B vs A):`);
      console.log(`      PnL:  ${pnlDelta >= 0 ? '+' : ''}${pnlDelta.toFixed(2)}%`);
      console.log(`      WR:   ${wrDelta >= 0 ? '+' : ''}${wrDelta.toFixed(1)}%`);
      console.log(`      PF:   ${pfDelta >= 0 ? '+' : ''}${pfDelta.toFixed(3)}`);
      console.log(`      MaxDD: ${ddDelta >= 0 ? '+' : ''}${ddDelta.toFixed(2)}% (positive = less drawdown)`);
      console.log(`      Trades: ${control.tradeCount} → ${mf.tradeCount} (${mf.tradeCount - control.tradeCount})`);

      results[coin] = {
        control: { n: control.tradeCount, pnl: control.overall.totalPnl, wr: control.overall.winRate, pf: control.overall.pf, dd: control.overall.maxDD },
        multiFrame: { n: mf.tradeCount, pnl: mf.overall.totalPnl, wr: mf.overall.winRate, pf: mf.overall.pf, dd: mf.overall.maxDD, gated: mf.multiFrame.gatedCount, boosted: mf.multiFrame.boostedCount },
        delta: { pnl: pnlDelta, wr: wrDelta, pf: pfDelta, dd: ddDelta },
      };

    } catch (err) {
      console.log(`  ERROR: ${err.message}`);
    }
  }

  // Summary table
  console.log('\n\n╔═══════════════════════════════════════════════════════════════╗');
  console.log('║   SUMMARY: Standard 4h vs Multi-Frame 4h                     ║');
  console.log('╚═══════════════════════════════════════════════════════════════╝\n');

  console.log('Coin   | Std PnL   | MF PnL    | Delta    | Std WR | MF WR | Gated | Boosted');
  console.log('-------|-----------|-----------|----------|--------|-------|-------|--------');
  for (const [coin, r] of Object.entries(results)) {
    console.log(
      `${coin.padEnd(7)}| ${r.control.pnl.toFixed(1).padStart(8)}% | ${r.multiFrame.pnl.toFixed(1).padStart(8)}% | ${(r.delta.pnl >= 0 ? '+' : '') + r.delta.pnl.toFixed(1).padStart(7)}% | ${r.control.wr.toFixed(0).padStart(5)}% | ${r.multiFrame.wr.toFixed(0).padStart(4)}% | ${String(r.multiFrame.gated).padStart(5)} | ${String(r.multiFrame.boosted).padStart(7)}`
    );
  }

  // Save results
  const outputPath = 'data/fortis/backtest-4h-multiframe-results.json';
  await saveToFile({
    timestamp: new Date().toISOString(),
    description: 'Multi-frame 4h backtest — §6 validation (4h gated by 1d)',
    version: 'v2.1',
    changes: [
      'Multi-frame gating: higher frame bias blocks/reduces/boosts signals',
      'Trailing from entry: checkpoint-based trailing starts immediately',
      'Both changes vs v0.3.0 4h backtest baseline',
    ],
    results,
  }, outputPath);
  console.log(`\nResults saved to ${outputPath}`);
}

function printResult(result, indent = '') {
  const o = result.overall;
  console.log(`${indent}Trades: ${result.tradeCount} | WR: ${o.winRate}% | PF: ${o.pf} | PnL: ${o.totalPnl}% | MaxDD: ${o.maxDD}% | Sharpe: ${o.sharpe}`);
  if (result.byConvergence) {
    for (const [score, m] of Object.entries(result.byConvergence).sort()) {
      if (m.n > 0) {
        console.log(`${indent}  Conv ${score}: n=${m.n} WR=${m.winRate}% PF=${m.pf} PnL=${m.totalPnl}%`);
      }
    }
  }
}

main().catch(err => {
  console.error('Fatal:', err.message);
  process.exit(1);
});
