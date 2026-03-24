/**
 * CLEAN BACKTEST FROM SCRATCH — Post-Audit Edition
 * =================================================
 * Runs the CORRECTED backtest engine (ATR floor, trailing from entry, v2.1)
 * on ALL coins × ALL timeframes with ZERO pre-filtering.
 *
 * Purpose: Establish ground truth performance of every trigger, every direction,
 * every timeframe. No assumptions carried over from old buggy backtests.
 *
 * Tests:
 * 1. Each coin × frame with ALL triggers allowed (no blocking)
 * 2. Each coin × frame with ATR floor ON vs OFF
 * 3. Breakdown by trigger × direction × convergence
 * 4. Multi-frame gating impact (4h with daily reference)
 *
 * Output: JSON with full results + human-readable summary
 */

import { runOptimizedBacktest } from './optimized-backtest.mjs';
import { loadFromFile, fetchCandles, saveToFile } from './data-fetcher.mjs';
import { existsSync } from 'fs';
import { writeFileSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const DATA_DIR = join(__dirname, '../../data/fortis');
const RESULTS_FILE = join(DATA_DIR, 'clean-backtest-results.json');

// ─── Universe: ALL coins we care about × ALL frames ──────────────────────────

const UNIVERSE = [
  // Daily
  { coin: 'SOL', interval: '1d' },
  { coin: 'DOGE', interval: '1d' },
  { coin: 'NEAR', interval: '1d' },
  { coin: 'ARB', interval: '1d' },
  { coin: 'TIA', interval: '1d' },
  { coin: 'BTC', interval: '1d' },
  { coin: 'ETH', interval: '1d' },
  { coin: 'ZEC', interval: '1d' },
  { coin: 'TAO', interval: '1d' },
  // 4h
  { coin: 'SOL', interval: '4h' },
  { coin: 'DOGE', interval: '4h' },
  { coin: 'NEAR', interval: '4h' },
  { coin: 'ARB', interval: '4h' },
  { coin: 'TIA', interval: '4h' },
  { coin: 'BTC', interval: '4h' },
  { coin: 'ETH', interval: '4h' },
  { coin: 'ZEC', interval: '4h' },
  { coin: 'TAO', interval: '4h' },
];

// ─── Test Configurations ─────────────────────────────────────────────────────

// Config A: Raw — no ATR floor, no blocks, all triggers, longs + shorts
const CONFIG_RAW = {
  minConvergenceTier1: 0,
  minConvergenceTier2: 0,
  minConvergenceTier3: 0,
  allowShorts: true,
  blockedTriggers: [],
  // entryFrame NOT set → no ATR floor
};

// Config B: ATR floor only — apply stop floors, all triggers allowed
const configATR = (frame) => ({
  minConvergenceTier1: 0,
  minConvergenceTier2: 0,
  minConvergenceTier3: 0,
  allowShorts: true,
  blockedTriggers: [],
  entryFrame: frame,
});

// Config C: Full corrected — ATR floor + convergence gates (matching orchestrator v2)
const configFull = (frame) => ({
  minConvergenceTier1: 2,  // C-4 fix: hard minimum 2 for all tiers
  minConvergenceTier2: 2,
  minConvergenceTier3: 3,
  allowShorts: true,
  blockedTriggers: [],  // NO blocked triggers — let data show which are value destroyers
  entryFrame: frame,
});

// Config D: Full corrected, longs only
const configFullLongsOnly = (frame) => ({
  minConvergenceTier1: 2,
  minConvergenceTier2: 2,
  minConvergenceTier3: 3,
  allowShorts: false,
  blockedTriggers: [],
  entryFrame: frame,
});

// ─── Data Loading ────────────────────────────────────────────────────────────

async function ensureData(coin, interval) {
  const key = `${coin}-${interval}`;
  const path = `data/fortis/${key}.json`;

  let candles;
  try {
    candles = await loadFromFile(path);
    if (candles.length > 50) return candles;
  } catch {}

  // Fetch fresh data
  console.log(`  Fetching ${key} data...`);
  candles = await fetchCandles(coin, interval, 365);
  if (candles && candles.length > 0) {
    await saveToFile(path, candles);
  }
  return candles;
}

// ─── Main Runner ─────────────────────────────────────────────────────────────

async function main() {
  console.log('═══════════════════════════════════════════════════════════════');
  console.log(' FORTIS CLEAN BACKTEST FROM SCRATCH');
  console.log(' All corrections applied. Zero pre-filtering.');
  console.log(' Date: ' + new Date().toISOString());
  console.log('═══════════════════════════════════════════════════════════════\n');

  const results = {
    timestamp: new Date().toISOString(),
    version: 'clean-v1.0',
    notes: 'Post-audit backtest. ATR floor v2.2, trailing from entry, convergence /6 scale.',
    pairs: {},
  };

  for (const { coin, interval } of UNIVERSE) {
    const key = `${coin}-${interval}`;
    console.log(`\n━━━ ${key} ━━━`);

    let candles;
    try {
      candles = await ensureData(coin, interval);
    } catch (err) {
      console.log(`  SKIP: ${err.message}`);
      continue;
    }

    if (!candles || candles.length < 100) {
      console.log(`  SKIP: only ${candles?.length || 0} candles`);
      continue;
    }

    console.log(`  ${candles.length} candles loaded`);

    // Run 4 configs
    const configs = {
      raw: CONFIG_RAW,
      atr_only: configATR(interval),
      full_corrected: configFull(interval),
      full_longs_only: configFullLongsOnly(interval),
    };

    const pairResults = {};

    for (const [name, cfg] of Object.entries(configs)) {
      try {
        const result = runOptimizedBacktest(candles, cfg);
        pairResults[name] = {
          overall: result.overall,
          byTrigger: result.byTrigger,
          byConvergence: result.byConvergence,
        };

        // Also extract direction breakdown
        const longs = result.trades.filter(t => t.direction === 'long');
        const shorts = result.trades.filter(t => t.direction === 'short');
        const longMetrics = computeQuickMetrics(longs);
        const shortMetrics = computeQuickMetrics(shorts);
        pairResults[name].byDirection = { long: longMetrics, short: shortMetrics };

        // Exit reason breakdown
        const byExit = {};
        for (const t of result.trades) {
          const r = t.exitReason;
          if (!byExit[r]) byExit[r] = { n: 0, pnl: 0 };
          byExit[r].n++;
          byExit[r].pnl += t.pnlPct;
        }
        for (const r of Object.keys(byExit)) byExit[r].pnl = +byExit[r].pnl.toFixed(2);
        pairResults[name].byExitReason = byExit;

        const o = result.overall;
        console.log(`  [${name}] ${o.n} trades | WR ${o.winRate}% | PnL ${o.totalPnl}% | PF ${o.pf} | MaxDD ${o.maxDD}%`);
      } catch (err) {
        console.log(`  [${name}] ERROR: ${err.message}`);
        pairResults[name] = { error: err.message };
      }
    }

    results.pairs[key] = pairResults;
  }

  // ─── Aggregate Analysis ──────────────────────────────────────────────────

  console.log('\n\n═══════════════════════════════════════════════════════════════');
  console.log(' AGGREGATE ANALYSIS — full_corrected config');
  console.log('═══════════════════════════════════════════════════════════════\n');

  // Trigger aggregate across all pairs
  const triggerAggregate = {};
  const directionByFrame = { '1d': { long: [], short: [] }, '4h': { long: [], short: [] } };

  for (const [pairKey, pairData] of Object.entries(results.pairs)) {
    const fc = pairData.full_corrected;
    if (!fc || fc.error) continue;

    const frame = pairKey.split('-')[1];

    // Aggregate triggers
    for (const [trig, metrics] of Object.entries(fc.byTrigger || {})) {
      const aggKey = `${trig}_${frame}`;
      if (!triggerAggregate[aggKey]) {
        triggerAggregate[aggKey] = { trigger: trig, frame, n: 0, pnl: 0, wins: 0 };
      }
      triggerAggregate[aggKey].n += metrics.n;
      triggerAggregate[aggKey].pnl += metrics.totalPnl;
      triggerAggregate[aggKey].wins += Math.round(metrics.n * metrics.winRate / 100);
    }

    // Aggregate directions
    if (fc.byDirection) {
      if (fc.byDirection.long.n > 0) directionByFrame[frame].long.push({ pair: pairKey, ...fc.byDirection.long });
      if (fc.byDirection.short.n > 0) directionByFrame[frame].short.push({ pair: pairKey, ...fc.byDirection.short });
    }
  }

  // Print trigger summary
  console.log('─── Trigger Performance (full_corrected, all coins aggregated) ───');
  const sortedTriggers = Object.values(triggerAggregate).sort((a, b) => b.pnl - a.pnl);
  for (const t of sortedTriggers) {
    const wr = t.n > 0 ? ((t.wins / t.n) * 100).toFixed(1) : '0';
    const verdict = t.pnl > 0 ? '✅' : '❌';
    console.log(`  ${verdict} ${t.trigger} [${t.frame}]: ${t.n} trades, WR ${wr}%, PnL ${t.pnl.toFixed(1)}%`);
  }

  // Print direction summary by frame
  console.log('\n─── Direction Performance by Frame ───');
  for (const [frame, dirs] of Object.entries(directionByFrame)) {
    const longTotal = dirs.long.reduce((s, d) => s + d.pnl, 0);
    const longN = dirs.long.reduce((s, d) => s + d.n, 0);
    const shortTotal = dirs.short.reduce((s, d) => s + d.pnl, 0);
    const shortN = dirs.short.reduce((s, d) => s + d.n, 0);
    console.log(`  ${frame}: LONG ${longN} trades → ${longTotal.toFixed(1)}% | SHORT ${shortN} trades → ${shortTotal.toFixed(1)}%`);
  }

  // Print ATR floor impact
  console.log('\n─── ATR Floor Impact (raw vs atr_only) ───');
  for (const [pairKey, pairData] of Object.entries(results.pairs)) {
    const raw = pairData.raw?.overall;
    const atr = pairData.atr_only?.overall;
    if (!raw || !atr) continue;
    const delta = (atr.totalPnl - raw.totalPnl).toFixed(1);
    const emoji = parseFloat(delta) > 0 ? '📈' : parseFloat(delta) < 0 ? '📉' : '➡️';
    console.log(`  ${emoji} ${pairKey}: raw ${raw.totalPnl}% → atr ${atr.totalPnl}% (Δ${delta}%)`);
  }

  // Print best config per pair
  console.log('\n─── Best Config per Pair (by PnL) ───');
  for (const [pairKey, pairData] of Object.entries(results.pairs)) {
    let best = { name: 'none', pnl: -Infinity };
    for (const [cfgName, cfgResult] of Object.entries(pairData)) {
      if (cfgResult?.overall?.totalPnl > best.pnl) {
        best = { name: cfgName, pnl: cfgResult.overall.totalPnl, wr: cfgResult.overall.winRate, n: cfgResult.overall.n };
      }
    }
    const profitable = best.pnl > 0 ? '✅' : '❌';
    console.log(`  ${profitable} ${pairKey}: ${best.name} → PnL ${best.pnl}%, WR ${best.wr}%, ${best.n} trades`);
  }

  // Save full results
  writeFileSync(RESULTS_FILE, JSON.stringify(results, null, 2));
  console.log(`\n\n📁 Full results saved to: ${RESULTS_FILE}`);
}

function computeQuickMetrics(trades) {
  if (trades.length === 0) return { n: 0, pnl: 0, wr: 0 };
  const wins = trades.filter(t => t.pnlPct > 0).length;
  const pnl = trades.reduce((s, t) => s + t.pnlPct, 0);
  return { n: trades.length, pnl: +pnl.toFixed(2), wr: +((wins / trades.length) * 100).toFixed(1) };
}

main().catch(err => {
  console.error('FATAL:', err);
  process.exit(1);
});
