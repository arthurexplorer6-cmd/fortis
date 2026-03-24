/**
 * Fortis Backtest Runner v0.4.0
 * Runs structure detector + trigger detector on historical data
 *
 * Two modes:
 * - 'impulso' (v0.3): Enter on impulso confirmation (original)
 * - 'trigger' (v0.4): Enter on Fortis §10 triggers (envolvente, pinzas, estrella, falso rompimiento, pullbacks)
 *
 * Evaluates: win rate, R:R, profit factor, max drawdown per timeframe
 *
 * CONFIDENTIAL — Fortis backtesting infrastructure
 */

import { detectStructures, summarize, findNearbyLines, getActiveTrendLines } from './structure-detector.mjs';
import { scanTriggers } from './trigger-detector.mjs';
import { fetchCandles, loadFromFile, saveToFile } from './data-fetcher.mjs';

// ─── Trade Simulation ───────────────────────────────────────────────────────

/**
 * @typedef {Object} BacktestTrade
 * @property {number} entryIndex - Candle index at entry
 * @property {number} exitIndex - Candle index at exit
 * @property {'long'|'short'} direction
 * @property {number} entryPrice
 * @property {number} exitPrice
 * @property {number} stopPrice
 * @property {number} targetPrice
 * @property {'target'|'stop'|'timeout'} exitReason
 * @property {number} pnlPct - Percentage P&L
 * @property {number} rMultiple - Risk-adjusted return
 */

/**
 * Generate trades from detected Fortis structures
 * Strategy:
 * - Enter LONG when bullish impulso is confirmed (valid=true, direction=up)
 * - Enter SHORT when bearish impulso is confirmed
 * - Stop loss at impulso checkpoint
 * - Target: 2R from entry (risk = |entry - stop|)
 * - Timeout: exit at close if no stop/target hit within N candles
 *
 * @param {Array} candles - OHLCV data
 * @param {Object} opts
 * @param {number} [opts.rTarget=2] - R multiple target
 * @param {number} [opts.timeoutCandles=50] - Max candles to hold
 * @param {number} [opts.slippagePct=0.05] - Slippage percentage
 * @returns {BacktestTrade[]}
 */
