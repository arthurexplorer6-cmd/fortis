#!/usr/bin/env node
/**
 * Diagnose 4h backtest failures — find what separates winners from losers.
 *
 * Analyzes:
 * 1. Exit reasons breakdown (stop vs timeout vs target)
 * 2. Convergence score of winners vs losers
 * 3. Trigger type performance
 * 4. Multi-frame modifier impact
 * 5. Direction (long vs short) performance
 * 6. Whether higher convergence thresholds make 4h profitable
 * 7. Average trade duration (candles in position)
 */

import { fetchCandles } from './data-fetcher.mjs';
import { runMultiFrameBacktest } from './optimized-backtest.mjs';

const COINS = ['BTC', 'ETH', 'SOL', 'ZEC', 'TAO'];

async function main() {
  console.log('═══ 4H TRADE DIAGNOSIS ═══\n');

  const allTrades = [];

  for (const coin of COINS) {
    const [candles4h, candles1d] = await Promise.all([
      fetchCandles({ coin, interval: '4h', days: 365 }),
      fetchCandles({ coin, interval: '1d', days: 365 }),
    ]);

    if (!candles4h || candles4h.length < 100 || !candles1d || candles1d.length < 50) continue;

    const result = runMultiFrameBacktest({
      candles: candles4h,
      higherCandles: candles1d,
      entryFrame: '4h',
      higherFrame: '1d',
      opts: { allowShorts: true },
    });

    for (const t of result.trades) {
      t.coin = coin;
      t.duration = t.exitIndex - t.entryIndex;
      t.won = t.pnlPct > 0;
    }
    allTrades.push(...result.trades);
  }

  const wins = allTrades.filter(t => t.won);
  const losses = allTrades.filter(t => !t.won);

  console.log(`Total trades: ${allTrades.length} | Wins: ${wins.length} | Losses: ${losses.length}`);
  console.log(`Win rate: ${(wins.length / allTrades.length * 100).toFixed(1)}%\n`);

  // 1. Exit reasons
  console.log('─── Exit Reasons ───');
  const exitReasons = {};
  for (const t of allTrades) {
    const key = t.exitReason;
    if (!exitReasons[key]) exitReasons[key] = { total: 0, wins: 0, pnl: 0 };
    exitReasons[key].total++;
    if (t.won) exitReasons[key].wins++;
    exitReasons[key].pnl += t.pnlPct;
  }
  for (const [reason, data] of Object.entries(exitReasons).sort((a, b) => b[1].total - a[1].total)) {
    console.log(`  ${reason.padEnd(20)} n=${String(data.total).padStart(4)} WR=${(data.wins / data.total * 100).toFixed(0).padStart(3)}% PnL=${data.pnl.toFixed(1)}%`);
  }

  // 2. Convergence score breakdown
  console.log('\n─── Convergence Score ───');
  for (let score = 0; score <= 5; score++) {
    const group = allTrades.filter(t => t.convergenceScore === score);
    if (group.length === 0) continue;
    const gWins = group.filter(t => t.won);
    const gPnl = group.reduce((s, t) => s + t.pnlPct, 0);
    const avgPnl = gPnl / group.length;
    console.log(`  Conv ${score}: n=${String(group.length).padStart(4)} WR=${(gWins.length / group.length * 100).toFixed(0).padStart(3)}% PnL=${gPnl.toFixed(1).padStart(8)}% avgPnl=${avgPnl.toFixed(2)}%`);
  }

  // 2b. What if we ONLY trade convergence >= 2?
  console.log('\n─── Convergence Minimum Filter Impact ───');
  for (let minConv = 0; minConv <= 4; minConv++) {
    const group = allTrades.filter(t => t.convergenceScore >= minConv);
    if (group.length === 0) continue;
    const gWins = group.filter(t => t.won);
    const gPnl = group.reduce((s, t) => s + t.pnlPct, 0);
    console.log(`  Conv >= ${minConv}: n=${String(group.length).padStart(4)} WR=${(gWins.length / group.length * 100).toFixed(0).padStart(3)}% PnL=${gPnl.toFixed(1).padStart(8)}%`);
  }

  // 3. Trigger type
  console.log('\n─── Trigger Type ───');
  const triggers = {};
  for (const t of allTrades) {
    if (!triggers[t.triggerType]) triggers[t.triggerType] = { total: 0, wins: 0, pnl: 0 };
    triggers[t.triggerType].total++;
    if (t.won) triggers[t.triggerType].wins++;
    triggers[t.triggerType].pnl += t.pnlPct;
  }
  for (const [type, data] of Object.entries(triggers).sort((a, b) => b[1].pnl - a[1].pnl)) {
    console.log(`  ${type.padEnd(22)} n=${String(data.total).padStart(4)} WR=${(data.wins / data.total * 100).toFixed(0).padStart(3)}% PnL=${data.pnl.toFixed(1)}%`);
  }

  // 4. Direction
  console.log('\n─── Direction ───');
  for (const dir of ['long', 'short']) {
    const group = allTrades.filter(t => t.direction === dir);
    if (group.length === 0) continue;
    const gWins = group.filter(t => t.won);
    const gPnl = group.reduce((s, t) => s + t.pnlPct, 0);
    console.log(`  ${dir.padEnd(8)} n=${String(group.length).padStart(4)} WR=${(gWins.length / group.length * 100).toFixed(0).padStart(3)}% PnL=${gPnl.toFixed(1)}%`);
  }

  // 5. Multi-frame modifier
  console.log('\n─── Multi-Frame Modifier ───');
  const mfGroups = { '0.5': [], '0.8': [], '1.0': [], '1.5': [] };
  for (const t of allTrades) {
    const mod = t.multiFrameModifier || 1.0;
    const key = mod <= 0.5 ? '0.5' : mod <= 0.8 ? '0.8' : mod <= 1.0 ? '1.0' : '1.5';
    mfGroups[key].push(t);
  }
  for (const [mod, group] of Object.entries(mfGroups)) {
    if (group.length === 0) continue;
    const gWins = group.filter(t => t.won);
    const gPnl = group.reduce((s, t) => s + t.pnlPct, 0);
    console.log(`  Mod ${mod}: n=${String(group.length).padStart(4)} WR=${(gWins.length / group.length * 100).toFixed(0).padStart(3)}% PnL=${gPnl.toFixed(1)}%`);
  }

  // 6. Duration (candles in position)
  console.log('\n─── Trade Duration ───');
  const avgDurWin = wins.length > 0 ? wins.reduce((s, t) => s + t.duration, 0) / wins.length : 0;
  const avgDurLoss = losses.length > 0 ? losses.reduce((s, t) => s + t.duration, 0) / losses.length : 0;
  console.log(`  Winners avg duration: ${avgDurWin.toFixed(1)} candles (${(avgDurWin * 4).toFixed(0)}h)`);
  console.log(`  Losers avg duration:  ${avgDurLoss.toFixed(1)} candles (${(avgDurLoss * 4).toFixed(0)}h)`);

  // Duration buckets
  const durBuckets = [
    { label: '0-6 (0-24h)', min: 0, max: 6 },
    { label: '7-12 (1-2d)', min: 7, max: 12 },
    { label: '13-30 (2-5d)', min: 13, max: 30 },
    { label: '31-50 (5-8d)', min: 31, max: 50 },
    { label: '50+ (8d+)', min: 51, max: 9999 },
  ];
  console.log('\n  Duration buckets:');
  for (const b of durBuckets) {
    const group = allTrades.filter(t => t.duration >= b.min && t.duration <= b.max);
    if (group.length === 0) continue;
    const gWins = group.filter(t => t.won);
    const gPnl = group.reduce((s, t) => s + t.pnlPct, 0);
    console.log(`    ${b.label.padEnd(16)} n=${String(group.length).padStart(4)} WR=${(gWins.length / group.length * 100).toFixed(0).padStart(3)}% PnL=${gPnl.toFixed(1)}%`);
  }

  // 7. Higher-frame bias impact
  console.log('\n─── Higher-Frame Bias at Entry ───');
  const biasGroups = {};
  for (const t of allTrades) {
    const bias = t.higherFrameBias || 'unknown';
    const alignment = (t.direction === 'long' && bias === 'bullish') || (t.direction === 'short' && bias === 'bearish')
      ? 'aligned' : 'counter';
    const key = `${bias}/${alignment}`;
    if (!biasGroups[key]) biasGroups[key] = { total: 0, wins: 0, pnl: 0 };
    biasGroups[key].total++;
    if (t.won) biasGroups[key].wins++;
    biasGroups[key].pnl += t.pnlPct;
  }
  for (const [key, data] of Object.entries(biasGroups).sort((a, b) => b[1].pnl - a[1].pnl)) {
    console.log(`  ${key.padEnd(22)} n=${String(data.total).padStart(4)} WR=${(data.wins / data.total * 100).toFixed(0).padStart(3)}% PnL=${data.pnl.toFixed(1)}%`);
  }

  // 8. Coin breakdown
  console.log('\n─── Per-Coin ───');
  for (const coin of COINS) {
    const group = allTrades.filter(t => t.coin === coin);
    if (group.length === 0) continue;
    const gWins = group.filter(t => t.won);
    const gPnl = group.reduce((s, t) => s + t.pnlPct, 0);
    console.log(`  ${coin.padEnd(6)} n=${String(group.length).padStart(4)} WR=${(gWins.length / group.length * 100).toFixed(0).padStart(3)}% PnL=${gPnl.toFixed(1)}%`);
  }

  // 9. The "ideal" filter: what combination of filters makes 4h profitable?
  console.log('\n═══ FILTER COMBINATIONS ═══');
  const combos = [
    { label: 'All trades', fn: () => true },
    { label: 'Conv >= 2 only', fn: t => t.convergenceScore >= 2 },
    { label: 'Conv >= 3 only', fn: t => t.convergenceScore >= 3 },
    { label: 'Longs only', fn: t => t.direction === 'long' },
    { label: 'Longs + Conv >= 2', fn: t => t.direction === 'long' && t.convergenceScore >= 2 },
    { label: 'Longs + Conv >= 3', fn: t => t.direction === 'long' && t.convergenceScore >= 3 },
    { label: 'Aligned + Conv >= 2', fn: t => {
      const bias = t.higherFrameBias;
      const aligned = (t.direction === 'long' && bias === 'bullish') || (t.direction === 'short' && bias === 'bearish');
      return aligned && t.convergenceScore >= 2;
    }},
    { label: 'Aligned + Conv >= 3', fn: t => {
      const bias = t.higherFrameBias;
      const aligned = (t.direction === 'long' && bias === 'bullish') || (t.direction === 'short' && bias === 'bearish');
      return aligned && t.convergenceScore >= 3;
    }},
    { label: 'MF boosted (1.5x)', fn: t => (t.multiFrameModifier || 1) >= 1.5 },
    { label: 'MF boosted + Conv >= 2', fn: t => (t.multiFrameModifier || 1) >= 1.5 && t.convergenceScore >= 2 },
    { label: 'falso_romp only', fn: t => t.triggerType === 'falso_rompimiento' },
    { label: 'falso_romp + Conv >= 2', fn: t => t.triggerType === 'falso_rompimiento' && t.convergenceScore >= 2 },
    { label: 'envolvente only', fn: t => t.triggerType === 'envolvente' },
    { label: 'envolvente + Conv >= 2', fn: t => t.triggerType === 'envolvente' && t.convergenceScore >= 2 },
    { label: 'No shorts, no timeout exits', fn: t => t.direction === 'long' && !t.exitReason.includes('timeout') },
  ];

  for (const combo of combos) {
    const group = allTrades.filter(combo.fn);
    if (group.length < 3) continue;
    const gWins = group.filter(t => t.won);
    const gPnl = group.reduce((s, t) => s + t.pnlPct, 0);
    const pf = calcPF(group);
    const profitable = gPnl > 0 ? '✅' : '❌';
    console.log(`  ${profitable} ${combo.label.padEnd(30)} n=${String(group.length).padStart(4)} WR=${(gWins.length / group.length * 100).toFixed(0).padStart(3)}% PF=${pf.padStart(6)} PnL=${gPnl.toFixed(1)}%`);
  }
}

function calcPF(trades) {
  const wins = trades.filter(t => t.pnlPct > 0);
  const losses = trades.filter(t => t.pnlPct <= 0);
  const totalWin = wins.reduce((s, t) => s + t.pnlPct, 0);
  const totalLoss = Math.abs(losses.reduce((s, t) => s + t.pnlPct, 0));
  return totalLoss > 0 ? (totalWin / totalLoss).toFixed(3) : 'Inf';
}

main().catch(err => {
  console.error('Fatal:', err);
  process.exit(1);
});
