/**
 * Fortis Structural Trailing Stop v1.0.0
 *
 * Manages stop-loss movement for open positions using STRUCTURAL levels only.
 *
 * CRITICAL RULE (Fortis §14):
 *   "NUNCA usar trailing stop automatico (porcentaje).
 *    Trail por estructura: mover stop al ultimo checkpoint/estructura."
 *
 * Stops move to confirmed checkpoints, frozen cajas, and falla-adjusted levels.
 * They NEVER move by a fixed percentage. They NEVER move backwards.
 *
 * CONFIDENTIAL — Fortis trading infrastructure
 */

import { calculateATR } from './signal-monitor.mjs';

// ─── Constants ──────────────────────────────────────────────────────────────

/** Hard minimum stop distance as % of entry price.
 *  v1.2.0 (beat #127): 2.0% based on batch #1 ETH MAE.
 *  v1.3.0 (beat #210, R4-03): raised to 3.5% — batch #3 shorts breached by 3%+ moves.
 *  Must stay in sync with signal-monitor.mjs MIN_STOP_PCT. */
const MIN_STOP_PCT = 3.5;

/** Minimum number of cajas needed to assess deceleration */
const MIN_CAJAS_FOR_DECELERATION = 3;

/** RSI period for divergence detection */
const RSI_PERIOD = 14;

// ─── Types ──────────────────────────────────────────────────────────────────

/**
 * @typedef {Object} Position
 * @property {string} id
 * @property {string} coin
 * @property {string} interval - Timeframe (e.g. '4h', '1d')
 * @property {'long' | 'short'} direction
 * @property {number} entryPrice
 * @property {number} currentStop - Current stop price
 * @property {number} targetPrice
 * @property {number} entryIndex - Candle index at entry
 * @property {number} size - Position size (units)
 * @property {number} partialExitPct - How much has been partially exited (0-1)
 */

/**
 * @typedef {Object} TrailingStopResult
 * @property {number} newStop - Updated stop price
 * @property {string} reason - Human-readable reason for the move
 * @property {Object|null} checkpoint - The checkpoint used ({ index, price, type })
 * @property {boolean} moved - Whether the stop actually moved
 */

/**
 * @typedef {Object} PartialExitResult
 * @property {boolean} shouldExit - Whether partial exit is recommended
 * @property {number} exitPct - Fraction to exit (0-1)
 * @property {string} reason - Human-readable reason
 */

/**
 * @typedef {Object} AgotamientoResult
 * @property {boolean} exhaustionDetected - Whether exhaustion signals are present
 * @property {Array<{name: string, detail: string}>} signals - Individual exhaustion signals
 * @property {'warning' | 'critical'} severity - Overall severity
 */

/**
 * @typedef {Object} ManagePositionResult
 * @property {'hold' | 'trail_stop' | 'partial_exit' | 'full_exit'} action
 * @property {Object} details - Action-specific details
 */

// ─── Internal Helpers ───────────────────────────────────────────────────────

/**
 * Calculate RSI values from candle closes.
 * @param {number[]} closes
 * @param {number} period
 * @returns {number[]} RSI array (nulls for warm-up period)
 */
function calculateRSI(closes, period = RSI_PERIOD) {
  if (closes.length < period + 1) return [];

  let gains = 0;
  let losses = 0;
  for (let i = 1; i <= period; i++) {
    const diff = closes[i] - closes[i - 1];
    if (diff > 0) gains += diff;
    else losses -= diff;
  }

  let avgGain = gains / period;
  let avgLoss = losses / period;
  const result = new Array(period).fill(null);
  result.push(avgLoss === 0 ? 100 : 100 - 100 / (1 + avgGain / avgLoss));

  for (let i = period + 1; i < closes.length; i++) {
    const diff = closes[i] - closes[i - 1];
    avgGain = (avgGain * (period - 1) + Math.max(diff, 0)) / period;
    avgLoss = (avgLoss * (period - 1) + Math.max(-diff, 0)) / period;
    result.push(avgLoss === 0 ? 100 : 100 - 100 / (1 + avgGain / avgLoss));
  }

  return result;
}

