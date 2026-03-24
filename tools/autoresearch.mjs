/**
 * Fortis Autoresearch v0.1.0
 * Model-driven parameter optimization for trigger-based backtesting
 *
 * Focus: pullback triggers are net negative — find parameter combos that make them work,
 * or confirm they should be filtered out.
 *
 * Approach: grid search over key parameters, evaluate each combo on cached data.
 * Future: use Alibaba models to suggest new parameter regions based on results.
 *
 * CONFIDENTIAL — Fortis backtesting infrastructure
 */

import { detectStructures } from './structure-detector.mjs';
import { scanTriggers } from './trigger-detector.mjs';
import { loadFromFile, saveToFile } from './data-fetcher.mjs';

// ─── Parameter Grid ──────────────────────────────────────────────────────────

const DEFAULT_GRID = {
  rTarget: [1.5, 2.0, 2.5, 3.0],
  timeoutCandles: [30, 50, 75, 100],
  minQuality: [0.5, 0.6, 0.7, 0.8],
  zoneTolerance: [0.015, 0.02, 0.03],
  pullbackLookback: [10, 15, 20, 30],
};

// Focused grid for pullback-only optimization
const PULLBACK_GRID = {
  rTarget: [1.5, 2.0, 2.5, 3.0],
  timeoutCandles: [30, 50, 75],
  minQuality: [0.5, 0.6, 0.7, 0.8, 0.9],
  zoneTolerance: [0.015, 0.02, 0.025, 0.03],
  pullbackLookback: [8, 12, 15, 20, 25, 30],
};

// ─── Core: Single Backtest Run ───────────────────────────────────────────────

/**
 * Run a single parameterized backtest on pre-computed structures + candles
 * Returns metrics broken down by trigger type
 *
 * @param {Array} candles - OHLCV data
 * @param {Object} structures - Pre-computed detectStructures() output
 * @param {Object} params - { rTarget, timeoutCandles, minQuality, zoneTolerance, pullbackLookback, slippagePct }
 * @param {Object} [filter] - { triggerTypes: string[] } to restrict which triggers to trade
 * @returns {Object} { overall, byTrigger, trades }
 */
export function runParameterizedBacktest(candles, structures, params, filter = {}) {
  const {
    rTarget = 2,
    timeoutCandles = 50,
    slippagePct = 0.05,
    minQuality = 0.6,
    zoneTolerance = 0.02,
    pullbackLookback = 20,
  } = params;

  const triggerTypes = filter.triggerTypes || null; // null = all triggers

  const trades = [];
  let inPosition = false;
  let currentTrade = null;

  for (let i = 30; i < candles.length; i++) {
    if (inPosition) {
      const c = candles[i];

      // Check stop loss
      if (currentTrade.direction === 'long' && c.low <= currentTrade.stopPrice) {
        closeTrade(currentTrade, i, currentTrade.stopPrice * (1 - slippagePct / 100), 'stop');
        trades.push({ ...currentTrade });
        inPosition = false;
        currentTrade = null;
        continue;
      }
      if (currentTrade.direction === 'short' && c.high >= currentTrade.stopPrice) {
        closeTrade(currentTrade, i, currentTrade.stopPrice * (1 + slippagePct / 100), 'stop');
        trades.push({ ...currentTrade });
        inPosition = false;
        currentTrade = null;
        continue;
      }

      // Check target
      if (currentTrade.direction === 'long' && c.high >= currentTrade.targetPrice) {
        closeTrade(currentTrade, i, currentTrade.targetPrice, 'target');
        trades.push({ ...currentTrade });
        inPosition = false;
        currentTrade = null;
        continue;
      }
      if (currentTrade.direction === 'short' && c.low <= currentTrade.targetPrice) {
        closeTrade(currentTrade, i, currentTrade.targetPrice, 'target');
        trades.push({ ...currentTrade });
        inPosition = false;
        currentTrade = null;
        continue;
      }

      // Timeout
      if (i - currentTrade.entryIndex >= timeoutCandles) {
        closeTrade(currentTrade, i, c.close, 'timeout');
        trades.push({ ...currentTrade });
        inPosition = false;
        currentTrade = null;
        continue;
      }
      continue;
    }

    // Not in position — scan for triggers
    const signals = scanTriggers({
      candles,
      index: i,
      trendLines: structures.trendLines || [],
      impulsos: structures.impulsos || [],
      opts: { rTarget, minRR: 1.0, zoneTolerance, pullbackLookback },
    });

    // Filter by trigger type if specified
    const candidates = triggerTypes
      ? signals.filter(s => triggerTypes.includes(s.type))
      : signals;

    const best = candidates.find(s => s.quality >= minQuality);
    if (!best) continue;
    if (i >= candles.length - 5) continue;

    const entryPrice = best.direction === 'long'
      ? best.entryPrice * (1 + slippagePct / 100)
      : best.entryPrice * (1 - slippagePct / 100);

    const risk = Math.abs(entryPrice - best.stopPrice);
    if (risk / entryPrice > 0.15 || risk / entryPrice < 0.003) continue;

    currentTrade = {
      entryIndex: i,
      direction: best.direction,
      entryPrice,
      stopPrice: best.stopPrice,
      targetPrice: best.targetPrice,
      triggerType: best.type,
      triggerQuality: best.quality,
    };
    inPosition = true;
  }

  // Close remaining
  if (inPosition && currentTrade) {
    const lastCandle = candles[candles.length - 1];
    closeTrade(currentTrade, candles.length - 1, lastCandle.close, 'timeout');
    trades.push({ ...currentTrade });
  }

  return {
    overall: computeMetrics(trades),
    byTrigger: breakdownByTrigger(trades),
    tradeCount: trades.length,
  };
}

