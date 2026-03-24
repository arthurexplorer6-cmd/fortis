/**
 * Fortis Optimized Backtest v2.1.0
 * Combines autoresearch-optimized params + convergence filter + multi-frame + ATR floors
 *
 * v2.1.0 changes:
 *   - ATR stop floor: enforces min stop distance per timeframe (matching signal-monitor)
 *   - Trailing from entry: structure-based trailing starts immediately, not after partial exit
 *   - Multi-frame backtest: runMultiFrameBacktest() gates signals by higher-frame bias
 *   - Timeframe-specific blocked triggers (pullback_perfecto/corto blocked on 4h)
 *
 * v2.0.0 changes:
 *   - Partial exits: 50% at target per Fortis §13, remainder trails to R:R×1.5 or timeout
 *   - Commissions: configurable round-trip fee (default 0.04% = Hyperliquid taker×2)
 *   - Trailing stop by checkpoint: structure-based trailing during trade lifetime
 *
 * CONFIDENTIAL — Fortis backtesting infrastructure
 */

import { detectStructures, getActiveTrendLines } from './structure-detector.mjs';
import { scanTriggers } from './trigger-detector.mjs';
import { scoreConvergenceSync } from './convergence-scorer.mjs';
import { loadFromFile, saveToFile } from './data-fetcher.mjs';

// ─── Optimal Parameters (from autoresearch grid search) ──────────────────────

const OPTIMAL_PARAMS = {
  // Falso rompimiento — THE edge
  falso_rompimiento: {
    rTarget: 3.5,
    timeoutCandles: 30,
    minQuality: 0.7,
    zoneTolerance: 0.015,
    slippagePct: 0.05,
  },
  // Envolvente — secondary edge
  envolvente: {
    rTarget: 3.0,
    timeoutCandles: 30,
    minQuality: 0.6,
    zoneTolerance: 0.015,
    slippagePct: 0.05,
  },
  // Pinzas — works on 4h
  pinzas: {
    rTarget: 3.0,
    timeoutCandles: 50,
    minQuality: 0.6,
    zoneTolerance: 0.015,
    slippagePct: 0.05,
  },
  // Pullbacks — optimized params from grid search
  pullback_perfecto: {
    rTarget: 3.0,
    timeoutCandles: 30,
    minQuality: 0.5,
    zoneTolerance: 0.015,
    pullbackLookback: 20,
    slippagePct: 0.05,
  },
  pullback_largo: {
    rTarget: 3.0,
    timeoutCandles: 75,
    minQuality: 0.5,
    zoneTolerance: 0.015,
    pullbackLookback: 20,
    slippagePct: 0.05,
  },
  pullback_corto: {
    rTarget: 3.0,
    timeoutCandles: 30,
    minQuality: 0.5,
    zoneTolerance: 0.015,
    pullbackLookback: 8,
    slippagePct: 0.05,
  },
  // Estrella — generally weak, high convergence required
  estrella: {
    rTarget: 3.0,
    timeoutCandles: 50,
    minQuality: 0.7,
    zoneTolerance: 0.015,
    slippagePct: 0.05,
  },
};

// ─── v2 Simulation Config ────────────────────────────────────────────────────
const SIM_CONFIG = {
  // Commission: round-trip fee as percentage (taker 0.025% × 2 sides = 0.05%, with rebates ~0.04%)
  commissionPct: 0.04,
  // Partial exit: % of position to close at target (Fortis §13: "al menos 50%")
  partialExitPct: 0.50,
  // After partial exit, trail remainder target to R:R × this multiplier of original
  remainderTargetMultiplier: 1.5,
  // After partial exit, move stop to breakeven (entry price)
  moveStopToBreakevenOnPartial: true,
};

// ─── ATR Stop Floor (must match signal-monitor.mjs) ─────────────────────────
// Derived from paper trading: structural stops are often too tight for crypto noise.
// These floors ensure stops have enough room to survive normal volatility.
// v2.2: Calibrated ATR floors per timeframe
// 4h crypto needs MUCH tighter floors than 1d — structural stops are already reasonable.
// 2.5x/3.5% destroys ZEC/TAO profitability. 1.0x/1.5% is the sweet spot.
const ATR_STOP_FLOOR = {
  '15m': 1.5,
  '1h': 1.5,
  '4h': 1.0,    // Was 2.5 — dropped based on sweep test across 5 coins
  '1d': 2.0,
  '1w': 2.5,
};
const MIN_STOP_PCT_BY_FRAME = {
  '15m': 1.0,
  '1h': 1.5,
  '4h': 1.5,    // Was 3.5% — way too wide for volatile altcoins on 4h
  '1d': 3.5,
  '1w': 5.0,
};

// Triggers that are proven value destroyers per timeframe
const BLOCKED_TRIGGERS_BY_FRAME = {
  '4h': ['pullback_perfecto', 'pullback_corto'],
  '1h': ['pullback_perfecto', 'pullback_corto', 'estrella'],
  '15m': ['pullback_perfecto', 'pullback_corto', 'estrella'],
};

/**
 * Calculate ATR for a slice of candles ending at index.
 */
