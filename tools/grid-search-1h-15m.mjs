/**
 * Grid search for 1h and 15m — reuses the same engine from grid-search-triggers.mjs
 * but targets the lower timeframes. Runs sequentially to avoid OOM.
 */

import { detectStructures } from './structure-detector.mjs';
import { scanTriggers } from './trigger-detector.mjs';
import { scoreConvergenceSync } from './convergence-scorer.mjs';
import { loadFromFile } from './data-fetcher.mjs';
import { writeFileSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const DATA_DIR = join(__dirname, '../../data/fortis');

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
    timeoutCandles = 30, rTarget = 3.0, slippagePct = 0.05,
    commissionPct = 0.04, remainderTargetMult = 1.5,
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
      const relevant = checkpoints.filter(cp => cp.index > t.entryIndex && cp.index <= i);
      if (t.direction === 'long') {
        const supports = relevant.filter(cp => cp.type === 'support' && cp.price > t.stopPrice);
        if (supports.length > 0) t.stopPrice = Math.max(...supports.map(cp => cp.price));
      } else {
        const resistances = relevant.filter(cp => cp.type === 'resistance' && cp.price < t.stopPrice);
        if (resistances.length > 0) t.stopPrice = Math.min(...resistances.map(cp => cp.price));
      }

      if (t.direction === 'long' && c.low <= t.stopPrice) {
        closeTrade(t, i, t.stopPrice * (1 - slip), t.partialExited ? 'stop_remainder' : 'stop');
        trades.push({ ...t }); inPosition = false; currentTrade = null; continue;
      }
      if (t.direction === 'short' && c.high >= t.stopPrice) {
        closeTrade(t, i, t.stopPrice * (1 + slip), t.partialExited ? 'stop_remainder' : 'stop');
        trades.push({ ...t }); inPosition = false; currentTrade = null; continue;
      }

      if (!t.partialExited) {
        const hit = t.direction === 'long' ? c.high >= t.targetPrice : c.low <= t.targetPrice;
        if (hit) {
          t.partialExited = true; t.partialExitPrice = t.targetPrice;
          t.partialPnlPct = t.direction === 'long'
            ? ((t.targetPrice - t.entryPrice) / t.entryPrice) * 100
            : ((t.entryPrice - t.targetPrice) / t.entryPrice) * 100;
          t.stopPrice = t.entryPrice;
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
          trades.push({ ...t }); inPosition = false; currentTrade = null; continue;
        }
      }

      if (i - t.entryIndex >= timeoutCandles) {
        closeTrade(t, i, c.close, t.partialExited ? 'timeout_remainder' : 'timeout');
        trades.push({ ...t }); inPosition = false; currentTrade = null; continue;
      }
      continue;
    }

    const signals = scanTriggers({
      candles, index: i, trendLines,
      impulsos: structures.impulsos || [],
      opts: { rTarget, minRR: 1.0, zoneTolerance: 0.015, pullbackLookback: 20 },
    });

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
      if (!best || conv.score > (bestConv?.score || 0) ||
          (conv.score === (bestConv?.score || 0) && sig.quality > best.quality)) {
        best = sig; bestConv = conv;
      }
    }

    if (!best || i >= candles.length - 5) continue;

    const slip = slippagePct / 100;
    const entryPrice = best.direction === 'long'
      ? best.entryPrice * (1 + slip) : best.entryPrice * (1 - slip);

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