/**
 * Enforce the 2% ATR floor on a stop distance.
 * Returns the minimum allowed stop distance for the given entry price and candles.
 *
 * @param {number} entryPrice
 * @param {Object[]} candles
 * @returns {number} Minimum stop distance in price units
 */
function getMinStopDistance(entryPrice, candles) {
  const atr = calculateATR(candles, 14);
  const pctFloor = entryPrice * (MIN_STOP_PCT / 100);
  return Math.max(atr, pctFloor);
}

/**
 * Filter checkpoints relevant to a position: those formed AFTER entry.
 *
 * @param {Array<{index: number, price: number, type: string}>} checkpoints
 * @param {Position} position
 * @returns {Array<{index: number, price: number, type: string}>}
 */
function getPostEntryCheckpoints(checkpoints, position) {
  return checkpoints.filter(cp => cp.index > position.entryIndex);
}

// ─── Core Functions ─────────────────────────────────────────────────────────

/**
 * Update trailing stop based on new structure data.
 *
 * For LONG positions: move stop UP to higher support checkpoints.
 * For SHORT positions: move stop DOWN to lower resistance checkpoints.
 * NEVER move stop backwards (against trade direction).
 *
 * @param {Position} position
 * @param {import('./structure-detector.mjs').StructureResult} structures
 * @param {import('./structure-detector.mjs').Candle[]} candles
 * @returns {TrailingStopResult}
 */
export function updateTrailingStop(position, structures, candles) {
  const { direction, currentStop, entryIndex, entryPrice } = position;
  const checkpoints = structures.checkpoints || [];

  // Get checkpoints formed after entry
  const postEntry = getPostEntryCheckpoints(checkpoints, position);

  if (postEntry.length === 0) {
    return {
      newStop: currentStop,
      reason: 'No new structural checkpoints since entry',
      checkpoint: null,
      moved: false,
    };
  }

  const minStopDist = getMinStopDistance(entryPrice, candles);
  let bestCheckpoint = null;
  let bestPrice = currentStop;

  if (direction === 'long') {
    // For longs: find the highest support checkpoint above the current stop
    const supports = postEntry.filter(cp => cp.type === 'support');
    for (const cp of supports) {
      if (cp.price > bestPrice) {
        // Ensure the new stop still respects the minimum distance from current price
        const lastClose = candles[candles.length - 1]?.close;
        if (lastClose && (lastClose - cp.price) < minStopDist) {
          continue; // Too close — would violate ATR floor
        }
        bestPrice = cp.price;
        bestCheckpoint = cp;
      }
    }
  } else {
    // For shorts: find the lowest resistance checkpoint below the current stop
    const resistances = postEntry.filter(cp => cp.type === 'resistance');
    for (const cp of resistances) {
      if (cp.price < bestPrice) {
        const lastClose = candles[candles.length - 1]?.close;
        if (lastClose && (cp.price - lastClose) < minStopDist) {
          continue; // Too close — would violate ATR floor
        }
        bestPrice = cp.price;
        bestCheckpoint = cp;
      }
    }
  }

  if (!bestCheckpoint) {
    return {
      newStop: currentStop,
      reason: 'No eligible checkpoint improves the current stop',
      checkpoint: null,
      moved: false,
    };
  }

  return {
    newStop: bestPrice,
    reason: `Stop trailed to structural ${bestCheckpoint.type} at index ${bestCheckpoint.index}`,
    checkpoint: bestCheckpoint,
    moved: true,
  };
}

/**
 * Check if position should partially exit based on Fortis profit-taking rules.
 *
 * Fortis rule (soul.md): take at least 50% profit at the target.
 * Additional: if a counter-signal appears in the structure (Etapa 2), consider partial.
 *
 * @param {Position} position
 * @param {number} currentPrice
 * @param {import('./structure-detector.mjs').StructureResult} structures
 * @returns {PartialExitResult}
 */