function calculateATR(candles, index, period = 14) {
  const start = Math.max(1, index - period + 1);
  let sum = 0, count = 0;
  for (let i = start; i <= index; i++) {
    const c = candles[i];
    const p = candles[i - 1];
    if (!c || !p) continue;
    sum += Math.max(c.high - c.low, Math.abs(c.high - p.close), Math.abs(c.low - p.close));
    count++;
  }
  return count > 0 ? sum / count : 0;
}

/**
 * Apply ATR floor to a stop price. If the structural stop is too tight,
 * widen it to the ATR floor while keeping the direction correct.
 */
function applyATRFloor(entryPrice, structuralStop, direction, atr, interval, overrides = {}) {
  const multiplier = overrides.atrFloorMult ?? ATR_STOP_FLOOR[interval] ?? 2.0;
  const atrFloor = atr * multiplier;
  const MIN_STOP_PCT = overrides.minStopPct ?? MIN_STOP_PCT_BY_FRAME[interval] ?? 3.5;
  const pctFloor = entryPrice * (MIN_STOP_PCT / 100);
  const minDist = Math.max(atrFloor, pctFloor);

  const currentDist = Math.abs(entryPrice - structuralStop);
  if (currentDist >= minDist) return structuralStop; // Already wide enough

  // Widen stop
  return direction === 'long'
    ? entryPrice - minDist
    : entryPrice + minDist;
}

// Strategy tiers: which triggers to use at which convergence levels
const STRATEGY_TIERS = {
  // Tier 1: Always trade (proven edge)
  tier1: ['falso_rompimiento'],
  // Tier 2: Trade with convergence >= 2
  tier2: ['envolvente', 'pinzas'],
  // Tier 3: Trade only with convergence >= 3
  tier3: ['pullback_perfecto', 'pullback_largo', 'pullback_corto', 'estrella'],
};

// ─── Convergence-Gated Backtest ─────────────────────────────────────────────

/**
 * Run optimized backtest with per-trigger params and convergence gating
 *
 * @param {Array} candles - OHLCV data
 * @param {Object} opts
 * @param {number} [opts.minConvergenceTier1=0] - Min convergence for tier 1 triggers
 * @param {number} [opts.minConvergenceTier2=2] - Min convergence for tier 2 triggers
 * @param {number} [opts.minConvergenceTier3=3] - Min convergence for tier 3 triggers
 * @param {boolean} [opts.trackConvergence=true] - Include convergence data in trades
 * @param {boolean} [opts.allowShorts=true] - Allow short positions (disable for non-daily frames)
 * @returns {Object} Full backtest result
 */
