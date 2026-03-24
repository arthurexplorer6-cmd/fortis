/**
 * Fortis Capital Manager v1.0.0 — "El Gestor"
 * Implements Fortis §13: Capital Management + Blocks of 10
 *
 * The 3 Roles of Fortis:
 * 1. Analista → structure-detector + trigger-detector + convergence-scorer
 * 2. Gestor → THIS MODULE (capital-manager)
 * 3. Operador → signal-monitor + trade execution
 *
 * The Gestor:
 * - Controls position sizing (0.5% - 10% based on experience level)
 * - Manages blocks of 10 operations (fixed sizing within block, compound between)
 * - Calculates spread = capital - drawdown limit
 * - Splits spread: 50% colchón (emergency) + 50% capital operativo
 * - Tracks drawdown and STOPS ALL if max drawdown hit
 * - Validates pyramidal entries (total risk ≤ original position risk)
 *
 * CONFIDENTIAL — Fortis capital management rules are proprietary.
 */

// ─── Experience Levels ───────────────────────────────────────────────────────

const RISK_LEVELS = {
  novato:     { min: 0.5, max: 1.0, label: 'Novato (0.5-1%)' },
  amateur:    { min: 1.0, max: 2.0, label: 'Amateur (1-2%)' },
  avanzado:   { min: 3.0, max: 5.0, label: 'Avanzado (3-5%)' },
  mercenario: { min: 5.0, max: 10.0, label: 'Mercenario (5-10%)' },
};

// Arthur starts as novato — advance only after ≥3 consecutive positive blocks
const CURRENT_LEVEL = 'novato';

// ─── Capital State ──────────────────────────────────────────────────────────

/**
 * @typedef {Object} CapitalState
 * @property {number} totalCapital - Total portfolio value (USD)
 * @property {number} maxDrawdownPct - Maximum allowed drawdown (%)
 * @property {number} spread - totalCapital - drawdown floor
 * @property {number} colchon - Emergency reserve (50% of spread)
 * @property {number} capitalOperativo - Trading capital (50% of spread)
 * @property {string} level - Current risk level
 * @property {number} riskPerTradePct - Current risk per trade
 * @property {number} currentBlock - Current block number
 * @property {number} tradesInBlock - Trades completed in current block
 * @property {number} blockPnl - P&L for current block (USD)
 * @property {number[]} blockHistory - P&L of completed blocks
 * @property {number} consecutivePositiveBlocks - For level advancement
 * @property {boolean} halted - True if max drawdown reached
 */

/**
 * Initialize capital state
 *
 * @param {number} totalCapital - Starting capital in USD
 * @param {Object} [opts]
 * @param {number} [opts.maxDrawdownPct=30] - Max drawdown % (Arthur rule: 30%)
 * @param {string} [opts.level='novato'] - Starting level
 * @returns {CapitalState}
 */
export function initCapital(totalCapital, opts = {}) {
  const maxDrawdownPct = opts.maxDrawdownPct || 30;
  const level = opts.level || CURRENT_LEVEL;
  const riskLevel = RISK_LEVELS[level];

  const drawdownFloor = totalCapital * (1 - maxDrawdownPct / 100);
  const spread = totalCapital - drawdownFloor;
  const colchon = spread / 2;
  const capitalOperativo = spread / 2;

  return {
    totalCapital,
    currentEquity: totalCapital,
    maxDrawdownPct,
    drawdownFloor,
    spread,
    colchon,
    capitalOperativo,
    level,
    riskPerTradePct: riskLevel.min, // Start at minimum for current level
    currentBlock: 1,
    tradesInBlock: 0,
    blockPnl: 0,
    blockCapital: capitalOperativo, // Fixed for duration of block
    blockHistory: [],
    consecutivePositiveBlocks: 0,
    halted: false,
    peakEquity: totalCapital,
    currentDrawdownPct: 0,
  };
}