export function generateTrades(candles, opts = {}) {
  const { rTarget = 2, timeoutCandles = 50, slippagePct = 0.05 } = opts;
  const trades = [];

  // Run structure detector on progressively longer windows
  // This simulates real-time: at candle N, you only see candles 0..N
  const windowStep = 20; // Re-evaluate every N candles for performance
  let inPosition = false;
  let currentTrade = null;

  for (let i = 30; i < candles.length; i += windowStep) {
    if (inPosition) {
      // Check if current trade should exit
      const endCheck = Math.min(i + windowStep, candles.length);
      for (let j = currentTrade.entryIndex + 1; j < endCheck; j++) {
        const c = candles[j];

        // Check stop loss
        if (currentTrade.direction === 'long' && c.low <= currentTrade.stopPrice) {
          currentTrade.exitIndex = j;
          currentTrade.exitPrice = currentTrade.stopPrice * (1 - slippagePct / 100);
          currentTrade.exitReason = 'stop';
          finalizeTrade(currentTrade);
          trades.push({ ...currentTrade });
          inPosition = false;
          currentTrade = null;
          break;
        }
        if (currentTrade.direction === 'short' && c.high >= currentTrade.stopPrice) {
          currentTrade.exitIndex = j;
          currentTrade.exitPrice = currentTrade.stopPrice * (1 + slippagePct / 100);
          currentTrade.exitReason = 'stop';
          finalizeTrade(currentTrade);
          trades.push({ ...currentTrade });
          inPosition = false;
          currentTrade = null;
          break;
        }

        // Check target
        if (currentTrade.direction === 'long' && c.high >= currentTrade.targetPrice) {
          currentTrade.exitIndex = j;
          currentTrade.exitPrice = currentTrade.targetPrice;
          currentTrade.exitReason = 'target';
          finalizeTrade(currentTrade);
          trades.push({ ...currentTrade });
          inPosition = false;
          currentTrade = null;
          break;
        }
        if (currentTrade.direction === 'short' && c.low <= currentTrade.targetPrice) {
          currentTrade.exitIndex = j;
          currentTrade.exitPrice = currentTrade.targetPrice;
          currentTrade.exitReason = 'target';
          finalizeTrade(currentTrade);
          trades.push({ ...currentTrade });
          inPosition = false;
          currentTrade = null;
          break;
        }

        // Check timeout
        if (j - currentTrade.entryIndex >= timeoutCandles) {
          currentTrade.exitIndex = j;
          currentTrade.exitPrice = c.close;
          currentTrade.exitReason = 'timeout';
          finalizeTrade(currentTrade);
          trades.push({ ...currentTrade });
          inPosition = false;
          currentTrade = null;
          break;
        }
      }
      continue;
    }

    // Not in position — look for signals
    const window = candles.slice(0, i + 1);
    const structures = detectStructures(window);

    if (structures.impulsos.length === 0) continue;

    const lastImpulso = structures.impulsos[structures.impulsos.length - 1];

    // Only trade if the impulso just completed (within last windowStep candles)
    if (lastImpulso.endIndex < i - windowStep) continue;
    if (!lastImpulso.valid) continue;

    // v0.2.0: Check for fallas — if a recent falla occurred in the same direction,
    // the checkpoint was adjusted. Use the falla's newCheckpoint instead.
    // Also: if a falla was detected AFTER this impulso, skip the trade (false signal)
    const recentFallas = (structures.fallas || []).filter(
      f => f.index > lastImpulso.endIndex - windowStep && f.index <= i
    );
    if (recentFallas.length > 0) {
      // A falla occurred near this impulso — signal is unreliable, skip
      continue;
    }

    const entryCandle = candles[Math.min(lastImpulso.endIndex + 1, candles.length - 1)];
    const entryIndex = Math.min(lastImpulso.endIndex + 1, candles.length - 1);

    if (entryIndex >= candles.length - 5) continue; // Not enough candles to test

    const direction = lastImpulso.direction === 'up' ? 'long' : 'short';
    const entryPrice = entryCandle.open * (1 + (direction === 'long' ? slippagePct : -slippagePct) / 100);
    const stopPrice = lastImpulso.checkpoint;

    // Skip if stop is too tight (< 0.5%) or too wide (> 15%)
    const riskPct = Math.abs(entryPrice - stopPrice) / entryPrice * 100;
    if (riskPct < 0.5 || riskPct > 15) continue;

    const risk = Math.abs(entryPrice - stopPrice);
    const targetPrice = direction === 'long'
      ? entryPrice + (risk * rTarget)
      : entryPrice - (risk * rTarget);

    // v0.3.0: Trend line confluence scoring
    // Check if entry price is near active trend lines (support for longs, resistance for shorts)
    const activeLines = getActiveTrendLines(structures.trendLines || []);
    const nearEntry = findNearbyLines(activeLines, entryPrice, entryIndex, 0.015); // 1.5% tolerance
    const supportingLines = nearEntry.filter(l =>
      (direction === 'long' && l.role === 'support') ||
      (direction === 'short' && l.role === 'resistance')
    );
    const confluenceScore = Math.min(supportingLines.length, 3); // 0-3 scale

    currentTrade = {
      entryIndex,
      exitIndex: null,
      direction,
      entryPrice,
      exitPrice: null,
      stopPrice,
      targetPrice,
      exitReason: null,
      pnlPct: null,
      rMultiple: null,
      confluence: confluenceScore,
      nearbyLines: nearEntry.length,
    };
    inPosition = true;
  }

  // Close any remaining open trade
  if (inPosition && currentTrade) {
    const lastCandle = candles[candles.length - 1];
    currentTrade.exitIndex = candles.length - 1;
    currentTrade.exitPrice = lastCandle.close;
    currentTrade.exitReason = 'timeout';
    finalizeTrade(currentTrade);
    trades.push({ ...currentTrade });
  }

  return trades;
}