export function runOptimizedBacktest(candles, opts = {}) {
  const {
    minConvergenceTier1 = 0,
    minConvergenceTier2 = 2,
    minConvergenceTier3 = 3,
    trackConvergence = true,
    allowShorts = true,
    entryFrame = null,        // If set, applies ATR stop floor for this frame
    blockedTriggers = [],     // Additional triggers to block (e.g. ['pullback_perfecto'])
  } = opts;

  const structures = detectStructures(candles);
  const trendLines = structures.trendLines || [];
  const trades = [];
  let inPosition = false;
  let currentTrade = null;

  // v2: Build checkpoint timeline for structural trailing
  const checkpointTimeline = (structures.checkpoints || [])
    .sort((a, b) => a.index - b.index);

  for (let i = 30; i < candles.length; i++) {
    if (inPosition) {
      const c = candles[i];
      const t = currentTrade;
      const slippage = t.params.slippagePct / 100;

      // v2.1: Trail stop by checkpoint (§14) — ALWAYS, from entry
      // §14: "NUNCA usar trailing stop automático (porcentaje). Trail por estructura."
      // Previously only trailed after partial exit — this caused 4h to lose trades
      // that moved 1.5R in favor then reversed back to entry stop.
      {
        const newStop = findTrailingCheckpoint(t, checkpointTimeline, i);
        if (newStop !== null) {
          t.stopPrice = newStop;
          t.trailedByCheckpoint = true;
        }
      }

      // Stop loss (check first — priority)
      if (t.direction === 'long' && c.low <= t.stopPrice) {
        const fillPrice = t.stopPrice * (1 - slippage);
        closeTrade(t, i, fillPrice, t.partialExited ? 'stop_remainder' : 'stop');
        trades.push({ ...t });
        inPosition = false;
        currentTrade = null;
        continue;
      }
      if (t.direction === 'short' && c.high >= t.stopPrice) {
        const fillPrice = t.stopPrice * (1 + slippage);
        closeTrade(t, i, fillPrice, t.partialExited ? 'stop_remainder' : 'stop');
        trades.push({ ...t });
        inPosition = false;
        currentTrade = null;
        continue;
      }

      // v2: PARTIAL EXIT at target — Fortis §13: "al menos 50% al llegar al target"
      if (!t.partialExited) {
        const hitTarget = t.direction === 'long'
          ? c.high >= t.targetPrice
          : c.low <= t.targetPrice;

        if (hitTarget) {
          // Close 50% at target
          t.partialExited = true;
          t.partialExitIndex = i;
          t.partialExitPrice = t.targetPrice;
          t.partialPnlPct = t.direction === 'long'
            ? ((t.targetPrice - t.entryPrice) / t.entryPrice) * 100
            : ((t.entryPrice - t.targetPrice) / t.entryPrice) * 100;

          // Move stop to breakeven for remainder
          if (SIM_CONFIG.moveStopToBreakevenOnPartial) {
            t.stopPrice = t.entryPrice;
          }

          // Set extended target for remainder
          const risk = Math.abs(t.entryPrice - t.originalStop);
          t.targetPrice = t.direction === 'long'
            ? t.entryPrice + risk * t.params.rTarget * SIM_CONFIG.remainderTargetMultiplier
            : t.entryPrice - risk * t.params.rTarget * SIM_CONFIG.remainderTargetMultiplier;
          continue;
        }
      } else {
        // Already partially exited — check extended target for remainder
        const hitExtendedTarget = t.direction === 'long'
          ? c.high >= t.targetPrice
          : c.low <= t.targetPrice;

        if (hitExtendedTarget) {
          closeTrade(t, i, t.targetPrice, 'target_remainder');
          trades.push({ ...t });
          inPosition = false;
          currentTrade = null;
          continue;
        }
      }

      // Timeout
      if (i - t.entryIndex >= t.params.timeoutCandles) {
        closeTrade(t, i, c.close, t.partialExited ? 'timeout_remainder' : 'timeout');
        trades.push({ ...t });
        inPosition = false;
        currentTrade = null;
        continue;
      }
      continue;
    }

    // Scan all triggers with loose params first
    const signals = scanTriggers({
      candles,
      index: i,
      trendLines: trendLines,
      impulsos: structures.impulsos || [],
      opts: { rTarget: 3.5, minRR: 1.0, zoneTolerance: 0.015, pullbackLookback: 20 },
    });

    if (signals.length === 0) continue;

    // Evaluate each signal: apply per-trigger params + convergence gate
    let bestSignal = null;
    let bestConvergence = null;
    let bestParams = null;

    // v2.2: Combine frame-specific and custom blocked triggers
    const frameBlocked = entryFrame ? (BLOCKED_TRIGGERS_BY_FRAME[entryFrame] || []) : [];
    const allBlocked = new Set([...frameBlocked, ...blockedTriggers]);

    for (const sig of signals) {
      const trigType = sig.type;
      const params = OPTIMAL_PARAMS[trigType];
      if (!params) continue;
      if (allBlocked.has(trigType)) continue; // Blocked trigger

      // Direction filter: shorts only allowed if enabled
      if (!allowShorts && sig.direction === 'short') continue;

      // Quality filter
      if (sig.quality < params.minQuality) continue;

      // Determine tier and min convergence
      let minConv;
      if (STRATEGY_TIERS.tier1.includes(trigType)) minConv = minConvergenceTier1;
      else if (STRATEGY_TIERS.tier2.includes(trigType)) minConv = minConvergenceTier2;
      else if (STRATEGY_TIERS.tier3.includes(trigType)) minConv = minConvergenceTier3;
      else continue;

      // Score convergence
      const conv = trackConvergence
        ? scoreConvergenceSync({ signal: sig, candles, structures, trendLines })
        : { score: 5 }; // Skip if not tracking

      if (conv.score < minConv) continue;

      // Risk sanity check
      const risk = Math.abs(sig.entryPrice - sig.stopPrice) / sig.entryPrice;
      if (risk > 0.15 || risk < 0.003) continue;

      // Prefer higher convergence, then higher quality
      if (!bestSignal || conv.score > (bestConvergence?.score || 0)
          || (conv.score === (bestConvergence?.score || 0) && sig.quality > bestSignal.quality)) {
        bestSignal = sig;
        bestConvergence = conv;
        bestParams = params;
      }
    }

    if (!bestSignal || i >= candles.length - 5) continue;

    const slippage = bestParams.slippagePct / 100;
    const entryPrice = bestSignal.direction === 'long'
      ? bestSignal.entryPrice * (1 + slippage)
      : bestSignal.entryPrice * (1 - slippage);

    // v2.2: Optionally apply ATR stop floor
    let effectiveStop = bestSignal.stopPrice;
    let atrFloorApplied = false;
    if (entryFrame) {
      const atr = calculateATR(candles, i);
      effectiveStop = applyATRFloor(entryPrice, bestSignal.stopPrice, bestSignal.direction, atr, entryFrame);
      atrFloorApplied = effectiveStop !== bestSignal.stopPrice;
    }

    // Calculate target using per-trigger R:R
    const risk = Math.abs(entryPrice - effectiveStop);
    const targetPrice = bestSignal.direction === 'long'
      ? entryPrice + risk * bestParams.rTarget
      : entryPrice - risk * bestParams.rTarget;

    // Skip if risk is too large after floor
    if (risk / entryPrice > 0.15) continue;

    currentTrade = {
      entryIndex: i,
      direction: bestSignal.direction,
      entryPrice,
      stopPrice: effectiveStop,
      originalStop: effectiveStop, // v2: preserve original for R:R calculations
      atrFloorApplied,
      targetPrice,
      triggerType: bestSignal.type,
      triggerQuality: bestSignal.quality,
      convergenceScore: bestConvergence?.score || 0,
      convergenceFactors: bestConvergence?.factors?.filter(f => f.present).map(f => f.name) || [],
      convergenceLabel: bestConvergence?.label || 'N/A',
      params: bestParams,
      // v2 tracking fields
      partialExited: false,
      partialExitIndex: null,
      partialExitPrice: null,
      partialPnlPct: 0,
      trailedByCheckpoint: false,
      commissionPct: SIM_CONFIG.commissionPct,
    };
    inPosition = true;
  }

  // Close remaining
  if (inPosition && currentTrade) {
    closeTrade(currentTrade, candles.length - 1, candles[candles.length - 1].close, 'timeout');
    trades.push({ ...currentTrade });
  }

  // Compute metrics
  const overall = computeMetrics(trades);
  const byTrigger = breakdownByKey(trades, 'triggerType');
  const byConvergence = breakdownByKey(trades, 'convergenceScore');
  const byLabel = breakdownByKey(trades, 'convergenceLabel');

  return { overall, byTrigger, byConvergence, byLabel, trades, tradeCount: trades.length };
}