export function checkPartialExit(position, currentPrice, structures) {
  const { direction, entryPrice, targetPrice, partialExitPct } = position;

  // Already fully exited partial portion
  if (partialExitPct >= 0.5) {
    return { shouldExit: false, exitPct: 0, reason: 'Partial exit already taken (>=50%)' };
  }

  // Check if target is reached
  const targetReached = direction === 'long'
    ? currentPrice >= targetPrice
    : currentPrice <= targetPrice;

  if (targetReached) {
    const remaining = 0.5 - partialExitPct;
    return {
      shouldExit: true,
      exitPct: Math.max(remaining, 0),
      reason: `Target reached ($${targetPrice}). Fortis rule: take at least 50% at target.`,
    };
  }

  // Check for counter-signal in structure (Etapa 2)
  // A falla in our direction = the opposing side tried to break our checkpoint and failed
  // A falla AGAINST our direction = warning, structure weakening
  const fallas = structures.fallas || [];
  const recentFallas = fallas.filter(f => f.index > position.entryIndex);

  for (const falla of recentFallas) {
    const isCounterFalla = (direction === 'long' && falla.originalDirection === 'down')
      || (direction === 'short' && falla.originalDirection === 'up');

    // Counter-falla means our side's checkpoint was tested — structure weakening
    if (isCounterFalla && partialExitPct < 0.25) {
      return {
        shouldExit: true,
        exitPct: 0.25,
        reason: `Counter-direction falla detected at index ${falla.index}. Defensive partial exit.`,
      };
    }
  }

  // Check if the current bias has flipped against our position
  const currentBias = structures.currentBias;
  const biasAgainst = (direction === 'long' && currentBias === 'bearish')
    || (direction === 'short' && currentBias === 'bullish');

  if (biasAgainst && partialExitPct < 0.25) {
    return {
      shouldExit: true,
      exitPct: 0.25,
      reason: `Structure bias flipped to ${currentBias}. Defensive partial exit.`,
    };
  }

  return { shouldExit: false, exitPct: 0, reason: 'No partial exit conditions met' };
}

/**
 * Detect agotamiento (exhaustion) signals in the current structure.
 *
 * Fortis exhaustion indicators:
 * 1. Caja deceleration (§19) — each successive caja smaller than the last
 * 2. Volume divergence — new structural high/low with lower volume
 * 3. RSI divergence — price makes new extreme but RSI does not
 * 4. Failed impulso — checkpoint break attempt that results in falla
 *
 * @param {import('./structure-detector.mjs').Candle[]} candles
 * @param {import('./structure-detector.mjs').StructureResult} structures
 * @param {Position} position
 * @returns {AgotamientoResult}
 */
