/**
 * Fortis Trade Analyzer — Phase 3 Autoresearch
 * Extracts detailed trade-level data for model-driven analysis
 *
 * Usage: node trade-analyzer.mjs [coin] [interval]
 * Example: node trade-analyzer.mjs SOL 4h
 *
 * CONFIDENTIAL — Fortis backtesting infrastructure
 */

import { detectStructures } from './structure-detector.mjs';
import { runParameterizedBacktest } from './autoresearch.mjs';
import { loadFromFile } from './data-fetcher.mjs';
import { scoreConvergence } from './convergence-scorer.mjs';
import { scanTriggers } from './trigger-detector.mjs';
import fs from 'fs';

// Optimized params from Phase 2
const OPTIMIZED_PARAMS = {
  falso_rompimiento: { rTarget: 3.5, timeoutCandles: 30, minQuality: 0.7, zoneTolerance: 0.015 },
  envolvente: { rTarget: 3.0, timeoutCandles: 30, minQuality: 0.6, zoneTolerance: 0.015 },
  pinzas: { rTarget: 3.0, timeoutCandles: 50, minQuality: 0.6, zoneTolerance: 0.015 },
  pullback_largo: { rTarget: 3.0, timeoutCandles: 75, minQuality: 0.5, zoneTolerance: 0.015, pullbackLookback: 20 },
  pullback_corto: { rTarget: 3.0, timeoutCandles: 30, minQuality: 0.5, zoneTolerance: 0.015, pullbackLookback: 8 },
  pullback_perfecto: { rTarget: 3.0, timeoutCandles: 30, minQuality: 0.5, zoneTolerance: 0.015, pullbackLookback: 20 },
};

const CONVERGENCE_GATES = {
  falso_rompimiento: 0,
  envolvente: 2,
  pinzas: 2,
  pullback_largo: 3,
  pullback_corto: 3,
  pullback_perfecto: 3,
  estrella: 3,
};

/**
 * Run backtest with full trade details including candle context
 */
function runDetailedBacktest(candles, structures, triggerType) {
  const params = OPTIMIZED_PARAMS[triggerType] || { rTarget: 3.0, timeoutCandles: 50, minQuality: 0.6, zoneTolerance: 0.015 };
  const gate = CONVERGENCE_GATES[triggerType] || 0;

  const result = runParameterizedBacktest(candles, structures, params, {
    triggerTypes: [triggerType]
  });

  // Enrich each trade with context
  const enrichedTrades = [];

  // Re-run to get convergence scores and candle context
  for (const trade of (result.overall.n > 0 ? getTradesFromBacktest(candles, structures, params, triggerType) : [])) {
    // Get candle context (5 candles before entry)
    const contextStart = Math.max(0, trade.entryIndex - 5);
    const contextCandles = candles.slice(contextStart, trade.entryIndex + 1).map(c => ({
      o: +c.open.toFixed(4),
      h: +c.high.toFixed(4),
      l: +c.low.toFixed(4),
      c: +c.close.toFixed(4),
      v: Math.round(c.volume || 0),
    }));

    // Calculate some trade-level metrics
    const entryCandle = candles[trade.entryIndex];
    const exitCandle = candles[trade.exitIndex] || candles[candles.length - 1];
    const duration = trade.exitIndex - trade.entryIndex;

    // Volatility context (ATR-like)
    const lookback = candles.slice(Math.max(0, trade.entryIndex - 14), trade.entryIndex);
    const avgRange = lookback.length > 0
      ? lookback.reduce((s, c) => s + (c.high - c.low), 0) / lookback.length
      : 0;
    const avgRangePct = entryCandle.close > 0 ? (avgRange / entryCandle.close * 100) : 0;

    // Max adverse excursion (MAE) and max favorable excursion (MFE)
    let mae = 0, mfe = 0;
    for (let i = trade.entryIndex; i <= Math.min(trade.exitIndex, candles.length - 1); i++) {
      const c = candles[i];
      if (trade.direction === 'long') {
        const adverse = (trade.entryPrice - c.low) / trade.entryPrice * 100;
        const favorable = (c.high - trade.entryPrice) / trade.entryPrice * 100;
        if (adverse > mae) mae = adverse;
        if (favorable > mfe) mfe = favorable;
      } else {
        const adverse = (c.high - trade.entryPrice) / trade.entryPrice * 100;
        const favorable = (trade.entryPrice - c.low) / trade.entryPrice * 100;
        if (adverse > mae) mae = adverse;
        if (favorable > mfe) mfe = favorable;
      }
    }

    enrichedTrades.push({
      triggerType: trade.triggerType,
      direction: trade.direction,
      entryPrice: +trade.entryPrice.toFixed(4),
      stopPrice: +trade.stopPrice.toFixed(4),
      targetPrice: +trade.targetPrice.toFixed(4),
      exitPrice: +trade.exitPrice.toFixed(4),
      exitReason: trade.exitReason,
      pnlPct: +trade.pnlPct.toFixed(2),
      rMultiple: +trade.rMultiple.toFixed(2),
      quality: +trade.triggerQuality.toFixed(2),
      duration,
      mae: +mae.toFixed(2),
      mfe: +mfe.toFixed(2),
      avgRangePct: +avgRangePct.toFixed(2),
      contextCandles,
      outcome: trade.pnlPct > 0 ? 'win' : 'loss',
    });
  }

  return enrichedTrades;
}

