/**
 * Fetch 1h + 15m data for all coins, then run clean backtest + grid search.
 * Uses incremental fetch to avoid re-downloading existing data.
 */

import { fetchIncremental } from './data-fetcher.mjs';
import { runOptimizedBacktest } from './optimized-backtest.mjs';
import { detectStructures } from './structure-detector.mjs';
import { scanTriggers } from './trigger-detector.mjs';
import { scoreConvergenceSync } from './convergence-scorer.mjs';
import { loadFromFile } from './data-fetcher.mjs';
import { writeFileSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const DATA_DIR = join(__dirname, '../../data/fortis');

const COINS = ['SOL', 'DOGE', 'NEAR', 'ARB', 'TIA', 'BTC', 'ETH', 'ZEC', 'TAO'];
const FRAMES = ['1h', '15m'];

const ALL_TRIGGERS = [
  'falso_rompimiento', 'envolvente', 'pinzas', 'estrella',
  'pullback_perfecto', 'pullback_largo', 'pullback_corto',
];

// ─── Phase 1: Fetch data ─────────────────────────────────────────────────────

async function fetchAllData() {
  console.log('═══ PHASE 1: FETCH DATA ═══\n');
  const dataMap = {};

  for (const coin of COINS) {
    for (const frame of FRAMES) {
      const key = `${coin}-${frame}`;
      const filepath = join(DATA_DIR, `${key}.json`);
      // 1h: 90 days = ~2160 candles, 15m: 30 days = ~2880 candles (API limit)
      const days = frame === '1h' ? 90 : 30;
      try {
        const candles = await fetchIncremental(coin, frame, filepath, days);
        dataMap[key] = candles;
        await new Promise(r => setTimeout(r, 300)); // rate limit
      } catch (err) {
        console.log(`  ERROR ${key}: ${err.message}`);
      }
    }
  }
  return dataMap;
}

// ─── Phase 2: Clean backtest ─────────────────────────────────────────────────

function runCleanBacktest(dataMap) {
  console.log('\n═══ PHASE 2: CLEAN BACKTEST ═══\n');
  const results = {};

  for (const [key, candles] of Object.entries(dataMap)) {
    if (candles.length < 100) {
      console.log(`SKIP ${key}: ${candles.length} candles`);
      continue;
    }
    const frame = key.split('-')[1];

    const configs = {
      raw: { minConvergenceTier1: 0, minConvergenceTier2: 0, minConvergenceTier3: 0, allowShorts: true, blockedTriggers: [] },
      atr_only: { minConvergenceTier1: 0, minConvergenceTier2: 0, minConvergenceTier3: 0, allowShorts: true, blockedTriggers: [], entryFrame: frame },
      full_corrected: { minConvergenceTier1: 2, minConvergenceTier2: 2, minConvergenceTier3: 3, allowShorts: true, blockedTriggers: [], entryFrame: frame },
      full_longs_only: { minConvergenceTier1: 2, minConvergenceTier2: 2, minConvergenceTier3: 3, allowShorts: false, blockedTriggers: [], entryFrame: frame },
    };

    results[key] = {};
    for (const [name, cfg] of Object.entries(configs)) {
      try {
        const r = runOptimizedBacktest(candles, cfg);
        results[key][name] = r.overall;
        console.log(`  [${key}/${name}] ${r.overall.n}t WR${r.overall.winRate}% PnL${r.overall.totalPnl}% PF${r.overall.pf}`);
      } catch (err) {
        console.log(`  [${key}/${name}] ERROR: ${err.message}`);
      }
    }
  }
  return results;
}

// ─── Phase 3: Grid search ────────────────────────────────────────────────────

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

function backtestSingleTrigger(candles, structures, triggerType, config) {
  const {
    minConvergence = 0, allowLongs = true, allowShorts = true,
    atrFloorMult = 0, minStopPct = 0, minQuality = 0.5,
    timeoutCandles = 30, rTarget = 3.0, slippagePct = 0.05, commissionPct = 0.04,
  } = config;

  const trendLines = structures.trendLines || [];
  const checkpoints = (structures.checkpoints || []).sort((a, b) => a.index - b.index);
  const trades = [];
  let inPosition = false, currentTrade = null;

  for (let i = 30; i < candles.length; i++) {
    if (inPosition) {
      const c = candles[i], t = currentTrade;
      const slip = t.slippagePct / 100;

      // Trailing
      const newStop = findTrailingCP(t, checkpoints, i);
      if (newStop !== null) t.stopPrice = newStop;

      // Stop
      if (t.direction === 'long' && c.low <= t.stopPrice) { closeTrade(t, i, t.stopPrice * (1 - slip), t.partialExited ? 'stop_r' : 'stop'); trades.push({...t}); inPosition = false; currentTrade = null; continue; }
      if (t.direction === 'short' && c.high >= t.stopPrice) { closeTrade(t, i, t.stopPrice * (1 + slip), t.partialExited ? 'stop_r' : 'stop'); trades.push({...t}); inPosition = false; currentTrade = null; continue; }

      // Partial
      if (!t.partialExited) {
        const hit = t.direction === 'long' ? c.high >= t.targetPrice : c.low <= t.targetPrice;
        if (hit) {
          t.partialExited = true; t.partialExitPrice = t.targetPrice;
          t.partialPnlPct = t.direction === 'long' ? ((t.targetPrice - t.entryPrice) / t.entryPrice) * 100 : ((t.entryPrice - t.targetPrice) / t.entryPrice) * 100;
          t.stopPrice = t.entryPrice;
          const risk = Math.abs(t.entryPrice - t.originalStop);
          t.targetPrice = t.direction === 'long' ? t.entryPrice + risk * rTarget * 1.5 : t.entryPrice - risk * rTarget * 1.5;
          continue;
        }
      } else {
        const hitExt = t.direction === 'long' ? c.high >= t.targetPrice : c.low <= t.targetPrice;
        if (hitExt) { closeTrade(t, i, t.targetPrice, 'target_r'); trades.push({...t}); inPosition = false; currentTrade = null; continue; }
      }

      if (i - t.entryIndex >= timeoutCandles) { closeTrade(t, i, c.close, t.partialExited ? 'timeout_r' : 'timeout'); trades.push({...t}); inPosition = false; currentTrade = null; continue; }
      continue;
    }

    const signals = scanTriggers({ candles, index: i, trendLines, impulsos: structures.impulsos || [], opts: { rTarget, minRR: 1.0, zoneTolerance: 0.015, pullbackLookback: 20 } });
    const matching = signals.filter(s => s.type === triggerType);
    if (matching.length === 0) continue;

    let best = null, bestConv = null;
    for (const sig of matching) {
      if (!allowLongs && sig.direction === 'long') continue;
      if (!allowShorts && sig.direction === 'short') continue;
      if (sig.quality < minQuality) continue;
      const conv = scoreConvergenceSync({ signal: sig, candles, structures, trendLines });
      if (conv.score < minConvergence) continue;
      const risk = Math.abs(sig.entryPrice - sig.stopPrice) / sig.entryPrice;
      if (risk > 0.15 || risk < 0.003) continue;
      if (!best || conv.score > (bestConv?.score || 0)) { best = sig; bestConv = conv; }
    }

    if (!best || i >= candles.length - 5) continue;

    const slip = slippagePct / 100;
    const entryPrice = best.direction === 'long' ? best.entryPrice * (1 + slip) : best.entryPrice * (1 - slip);

    let effectiveStop = best.stopPrice;
    if (atrFloorMult > 0 || minStopPct > 0) {
      const atr = calculateATR(candles, i);
      const minDist = Math.max(atr * atrFloorMult, entryPrice * (minStopPct / 100));
      if (Math.abs(entryPrice - effectiveStop) < minDist) {
        effectiveStop = best.direction === 'long' ? entryPrice - minDist : entryPrice + minDist;
      }
    }

    const risk = Math.abs(entryPrice - effectiveStop);
    if (risk / entryPrice > 0.15) continue;

    currentTrade = {
      entryIndex: i, direction: best.direction, entryPrice, stopPrice: effectiveStop, originalStop: effectiveStop,
      targetPrice: best.direction === 'long' ? entryPrice + risk * rTarget : entryPrice - risk * rTarget,
      quality: best.quality, convergence: bestConv?.score || 0,
      slippagePct, commissionPct, partialExited: false, partialExitPrice: null, partialPnlPct: 0,
    };
    inPosition = true;
  }

  if (inPosition && currentTrade) { closeTrade(currentTrade, candles.length - 1, candles[candles.length - 1].close, 'timeout'); trades.push({...currentTrade}); }
  return computeMetrics(trades);
}

function findTrailingCP(trade, cps, idx) {
  const rel = cps.filter(cp => cp.index > trade.entryIndex && cp.index <= idx);
  if (rel.length === 0) return null;
  if (trade.direction === 'long') {
    const s = rel.filter(cp => cp.type === 'support' && cp.price > trade.stopPrice);
    return s.length > 0 ? Math.max(...s.map(cp => cp.price)) : null;
  }
  const r = rel.filter(cp => cp.type === 'resistance' && cp.price < trade.stopPrice);
  return r.length > 0 ? Math.min(...r.map(cp => cp.price)) : null;
}

function closeTrade(t, exitIndex, exitPrice, exitReason) {
  t.exitIndex = exitIndex; t.exitPrice = exitPrice; t.exitReason = exitReason;
  if (t.partialExited) {
    const remPnl = t.direction === 'long' ? ((exitPrice - t.entryPrice) / t.entryPrice) * 100 : ((t.entryPrice - exitPrice) / t.entryPrice) * 100;
    t.pnlPct = +((t.partialPnlPct * 0.5 + remPnl * 0.5) - t.commissionPct * 1.5).toFixed(4);
  } else {
    const gross = t.direction === 'long' ? ((exitPrice - t.entryPrice) / t.entryPrice) * 100 : ((t.entryPrice - exitPrice) / t.entryPrice) * 100;
    t.pnlPct = +(gross - t.commissionPct).toFixed(4);
  }
}

function computeMetrics(trades) {
  if (trades.length === 0) return { n: 0, wr: 0, pnl: 0, pf: 0, maxDD: 0 };
  const wins = trades.filter(t => t.pnlPct > 0);
  const losses = trades.filter(t => t.pnlPct <= 0);
  const totalWin = wins.reduce((s, t) => s + t.pnlPct, 0);
  const totalLoss = Math.abs(losses.reduce((s, t) => s + t.pnlPct, 0));
  let peak = 0, eq = 0, maxDD = 0;
  for (const t of trades) { eq += t.pnlPct; if (eq > peak) peak = eq; const dd = peak - eq; if (dd > maxDD) maxDD = dd; }
  return { n: trades.length, wr: +((wins.length / trades.length) * 100).toFixed(1), pnl: +eq.toFixed(2), pf: totalLoss > 0 ? +(totalWin / totalLoss).toFixed(3) : (totalWin > 0 ? 999 : 0), maxDD: +maxDD.toFixed(2) };
}

function gridSearchTrigger(candles, structures, trigger) {
  // Phase 1: Direction + Convergence
  let bestP1 = null, bestP1Score = -Infinity;
  for (const conv of [0, 1, 2, 3]) {
    for (const dir of ['both', 'longs_only']) {
      const cfg = {
        minConvergence: conv, allowLongs: true, allowShorts: dir === 'both',
        atrFloorMult: 0, minStopPct: 0,
        rTarget: trigger === 'falso_rompimiento' ? 3.5 : 3.0, timeoutCandles: 30,
      };
      const m = backtestSingleTrigger(candles, structures, trigger, cfg);
      if (m.n < 3) continue;
      const score = m.pnl > 0 ? m.pnl * Math.log(m.n + 1) : m.pnl;
      if (score > bestP1Score) { bestP1Score = score; bestP1 = { ...cfg, metrics: m }; }
    }
  }
  if (!bestP1 || bestP1.metrics.n < 3) return null;

  // Phase 2: ATR floor
  let bestP2 = bestP1, bestP2Score = bestP1Score;
  for (const atrf of [{ m: 0, p: 0 }, { m: 0.5, p: 1.0 }, { m: 1.0, p: 1.5 }, { m: 1.5, p: 2.0 }, { m: 2.0, p: 3.5 }]) {
    const cfg = { ...bestP1, atrFloorMult: atrf.m, minStopPct: atrf.p };
    const m = backtestSingleTrigger(candles, structures, trigger, cfg);
    if (m.n < 3) continue;
    const score = m.pnl > 0 ? m.pnl * Math.log(m.n + 1) : m.pnl;
    if (score > bestP2Score) { bestP2Score = score; bestP2 = { ...cfg, metrics: m }; }
  }

  // Phase 3: R:R + Timeout
  let bestFinal = bestP2, bestFinalScore = bestP2Score;
  for (const rt of [2.0, 2.5, 3.0, 3.5, 4.0]) {
    for (const to of [15, 20, 30, 50]) {
      const cfg = { ...bestP2, rTarget: rt, timeoutCandles: to };
      const m = backtestSingleTrigger(candles, structures, trigger, cfg);
      if (m.n < 3) continue;
      const score = m.pnl > 0 ? m.pnl * Math.log(m.n + 1) : m.pnl;
      if (score > bestFinalScore) { bestFinalScore = score; bestFinal = { ...cfg, metrics: m }; }
    }
  }

  return bestFinal;
}

// ─── Main ────────────────────────────────────────────────────────────────────

async function main() {
  console.log('═══════════════════════════════════════════════════════════════');
  console.log(' FORTIS 1h + 15m: Fetch → Clean Backtest → Grid Search');
  console.log(' Date: ' + new Date().toISOString());
  console.log('═══════════════════════════════════════════════════════════════\n');

  // Phase 1: Fetch
  const dataMap = await fetchAllData();

  // Phase 2: Clean backtest overview
  const btResults = runCleanBacktest(dataMap);
  writeFileSync(join(DATA_DIR, 'clean-backtest-1h-15m.json'), JSON.stringify(btResults, null, 2));

  // Phase 3: Grid search
  console.log('\n═══ PHASE 3: GRID SEARCH ═══\n');
  const gridResults = { timestamp: new Date().toISOString(), results: {} };

  for (const coin of COINS) {
    for (const frame of FRAMES) {
      const key = `${coin}-${frame}`;
      const candles = dataMap[key];
      if (!candles || candles.length < 100) continue;

      const structures = detectStructures(candles);

      for (const trigger of ALL_TRIGGERS) {
        const searchKey = `${key}/${trigger}`;
        const result = gridSearchTrigger(candles, structures, trigger);

        if (!result) {
          gridResults.results[searchKey] = { status: 'not_viable' };
          continue;
        }

        const m = result.metrics;
        const profitable = m.pnl > 0;
        gridResults.results[searchKey] = {
          status: profitable ? 'profitable' : 'unprofitable',
          bestConfig: {
            minConvergence: result.minConvergence,
            direction: result.allowShorts ? 'both' : 'longs_only',
            atrFloorMult: result.atrFloorMult,
            minStopPct: result.minStopPct,
            rTarget: result.rTarget,
            timeoutCandles: result.timeoutCandles,
          },
          metrics: m,
        };

        const emoji = profitable ? '✅' : '❌';
        const dir = result.allowShorts ? 'both' : 'longs';
        console.log(`${emoji} ${searchKey.padEnd(28)} | ${m.n}t WR${m.wr}% PnL${m.pnl.toFixed(1).padStart(7)}% PF${m.pf.toFixed(2).padStart(6)} | conv≥${result.minConvergence} ${dir.padEnd(5)} atr${result.atrFloorMult}/${result.minStopPct}% rr${result.rTarget} to${result.timeoutCandles}`);
      }
    }
  }

  writeFileSync(join(DATA_DIR, 'grid-search-1h-15m.json'), JSON.stringify(gridResults, null, 2));

  // Summary
  console.log('\n═══ SUMMARY ═══\n');
  const trigFrameAgg = {};
  for (const [sk, res] of Object.entries(gridResults.results)) {
    if (res.status === 'not_viable') continue;
    const [pp, trig] = sk.split('/');
    const frame = pp.split('-')[1];
    const tfk = `${trig}_${frame}`;
    if (!trigFrameAgg[tfk]) trigFrameAgg[tfk] = { profitable: 0, total: 0, totalPnl: 0 };
    trigFrameAgg[tfk].total++;
    if (res.status === 'profitable') { trigFrameAgg[tfk].profitable++; trigFrameAgg[tfk].totalPnl += res.metrics.pnl; }
  }
  for (const [k, a] of Object.entries(trigFrameAgg).sort((a, b) => b[1].totalPnl - a[1].totalPnl)) {
    const e = a.profitable > a.total / 2 ? '✅' : a.profitable > 0 ? '🟡' : '❌';
    console.log(`${e} ${k.padEnd(30)} | ${a.profitable}/${a.total} coins profitable | PnL ${a.totalPnl.toFixed(1)}%`);
  }

  console.log(`\n📁 Results: ${join(DATA_DIR, 'grid-search-1h-15m.json')}`);
}

main().catch(err => { console.error('FATAL:', err); process.exit(1); });