function closeTrade(trade, exitIndex, exitPrice, exitReason) {
  trade.exitIndex = exitIndex;
  trade.exitPrice = exitPrice;
  trade.exitReason = exitReason;

  if (trade.direction === 'long') {
    trade.pnlPct = ((exitPrice - trade.entryPrice) / trade.entryPrice) * 100;
  } else {
    trade.pnlPct = ((trade.entryPrice - exitPrice) / trade.entryPrice) * 100;
  }

  const risk = Math.abs(trade.entryPrice - trade.stopPrice);
  const reward = trade.direction === 'long'
    ? exitPrice - trade.entryPrice
    : trade.entryPrice - exitPrice;
  trade.rMultiple = risk > 0 ? reward / risk : 0;
}

function computeMetrics(trades) {
  if (trades.length === 0) {
    return { n: 0, winRate: 0, avgR: 0, pf: 0, totalPnl: 0, maxDD: 0, expectancy: 0 };
  }

  const wins = trades.filter(t => t.pnlPct > 0);
  const losses = trades.filter(t => t.pnlPct <= 0);
  const totalWin = wins.reduce((s, t) => s + t.pnlPct, 0);
  const totalLoss = Math.abs(losses.reduce((s, t) => s + t.pnlPct, 0));

  let peak = 0, equity = 0, maxDD = 0;
  for (const t of trades) {
    equity += t.pnlPct;
    if (equity > peak) peak = equity;
    const dd = peak - equity;
    if (dd > maxDD) maxDD = dd;
  }

  const wr = wins.length / trades.length;
  const avgWin = wins.length > 0 ? totalWin / wins.length : 0;
  const avgLoss = losses.length > 0 ? totalLoss / losses.length : 0;

  return {
    n: trades.length,
    winRate: +(wr * 100).toFixed(1),
    avgR: +(trades.reduce((s, t) => s + t.rMultiple, 0) / trades.length).toFixed(3),
    pf: totalLoss > 0 ? +(totalWin / totalLoss).toFixed(3) : Infinity,
    totalPnl: +equity.toFixed(2),
    maxDD: +maxDD.toFixed(2),
    expectancy: +((wr * avgWin) - ((1 - wr) * avgLoss)).toFixed(3),
  };
}

function breakdownByTrigger(trades) {
  const groups = {};
  for (const t of trades) {
    const key = t.triggerType || 'unknown';
    if (!groups[key]) groups[key] = [];
    groups[key].push(t);
  }
  const result = {};
  for (const [type, trds] of Object.entries(groups)) {
    result[type] = computeMetrics(trds);
  }
  return result;
}

// ─── Grid Search ─────────────────────────────────────────────────────────────

/**
 * Run grid search over parameter combinations
 *
 * @param {Object} opts
 * @param {Array} opts.candles - OHLCV data
 * @param {Object} opts.structures - Pre-computed structures
 * @param {Object} opts.grid - Parameter grid (each key = array of values)
 * @param {Object} [opts.filter] - Trigger type filter
 * @param {string} opts.label - Label for this search (e.g., "SOL-4h-pullbacks")
 * @param {number} [opts.maxCombos=1000] - Safety limit
 * @returns {Object[]} Sorted results (best first by totalPnl)
 */