/**
 * Re-run backtest returning raw trades array
 */
function getTradesFromBacktest(candles, structures, params, triggerType) {
  const {
    rTarget = 2, timeoutCandles = 50, slippagePct = 0.05,
    minQuality = 0.6, zoneTolerance = 0.02, pullbackLookback = 20,
  } = params;

  const trades = [];
  let inPosition = false;
  let currentTrade = null;

  for (let i = 30; i < candles.length; i++) {
    if (inPosition) {
      const c = candles[i];
      if (currentTrade.direction === 'long' && c.low <= currentTrade.stopPrice) {
        closeTrade(currentTrade, i, currentTrade.stopPrice * (1 - slippagePct / 100), 'stop');
        trades.push({ ...currentTrade }); inPosition = false; currentTrade = null; continue;
      }
      if (currentTrade.direction === 'short' && c.high >= currentTrade.stopPrice) {
        closeTrade(currentTrade, i, currentTrade.stopPrice * (1 + slippagePct / 100), 'stop');
        trades.push({ ...currentTrade }); inPosition = false; currentTrade = null; continue;
      }
      if (currentTrade.direction === 'long' && c.high >= currentTrade.targetPrice) {
        closeTrade(currentTrade, i, currentTrade.targetPrice, 'target');
        trades.push({ ...currentTrade }); inPosition = false; currentTrade = null; continue;
      }
      if (currentTrade.direction === 'short' && c.low <= currentTrade.targetPrice) {
        closeTrade(currentTrade, i, currentTrade.targetPrice, 'target');
        trades.push({ ...currentTrade }); inPosition = false; currentTrade = null; continue;
      }
      if (i - currentTrade.entryIndex >= timeoutCandles) {
        closeTrade(currentTrade, i, c.close, 'timeout');
        trades.push({ ...currentTrade }); inPosition = false; currentTrade = null; continue;
      }
      continue;
    }

    const signals = scanTriggers({
      candles, index: i,
      trendLines: structures.trendLines || [],
      impulsos: structures.impulsos || [],
      opts: { rTarget, minRR: 1.0, zoneTolerance, pullbackLookback },
    });

    const candidates = signals.filter(s => s.type === triggerType);
    const best = candidates.find(s => s.quality >= minQuality);
    if (!best) continue;
    if (i >= candles.length - 5) continue;

    const entryPrice = best.direction === 'long'
      ? best.entryPrice * (1 + slippagePct / 100)
      : best.entryPrice * (1 - slippagePct / 100);
    const risk = Math.abs(entryPrice - best.stopPrice);
    if (risk / entryPrice > 0.15 || risk / entryPrice < 0.003) continue;

    currentTrade = {
      entryIndex: i, direction: best.direction, entryPrice,
      stopPrice: best.stopPrice, targetPrice: best.targetPrice,
      triggerType: best.type, triggerQuality: best.quality,
    };
    inPosition = true;
  }

  if (inPosition && currentTrade) {
    const lastCandle = candles[candles.length - 1];
    closeTrade(currentTrade, candles.length - 1, lastCandle.close, 'timeout');
    trades.push({ ...currentTrade });
  }

  return trades;
}

function closeTrade(trade, exitIndex, exitPrice, exitReason) {
  trade.exitIndex = exitIndex;
  trade.exitPrice = exitPrice;
  trade.exitReason = exitReason;
  trade.pnlPct = trade.direction === 'long'
    ? ((exitPrice - trade.entryPrice) / trade.entryPrice) * 100
    : ((trade.entryPrice - exitPrice) / trade.entryPrice) * 100;
  const risk = Math.abs(trade.entryPrice - trade.stopPrice);
  const reward = trade.direction === 'long' ? exitPrice - trade.entryPrice : trade.entryPrice - exitPrice;
  trade.rMultiple = risk > 0 ? reward / risk : 0;
}