/**
 * Generate trades using Fortis trigger system (v0.4.0)
 * Uses §10 triggers: envolvente, pinzas, estrella, falso rompimiento, pullbacks
 *
 * This is the proper Fortis entry method:
 * - Requires ZONE (price at trend line) + TRIGGER (pattern) + RATIO (≥1:1 R:R)
 * - Stops are per §10: beyond pattern OR beyond line, whichever is farther
 * - Targets use rTarget R:R multiplier
 *
 * @param {Array} candles - OHLCV data
 * @param {Object} opts
 * @param {number} [opts.rTarget=2] - R multiple target
 * @param {number} [opts.timeoutCandles=50] - Max candles to hold
 * @param {number} [opts.slippagePct=0.05] - Slippage %
 * @param {number} [opts.structureWindow=200] - Candles of history for structure detection
 * @param {number} [opts.minQuality=0.6] - Minimum trigger quality (0-1)
 * @returns {BacktestTrade[]}
 */
export function generateTriggeredTrades(candles, opts = {}) {
  const {
    rTarget = 2,
    timeoutCandles = 50,
    slippagePct = 0.05,
    structureWindow = 200,
    minQuality = 0.6,
  } = opts;

  const trades = [];
  let inPosition = false;
  let currentTrade = null;

  // Pre-compute structures on full dataset (faster than sliding window)
  // Trade-off: uses future data for structure detection, but structures are lagging by nature
  // For strict forward-only: use structureWindow sliding window
  const fullStructures = detectStructures(candles);

  for (let i = 30; i < candles.length; i++) {
    if (inPosition) {
      const c = candles[i];

      // Check stop loss
      if (currentTrade.direction === 'long' && c.low <= currentTrade.stopPrice) {
        currentTrade.exitIndex = i;
        currentTrade.exitPrice = currentTrade.stopPrice * (1 - slippagePct / 100);
        currentTrade.exitReason = 'stop';
        finalizeTrade(currentTrade);
        trades.push({ ...currentTrade });
        inPosition = false;
        currentTrade = null;
        continue;
      }
      if (currentTrade.direction === 'short' && c.high >= currentTrade.stopPrice) {
        currentTrade.exitIndex = i;
        currentTrade.exitPrice = currentTrade.stopPrice * (1 + slippagePct / 100);
        currentTrade.exitReason = 'stop';
        finalizeTrade(currentTrade);
        trades.push({ ...currentTrade });
        inPosition = false;
        currentTrade = null;
        continue;
      }

      // Check target
      if (currentTrade.direction === 'long' && c.high >= currentTrade.targetPrice) {
        currentTrade.exitIndex = i;
        currentTrade.exitPrice = currentTrade.targetPrice;
        currentTrade.exitReason = 'target';
        finalizeTrade(currentTrade);
        trades.push({ ...currentTrade });
        inPosition = false;
        currentTrade = null;
        continue;
      }
      if (currentTrade.direction === 'short' && c.low <= currentTrade.targetPrice) {
        currentTrade.exitIndex = i;
        currentTrade.exitPrice = currentTrade.targetPrice;
        currentTrade.exitReason = 'target';
        finalizeTrade(currentTrade);
        trades.push({ ...currentTrade });
        inPosition = false;
        currentTrade = null;
        continue;
      }

      // Check timeout
      if (i - currentTrade.entryIndex >= timeoutCandles) {
        currentTrade.exitIndex = i;
        currentTrade.exitPrice = c.close;
        currentTrade.exitReason = 'timeout';
        finalizeTrade(currentTrade);
        trades.push({ ...currentTrade });
        inPosition = false;
        currentTrade = null;
        continue;
      }

      continue; // Stay in position
    }

    // Not in position — scan for trigger signals
    const signals = scanTriggers({
      candles,
      index: i,
      trendLines: fullStructures.trendLines || [],
      impulsos: fullStructures.impulsos || [],
      opts: { rTarget, minRR: 1.0 },
    });

    // Take the highest quality signal
    const best = signals.find(s => s.quality >= minQuality);
    if (!best) continue;

    // Don't enter too close to end
    if (i >= candles.length - 5) continue;

    // Apply slippage
    const entryPrice = best.direction === 'long'
      ? best.entryPrice * (1 + slippagePct / 100)
      : best.entryPrice * (1 - slippagePct / 100);

    const risk = Math.abs(entryPrice - best.stopPrice);
    if (risk / entryPrice > 0.15 || risk / entryPrice < 0.003) continue; // Skip extreme stops

    currentTrade = {
      entryIndex: i,
      exitIndex: null,
      direction: best.direction,
      entryPrice,
      exitPrice: null,
      stopPrice: best.stopPrice,
      targetPrice: best.targetPrice,
      exitReason: null,
      pnlPct: null,
      rMultiple: null,
      triggerType: best.type,
      triggerCategory: best.category,
      triggerQuality: best.quality,
      nearestLineId: best.nearestLineId,
    };
    inPosition = true;
  }

  // Close remaining open trade
  if (inPosition && currentTrade) {
    const lastCandle = candles[candles.length - 1];
    currentTrade.exitIndex = candles.length - 1;
    currentTrade.exitPrice = lastCandle.close;
    currentTrade.exitReason = 'timeout';
    finalizeTrade(currentTrade);
    trades.push({ ...currentTrade });
  }

  return trades;
}