/**
 * Calculate position size for a trade
 *
 * @param {CapitalState} state - Current capital state
 * @param {Object} signal - Signal from signal-monitor
 * @returns {Object} { approved, sizing, reason }
 */
export function calculatePosition(state, signal) {
  // Check if halted
  if (state.halted) {
    return {
      approved: false,
      reason: `HALTED: Max drawdown reached (${state.currentDrawdownPct.toFixed(1)}% ≥ ${state.maxDrawdownPct}%). All trading stopped.`,
    };
  }

  // Check if block is complete
  if (state.tradesInBlock >= 10) {
    return {
      approved: false,
      reason: `Block ${state.currentBlock} complete (10/10 trades). Call completeBlock() to start new block.`,
    };
  }

  const riskLevel = RISK_LEVELS[state.level];
  const riskPct = state.riskPerTradePct;
  const riskUsd = state.blockCapital * (riskPct / 100);

  // Calculate position size based on signal's stop distance
  const stopDistancePct = signal.riskPct / 100;
  if (stopDistancePct <= 0) {
    return { approved: false, reason: 'Invalid stop distance (0 or negative)' };
  }

  const positionSizeUsd = riskUsd / stopDistancePct;

  // Cap at Arthur's hard limit: 10% of total portfolio
  const maxPositionUsd = state.totalCapital * 0.10;
  const finalPositionUsd = Math.min(positionSizeUsd, maxPositionUsd);
  const finalPositionPct = (finalPositionUsd / state.totalCapital) * 100;

  // Validate stop loss within Arthur's 15% limit
  if (signal.riskPct > 15) {
    return { approved: false, reason: `Stop too wide: ${signal.riskPct}% > 15% max` };
  }

  return {
    approved: true,
    sizing: {
      positionUsd: +finalPositionUsd.toFixed(2),
      positionPct: +finalPositionPct.toFixed(2),
      riskUsd: +riskUsd.toFixed(2),
      riskPct: +riskPct.toFixed(2),
      stopDistancePct: +signal.riskPct.toFixed(2),
      blockTradeNumber: state.tradesInBlock + 1,
      block: state.currentBlock,
      level: state.level,
      levelLabel: riskLevel.label,
    },
    reason: `Approved: $${finalPositionUsd.toFixed(2)} position (${finalPositionPct.toFixed(1)}% of portfolio), risk $${riskUsd.toFixed(2)} (${riskPct}%)`,
  };
}

/**
 * Record a completed trade and update state
 *
 * @param {CapitalState} state - Current state (mutated)
 * @param {Object} trade - { pnlUsd, pnlPct }
 * @returns {CapitalState} Updated state
 */
export function recordTrade(state, trade) {
  state.tradesInBlock++;
  state.blockPnl += trade.pnlUsd;
  state.currentEquity += trade.pnlUsd;

  // Update drawdown
  if (state.currentEquity > state.peakEquity) {
    state.peakEquity = state.currentEquity;
  }
  state.currentDrawdownPct = ((state.peakEquity - state.currentEquity) / state.peakEquity) * 100;

  // Check max drawdown
  if (state.currentDrawdownPct >= state.maxDrawdownPct) {
    state.halted = true;
  }

  return state;
}

/**
 * Complete current block and start new one
 * Compound between blocks (Fortis rule: sizing adjusts between blocks, fixed within)
 *
 * @param {CapitalState} state
 * @returns {Object} { state, blockSummary }
 */