export function gridSearch(opts) {
  const { candles, structures, grid, filter, label = '', maxCombos = 2000 } = opts;

  // Generate all combinations
  const keys = Object.keys(grid);
  const combos = cartesian(keys.map(k => grid[k]));

  if (combos.length > maxCombos) {
    console.warn(`Grid has ${combos.length} combos, truncating to ${maxCombos}`);
    combos.length = maxCombos;
  }

  console.log(`[${label}] Running ${combos.length} parameter combinations...`);
  const startTime = Date.now();

  const results = [];
  for (let ci = 0; ci < combos.length; ci++) {
    const values = combos[ci];
    const params = {};
    keys.forEach((k, i) => params[k] = values[i]);

    const result = runParameterizedBacktest(candles, structures, params, filter);
    results.push({
      params,
      ...result.overall,
      byTrigger: result.byTrigger,
    });

    if ((ci + 1) % 100 === 0) {
      const elapsed = ((Date.now() - startTime) / 1000).toFixed(1);
      console.log(`  ${ci + 1}/${combos.length} (${elapsed}s)`);
    }
  }

  const elapsed = ((Date.now() - startTime) / 1000).toFixed(1);
  console.log(`[${label}] Done: ${combos.length} combos in ${elapsed}s`);

  // Sort by totalPnl descending
  results.sort((a, b) => b.totalPnl - a.totalPnl);

  return results;
}

/**
 * Generate cartesian product of arrays
 */
function cartesian(arrays) {
  if (arrays.length === 0) return [[]];
  const [first, ...rest] = arrays;
  const restProduct = cartesian(rest);
  const result = [];
  for (const val of first) {
    for (const combo of restProduct) {
      result.push([val, ...combo]);
    }
  }
  return result;
}

// ─── Phase 3 Enhanced Backtest ───────────────────────────────────────────────

/**
 * Phase 3 enhanced backtest with model-driven refinements:
 * - Volatility filter (avgRange cap)
 * - Breakeven stop (move stop to entry when MFE >= threshold)
 * - Disabled triggers list
 *
 * @param {Array} candles
 * @param {Object} structures
 * @param {Object} params - Same as runParameterizedBacktest + { maxAvgRangePct, breakevenThresholdPct, disabledTriggers }
 * @param {Object} [filter]
 * @returns {Object} { overall, byTrigger, tradeCount }
 */