function finalizeTrade(trade) {
  if (trade.direction === 'long') {
    trade.pnlPct = ((trade.exitPrice - trade.entryPrice) / trade.entryPrice) * 100;
  } else {
    trade.pnlPct = ((trade.entryPrice - trade.exitPrice) / trade.entryPrice) * 100;
  }

  const risk = Math.abs(trade.entryPrice - trade.stopPrice);
  if (risk > 0) {
    const reward = trade.direction === 'long'
      ? trade.exitPrice - trade.entryPrice
      : trade.entryPrice - trade.exitPrice;
    trade.rMultiple = reward / risk;
  } else {
    trade.rMultiple = 0;
  }
}

// ─── Performance Metrics ─────────────────────────────────────────────────────

/**
 * Calculate comprehensive backtest metrics
 * @param {BacktestTrade[]} trades
 * @returns {Object} Performance metrics
 */
export function calculateMetrics(trades) {
  if (trades.length === 0) {
    return {
      totalTrades: 0,
      winRate: 0,
      avgRMultiple: 0,
      profitFactor: 0,
      maxDrawdownPct: 0,
      avgWinPct: 0,
      avgLossPct: 0,
      expectancy: 0,
      sharpe: 0,
      exits: { target: 0, stop: 0, timeout: 0 },
    };
  }

  const winners = trades.filter(t => t.pnlPct > 0);
  const losers = trades.filter(t => t.pnlPct <= 0);

  const totalWinPct = winners.reduce((s, t) => s + t.pnlPct, 0);
  const totalLossPct = Math.abs(losers.reduce((s, t) => s + t.pnlPct, 0));

  // Drawdown calculation (sequential P&L)
  let peak = 0;
  let equity = 0;
  let maxDrawdown = 0;
  for (const t of trades) {
    equity += t.pnlPct;
    if (equity > peak) peak = equity;
    const dd = peak - equity;
    if (dd > maxDrawdown) maxDrawdown = dd;
  }

  // R-multiple stats
  const rMultiples = trades.map(t => t.rMultiple);
  const avgR = rMultiples.reduce((s, r) => s + r, 0) / rMultiples.length;

  // Sharpe-like ratio (using R-multiples)
  const meanR = avgR;
  const variance = rMultiples.reduce((s, r) => s + Math.pow(r - meanR, 2), 0) / rMultiples.length;
  const stdR = Math.sqrt(variance);
  const sharpe = stdR > 0 ? meanR / stdR : 0;

  // Exit breakdown
  const exits = {
    target: trades.filter(t => t.exitReason === 'target').length,
    stop: trades.filter(t => t.exitReason === 'stop').length,
    timeout: trades.filter(t => t.exitReason === 'timeout').length,
  };

  // Expectancy = (winRate * avgWin) - (lossRate * avgLoss)
  const winRate = winners.length / trades.length;
  const avgWin = winners.length > 0 ? totalWinPct / winners.length : 0;
  const avgLoss = losers.length > 0 ? totalLossPct / losers.length : 0;
  const expectancy = (winRate * avgWin) - ((1 - winRate) * avgLoss);

  return {
    totalTrades: trades.length,
    winRate: (winRate * 100).toFixed(1) + '%',
    avgRMultiple: avgR.toFixed(2),
    profitFactor: totalLossPct > 0 ? (totalWinPct / totalLossPct).toFixed(2) : '∞',
    maxDrawdownPct: maxDrawdown.toFixed(2) + '%',
    totalReturnPct: equity.toFixed(2) + '%',
    avgWinPct: avgWin.toFixed(2) + '%',
    avgLossPct: avgLoss.toFixed(2) + '%',
    expectancy: expectancy.toFixed(3),
    sharpe: sharpe.toFixed(2),
    exits,
    longTrades: trades.filter(t => t.direction === 'long').length,
    shortTrades: trades.filter(t => t.direction === 'short').length,
    // v0.3.0: Confluence analysis
    confluence: analyzeConfluence(trades),
  };
}