export function completeBlock(state) {
  if (state.tradesInBlock < 10) {
    return {
      state,
      blockSummary: null,
      error: `Block incomplete: ${state.tradesInBlock}/10 trades`,
    };
  }

  const blockSummary = {
    block: state.currentBlock,
    pnlUsd: +state.blockPnl.toFixed(2),
    pnlPct: +((state.blockPnl / state.blockCapital) * 100).toFixed(2),
    trades: state.tradesInBlock,
    positive: state.blockPnl > 0,
  };

  state.blockHistory.push(blockSummary);

  // Update consecutive positive blocks
  if (blockSummary.positive) {
    state.consecutivePositiveBlocks++;
  } else {
    state.consecutivePositiveBlocks = 0;
  }

  // Check level advancement: ≥3 consecutive positive blocks
  const levels = Object.keys(RISK_LEVELS);
  const currentIdx = levels.indexOf(state.level);
  if (state.consecutivePositiveBlocks >= 3 && currentIdx < levels.length - 1) {
    state.level = levels[currentIdx + 1];
    const newLevel = RISK_LEVELS[state.level];
    state.riskPerTradePct = newLevel.min;
    blockSummary.levelUp = state.level;
  }

  // Compound: recalculate capital for new block
  const newSpread = state.currentEquity - state.drawdownFloor;
  state.spread = Math.max(0, newSpread);
  state.colchon = state.spread / 2;
  state.capitalOperativo = state.spread / 2;
  state.blockCapital = state.capitalOperativo; // New fixed capital for next block

  // Reset block counters
  state.currentBlock++;
  state.tradesInBlock = 0;
  state.blockPnl = 0;

  return { state, blockSummary };
}

/**
 * Get current state summary for display
 */
export function getStateSummary(state) {
  const riskLevel = RISK_LEVELS[state.level];
  return {
    equity: +state.currentEquity.toFixed(2),
    drawdown: `${state.currentDrawdownPct.toFixed(1)}% / ${state.maxDrawdownPct}% max`,
    halted: state.halted,
    level: riskLevel.label,
    block: `${state.currentBlock} (${state.tradesInBlock}/10 trades)`,
    blockPnl: +state.blockPnl.toFixed(2),
    capitalOperativo: +state.capitalOperativo.toFixed(2),
    colchon: +state.colchon.toFixed(2),
    riskPerTrade: `${state.riskPerTradePct}%`,
    consecutivePositiveBlocks: state.consecutivePositiveBlocks,
    totalBlocks: state.blockHistory.length,
  };
}

/**
 * Validate pyramidal entry — total risk of all positions ≤ original position risk
 *
 * @param {Object[]} openPositions - Array of { riskUsd }
 * @param {number} newRiskUsd - Risk of proposed new entry
 * @param {number} originalRiskUsd - Risk of the first position
 * @returns {Object} { approved, reason, totalRisk }
 */
export function validatePyramid(openPositions, newRiskUsd, originalRiskUsd) {
  const currentTotalRisk = openPositions.reduce((s, p) => s + p.riskUsd, 0);
  const newTotalRisk = currentTotalRisk + newRiskUsd;

  if (newTotalRisk > originalRiskUsd) {
    return {
      approved: false,
      reason: `Pyramid would exceed original risk: $${newTotalRisk.toFixed(2)} > $${originalRiskUsd.toFixed(2)}`,
      totalRisk: +newTotalRisk.toFixed(2),
    };
  }

  return {
    approved: true,
    reason: `Pyramid approved: total risk $${newTotalRisk.toFixed(2)} ≤ $${originalRiskUsd.toFixed(2)} original`,
    totalRisk: +newTotalRisk.toFixed(2),
    remainingRiskBudget: +(originalRiskUsd - newTotalRisk).toFixed(2),
  };
}

// ─── CLI ─────────────────────────────────────────────────────────────────────

if (process.argv[1]?.endsWith('capital-manager.mjs')) {
  // Demo: simulate a block with $500 capital
  const capital = parseFloat(process.argv[2] || '500');
  console.log(`\n=== FORTIS CAPITAL MANAGER ===`);
  console.log(`Starting capital: $${capital}\n`);

  const state = initCapital(capital);
  console.log('Initial state:', JSON.stringify(getStateSummary(state), null, 2));

  // Simulate a signal
  const mockSignal = { riskPct: 3.0, direction: 'long', convergence: 3 };
  const sizing = calculatePosition(state, mockSignal);
  console.log('\nSample position sizing (3% stop):');
  console.log(JSON.stringify(sizing, null, 2));
}
