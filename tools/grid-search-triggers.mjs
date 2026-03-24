/**
 * GRID SEARCH: Optimal Rules per Trigger × Frame × Coin
 * ======================================================
 * Each trigger may need different:
 * - Convergence minimum (0, 1, 2, 3, 4)
 * - Direction (longs only, shorts only, both)
 * - ATR floor multiplier (0=off, 0.5, 1.0, 1.5, 2.0, 2.5)
 * - Min stop % (0=off, 1.0, 1.5, 2.0, 3.5)
 * - Quality minimum (0.5, 0.6, 0.7, 0.8)
 * - Timeout candles (15, 30, 50, 75)
 * - R:R target (2.0, 2.5, 3.0, 3.5, 4.0)
 *
 * Tests each combination and finds the profitable config per trigger/frame/coin.
 */

import { detectStructures } from './structure-detector.mjs';
import { scanTriggers } from './trigger-detector.mjs';
import { scoreConvergenceSync } from './convergence-scorer.mjs';
import { loadFromFile, fetchCandles, saveToFile } from './data-fetcher.mjs';
import { writeFileSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const DATA_DIR = join(__dirname, '../../data/fortis');
const RESULTS_FILE = join(DATA_DIR, 'grid-search-results.json');

// ─── ATR Calculation ─────────────────────────────────────────────────────────

function calculateATR(candles, index, period = 14) {
  const start = Math.max(1, index - period + 1);
  let sum = 0, count = 0;
  for (let i = start; i <= index; i++) {
    const c = candles[i], p = candles[i - 1];
    if (!c || !p) continue;
    sum += Math.max(c.high - c.low, Math.abs(c.high - p.close), Math.abs(c.low - p.close));
    count++;
  }
  return count > 0 ? sum / count : 0;
}

// ─── Single-Trigger Backtest ─────────────────────────────────────────────────

function backtestSingleTrigger(candles, structures, triggerType, config) {
  const {
    minConvergence = 0,
    allowLongs = true,
    allowShorts = true,
    atrFloorMult = 0,    // 0 = off
    minStopPct = 0,       // 0 = off
    minQuality = 0.5,
    timeoutCandles = 30,
    rTarget = 3.0,
    slippagePct = 0.05,
    commissionPct = 0.04,
    partialExitPct = 0.50,
    remainderTargetMult = 1.5,
  } = config;

  const trendLines = structures.trendLines || [];
  const checkpoints = (structures.checkpoints || []).sort((a, b) => a.index - b.index);
  const trades = [];
  let inPosition = false;
  let currentTrade = null;

  for (let i = 30; i < candles.length; i++) {
    if (inPosition) {
      const c = candles[i];
      const t = currentTrade;
      const slip = t.slippagePct / 100;

      // Trailing stop by checkpoint (always from entry)
      const newStop = findTrailingCheckpoint(t, checkpoints, i);
      if (newStop !== null) t.stopPrice = newStop;

      // Stop loss
      if (t.direction === 'long' && c.low <= t.stopPrice) {
        closeTrade(t, i, t.stopPrice * (1 - slip), t.partialExited ? 'stop_remainder' : 'stop');
        trades.push({ ...t });
        inPosition = false; currentTrade = null; continue;
      }
      if (t.direction === 'short' && c.high >= t.stopPrice) {
        closeTrade(t, i, t.stopPrice * (1 + slip), t.partialExited ? 'stop_remainder' : 'stop');
        trades.push({ ...t });
        inPosition = false; currentTrade = null; continue;
      }

      // Partial exit at target
      if (!t.partialExited) {
        const hit = t.direction === 'long' ? c.high >= t.targetPrice : c.low <= t.targetPrice;
        if (hit) {
          t.partialExited = true;
          t.partialExitPrice = t.targetPrice;
          t.partialPnlPct = t.direction === 'long'
            ? ((t.targetPrice - t.entryPrice) / t.entryPrice) * 100
            : ((t.entryPrice - t.targetPrice) / t.entryPrice) * 100;
          t.stopPrice = t.entryPrice; // BE
          const risk = Math.abs(t.entryPrice - t.originalStop);
          t.targetPrice = t.direction === 'long'
            ? t.entryPrice + risk * rTarget * remainderTargetMult
            : t.entryPrice - risk * rTarget * remainderTargetMult;
          continue;
        }
      } else {
        const hitExt = t.direction === 'long' ? c.high >= t.targetPrice : c.low <= t.targetPrice;
        if (hitExt) {
          closeTrade(t, i, t.targetPrice, 'target_remainder');
          trades.push({ ...t });
          inPosition = false; currentTrade = null; continue;
        }
      }

      // Timeout
      if (i - t.entryIndex >= timeoutCandles) {
        closeTrade(t, i, c.close, t.partialExited ? 'timeout_remainder' : 'timeout');
        trades.push({ ...t });
        inPosition = false; currentTrade = null; continue;
      }
      continue;
    }

    // Scan triggers
    const signals = scanTriggers({
      candles, index: i, trendLines,
      impulsos: structures.impulsos || [],
      opts: { rTarget, minRR: 1.0, zoneTolerance: 0.015, pullbackLookback: 20 },
    });

    // Filter to our specific trigger type
    const matching = signals.filter(s => s.type === triggerType);
    if (matching.length === 0) continue;

    // Evaluate each
    let best = null, bestConv = null;
    for (const sig of matching) {
      if (!allowLongs && sig.direction === 'long') continue;
      if (!allowShorts && sig.direction === 'short') continue;
      if (sig.quality < minQuality) continue;

      const conv = scoreConvergenceSync({ signal: sig, candles, structures, trendLines });
      if (conv.score < minConvergence) continue;

      const risk = Math.abs(sig.entryPrice - sig.stopPrice) / sig.entryPrice;
      if (risk > 0.15 || risk < 0.003) continue;

      if (!best || conv.score > (bestConv?.score || 0) ||
          (conv.score === (bestConv?.score || 0) && sig.quality > best.quality)) {
        best = sig;
        bestConv = conv;
      }
    }

    if (!best || i >= candles.length - 5) continue;

    const slip = slippagePct / 100;
    const entryPrice = best.direction === 'long'
      ? best.entryPrice * (1 + slip) : best.entryPrice * (1 - slip);

    // ATR floor
    let effectiveStop = best.stopPrice;
    if (atrFloorMult > 0 || minStopPct > 0) {
      const atr = calculateATR(candles, i);
      const atrDist = atr * atrFloorMult;
      const pctDist = entryPrice * (minStopPct / 100);
      const minDist = Math.max(atrDist, pctDist);
      const currentDist = Math.abs(entryPrice - effectiveStop);
      if (currentDist < minDist) {
        effectiveStop = best.direction === 'long'
          ? entryPrice - minDist : entryPrice + minDist;
      }
    }

    const risk = Math.abs(entryPrice - effectiveStop);
    if (risk / entryPrice > 0.15) continue;

    const targetPrice = best.direction === 'long'
      ? entryPrice + risk * rTarget : entryPrice - risk * rTarget;

    currentTrade = {
      entryIndex: i, direction: best.direction, entryPrice,
      stopPrice: effectiveStop, originalStop: effectiveStop, targetPrice,
      quality: best.quality, convergence: bestConv?.score || 0,
      slippagePct, commissionPct, partialExited: false,
      partialExitPrice: null, partialPnlPct: 0,
    };
    inPosition = true;
  }

  if (inPosition && currentTrade) {
    closeTrade(currentTrade, candles.length - 1, candles[candles.length - 1].close, 'timeout');
    trades.push({ ...currentTrade });
  }

  return computeMetrics(trades);
}

function findTrailingCheckpoint(trade, checkpoints, currentIndex) {
  const relevant = checkpoints.filter(cp => cp.index > trade.entryIndex && cp.index <= currentIndex);
  if (relevant.length === 0) return null;
  if (trade.direction === 'long') {
    const supports = relevant.filter(cp => cp.type === 'support' && cp.price > trade.stopPrice);
    return supports.length > 0 ? Math.max(...supports.map(cp => cp.price)) : null;
  } else {
    const resistances = relevant.filter(cp => cp.type === 'resistance' && cp.price < trade.stopPrice);
    return resistances.length > 0 ? Math.min(...resistances.map(cp => cp.price)) : null;
  }
}

function closeTrade(t, exitIndex, exitPrice, exitReason) {
  t.exitIndex = exitIndex;
  t.exitPrice = exitPrice;
  t.exitReason = exitReason;
  const comm = t.commissionPct;
  if (t.partialExited) {
    const partW = 0.5, remW = 0.5;
    const remPnl = t.direction === 'long'
      ? ((exitPrice - t.entryPrice) / t.entryPrice) * 100
      : ((t.entryPrice - exitPrice) / t.entryPrice) * 100;
    t.pnlPct = +((t.partialPnlPct * partW + remPnl * remW) - comm * 1.5).toFixed(4);
  } else {
    const gross = t.direction === 'long'
      ? ((exitPrice - t.entryPrice) / t.entryPrice) * 100
      : ((t.entryPrice - exitPrice) / t.entryPrice) * 100;
    t.pnlPct = +(gross - comm).toFixed(4);
  }
}

function computeMetrics(trades) {
  if (trades.length === 0) return { n: 0, wr: 0, pnl: 0, pf: 0, maxDD: 0, avgPnl: 0 };
  const wins = trades.filter(t => t.pnlPct > 0);
  const losses = trades.filter(t => t.pnlPct <= 0);
  const totalWin = wins.reduce((s, t) => s + t.pnlPct, 0);
  const totalLoss = Math.abs(losses.reduce((s, t) => s + t.pnlPct, 0));
  let peak = 0, eq = 0, maxDD = 0;
  for (const t of trades) { eq += t.pnlPct; if (eq > peak) peak = eq; const dd = peak - eq; if (dd > maxDD) maxDD = dd; }
  return {
    n: trades.length, wr: +((wins.length / trades.length) * 100).toFixed(1),
    pnl: +eq.toFixed(2), pf: totalLoss > 0 ? +(totalWin / totalLoss).toFixed(3) : (totalWin > 0 ? 999 : 0),
    maxDD: +maxDD.toFixed(2), avgPnl: +(eq / trades.length).toFixed(3),
  };
}

// ─── Grid Search ─────────────────────────────────────────────────────────────

const ALL_TRIGGERS = [
  'falso_rompimiento', 'envolvente', 'pinzas', 'estrella',
  'pullback_perfecto', 'pullback_largo', 'pullback_corto',
];

const COINS_1D = ['SOL', 'DOGE', 'NEAR', 'ARB', 'TIA', 'BTC', 'ETH', 'ZEC', 'TAO'];
const COINS_4H = ['SOL', 'DOGE', 'NEAR', 'ARB', 'TIA', 'BTC', 'ETH', 'ZEC', 'TAO'];

// Grid dimensions — kept practical (not exhaustive)
const GRID = {
  minConvergence: [0, 1, 2, 3],
  direction: ['both', 'longs_only', 'shorts_only'],
  atrFloor: [
    { mult: 0, pct: 0, label: 'off' },
    { mult: 0.5, pct: 1.0, label: '0.5x/1%' },
    { mult: 1.0, pct: 1.5, label: '1.0x/1.5%' },
    { mult: 1.5, pct: 2.0, label: '1.5x/2%' },
    { mult: 2.0, pct: 3.5, label: '2.0x/3.5%' },
  ],
  rTarget: [2.0, 3.0, 3.5, 4.0],
  timeout: [20, 30, 50, 75],
};

// Reduced grid for speed: test key factors only, keep others at defaults
const FAST_GRID = {
  // Phase 1: Direction + convergence (most impactful)
  phase1: (trigger) => {
    const configs = [];
    for (const conv of [0, 1, 2, 3]) {
      for (const dir of ['both', 'longs_only']) {
        configs.push({
          label: `conv${conv}_${dir}`,
          minConvergence: conv,
          allowLongs: dir !== 'shorts_only',
          allowShorts: dir === 'both' || dir === 'shorts_only',
          atrFloorMult: 0, minStopPct: 0, // off for phase 1
          rTarget: trigger === 'falso_rompimiento' ? 3.5 : 3.0,
          timeoutCandles: 30,
        });
      }
    }
    return configs;
  },
  // Phase 2: ATR floor with best direction/convergence from phase 1
  phase2: (bestPhase1) => {
    const configs = [];
    for (const atrf of GRID.atrFloor) {
      configs.push({
        ...bestPhase1,
        label: `best+atr_${atrf.label}`,
        atrFloorMult: atrf.mult,
        minStopPct: atrf.pct,
      });
    }
    return configs;
  },
  // Phase 3: R:R and timeout with best from phase 2
  phase3: (bestPhase2) => {
    const configs = [];
    for (const rt of [2.0, 2.5, 3.0, 3.5, 4.0]) {
      for (const to of [20, 30, 50]) {
        configs.push({
          ...bestPhase2,
          label: `best+rr${rt}_to${to}`,
          rTarget: rt,
          timeoutCandles: to,
        });
      }
    }
    return configs;
  },
};

async function main() {
  console.log('═══════════════════════════════════════════════════════════════');
  console.log(' GRID SEARCH: Optimal Rules per Trigger × Frame × Coin');
  console.log(' 3-phase search: Direction+Conv → ATR Floor → R:R+Timeout');
  console.log(' Date: ' + new Date().toISOString());
  console.log('═══════════════════════════════════════════════════════════════\n');

  const allResults = { timestamp: new Date().toISOString(), results: {} };

  for (const frame of ['1d', '4h']) {
    const coins = frame === '1d' ? COINS_1D : COINS_4H;

    for (const coin of coins) {
      const key = `${coin}-${frame}`;
      let candles;
      try {
        candles = await loadFromFile(`data/fortis/${key}.json`);
      } catch { console.log(`SKIP ${key}: no data`); continue; }
      if (candles.length < 100) { console.log(`SKIP ${key}: ${candles.length} candles`); continue; }

      // Pre-compute structures once per pair
      const structures = detectStructures(candles);

      for (const trigger of ALL_TRIGGERS) {
        const searchKey = `${key}/${trigger}`;

        // Phase 1: Direction + Convergence
        const p1Configs = FAST_GRID.phase1(trigger);
        let bestP1 = null, bestP1Score = -Infinity;

        for (const cfg of p1Configs) {
          const m = backtestSingleTrigger(candles, structures, trigger, cfg);
          if (m.n < 3) continue; // Skip statistically meaningless
          // Score: profit factor weighted by trade count (need both profitability and volume)
          const score = m.pnl > 0 ? m.pnl * Math.log(m.n + 1) : m.pnl;
          if (score > bestP1Score) {
            bestP1Score = score;
            bestP1 = { ...cfg, metrics: m };
          }
        }

        if (!bestP1 || bestP1.metrics.n < 3) {
          // No viable config found
          allResults.results[searchKey] = {
            status: 'not_viable',
            bestConfig: null,
            note: `No config with ≥3 trades found for ${trigger} on ${key}`,
          };
          continue;
        }

        // Phase 2: ATR floor with best P1
        const p2Configs = FAST_GRID.phase2(bestP1);
        let bestP2 = bestP1, bestP2Score = bestP1Score;

        for (const cfg of p2Configs) {
          const m = backtestSingleTrigger(candles, structures, trigger, cfg);
          if (m.n < 3) continue;
          const score = m.pnl > 0 ? m.pnl * Math.log(m.n + 1) : m.pnl;
          if (score > bestP2Score) {
            bestP2Score = score;
            bestP2 = { ...cfg, metrics: m };
          }
        }

        // Phase 3: R:R + Timeout with best P2
        const p3Configs = FAST_GRID.phase3(bestP2);
        let bestFinal = bestP2, bestFinalScore = bestP2Score;

        for (const cfg of p3Configs) {
          const m = backtestSingleTrigger(candles, structures, trigger, cfg);
          if (m.n < 3) continue;
          const score = m.pnl > 0 ? m.pnl * Math.log(m.n + 1) : m.pnl;
          if (score > bestFinalScore) {
            bestFinalScore = score;
            bestFinal = { ...cfg, metrics: m };
          }
        }

        const m = bestFinal.metrics;
        const profitable = m.pnl > 0;
        const emoji = profitable ? '✅' : '❌';
        const dir = bestFinal.allowShorts ? 'both' : 'longs';

        allResults.results[searchKey] = {
          status: profitable ? 'profitable' : 'unprofitable',
          bestConfig: {
            minConvergence: bestFinal.minConvergence,
            direction: bestFinal.allowShorts ? (bestFinal.allowLongs ? 'both' : 'shorts_only') : 'longs_only',
            atrFloorMult: bestFinal.atrFloorMult,
            minStopPct: bestFinal.minStopPct,
            rTarget: bestFinal.rTarget,
            timeoutCandles: bestFinal.timeoutCandles,
          },
          metrics: m,
        };

        console.log(`${emoji} ${searchKey.padEnd(28)} | ${m.n}t WR${m.wr}% PnL${m.pnl.toFixed(1).padStart(7)}% PF${m.pf.toFixed(2).padStart(6)} DD${m.maxDD.toFixed(0).padStart(4)}% | conv≥${bestFinal.minConvergence} ${dir.padEnd(5)} atr${bestFinal.atrFloorMult}/${bestFinal.minStopPct}% rr${bestFinal.rTarget} to${bestFinal.timeoutCandles}`);
      }
    }
  }

  // ─── Summary Tables ──────────────────────────────────────────────────────

  console.log('\n\n═══ SUMMARY: Profitable Trigger × Frame combinations ═══\n');

  // Aggregate by trigger × frame
  const trigFrameAgg = {};
  for (const [searchKey, result] of Object.entries(allResults.results)) {
    const [pairPart, trigger] = searchKey.split('/');
    const frame = pairPart.split('-')[1];
    const tfKey = `${trigger}_${frame}`;
    if (!trigFrameAgg[tfKey]) trigFrameAgg[tfKey] = { profitable: 0, total: 0, totalPnl: 0, totalTrades: 0, configs: [] };
    trigFrameAgg[tfKey].total++;
    if (result.status === 'profitable') {
      trigFrameAgg[tfKey].profitable++;
      trigFrameAgg[tfKey].totalPnl += result.metrics.pnl;
      trigFrameAgg[tfKey].totalTrades += result.metrics.n;
    }
    if (result.bestConfig) trigFrameAgg[tfKey].configs.push(result.bestConfig);
  }

  const sorted = Object.entries(trigFrameAgg).sort((a, b) => b[1].totalPnl - a[1].totalPnl);
  for (const [key, agg] of sorted) {
    const emoji = agg.profitable > agg.total / 2 ? '✅' : agg.profitable > 0 ? '🟡' : '❌';
    console.log(`${emoji} ${key.padEnd(30)} | ${agg.profitable}/${agg.total} coins profitable | ${agg.totalTrades} trades | PnL ${agg.totalPnl.toFixed(1)}%`);

    // Find consensus on direction and convergence
    if (agg.configs.length > 0) {
      const dirs = agg.configs.map(c => c.direction);
      const convs = agg.configs.map(c => c.minConvergence);
      const longsCount = dirs.filter(d => d === 'longs_only').length;
      const medianConv = convs.sort((a, b) => a - b)[Math.floor(convs.length / 2)];
      console.log(`   Consensus: ${longsCount}/${dirs.length} prefer longs_only, median conv≥${medianConv}`);
    }
  }

  // Best config per coin across all triggers
  console.log('\n═══ BEST TRIGGER per Coin × Frame ═══\n');
  const bestPerPair = {};
  for (const [searchKey, result] of Object.entries(allResults.results)) {
    const [pairPart, trigger] = searchKey.split('/');
    if (result.status !== 'profitable') continue;
    if (!bestPerPair[pairPart] || result.metrics.pnl > bestPerPair[pairPart].pnl) {
      bestPerPair[pairPart] = { trigger, ...result.metrics, config: result.bestConfig };
    }
  }
  for (const [pair, best] of Object.entries(bestPerPair).sort((a, b) => b[1].pnl - a[1].pnl)) {
    console.log(`  ${pair.padEnd(10)} → ${best.trigger.padEnd(22)} ${best.n}t WR${best.wr}% PnL+${best.pnl.toFixed(1)}% PF${best.pf.toFixed(2)}`);
  }

  writeFileSync(RESULTS_FILE, JSON.stringify(allResults, null, 2));
  console.log(`\n📁 Results saved to: ${RESULTS_FILE}`);
}

main().catch(err => { console.error('FATAL:', err); process.exit(1); });
