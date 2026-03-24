#!/usr/bin/env node
/**
 * Deep-dive into 4h stop analysis:
 * - How far from entry are stops placed?
 * - What's the ATR at entry vs stop distance?
 * - Do wider stops help?
 */

import { fetchCandles } from './data-fetcher.mjs';
import { detectStructures } from './structure-detector.mjs';
import { runMultiFrameBacktest } from './optimized-backtest.mjs';

async function main() {
  console.log('═══ 4H STOP DISTANCE ANALYSIS ═══\n');

  const candles4h = await fetchCandles({ coin: 'BTC', interval: '4h', days: 365 });
  const candles1d = await fetchCandles({ coin: 'BTC', interval: '1d', days: 365 });

  const result = runMultiFrameBacktest({
    candles: candles4h,
    higherCandles: candles1d,
    entryFrame: '4h',
    higherFrame: '1d',
    opts: { allowShorts: false }, // Longs only for cleaner analysis
  });

  const trades = result.trades;

  // Compute ATR at each entry
  for (const t of trades) {
    const atrWindow = 14;
    const start = Math.max(0, t.entryIndex - atrWindow);
    let atrSum = 0;
    for (let i = start + 1; i <= t.entryIndex; i++) {
      const c = candles4h[i];
      const p = candles4h[i - 1];
      atrSum += Math.max(c.high - c.low, Math.abs(c.high - p.close), Math.abs(c.low - p.close));
    }
    const atr = atrSum / Math.min(atrWindow, t.entryIndex - start);
    t.atr = atr;
    t.stopDistPct = Math.abs(t.entryPrice - t.originalStop) / t.entryPrice * 100;
    t.stopDistATR = Math.abs(t.entryPrice - t.originalStop) / atr;
    t.duration = t.exitIndex - t.entryIndex;
    t.won = t.pnlPct > 0;
  }

  // Stop distance stats
  const wins = trades.filter(t => t.won);
  const losses = trades.filter(t => !t.won);
  const stops = trades.filter(t => t.exitReason === 'stop');
  const quickStops = stops.filter(t => t.duration <= 6);

  console.log(`BTC 4h Longs: ${trades.length} trades, WR ${(wins.length / trades.length * 100).toFixed(0)}%\n`);

  console.log('─── Stop Distance (% from entry) ───');
  console.log(`  All trades:     avg=${avg(trades, 'stopDistPct').toFixed(2)}% med=${median(trades, 'stopDistPct').toFixed(2)}%`);
  console.log(`  Winners:        avg=${avg(wins, 'stopDistPct').toFixed(2)}% med=${median(wins, 'stopDistPct').toFixed(2)}%`);
  console.log(`  Losers:         avg=${avg(losses, 'stopDistPct').toFixed(2)}% med=${median(losses, 'stopDistPct').toFixed(2)}%`);
  console.log(`  Quick stops:    avg=${avg(quickStops, 'stopDistPct').toFixed(2)}% med=${median(quickStops, 'stopDistPct').toFixed(2)}%`);

  console.log('\n─── Stop Distance (ATR multiples) ───');
  console.log(`  All trades:     avg=${avg(trades, 'stopDistATR').toFixed(2)}x med=${median(trades, 'stopDistATR').toFixed(2)}x`);
  console.log(`  Winners:        avg=${avg(wins, 'stopDistATR').toFixed(2)}x med=${median(wins, 'stopDistATR').toFixed(2)}x`);
  console.log(`  Losers:         avg=${avg(losses, 'stopDistATR').toFixed(2)}x med=${median(losses, 'stopDistATR').toFixed(2)}x`);

  // What if we set a minimum stop distance?
  console.log('\n─── Minimum Stop Distance Filter ───');
  const minStops = [1.5, 2.0, 2.5, 3.0, 3.5, 4.0];
  for (const minATR of minStops) {
    const filtered = trades.filter(t => t.stopDistATR >= minATR);
    if (filtered.length < 5) continue;
    const fWins = filtered.filter(t => t.won);
    const fPnl = filtered.reduce((s, t) => s + t.pnlPct, 0);
    console.log(`  Stop >= ${minATR}x ATR: n=${String(filtered.length).padStart(3)} WR=${(fWins.length / filtered.length * 100).toFixed(0).padStart(3)}% PnL=${fPnl.toFixed(1)}%`);
  }

  // Stop distance histogram
  console.log('\n─── Stop Distance Distribution (% from entry) ───');
  const buckets = [
    { label: '0-1%', min: 0, max: 1 },
    { label: '1-2%', min: 1, max: 2 },
    { label: '2-3%', min: 2, max: 3 },
    { label: '3-5%', min: 3, max: 5 },
    { label: '5-8%', min: 5, max: 8 },
    { label: '8%+', min: 8, max: 100 },
  ];
  for (const b of buckets) {
    const group = trades.filter(t => t.stopDistPct >= b.min && t.stopDistPct < b.max);
    if (group.length === 0) continue;
    const gWins = group.filter(t => t.won);
    const gPnl = group.reduce((s, t) => s + t.pnlPct, 0);
    const bar = '#'.repeat(Math.round(group.length / 3));
    console.log(`  ${b.label.padEnd(6)} n=${String(group.length).padStart(3)} WR=${(gWins.length / group.length * 100).toFixed(0).padStart(3)}% PnL=${gPnl.toFixed(1).padStart(8)}% ${bar}`);
  }

  // Test: what happens if we don't use pullback_perfecto and pullback_corto?
  console.log('\n─── Without Value-Destroying Triggers ───');
  const blockedTriggers = ['pullback_perfecto', 'pullback_corto'];
  const cleaned = trades.filter(t => !blockedTriggers.includes(t.triggerType));
  const cWins = cleaned.filter(t => t.won);
  const cPnl = cleaned.reduce((s, t) => s + t.pnlPct, 0);
  console.log(`  Without pullback_perf/corto: n=${cleaned.length} WR=${(cWins.length / cleaned.length * 100).toFixed(0)}% PnL=${cPnl.toFixed(1)}%`);

  // Combo: no bad triggers + min stop distance
  for (const minATR of [2.0, 2.5, 3.0]) {
    const combo = cleaned.filter(t => t.stopDistATR >= minATR);
    if (combo.length < 5) continue;
    const cbWins = combo.filter(t => t.won);
    const cbPnl = combo.reduce((s, t) => s + t.pnlPct, 0);
    console.log(`  + Stop >= ${minATR}x ATR:           n=${String(combo.length).padStart(3)} WR=${(cbWins.length / combo.length * 100).toFixed(0).padStart(3)}% PnL=${cbPnl.toFixed(1)}%`);
  }
}

function avg(arr, key) {
  if (arr.length === 0) return 0;
  return arr.reduce((s, t) => s + t[key], 0) / arr.length;
}

function median(arr, key) {
  if (arr.length === 0) return 0;
  const sorted = [...arr].map(t => t[key]).sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

main().catch(err => { console.error(err); process.exit(1); });