// ─── Main ────────────────────────────────────────────────────────────────────

const coin = process.argv[2] || 'SOL';
const interval = process.argv[3] || '4h';
const triggerFilter = process.argv[4] || null; // optional: specific trigger type

const dataPath = `/workspace/group/data/fortis/${coin}-${interval}.json`;

try {
  console.log(`Loading ${coin}-${interval} data...`);
  const candles = await loadFromFile(dataPath);
  console.log(`${candles.length} candles loaded`);

  const structures = detectStructures(candles);
  console.log(`Structures detected: ${structures.trendLines?.length || 0} trend lines, ${structures.impulsos?.length || 0} impulsos`);

  const triggers = triggerFilter ? [triggerFilter] : Object.keys(OPTIMIZED_PARAMS);
  const allTrades = [];

  for (const trigger of triggers) {
    console.log(`\nAnalyzing ${trigger}...`);
    const trades = runDetailedBacktest(candles, structures, trigger);
    allTrades.push(...trades);

    const wins = trades.filter(t => t.outcome === 'win');
    const losses = trades.filter(t => t.outcome === 'loss');
    console.log(`  ${trades.length} trades (${wins.length}W / ${losses.length}L)`);
  }

  // Separate wins and losses for analysis
  const wins = allTrades.filter(t => t.outcome === 'win');
  const losses = allTrades.filter(t => t.outcome === 'loss');

  // Summary stats for model prompt
  const summary = {
    pair: `${coin}-${interval}`,
    totalTrades: allTrades.length,
    wins: wins.length,
    losses: losses.length,
    winRate: allTrades.length > 0 ? +(wins.length / allTrades.length * 100).toFixed(1) : 0,
    byTrigger: {},
    byExitReason: {},
    lossPatterns: {
      avgMAE: losses.length > 0 ? +(losses.reduce((s, t) => s + t.mae, 0) / losses.length).toFixed(2) : 0,
      avgMFE: losses.length > 0 ? +(losses.reduce((s, t) => s + t.mfe, 0) / losses.length).toFixed(2) : 0,
      avgDuration: losses.length > 0 ? +(losses.reduce((s, t) => s + t.duration, 0) / losses.length).toFixed(1) : 0,
      stoppedOut: losses.filter(t => t.exitReason === 'stop').length,
      timedOut: losses.filter(t => t.exitReason === 'timeout').length,
    },
    winPatterns: {
      avgMAE: wins.length > 0 ? +(wins.reduce((s, t) => s + t.mae, 0) / wins.length).toFixed(2) : 0,
      avgMFE: wins.length > 0 ? +(wins.reduce((s, t) => s + t.mfe, 0) / wins.length).toFixed(2) : 0,
      avgDuration: wins.length > 0 ? +(wins.reduce((s, t) => s + t.duration, 0) / wins.length).toFixed(1) : 0,
    },
  };

  // By trigger breakdown
  for (const t of allTrades) {
    if (!summary.byTrigger[t.triggerType]) summary.byTrigger[t.triggerType] = { wins: 0, losses: 0, totalPnl: 0 };
    summary.byTrigger[t.triggerType][t.outcome === 'win' ? 'wins' : 'losses']++;
    summary.byTrigger[t.triggerType].totalPnl += t.pnlPct;
  }

  // By exit reason
  for (const t of allTrades) {
    if (!summary.byExitReason[t.exitReason]) summary.byExitReason[t.exitReason] = { count: 0, avgPnl: 0, total: 0 };
    summary.byExitReason[t.exitReason].count++;
    summary.byExitReason[t.exitReason].total += t.pnlPct;
  }
  for (const r of Object.values(summary.byExitReason)) {
    r.avgPnl = +(r.total / r.count).toFixed(2);
    delete r.total;
  }

  // Sample 20 worst losses for model analysis
  const worstLosses = losses.sort((a, b) => a.pnlPct - b.pnlPct).slice(0, 20);

  // Sample 20 best wins for comparison
  const bestWins = wins.sort((a, b) => b.pnlPct - a.pnlPct).slice(0, 20);

  const output = { summary, worstLosses, bestWins };

  const outPath = `/workspace/group/data/fortis/phase3-analysis-${coin}-${interval}.json`;
  fs.writeFileSync(outPath, JSON.stringify(output, null, 2));
  console.log(`\nAnalysis saved to ${outPath}`);
  console.log(JSON.stringify(summary, null, 2));

} catch (err) {
  console.error(`Error: ${err.message}`);
  process.exit(1);
}