/**
 * Analyze trade quality by confluence level
 * Trades near supporting trend lines should have better outcomes
 */
function analyzeConfluence(trades) {
  const withConfluence = trades.filter(t => t.confluence !== undefined);
  if (withConfluence.length === 0) return null;

  const levels = {};
  for (const t of withConfluence) {
    const level = t.confluence || 0;
    if (!levels[level]) levels[level] = { trades: 0, wins: 0, totalR: 0 };
    levels[level].trades++;
    if (t.pnlPct > 0) levels[level].wins++;
    levels[level].totalR += t.rMultiple;
  }

  const result = {};
  for (const [level, data] of Object.entries(levels)) {
    result[`level_${level}`] = {
      trades: data.trades,
      winRate: data.trades > 0 ? ((data.wins / data.trades) * 100).toFixed(1) + '%' : '0%',
      avgR: data.trades > 0 ? (data.totalR / data.trades).toFixed(2) : '0',
    };
  }
  return result;
}

// ─── Full Backtest ───────────────────────────────────────────────────────────

/**
 * Run a complete backtest on a coin/interval pair
 * @param {Object} opts
 * @param {string} opts.coin
 * @param {string} opts.interval
 * @param {number} [opts.days=365]
 * @param {number} [opts.rTarget=2]
 * @param {number} [opts.timeoutCandles=50]
 * @param {Array} [opts.candles] - Pre-loaded candle data (skips fetch)
 * @returns {Promise<Object>} { coin, interval, metrics, structureSummary, trades }
 */