/**
 * Find the latest checkpoint that qualifies as a trailing stop.
 * For LONG: highest support checkpoint ABOVE current stop, formed AFTER entry.
 * For SHORT: lowest resistance checkpoint BELOW current stop, formed AFTER entry.
 */
function findTrailingCheckpoint(trade, checkpointTimeline, currentIndex) {
  const relevantCheckpoints = checkpointTimeline.filter(cp =>
    cp.index > trade.entryIndex && cp.index <= currentIndex
  );

  if (relevantCheckpoints.length === 0) return null;

  if (trade.direction === 'long') {
    // Find highest support above current stop
    const supportCPs = relevantCheckpoints.filter(cp =>
      cp.type === 'support' && cp.price > trade.stopPrice
    );
    if (supportCPs.length === 0) return null;
    return Math.max(...supportCPs.map(cp => cp.price));
  } else {
    // Find lowest resistance below current stop
    const resistanceCPs = relevantCheckpoints.filter(cp =>
      cp.type === 'resistance' && cp.price < trade.stopPrice
    );
    if (resistanceCPs.length === 0) return null;
    return Math.min(...resistanceCPs.map(cp => cp.price));
  }
}

/**
 * Close a trade with v2 partial exit and commission support.
 * If partialExited: PnL = weighted average of partial (50%) + remainder (50%)
 */
function closeTrade(trade, exitIndex, exitPrice, exitReason) {
  trade.exitIndex = exitIndex;
  trade.exitPrice = exitPrice;
  trade.exitReason = exitReason;

  const commission = trade.commissionPct || SIM_CONFIG.commissionPct;

  if (trade.partialExited) {
    // Weighted PnL: 50% closed at partial price, 50% at exit price
    const partialWeight = SIM_CONFIG.partialExitPct;
    const remainderWeight = 1 - partialWeight;

    const remainderPnlPct = trade.direction === 'long'
      ? ((exitPrice - trade.entryPrice) / trade.entryPrice) * 100
      : ((trade.entryPrice - exitPrice) / trade.entryPrice) * 100;

    // Combined PnL before commissions
    trade.pnlPctGross = +(trade.partialPnlPct * partialWeight + remainderPnlPct * remainderWeight).toFixed(4);
    // Commission: applied on entry + partial exit + final exit = ~1.5 round trips for partial
    trade.commissionTotal = +(commission * 1.5).toFixed(4);
    trade.pnlPct = +(trade.pnlPctGross - trade.commissionTotal).toFixed(4);
    trade.remainderPnlPct = +remainderPnlPct.toFixed(4);
  } else {
    // No partial exit — simple PnL
    if (trade.direction === 'long') {
      trade.pnlPctGross = +((exitPrice - trade.entryPrice) / trade.entryPrice * 100).toFixed(4);
    } else {
      trade.pnlPctGross = +((trade.entryPrice - exitPrice) / trade.entryPrice * 100).toFixed(4);
    }
    trade.commissionTotal = +commission.toFixed(4);
    trade.pnlPct = +(trade.pnlPctGross - trade.commissionTotal).toFixed(4);
  }

  // R-multiple based on ORIGINAL stop (not trailed stop)
  const risk = Math.abs(trade.entryPrice - trade.originalStop);
  const netReward = trade.direction === 'long'
    ? exitPrice - trade.entryPrice
    : trade.entryPrice - exitPrice;
  trade.rMultiple = risk > 0 ? +(netReward / risk).toFixed(3) : 0;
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
    sharpe: computeSharpe(trades),
  };
}

function computeSharpe(trades) {
  if (trades.length < 2) return 0;
  const returns = trades.map(t => t.pnlPct);
  const mean = returns.reduce((s, r) => s + r, 0) / returns.length;
  const variance = returns.reduce((s, r) => s + (r - mean) ** 2, 0) / (returns.length - 1);
  const std = Math.sqrt(variance);
  return std > 0 ? +(mean / std * Math.sqrt(252 / trades.length)).toFixed(3) : 0;
}

function breakdownByKey(trades, key) {
  const groups = {};
  for (const t of trades) {
    const k = String(t[key] ?? 'unknown');
    if (!groups[k]) groups[k] = [];
    groups[k].push(t);
  }
  const result = {};
  for (const [k, trds] of Object.entries(groups)) {
    result[k] = computeMetrics(trds);
  }
  return result;
}