export function runPhase3Backtest(candles, structures, params, filter = {}) {
  const {
    rTarget = 2,
    timeoutCandles = 50,
    slippagePct = 0.05,
    minQuality = 0.6,
    zoneTolerance = 0.02,
    pullbackLookback = 20,
    maxAvgRangePct = 999,       // Phase 3: volatility cap (% of price)
    breakevenThresholdPct = 0,  // Phase 3: move stop to entry at this MFE % (0 = disabled)
    disabledTriggers = [],      // Phase 3: triggers to skip entirely
  } = params;

  const triggerTypes = filter.triggerTypes || null;
  const trades = [];
  let inPosition = false;
  let currentTrade = null;

  for (let i = 30; i < candles.length; i++) {
    if (inPosition) {
      const c = candles[i];

      // Phase 3: Breakeven stop — move stop to entry if MFE reached threshold
      let effectiveStop = currentTrade.stopPrice;
      if (breakevenThresholdPct > 0 && currentTrade.breakevenActive) {
        effectiveStop = currentTrade.entryPrice;
      }

      // Check if breakeven should activate this candle
      if (breakevenThresholdPct > 0 && !currentTrade.breakevenActive) {
        if (currentTrade.direction === 'long') {
          const mfePct = (c.high - currentTrade.entryPrice) / currentTrade.entryPrice * 100;
          if (mfePct >= breakevenThresholdPct) currentTrade.breakevenActive = true;
        } else {
          const mfePct = (currentTrade.entryPrice - c.low) / currentTrade.entryPrice * 100;
          if (mfePct >= breakevenThresholdPct) currentTrade.breakevenActive = true;
        }
      }

      // Check stop loss (with possible breakeven stop)
      if (currentTrade.direction === 'long' && c.low <= effectiveStop) {
        const exitPrice = effectiveStop * (1 - slippagePct / 100);
        const reason = currentTrade.breakevenActive ? 'breakeven' : 'stop';
        closeTrade(currentTrade, i, exitPrice, reason);
        trades.push({ ...currentTrade });
        inPosition = false;
        currentTrade = null;
        continue;
      }
      if (currentTrade.direction === 'short' && c.high >= effectiveStop) {
        const exitPrice = effectiveStop * (1 + slippagePct / 100);
        const reason = currentTrade.breakevenActive ? 'breakeven' : 'stop';
        closeTrade(currentTrade, i, exitPrice, reason);
        trades.push({ ...currentTrade });
        inPosition = false;
        currentTrade = null;
        continue;
      }

      // Check target
      if (currentTrade.direction === 'long' && c.high >= currentTrade.targetPrice) {
        closeTrade(currentTrade, i, currentTrade.targetPrice, 'target');
        trades.push({ ...currentTrade });
        inPosition = false;
        currentTrade = null;
        continue;
      }
      if (currentTrade.direction === 'short' && c.low <= currentTrade.targetPrice) {
        closeTrade(currentTrade, i, currentTrade.targetPrice, 'target');
        trades.push({ ...currentTrade });
        inPosition = false;
        currentTrade = null;
        continue;
      }

      // Timeout
      if (i - currentTrade.entryIndex >= timeoutCandles) {
        closeTrade(currentTrade, i, c.close, 'timeout');
        trades.push({ ...currentTrade });
        inPosition = false;
        currentTrade = null;
        continue;
      }
      continue;
    }

    // Phase 3: Volatility filter — skip entry if avgRange too high
    if (maxAvgRangePct < 999) {
      const lookback = candles.slice(Math.max(0, i - 14), i);
      if (lookback.length > 0) {
        const avgRange = lookback.reduce((s, c) => s + (c.high - c.low), 0) / lookback.length;
        const avgRangePct = candles[i].close > 0 ? (avgRange / candles[i].close * 100) : 0;
        if (avgRangePct > maxAvgRangePct) continue;
      }
    }

    // Not in position — scan for triggers
    const signals = scanTriggers({
      candles,
      index: i,
      trendLines: structures.trendLines || [],
      impulsos: structures.impulsos || [],
      opts: { rTarget, minRR: 1.0, zoneTolerance, pullbackLookback },
    });

    // Filter by trigger type + Phase 3 disabled triggers
    let candidates = triggerTypes
      ? signals.filter(s => triggerTypes.includes(s.type))
      : signals;

    if (disabledTriggers.length > 0) {
      candidates = candidates.filter(s => !disabledTriggers.includes(s.type));
    }

    const best = candidates.find(s => s.quality >= minQuality);
    if (!best) continue;
    if (i >= candles.length - 5) continue;

    const entryPrice = best.direction === 'long'
      ? best.entryPrice * (1 + slippagePct / 100)
      : best.entryPrice * (1 - slippagePct / 100);

    const risk = Math.abs(entryPrice - best.stopPrice);
    if (risk / entryPrice > 0.15 || risk / entryPrice < 0.003) continue;

    currentTrade = {
      entryIndex: i,
      direction: best.direction,
      entryPrice,
      stopPrice: best.stopPrice,
      targetPrice: best.targetPrice,
      triggerType: best.type,
      triggerQuality: best.quality,
      breakevenActive: false,
    };
    inPosition = true;
  }

  // Close remaining
  if (inPosition && currentTrade) {
    const lastCandle = candles[candles.length - 1];
    closeTrade(currentTrade, candles.length - 1, lastCandle.close, 'timeout');
    trades.push({ ...currentTrade });
  }

  return {
    overall: computeMetrics(trades),
    byTrigger: breakdownByTrigger(trades),
    tradeCount: trades.length,
  };
}

// ─── Analysis Helpers ────────────────────────────────────────────────────────

/**
 * Summarize grid search results into actionable insights
 */