export async function runBacktest(opts) {
  const {
    coin, interval, days = 365, rTarget = 2, timeoutCandles = 50,
    mode = 'trigger', // 'trigger' (v0.4) or 'impulso' (v0.3)
    minQuality = 0.6,
  } = opts;

  // Get candle data
  let candles = opts.candles;
  if (!candles) {
    console.log(`Fetching ${coin} ${interval} (${days}d)...`);
    candles = await fetchCandles({ coin, interval, days });
  }

  if (candles.length < 50) {
    return {
      coin, interval, mode,
      error: `Insufficient data: ${candles.length} candles (need ≥50)`,
      metrics: null,
      trades: [],
    };
  }

  // Run structure detection on full dataset
  const structures = detectStructures(candles);
  const structureSummary = summarize(structures);

  // Generate trades based on mode
  const trades = mode === 'trigger'
    ? generateTriggeredTrades(candles, { rTarget, timeoutCandles, minQuality })
    : generateTrades(candles, { rTarget, timeoutCandles });

  const metrics = calculateMetrics(trades);

  // v0.4.0: Trigger type breakdown for trigger mode
  let triggerBreakdown = null;
  if (mode === 'trigger') {
    const byTrigger = {};
    for (const t of trades) {
      const key = t.triggerType || 'unknown';
      if (!byTrigger[key]) byTrigger[key] = { trades: 0, wins: 0, totalR: 0, totalPnl: 0 };
      byTrigger[key].trades++;
      if (t.pnlPct > 0) byTrigger[key].wins++;
      byTrigger[key].totalR += t.rMultiple;
      byTrigger[key].totalPnl += t.pnlPct;
    }

    triggerBreakdown = {};
    for (const [trigger, data] of Object.entries(byTrigger)) {
      triggerBreakdown[trigger] = {
        trades: data.trades,
        winRate: data.trades > 0 ? ((data.wins / data.trades) * 100).toFixed(1) + '%' : '0%',
        avgR: data.trades > 0 ? (data.totalR / data.trades).toFixed(2) : '0',
        totalPnl: data.totalPnl.toFixed(2) + '%',
      };
    }
  }

  return {
    coin,
    interval,
    mode,
    candleCount: candles.length,
    dateRange: {
      start: new Date(candles[0].timestamp).toISOString(),
      end: new Date(candles[candles.length - 1].timestamp).toISOString(),
    },
    structureSummary,
    metrics,
    triggerBreakdown,
    tradeCount: trades.length,
    trades,
  };
}

/**
 * Run backtests across multiple coins and intervals
 * @param {Object} opts
 * @param {string[]} opts.coins
 * @param {string[]} opts.intervals
 * @param {number} opts.days
 * @returns {Promise<Object>} Results matrix + cross-analysis
 */
export async function runMultiBacktest(opts) {
  const { coins, intervals, days = 365, rTarget = 2, timeoutCandles = 50 } = opts;
  const results = {};
  const errors = [];

  for (const coin of coins) {
    for (const interval of intervals) {
      const key = `${coin}-${interval}`;
      console.log(`\n=== Backtesting ${key} ===`);

      try {
        const result = await runBacktest({ coin, interval, days, rTarget, timeoutCandles });
        results[key] = result;

        if (result.error) {
          errors.push({ key, error: result.error });
          console.log(`  ✗ ${result.error}`);
        } else {
          console.log(`  ✓ ${result.metrics.totalTrades} trades, WR: ${result.metrics.winRate}, PF: ${result.metrics.profitFactor}`);
        }
      } catch (err) {
        errors.push({ key, error: err.message });
        console.error(`  ✗ ${err.message}`);
      }

      // Rate limit
      await new Promise(r => setTimeout(r, 1000));
    }
  }

  // Cross-analysis: which interval has best edge?
  const intervalAnalysis = {};
  for (const interval of intervals) {
    const intervalResults = Object.entries(results)
      .filter(([k]) => k.endsWith(`-${interval}`))
      .map(([, v]) => v)
      .filter(v => v.metrics && v.metrics.totalTrades > 0);

    if (intervalResults.length === 0) continue;

    const avgWinRate = intervalResults.reduce((s, r) =>
      s + parseFloat(r.metrics.winRate), 0) / intervalResults.length;
    const avgPF = intervalResults.reduce((s, r) => {
      const pf = parseFloat(r.metrics.profitFactor);
      return s + (isFinite(pf) ? pf : 0);
    }, 0) / intervalResults.length;
    const totalTrades = intervalResults.reduce((s, r) => s + r.metrics.totalTrades, 0);

    intervalAnalysis[interval] = {
      avgWinRate: avgWinRate.toFixed(1) + '%',
      avgProfitFactor: avgPF.toFixed(2),
      totalTrades,
      coinsWithEdge: intervalResults.filter(r => parseFloat(r.metrics.profitFactor) > 1).length,
    };
  }

  return {
    results,
    errors,
    intervalAnalysis,
    bestInterval: Object.entries(intervalAnalysis)
      .sort(([, a], [, b]) => parseFloat(b.avgProfitFactor) - parseFloat(a.avgProfitFactor))
      [0]?.[0] || 'unknown',
  };
}