export function detectAgotamiento(candles, structures, position) {
  const signals = [];
  const { direction, entryIndex } = position;

  // ── 1. Caja deceleration (§19) ──────────────────────────────────────────
  const cajas = (structures.cajas || []).filter(c => c.startIndex >= entryIndex);
  if (cajas.length >= MIN_CAJAS_FOR_DECELERATION) {
    const recent = cajas.slice(-MIN_CAJAS_FOR_DECELERATION);
    const sizes = recent.map(c => c.high - c.low);
    const decelerating = sizes.every((s, i) => i === 0 || s < sizes[i - 1]);

    if (decelerating) {
      signals.push({
        name: 'caja_deceleration',
        detail: `Last ${MIN_CAJAS_FOR_DECELERATION} cajas shrinking: ${sizes.map(s => s.toFixed(4)).join(' > ')}`,
      });
    }
  }

  // ── 2. Volume divergence at structure points ────────────────────────────
  const impulsos = (structures.impulsos || []).filter(i => i.startIndex >= entryIndex);
  if (impulsos.length >= 2) {
    const lastTwo = impulsos.slice(-2);
    const [prev, curr] = lastTwo;

    // Get volume at the extreme point of each impulso
    const prevExtremeIdx = direction === 'long'
      ? prev.movimientos.reduce((best, m) => m.high > best.high ? m : best, prev.movimientos[0]).endIndex
      : prev.movimientos.reduce((best, m) => m.low < best.low ? m : best, prev.movimientos[0]).endIndex;
    const currExtremeIdx = direction === 'long'
      ? curr.movimientos.reduce((best, m) => m.high > best.high ? m : best, curr.movimientos[0]).endIndex
      : curr.movimientos.reduce((best, m) => m.low < best.low ? m : best, curr.movimientos[0]).endIndex;

    const prevVol = candles[prevExtremeIdx]?.volume || 0;
    const currVol = candles[currExtremeIdx]?.volume || 0;

    if (prevVol > 0 && currVol > 0 && currVol < prevVol * 0.8) {
      const madeNewExtreme = direction === 'long'
        ? (curr.movimientos.some(m => m.high > prev.movimientos.reduce((mx, m2) => Math.max(mx, m2.high), 0)))
        : (curr.movimientos.some(m => m.low < prev.movimientos.reduce((mn, m2) => Math.min(mn, m2.low), Infinity)));

      if (madeNewExtreme) {
        signals.push({
          name: 'volume_divergence',
          detail: `New ${direction === 'long' ? 'high' : 'low'} on declining volume: ${currVol.toFixed(0)} vs ${prevVol.toFixed(0)} (-${((1 - currVol / prevVol) * 100).toFixed(0)}%)`,
        });
      }
    }
  }

  // ── 3. RSI divergence ───────────────────────────────────────────────────
  const closes = candles.map(c => c.close);
  const rsiValues = calculateRSI(closes, RSI_PERIOD);

  if (rsiValues.length >= candles.length && impulsos.length >= 2) {
    const lastTwo = impulsos.slice(-2);
    const [prev, curr] = lastTwo;

    const prevExtremeIdx = direction === 'long'
      ? prev.movimientos.reduce((best, m) => m.high > best.high ? m : best, prev.movimientos[0]).endIndex
      : prev.movimientos.reduce((best, m) => m.low < best.low ? m : best, prev.movimientos[0]).endIndex;
    const currExtremeIdx = direction === 'long'
      ? curr.movimientos.reduce((best, m) => m.high > best.high ? m : best, curr.movimientos[0]).endIndex
      : curr.movimientos.reduce((best, m) => m.low < best.low ? m : best, curr.movimientos[0]).endIndex;

    const prevRsi = rsiValues[prevExtremeIdx];
    const currRsi = rsiValues[currExtremeIdx];

    if (prevRsi != null && currRsi != null) {
      if (direction === 'long') {
        // Price higher high but RSI lower high
        const priceHigher = candles[currExtremeIdx]?.high > candles[prevExtremeIdx]?.high;
        const rsiLower = currRsi < prevRsi;
        if (priceHigher && rsiLower && currRsi > 60) {
          signals.push({
            name: 'rsi_divergence',
            detail: `Bearish RSI divergence: price made new high but RSI ${currRsi.toFixed(1)} < ${prevRsi.toFixed(1)}`,
          });
        }
      } else {
        // Price lower low but RSI higher low
        const priceLower = candles[currExtremeIdx]?.low < candles[prevExtremeIdx]?.low;
        const rsiHigher = currRsi > prevRsi;
        if (priceLower && rsiHigher && currRsi < 40) {
          signals.push({
            name: 'rsi_divergence',
            detail: `Bullish RSI divergence: price made new low but RSI ${currRsi.toFixed(1)} > ${prevRsi.toFixed(1)}`,
          });
        }
      }
    }
  }

  // ── 4. Failed impulso (falla) ───────────────────────────────────────────
  const fallas = (structures.fallas || []).filter(f => f.index > entryIndex);
  const relevantFallas = fallas.filter(f =>
    (direction === 'long' && f.originalDirection === 'up')
    || (direction === 'short' && f.originalDirection === 'down')
  );

  for (const falla of relevantFallas) {
    signals.push({
      name: 'failed_impulso',
      detail: `Falla at index ${falla.index}: ${falla.reason}. Broken checkpoint at ${falla.brokenCheckpoint.toFixed(4)}`,
    });
  }

  // ── Severity assessment ─────────────────────────────────────────────────
  const exhaustionDetected = signals.length > 0;
  const severity = signals.length >= 2 ? 'critical' : 'warning';

  return { exhaustionDetected, signals, severity };
}