export function analyzeResults(results, topN = 20) {
  if (results.length === 0) return { conclusion: 'No results' };

  const profitable = results.filter(r => r.totalPnl > 0);
  const top = results.slice(0, topN);

  // Parameter frequency in top results
  const paramFreq = {};
  for (const r of top) {
    for (const [k, v] of Object.entries(r.params)) {
      if (!paramFreq[k]) paramFreq[k] = {};
      paramFreq[k][v] = (paramFreq[k][v] || 0) + 1;
    }
  }

  // Find dominant parameter values (most common in top N)
  const bestParams = {};
  for (const [k, freq] of Object.entries(paramFreq)) {
    const sorted = Object.entries(freq).sort((a, b) => b[1] - a[1]);
    bestParams[k] = { value: sorted[0][0], count: sorted[0][1], total: topN };
  }

  // Sensitivity analysis: for each param, compare best vs worst value
  const sensitivity = {};
  for (const k of Object.keys(top[0]?.params || {})) {
    const byValue = {};
    for (const r of results) {
      const v = r.params[k];
      if (!byValue[v]) byValue[v] = [];
      byValue[v].push(r.totalPnl);
    }
    sensitivity[k] = {};
    for (const [v, pnls] of Object.entries(byValue)) {
      const avg = pnls.reduce((s, p) => s + p, 0) / pnls.length;
      sensitivity[k][v] = +avg.toFixed(2);
    }
  }

  return {
    totalCombinations: results.length,
    profitableCombinations: profitable.length,
    profitableRate: +((profitable.length / results.length) * 100).toFixed(1),
    bestResult: {
      params: top[0].params,
      totalPnl: top[0].totalPnl,
      winRate: top[0].winRate,
      pf: top[0].pf,
      n: top[0].n,
      maxDD: top[0].maxDD,
    },
    worstResult: {
      params: results[results.length - 1].params,
      totalPnl: results[results.length - 1].totalPnl,
    },
    dominantParams: bestParams,
    sensitivity,
    top5: top.slice(0, 5).map(r => ({
      params: r.params,
      pnl: r.totalPnl,
      wr: r.winRate,
      pf: r.pf,
      n: r.n,
    })),
  };
}

// ─── Multi-Asset Runner ──────────────────────────────────────────────────────

/**
 * Run autoresearch across multiple coin-interval pairs
 * Uses cached data files from data/fortis/
 *
 * @param {Object} opts
 * @param {string[]} opts.coins
 * @param {string[]} opts.intervals
 * @param {Object} opts.grid - Parameter grid
 * @param {Object} [opts.filter] - Trigger type filter
 * @returns {Object} { byPair, aggregate }
 */
export async function multiAssetResearch(opts) {
  const { coins, intervals, grid, filter } = opts;
  const byPair = {};
  const allResults = [];

  for (const coin of coins) {
    for (const interval of intervals) {
      const key = `${coin}-${interval}`;
      const dataPath = `data/fortis/${key}.json`;

      let candles;
      try {
        candles = await loadFromFile(dataPath);
      } catch {
        console.warn(`[${key}] No cached data at ${dataPath}, skipping`);
        continue;
      }

      if (candles.length < 50) {
        console.warn(`[${key}] Only ${candles.length} candles, skipping`);
        continue;
      }

      console.log(`\n=== ${key}: ${candles.length} candles ===`);
      const structures = detectStructures(candles);
      const results = gridSearch({ candles, structures, grid, filter, label: key });
      const analysis = analyzeResults(results);

      byPair[key] = analysis;
      allResults.push(...results.slice(0, 5).map(r => ({ ...r, pair: key })));
    }
  }

  // Cross-pair analysis: which params work everywhere?
  const crossPairBest = {};
  for (const [pair, analysis] of Object.entries(byPair)) {
    if (analysis.bestResult) {
      for (const [k, v] of Object.entries(analysis.bestResult.params)) {
        if (!crossPairBest[k]) crossPairBest[k] = {};
        const key = String(v);
        if (!crossPairBest[k][key]) crossPairBest[k][key] = { count: 0, pairs: [] };
        crossPairBest[k][key].count++;
        crossPairBest[k][key].pairs.push(pair);
      }
    }
  }

  // Find universally good params
  const universalParams = {};
  for (const [k, values] of Object.entries(crossPairBest)) {
    const sorted = Object.entries(values).sort((a, b) => b[1].count - a[1].count);
    universalParams[k] = {
      bestValue: sorted[0][0],
      agreementPct: +((sorted[0][1].count / Object.keys(byPair).length) * 100).toFixed(0),
      pairs: sorted[0][1].pairs,
    };
  }

  return {
    byPair,
    universalParams,
    topGlobal: allResults.sort((a, b) => b.totalPnl - a.totalPnl).slice(0, 10),
  };
}