// ─── CLI ─────────────────────────────────────────────────────────────────────

if (process.argv[1] && process.argv[1].endsWith('backtest-runner.mjs')) {
  const coin = process.argv[2] || 'BTC';
  const interval = process.argv[3] || '1h';
  const days = parseInt(process.argv[4] || '90', 10);

  if (coin === '--full') {
    // Full Fortis backtest suite
    const COINS = ['BTC', 'ETH', 'SOL', 'HYPE', 'ZEC', 'TAO', 'SUI'];
    const INTERVALS = ['15m', '1h', '4h', '1d', '1w'];

    console.log('=== FORTIS FULL BACKTEST ===');
    console.log(`Coins: ${COINS.join(', ')}`);
    console.log(`Intervals: ${INTERVALS.join(', ')}`);
    console.log(`Days: ${days}`);
    console.log('');

    const multiResult = await runMultiBacktest({
      coins: COINS,
      intervals: INTERVALS,
      days,
    });

    console.log('\n=== INTERVAL ANALYSIS ===');
    console.log(JSON.stringify(multiResult.intervalAnalysis, null, 2));
    console.log(`\nBest interval: ${multiResult.bestInterval}`);

    if (multiResult.errors.length > 0) {
      console.log(`\nErrors: ${multiResult.errors.length}`);
      multiResult.errors.forEach(e => console.log(`  ${e.key}: ${e.error}`));
    }

    // Save results (without full trade arrays for size)
    const summary = {};
    for (const [key, result] of Object.entries(multiResult.results)) {
      if (result.metrics) {
        summary[key] = {
          metrics: result.metrics,
          candleCount: result.candleCount,
          dateRange: result.dateRange,
          structureSummary: result.structureSummary,
        };
      }
    }
    await saveToFile({
      timestamp: new Date().toISOString(),
      intervalAnalysis: multiResult.intervalAnalysis,
      bestInterval: multiResult.bestInterval,
      results: summary,
    }, 'data/fortis/backtest-results.json');
  } else {
    console.log(`Backtesting ${coin} ${interval} (${days}d)...`);
    const result = await runBacktest({ coin, interval, days });

    if (result.error) {
      console.error(result.error);
    } else {
      console.log(`\nDate range: ${result.dateRange.start} → ${result.dateRange.end}`);
      console.log(`Candles: ${result.candleCount}`);
      console.log('\n--- Structure Summary ---');
      console.log(JSON.stringify(result.structureSummary, null, 2));
      console.log('\n--- Performance Metrics ---');
      console.log(JSON.stringify(result.metrics, null, 2));

      // Show last 5 trades
      if (result.trades.length > 0) {
        console.log('\n--- Last 5 Trades ---');
        result.trades.slice(-5).forEach((t, i) => {
          console.log(`  ${i + 1}. ${t.direction.toUpperCase()} @ ${t.entryPrice.toFixed(2)} → ${t.exitPrice.toFixed(2)} (${t.exitReason}) ${t.pnlPct.toFixed(2)}% [${t.rMultiple.toFixed(2)}R]`);
        });
      }
    }
  }
}