function closeTrade(t, exitIndex, exitPrice, exitReason) {
  t.exitIndex = exitIndex; t.exitPrice = exitPrice; t.exitReason = exitReason;
  const comm = t.commissionPct;
  if (t.partialExited) {
    const remPnl = t.direction === 'long'
      ? ((exitPrice - t.entryPrice) / t.entryPrice) * 100
      : ((t.entryPrice - exitPrice) / t.entryPrice) * 100;
    t.pnlPct = +((t.partialPnlPct * 0.5 + remPnl * 0.5) - comm * 1.5).toFixed(4);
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

const ALL_TRIGGERS = [
  'falso_rompimiento', 'envolvente', 'pinzas', 'estrella',
  'pullback_perfecto', 'pullback_largo', 'pullback_corto',
];
const COINS = ['SOL', 'DOGE', 'NEAR', 'ARB', 'TIA', 'BTC', 'ETH', 'ZEC', 'TAO'];

// 3-phase grid (same as 1d/4h)
const phase1 = (trigger) => {
  const configs = [];
  for (const conv of [0, 1, 2, 3]) {
    for (const dir of ['both', 'longs_only']) {
      configs.push({
        label: `conv${conv}_${dir}`, minConvergence: conv,
        allowLongs: true, allowShorts: dir === 'both',
        atrFloorMult: 0, minStopPct: 0,
        rTarget: trigger === 'falso_rompimiento' ? 3.5 : 3.0,
        timeoutCandles: 30,
      });
    }
  }
  return configs;
};

const phase2 = (best) => {
  const floors = [
    { mult: 0, pct: 0 }, { mult: 0.5, pct: 1.0 }, { mult: 1.0, pct: 1.5 },
    { mult: 1.5, pct: 2.0 }, { mult: 2.0, pct: 3.5 },
  ];
  return floors.map(f => ({ ...best, atrFloorMult: f.mult, minStopPct: f.pct, label: `atr${f.mult}/${f.pct}` }));
};

const phase3 = (best) => {
  const configs = [];
  for (const rt of [2.0, 2.5, 3.0, 3.5, 4.0]) {
    for (const to of [15, 20, 30, 50]) {
      configs.push({ ...best, rTarget: rt, timeoutCandles: to, label: `rr${rt}_to${to}` });
    }
  }
  return configs;
};

function score(m) { return m.n < 3 ? -Infinity : m.pnl > 0 ? m.pnl * Math.log(m.n + 1) : m.pnl; }

async function runFrame(frame) {
  console.log(`\n${'═'.repeat(60)}\n GRID SEARCH: ${frame}\n${'═'.repeat(60)}\n`);
  const results = {};

  for (const coin of COINS) {
    const key = `${coin}-${frame}`;
    let candles;
    try { candles = await loadFromFile(`data/fortis/${key}.json`); } catch { console.log(`SKIP ${key}`); continue; }
    if (candles.length < 100) { console.log(`SKIP ${key}: ${candles.length} candles`); continue; }

    console.log(`\n--- ${key} (${candles.length} candles) ---`);
    const structures = detectStructures(candles);

    for (const trigger of ALL_TRIGGERS) {
      const searchKey = `${key}/${trigger}`;

      // Phase 1
      let bestP1 = null, bestP1Score = -Infinity;
      for (const cfg of phase1(trigger)) {
        const m = backtestSingleTrigger(candles, structures, trigger, cfg);
        const s = score(m);
        if (s > bestP1Score) { bestP1Score = s; bestP1 = { ...cfg, metrics: m }; }
      }
      if (!bestP1 || bestP1.metrics.n < 3) {
        results[searchKey] = { status: 'not_viable' };
        continue;
      }

      // Phase 2
      let bestP2 = bestP1, bestP2Score = bestP1Score;
      for (const cfg of phase2(bestP1)) {
        const m = backtestSingleTrigger(candles, structures, trigger, cfg);
        const s = score(m);
        if (s > bestP2Score) { bestP2Score = s; bestP2 = { ...cfg, metrics: m }; }
      }

      // Phase 3
      let bestFinal = bestP2, bestFinalScore = bestP2Score;
      for (const cfg of phase3(bestP2)) {
        const m = backtestSingleTrigger(candles, structures, trigger, cfg);
        const s = score(m);
        if (s > bestFinalScore) { bestFinalScore = s; bestFinal = { ...cfg, metrics: m }; }
      }

      const m = bestFinal.metrics;
      results[searchKey] = {
        status: m.pnl > 0 ? 'profitable' : 'unprofitable',
        bestConfig: {
          minConvergence: bestFinal.minConvergence,
          direction: bestFinal.allowShorts ? 'both' : 'longs_only',
          atrFloorMult: bestFinal.atrFloorMult, minStopPct: bestFinal.minStopPct,
          rTarget: bestFinal.rTarget, timeoutCandles: bestFinal.timeoutCandles,
        },
        metrics: m,
      };

      const emoji = m.pnl > 0 ? '✅' : '❌';
      const dir = bestFinal.allowShorts ? 'both' : 'longs';
      console.log(`${emoji} ${trigger.padEnd(22)} | ${m.n}t WR${m.wr}% PnL${m.pnl.toFixed(1).padStart(7)}% PF${m.pf.toFixed(2).padStart(6)} | conv≥${bestFinal.minConvergence} ${dir.padEnd(5)} atr${bestFinal.atrFloorMult}/${bestFinal.minStopPct}% rr${bestFinal.rTarget} to${bestFinal.timeoutCandles}`);
    }
  }

  return results;
}

async function main() {
  console.log('FORTIS GRID SEARCH — 1h + 15m');
  console.log('Date:', new Date().toISOString());

  const results1h = await runFrame('1h');
  const results15m = await runFrame('15m');

  const combined = { timestamp: new Date().toISOString(), '1h': results1h, '15m': results15m };
  writeFileSync(join(DATA_DIR, 'grid-search-1h-15m.json'), JSON.stringify(combined, null, 2));

  // Summary
  for (const frame of ['1h', '15m']) {
    const res = frame === '1h' ? results1h : results15m;
    console.log(`\n═══ ${frame} SUMMARY ═══`);
    const trigAgg = {};
    for (const [k, v] of Object.entries(res)) {
      const trigger = k.split('/')[1];
      if (!trigAgg[trigger]) trigAgg[trigger] = { profitable: 0, total: 0, pnl: 0, trades: 0 };
      trigAgg[trigger].total++;
      if (v.status === 'profitable') {
        trigAgg[trigger].profitable++;
        trigAgg[trigger].pnl += v.metrics.pnl;
        trigAgg[trigger].trades += v.metrics.n;
      }
    }
    for (const [t, a] of Object.entries(trigAgg).sort((x, y) => y[1].pnl - x[1].pnl)) {
      const e = a.profitable > a.total / 2 ? '✅' : a.profitable > 0 ? '🟡' : '❌';
      console.log(`${e} ${t.padEnd(22)} ${a.profitable}/${a.total} coins | ${a.trades}t | PnL ${a.pnl.toFixed(1)}%`);
    }
  }

  console.log(`\n📁 Saved: data/fortis/grid-search-1h-15m.json`);
}

main().catch(err => { console.error('FATAL:', err); process.exit(1); });