// ─── CLI ─────────────────────────────────────────────────────────────────────

if (process.argv[1] && process.argv[1].endsWith('autoresearch.mjs')) {
  const mode = process.argv[2] || 'pullback'; // 'pullback' | 'all' | 'single'
  const coin = process.argv[3] || 'SOL';
  const interval = process.argv[4] || '1d';

  if (mode === 'single') {
    // Single pair, full grid
    const dataPath = `data/fortis/${coin}-${interval}.json`;
    console.log(`Loading ${dataPath}...`);
    const candles = await loadFromFile(dataPath);
    console.log(`${candles.length} candles loaded`);

    const structures = detectStructures(candles);
    const results = gridSearch({
      candles, structures,
      grid: DEFAULT_GRID,
      label: `${coin}-${interval}`,
    });

    const analysis = analyzeResults(results);
    console.log('\n=== ANALYSIS ===');
    console.log(JSON.stringify(analysis, null, 2));

    await saveToFile({
      timestamp: new Date().toISOString(),
      pair: `${coin}-${interval}`,
      mode: 'all-triggers',
      analysis,
      topResults: results.slice(0, 20),
    }, `data/fortis/autoresearch-${coin}-${interval}-all.json`);

  } else if (mode === 'pullback') {
    // Pullback-focused optimization across best pairs
    const COINS = ['BTC', 'ETH', 'SOL', 'HYPE', 'SUI', 'TAO', 'ZEC'];
    const INTERVALS = ['1h', '4h', '1d'];

    console.log('=== PULLBACK AUTORESEARCH ===');
    console.log('Goal: find params that make pullback triggers profitable');
    console.log(`Grid: ${Object.entries(PULLBACK_GRID).map(([k, v]) => `${k}(${v.length})`).join(' × ')}`);

    const result = await multiAssetResearch({
      coins: COINS,
      intervals: INTERVALS,
      grid: PULLBACK_GRID,
      filter: { triggerTypes: ['pullback_perfecto', 'pullback_largo', 'pullback_corto'] },
    });

    console.log('\n=== UNIVERSAL PARAMS ===');
    console.log(JSON.stringify(result.universalParams, null, 2));

    console.log('\n=== TOP 10 GLOBAL ===');
    for (const r of result.topGlobal) {
      console.log(`  ${r.pair}: PnL=${r.totalPnl}% WR=${r.winRate}% PF=${r.pf} n=${r.n} | rT=${r.params.rTarget} timeout=${r.params.timeoutCandles} minQ=${r.params.minQuality} zone=${r.params.zoneTolerance} lookback=${r.params.pullbackLookback}`);
    }

    await saveToFile({
      timestamp: new Date().toISOString(),
      mode: 'pullback-optimization',
      grid: PULLBACK_GRID,
      universalParams: result.universalParams,
      topGlobal: result.topGlobal,
      byPair: result.byPair,
    }, 'data/fortis/autoresearch-pullback-results.json');

    console.log('\nResults saved to data/fortis/autoresearch-pullback-results.json');

  } else if (mode === 'falso') {
    // Optimize the winning trigger
    const COINS = ['BTC', 'ETH', 'SOL', 'HYPE', 'SUI', 'TAO', 'ZEC'];
    const INTERVALS = ['1h', '4h', '1d'];

    const FALSO_GRID = {
      rTarget: [1.5, 2.0, 2.5, 3.0, 3.5],
      timeoutCandles: [30, 50, 75, 100],
      minQuality: [0.5, 0.6, 0.7, 0.8],
      zoneTolerance: [0.015, 0.02, 0.025, 0.03],
    };

    console.log('=== FALSO ROMPIMIENTO OPTIMIZATION ===');
    console.log('Goal: squeeze maximum edge from the winning trigger');

    const result = await multiAssetResearch({
      coins: COINS,
      intervals: INTERVALS,
      grid: FALSO_GRID,
      filter: { triggerTypes: ['falso_rompimiento'] },
    });

    console.log('\n=== UNIVERSAL PARAMS ===');
    console.log(JSON.stringify(result.universalParams, null, 2));

    await saveToFile({
      timestamp: new Date().toISOString(),
      mode: 'falso-rompimiento-optimization',
      grid: FALSO_GRID,
      universalParams: result.universalParams,
      topGlobal: result.topGlobal,
      byPair: result.byPair,
    }, 'data/fortis/autoresearch-falso-results.json');
  }
}