// ─── Multi-Asset Runner ──────────────────────────────────────────────────────

export async function runMultiAssetOptimized(coins, intervals, opts = {}) {
  const results = {};
  const allTrades = [];

  for (const coin of coins) {
    for (const interval of intervals) {
      const key = `${coin}-${interval}`;
      const dataPath = `data/fortis/${key}.json`;

      let candles;
      try {
        candles = await loadFromFile(dataPath);
      } catch {
        console.warn(`[${key}] No data, skipping`);
        continue;
      }

      if (candles.length < 50) {
        console.warn(`[${key}] Only ${candles.length} candles, skipping`);
        continue;
      }

      console.log(`\n=== ${key}: ${candles.length} candles ===`);
      // Shorts only on daily — backtest finding: shorts lose on 4h/1h/15m
      const pairOpts = { ...opts, allowShorts: opts.allowShorts ?? (interval === '1d') };
      const result = runOptimizedBacktest(candles, pairOpts);
      results[key] = {
        overall: result.overall,
        byTrigger: result.byTrigger,
        byConvergence: result.byConvergence,
        byLabel: result.byLabel,
        tradeCount: result.tradeCount,
      };
      allTrades.push(...result.trades.map(t => ({ ...t, pair: key })));

      console.log(`  Trades: ${result.tradeCount} | WR: ${result.overall.winRate}% | PF: ${result.overall.pf} | PnL: ${result.overall.totalPnl}% | MaxDD: ${result.overall.maxDD}%`);

      // Show convergence breakdown
      for (const [score, metrics] of Object.entries(result.byConvergence).sort()) {
        console.log(`    Conv ${score}: n=${metrics.n} WR=${metrics.winRate}% PF=${metrics.pf} PnL=${metrics.totalPnl}%`);
      }
    }
  }

  // Aggregate
  const aggMetrics = computeMetrics(allTrades);
  const aggByTrigger = breakdownByKey(allTrades, 'triggerType');
  const aggByConv = breakdownByKey(allTrades, 'convergenceScore');
  const aggByPair = breakdownByKey(allTrades, 'pair');

  return {
    pairs: results,
    aggregate: {
      overall: aggMetrics,
      byTrigger: aggByTrigger,
      byConvergence: aggByConv,
      byPair: aggByPair,
    },
    totalTrades: allTrades.length,
  };
}

// ─── Multi-Frame Backtest (§6 Integration) ──────────────────────────────────

/**
 * Run backtest on a lower frame (e.g. 4h) with higher-frame gating.
 * §6 Rule 3: "Frame superior SIEMPRE tiene prioridad"
 * §6 Rule 1: "Líneas se operan en su frame Y UN frame inferior"
 *
 * @param {Object} params
 * @param {Array} params.candles - Lower frame candles (e.g. 4h)
 * @param {Array} params.higherCandles - Higher frame candles (e.g. 1d)
 * @param {string} params.entryFrame - e.g. '4h'
 * @param {string} params.higherFrame - e.g. '1d'
 * @param {Object} [params.opts] - Standard backtest opts
 * @returns {Object} Backtest result with multi-frame metadata
 */