/**
 * Manage an open position by combining trailing stop, partial exit, and agotamiento.
 *
 * This is the orchestrator: it reads all inputs and returns a single action recommendation.
 *
 * Decision priority:
 * 1. Full exit if stop is hit
 * 2. Partial exit if target reached and <50% exited
 * 3. Trail stop if new structural checkpoint is available
 * 4. Tighten stop if agotamiento is critical
 * 5. Hold otherwise
 *
 * @param {Position} position
 * @param {import('./structure-detector.mjs').Candle[]} candles
 * @param {import('./structure-detector.mjs').StructureResult} structures
 * @param {Object|null} regime - Regime gate output (from checkRegime)
 * @returns {ManagePositionResult}
 */
export function managePosition(position, candles, structures, regime) {
  const currentPrice = candles[candles.length - 1]?.close;
  if (!currentPrice) {
    return { action: 'hold', details: { reason: 'No current price available' } };
  }

  const { direction, currentStop, entryPrice } = position;

  // ── 1. Check if stop is hit ─────────────────────────────────────────────
  const stopHit = direction === 'long'
    ? currentPrice <= currentStop
    : currentPrice >= currentStop;

  if (stopHit) {
    return {
      action: 'full_exit',
      details: {
        reason: `Stop hit at $${currentStop}. Current price $${currentPrice}.`,
        exitPrice: currentStop,
        pnlPct: direction === 'long'
          ? ((currentStop - entryPrice) / entryPrice * 100).toFixed(2)
          : ((entryPrice - currentStop) / entryPrice * 100).toFixed(2),
      },
    };
  }

  // ── 2. Check partial exit ───────────────────────────────────────────────
  const partialResult = checkPartialExit(position, currentPrice, structures);
  if (partialResult.shouldExit) {
    return {
      action: 'partial_exit',
      details: {
        reason: partialResult.reason,
        exitPct: partialResult.exitPct,
        currentPrice,
      },
    };
  }

  // ── 3. Detect agotamiento ──────────────────────────────────────────────
  const agotamiento = detectAgotamiento(candles, structures, position);

  // ── 4. Update trailing stop ─────────────────────────────────────────────
  const trailResult = updateTrailingStop(position, structures, candles);

  // ── 5. Agotamiento overrides: tighten to NEAREST checkpoint ─────────────
  if (agotamiento.exhaustionDetected && agotamiento.severity === 'critical') {
    const allCheckpoints = (structures.checkpoints || [])
      .filter(cp => cp.index > position.entryIndex);

    // Find the nearest checkpoint to current price (not necessarily the best directional one)
    let nearest = null;
    let nearestDist = Infinity;

    for (const cp of allCheckpoints) {
      const valid = direction === 'long'
        ? cp.price < currentPrice && cp.price >= currentStop
        : cp.price > currentPrice && cp.price <= currentStop;

      if (!valid) continue;

      const dist = Math.abs(currentPrice - cp.price);
      if (dist < nearestDist) {
        nearestDist = dist;
        nearest = cp;
      }
    }

    // Also enforce the 2% ATR floor even when tightening
    const minStopDist = getMinStopDistance(entryPrice, candles);

    if (nearest) {
      const distFromPrice = Math.abs(currentPrice - nearest.price);
      if (distFromPrice >= minStopDist) {
        const tightenedStop = nearest.price;
        const improved = direction === 'long'
          ? tightenedStop > currentStop
          : tightenedStop < currentStop;

        if (improved) {
          return {
            action: 'trail_stop',
            details: {
              reason: `AGOTAMIENTO (${agotamiento.severity}): tightened to nearest checkpoint. ${agotamiento.signals.map(s => s.name).join(', ')}`,
              newStop: tightenedStop,
              checkpoint: nearest,
              agotamiento,
            },
          };
        }
      }
    }

    // If we cannot tighten further but agotamiento is critical, still report it
    if (trailResult.moved) {
      return {
        action: 'trail_stop',
        details: {
          reason: `${trailResult.reason} (AGOTAMIENTO ${agotamiento.severity}: ${agotamiento.signals.map(s => s.name).join(', ')})`,
          newStop: trailResult.newStop,
          checkpoint: trailResult.checkpoint,
          agotamiento,
        },
      };
    }

    // Cannot improve stop but exhaustion is real — warn
    return {
      action: 'hold',
      details: {
        reason: `AGOTAMIENTO ${agotamiento.severity} detected but cannot tighten stop further. Signals: ${agotamiento.signals.map(s => s.name).join(', ')}`,
        agotamiento,
        currentStop,
      },
    };
  }

  // ── 6. Regular trailing stop move ───────────────────────────────────────
  if (trailResult.moved) {
    // After partial exit at target, move remainder to breakeven
    let newStop = trailResult.newStop;
    let reason = trailResult.reason;

    if (position.partialExitPct > 0) {
      const breakeven = entryPrice;
      const beImproves = direction === 'long'
        ? breakeven > currentStop && breakeven < newStop
        : breakeven < currentStop && breakeven > newStop;

      // If current stop is below breakeven and we already took partials, ensure at least breakeven
      const belowBe = direction === 'long'
        ? currentStop < breakeven
        : currentStop > breakeven;

      if (belowBe) {
        const minDist = getMinStopDistance(entryPrice, candles);
        const beDistFromPrice = Math.abs(currentPrice - breakeven);
        if (beDistFromPrice >= minDist) {
          // Use whichever is more protective: breakeven or the structural level
          const useBreakeven = direction === 'long'
            ? breakeven > newStop
            : breakeven < newStop;
          if (useBreakeven) {
            newStop = breakeven;
            reason = `Post-partial-exit: stop moved to breakeven ($${breakeven})`;
          }
        }
      }
    }

    return {
      action: 'trail_stop',
      details: {
        reason,
        newStop,
        checkpoint: trailResult.checkpoint,
        agotamiento: agotamiento.exhaustionDetected ? agotamiento : null,
      },
    };
  }

  // ── 7. Regime degradation check ─────────────────────────────────────────
  if (regime) {
    const regimeAgainst = (direction === 'long' && regime.regime === 'BEARISH')
      || (direction === 'short' && regime.regime === 'BULLISH');

    if (regimeAgainst) {
      return {
        action: 'hold',
        details: {
          reason: `Regime now ${regime.regime} (against ${direction} position). Monitor closely for exit.`,
          regime: regime.regime,
          currentStop,
        },
      };
    }
  }

  // ── 8. Default: hold ────────────────────────────────────────────────────
  return {
    action: 'hold',
    details: {
      reason: 'No structural changes. Position within parameters.',
      currentStop,
      currentPrice,
      unrealizedPct: direction === 'long'
        ? ((currentPrice - entryPrice) / entryPrice * 100).toFixed(2)
        : ((entryPrice - currentPrice) / entryPrice * 100).toFixed(2),
      agotamiento: agotamiento.exhaustionDetected ? agotamiento : null,
    },
  };
}