export function runMultiFrameBacktest({ candles, higherCandles, entryFrame, higherFrame, opts = {} }) {
  const {
    minConvergenceTier1 = 0,
    minConvergenceTier2 = 2,
    minConvergenceTier3 = 3,
    trackConvergence = true,
    allowShorts = true,
    // v3 multi-frame gating mode: 'strict' (v2 behavior) or 'soft' (v3 default)
    mfGateMode = 'soft',
    // v2.2: Per-coin ATR floor overrides
    atrFloorMult = null,  // null = use default per-frame
    minStopPct = null,     // null = use default per-frame
  } = opts;

  const structures = detectStructures(candles);
  const higherStructures = detectStructures(higherCandles);
  const trendLines = structures.trendLines || [];

  // Higher-frame bias from tendencias (not just last impulso)
  const hImpulsos = higherStructures.impulsos || [];
  const hTendencias = higherStructures.tendencias || [];
  const hCajas = higherStructures.cajas || [];
  let higherBias = 'neutral';
  if (hImpulsos.length > 0) {
    const lastImpulso = hImpulsos[hImpulsos.length - 1];
    higherBias = lastImpulso.direction === 'up' ? 'bullish' : 'bearish';
  }
  higherStructures.currentBias = higherBias;

  const higherCheckpoints = higherStructures.checkpoints || [];
  const trades = [];
  let inPosition = false;
  let currentTrade = null;
  let gatedCount = 0;
  let boostedCount = 0;
  let reducedCount = 0;

  const checkpointTimeline = (structures.checkpoints || []).sort((a, b) => a.index - b.index);
  const biasHistory = buildBiasHistory(higherCandles, higherStructures);
  // v3: Build tendencia-strength timeline for softer gating
  const tendenciaTimeline = buildTendenciaTimeline(higherCandles, hTendencias);
  // v3: Build caja (consolidation) timeline
  const cajaTimeline = buildCajaTimeline(higherCandles, hCajas);

  for (let i = 30; i < candles.length; i++) {
    if (inPosition) {
      const c = candles[i];
      const t = currentTrade;
      const slippage = t.params.slippagePct / 100;

      // v2.1: Trail stop by checkpoint — ALWAYS from entry
      {
        const newStop = findTrailingCheckpoint(t, checkpointTimeline, i);
        if (newStop !== null) {
          t.stopPrice = newStop;
          t.trailedByCheckpoint = true;
        }
      }

      // Stop loss
      if (t.direction === 'long' && c.low <= t.stopPrice) {
        closeTrade(t, i, t.stopPrice * (1 - slippage), t.partialExited ? 'stop_remainder' : 'stop');
        trades.push({ ...t });
        inPosition = false; currentTrade = null; continue;
      }
      if (t.direction === 'short' && c.high >= t.stopPrice) {
        closeTrade(t, i, t.stopPrice * (1 + slippage), t.partialExited ? 'stop_remainder' : 'stop');
        trades.push({ ...t }); inPosition = false; currentTrade = null; continue;
      }

      // Partial exit at target
      if (!t.partialExited) {
        const hitTarget = t.direction === 'long' ? c.high >= t.targetPrice : c.low <= t.targetPrice;
        if (hitTarget) {
          t.partialExited = true;
          t.partialExitIndex = i;
          t.partialExitPrice = t.targetPrice;
          t.partialPnlPct = t.direction === 'long'
            ? ((t.targetPrice - t.entryPrice) / t.entryPrice) * 100
            : ((t.entryPrice - t.targetPrice) / t.entryPrice) * 100;
          if (SIM_CONFIG.moveStopToBreakevenOnPartial) t.stopPrice = t.entryPrice;
          const rsk = Math.abs(t.entryPrice - t.originalStop);
          t.targetPrice = t.direction === 'long'
            ? t.entryPrice + rsk * t.params.rTarget * SIM_CONFIG.remainderTargetMultiplier
            : t.entryPrice - rsk * t.params.rTarget * SIM_CONFIG.remainderTargetMultiplier;
          continue;
        }
      } else {
        const hitExt = t.direction === 'long' ? c.high >= t.targetPrice : c.low <= t.targetPrice;
        if (hitExt) {
          closeTrade(t, i, t.targetPrice, 'target_remainder');
          trades.push({ ...t }); inPosition = false; currentTrade = null; continue;
        }
      }

      // Timeout
      if (i - t.entryIndex >= t.params.timeoutCandles) {
        closeTrade(t, i, candles[i].close, t.partialExited ? 'timeout_remainder' : 'timeout');
        trades.push({ ...t }); inPosition = false; currentTrade = null; continue;
      }
      continue;
    }

    // Scan triggers on lower frame
    const signals = scanTriggers({
      candles, index: i, trendLines, impulsos: structures.impulsos || [],
      opts: { rTarget: 3.5, minRR: 1.0, zoneTolerance: 0.015, pullbackLookback: 20 },
    });
    if (signals.length === 0) continue;

    let bestSignal = null, bestConvergence = null, bestParams = null, bestMfMod = 1.0;

    // v2.1: Block value-destroying triggers per timeframe
    const blockedForFrame = BLOCKED_TRIGGERS_BY_FRAME[entryFrame] || [];

    for (const sig of signals) {
      const params = OPTIMAL_PARAMS[sig.type];
      if (!params) continue;
      if (blockedForFrame.includes(sig.type)) continue; // Proven losers on this frame
      if (!allowShorts && sig.direction === 'short') continue;
      if (sig.quality < params.minQuality) continue;

      let minConv;
      if (STRATEGY_TIERS.tier1.includes(sig.type)) minConv = minConvergenceTier1;
      else if (STRATEGY_TIERS.tier2.includes(sig.type)) minConv = minConvergenceTier2;
      else if (STRATEGY_TIERS.tier3.includes(sig.type)) minConv = minConvergenceTier3;
      else continue;

      const conv = trackConvergence
        ? scoreConvergenceSync({ signal: sig, candles, structures, trendLines })
        : { score: 5 };
      if (conv.score < minConv) continue;

      const risk = Math.abs(sig.entryPrice - sig.stopPrice) / sig.entryPrice;
      if (risk > 0.15 || risk < 0.003) continue;

      // *** MULTI-FRAME GATE v3 ***
      const currentTs = candles[i].timestamp;
      const hBias = getBiasAtTime(biasHistory, currentTs) || higherBias;
      const sigBias = sig.direction === 'long' ? 'bullish' : 'bearish';
      let mfMod = 1.0;

      // v3: Check if price is inside a higher-frame caja (consolidation)
      const inCaja = isInCaja(cajaTimeline, currentTs, sig.entryPrice);
      // v3: Check tendencia strength at current time
      const tendStr = getTendenciaStrength(tendenciaTimeline, currentTs);

      const nearCP = higherCheckpoints.some(cp =>
        Math.abs(cp.price - sig.entryPrice) / sig.entryPrice <= 0.02
      );

      if (inCaja) {
        // Inside daily consolidation → bias is ambiguous, slight reduction only
        mfMod = 0.9;
      } else if (hBias === 'neutral') {
        mfMod = 0.9;
      } else if (sigBias !== hBias) {
        // Counter-trend signal
        if (mfGateMode === 'strict') {
          // v2 behavior: block unless near checkpoint
          if (nearCP) { mfMod = 0.5; reducedCount++; } else { gatedCount++; continue; }
        } else {
          // v3 soft: only block if strong daily tendencia (3+ impulsos), otherwise reduce
          if (tendStr >= 3) {
            if (nearCP) { mfMod = 0.5; reducedCount++; } else { gatedCount++; continue; }
          } else {
            // Weak or no tendencia → allow counter-trend but reduce sizing
            mfMod = nearCP ? 0.5 : 0.6;
            reducedCount++;
          }
        }
      } else {
        // Aligned with higher frame
        if (nearCP) { mfMod = 1.5; boostedCount++; }
      }

      if (!bestSignal || conv.score > (bestConvergence?.score || 0)
          || (conv.score === (bestConvergence?.score || 0) && sig.quality > bestSignal.quality)) {
        bestSignal = sig; bestConvergence = conv; bestParams = params; bestMfMod = mfMod;
      }
    }

    if (!bestSignal || i >= candles.length - 5) continue;

    const slippage = bestParams.slippagePct / 100;
    const entryPrice = bestSignal.direction === 'long'
      ? bestSignal.entryPrice * (1 + slippage) : bestSignal.entryPrice * (1 - slippage);

    // v2.2: Apply ATR stop floor with per-coin overrides
    const atr = calculateATR(candles, i);
    const floorOverrides = {};
    if (atrFloorMult != null) floorOverrides.atrFloorMult = atrFloorMult;
    if (minStopPct != null) floorOverrides.minStopPct = minStopPct;
    const flooredStop = applyATRFloor(entryPrice, bestSignal.stopPrice, bestSignal.direction, atr, entryFrame, floorOverrides);

    const risk = Math.abs(entryPrice - flooredStop);
    const targetPrice = bestSignal.direction === 'long'
      ? entryPrice + risk * bestParams.rTarget : entryPrice - risk * bestParams.rTarget;

    // Skip if risk is too large after floor (> 15% of entry)
    if (risk / entryPrice > 0.15) continue;

    currentTrade = {
      entryIndex: i, direction: bestSignal.direction, entryPrice,
      stopPrice: flooredStop, originalStop: flooredStop, targetPrice,
      triggerType: bestSignal.type, triggerQuality: bestSignal.quality,
      convergenceScore: bestConvergence?.score || 0,
      convergenceFactors: bestConvergence?.factors?.filter(f => f.present).map(f => f.name) || [],
      convergenceLabel: bestConvergence?.label || 'N/A',
      params: bestParams, multiFrameModifier: bestMfMod,
      higherFrameBias: getBiasAtTime(biasHistory, candles[i].timestamp) || higherBias,
      atrFloorApplied: flooredStop !== bestSignal.stopPrice,
      partialExited: false, partialExitIndex: null, partialExitPrice: null, partialPnlPct: 0,
      trailedByCheckpoint: false, commissionPct: SIM_CONFIG.commissionPct,
    };
    inPosition = true;
  }

  if (inPosition && currentTrade) {
    closeTrade(currentTrade, candles.length - 1, candles[candles.length - 1].close, 'timeout');
    trades.push({ ...currentTrade });
  }

  return {
    overall: computeMetrics(trades),
    byTrigger: breakdownByKey(trades, 'triggerType'),
    byConvergence: breakdownByKey(trades, 'convergenceScore'),
    byLabel: breakdownByKey(trades, 'convergenceLabel'),
    trades, tradeCount: trades.length,
    multiFrame: { entryFrame, higherFrame, higherBias, gatedCount, boostedCount, reducedCount,
      mfGateMode: opts.mfGateMode || 'soft', totalSignals: trades.length + gatedCount },
  };
}

/** Build timeline of tendencia strength for v3 soft gating. */
function buildTendenciaTimeline(higherCandles, tendencias) {
  if (!tendencias?.length || !higherCandles?.length) return [];
  const timeline = [];
  for (const t of tendencias) {
    const startIdx = Math.min(t.startIndex || 0, higherCandles.length - 1);
    const endIdx = Math.min(t.endIndex || t.startIndex || 0, higherCandles.length - 1);
    const startTs = higherCandles[startIdx]?.timestamp;
    const endTs = higherCandles[endIdx]?.timestamp;
    if (startTs != null && endTs != null) {
      timeline.push({
        startTs, endTs,
        direction: t.direction,
        strength: t.strength || t.impulsoCount || 2,
        accelerating: t.accelerating || false,
      });
    }
  }
  return timeline.sort((a, b) => a.startTs - b.startTs);
}

/** Get tendencia strength at a timestamp. Returns 0 if no active tendencia. */
function getTendenciaStrength(tendenciaTimeline, timestamp) {
  for (let i = tendenciaTimeline.length - 1; i >= 0; i--) {
    const t = tendenciaTimeline[i];
    if (timestamp >= t.startTs && timestamp <= t.endTs) return t.strength;
  }
  return 0;
}

/** Build timeline of caja (consolidation) zones from higher frame. */
function buildCajaTimeline(higherCandles, cajas) {
  if (!cajas?.length || !higherCandles?.length) return [];
  const timeline = [];
  for (const c of cajas) {
    const startIdx = Math.min(c.startIndex || 0, higherCandles.length - 1);
    const endIdx = Math.min(c.endIndex || c.startIndex || 0, higherCandles.length - 1);
    const startTs = higherCandles[startIdx]?.timestamp;
    const endTs = higherCandles[endIdx]?.timestamp;
    if (startTs != null && endTs != null) {
      timeline.push({ startTs, endTs, high: c.high, low: c.low });
    }
  }
  return timeline.sort((a, b) => a.startTs - b.startTs);
}

/** Check if price/time is inside a higher-frame caja. */
function isInCaja(cajaTimeline, timestamp, price) {
  for (const c of cajaTimeline) {
    if (timestamp >= c.startTs && timestamp <= c.endTs && price >= c.low && price <= c.high) {
      return true;
    }
  }
  return false;
}

/** Build timeline of bias changes from higher-frame impulsos. */
function buildBiasHistory(higherCandles, higherStructures) {
  const impulsos = higherStructures.impulsos || [];
  if (impulsos.length === 0 || !higherCandles?.length) return [];
  const history = [];
  for (const imp of impulsos) {
    const idx = Math.min(imp.endIndex || imp.index || 0, higherCandles.length - 1);
    const ts = higherCandles[idx]?.timestamp;
    if (ts != null) history.push({ timestamp: ts, bias: imp.direction === 'up' ? 'bullish' : 'bearish' });
  }
  return history.sort((a, b) => a.timestamp - b.timestamp);
}

/** Get higher-frame bias at a given timestamp. */
function getBiasAtTime(biasHistory, timestamp) {
  if (biasHistory.length === 0) return null;
  let result = null;
  for (const entry of biasHistory) {
    if (entry.timestamp <= timestamp) result = entry.bias;
    else break;
  }
  return result;
}

// ─── CLI ─────────────────────────────────────────────────────────────────────

if (process.argv[1]?.endsWith('optimized-backtest.mjs')) {
  const COINS = ['BTC', 'ETH', 'SOL', 'HYPE', 'SUI', 'TAO', 'ZEC'];
  const INTERVALS = ['1h', '4h', '1d'];

  const convTier2 = parseInt(process.argv[2] || '2');
  const convTier3 = parseInt(process.argv[3] || '3');

  console.log('╔══════════════════════════════════════════════════════════╗');
  console.log('║   FORTIS OPTIMIZED BACKTEST v1.0                        ║');
  console.log('║   Autoresearch params + Convergence gating              ║');
  console.log(`║   Tier2 minConv=${convTier2} | Tier3 minConv=${convTier3}                    ║`);
  console.log('╚══════════════════════════════════════════════════════════╝');

  const result = await runMultiAssetOptimized(COINS, INTERVALS, {
    minConvergenceTier1: 0,
    minConvergenceTier2: convTier2,
    minConvergenceTier3: convTier3,
  });

  console.log('\n\n═══ AGGREGATE RESULTS ═══');
  console.log(`Total trades: ${result.totalTrades}`);
  console.log(`Overall: WR=${result.aggregate.overall.winRate}% PF=${result.aggregate.overall.pf} PnL=${result.aggregate.overall.totalPnl}% MaxDD=${result.aggregate.overall.maxDD}% Sharpe=${result.aggregate.overall.sharpe}`);

  console.log('\nBy trigger type:');
  for (const [type, m] of Object.entries(result.aggregate.byTrigger).sort((a, b) => b[1].totalPnl - a[1].totalPnl)) {
    console.log(`  ${type.padEnd(22)} n=${String(m.n).padStart(4)} WR=${String(m.winRate).padStart(5)}% PF=${String(m.pf).padStart(6)} PnL=${String(m.totalPnl).padStart(8)}% MaxDD=${m.maxDD}%`);
  }

  console.log('\nBy convergence score:');
  for (const [score, m] of Object.entries(result.aggregate.byConvergence).sort()) {
    console.log(`  Score ${score}: n=${String(m.n).padStart(4)} WR=${String(m.winRate).padStart(5)}% PF=${String(m.pf).padStart(6)} PnL=${String(m.totalPnl).padStart(8)}%`);
  }

  console.log('\nBy pair (top 10):');
  const pairEntries = Object.entries(result.aggregate.byPair).sort((a, b) => b[1].totalPnl - a[1].totalPnl);
  for (const [pair, m] of pairEntries.slice(0, 10)) {
    console.log(`  ${pair.padEnd(10)} n=${String(m.n).padStart(4)} WR=${String(m.winRate).padStart(5)}% PF=${String(m.pf).padStart(6)} PnL=${String(m.totalPnl).padStart(8)}%`);
  }

  // Save
  await saveToFile({
    timestamp: new Date().toISOString(),
    version: '1.0.0',
    params: { minConvergenceTier1: 0, minConvergenceTier2: convTier2, minConvergenceTier3: convTier3 },
    optimalParams: OPTIMAL_PARAMS,
    strategyTiers: STRATEGY_TIERS,
    aggregate: result.aggregate,
    pairs: result.pairs,
    totalTrades: result.totalTrades,
  }, 'data/fortis/optimized-backtest-results.json');

  console.log('\nResults saved to data/fortis/optimized-backtest-results.json');
}
