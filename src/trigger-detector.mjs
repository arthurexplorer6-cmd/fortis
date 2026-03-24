/**
 * Fortis Trigger Detector v0.1.0
 * Implements Fortis §10: entry triggers (gatillos)
 *
 * Two categories:
 * A) Reversal triggers — enter at CLOSE of trigger candle
 *    - Envolvente (engulfing)
 *    - Pinzas (tweezers)
 *    - Estrella (star / morning-evening star)
 *    - Falso rompimiento (false breakout)
 *
 * B) Continuation triggers — enter when price PASSES the zone (no wait for close)
 *    - Pullback perfecto (exact retest)
 *    - Pullback largo (deep retest, goes beyond line)
 *    - Pullback corto (shallow retest, doesn't reach line)
 *
 * All triggers require 3 CONDITIONS (§10 Requisitos):
 * 1. ZONE: price at a zone of interest (Etapa 1 line or Etapa 2 pattern)
 * 2. RATIO: minimum 1:1 risk/reward
 * 3. TRIGGER: valid entry pattern
 *
 * CONFIDENTIAL — Fortis system rules are proprietary.
 */

import { findNearbyLines, getActiveTrendLines } from './structure-detector.mjs';

// ─── Types ───────────────────────────────────────────────────────────────────

/**
 * @typedef {Object} TriggerSignal
 * @property {number} index - Candle index where trigger completes
 * @property {'long'|'short'} direction
 * @property {'envolvente'|'pinzas'|'estrella'|'falso_rompimiento'|'pullback_perfecto'|'pullback_largo'|'pullback_corto'} type
 * @property {'reversal'|'continuation'} category
 * @property {number} entryPrice - Suggested entry
 * @property {number} stopPrice - Stop loss (beyond pattern OR beyond line, whichever is farther)
 * @property {number} targetPrice - Target based on R:R
 * @property {number} riskRewardRatio - Calculated R:R
 * @property {number} quality - 0-1 quality score (ideal=1, minimum=lower)
 * @property {string} nearestLineId - ID of the zone line that triggered this
 * @property {string} reason - Human-readable description
 */

// ─── Reversal Triggers (§10.1) ──────────────────────────────────────────────

/**
 * Detect envolvente (engulfing) pattern
 * V2's body engulfs V1's range
 * Ideal: V2 body covers all of V1 range + wicks
 * Minimum: V2 close beyond V1 range
 *
 * Rule of 50%: at least 50% of pattern must be on rejection side of the line
 */
function detectEnvolvente(candles, index) {
  if (index < 1) return null;
  const v1 = candles[index - 1];
  const v2 = candles[index];

  const v1Range = v1.high - v1.low;
  const v2Body = Math.abs(v2.close - v2.open);
  if (v1Range === 0) return null;

  // Bullish envolvente: V1 red, V2 green, V2 body engulfs V1 range
  if (v1.close < v1.open && v2.close > v2.open) {
    const minEngulf = v2.close > v1.high; // Minimum: close above V1 high
    const idealEngulf = v2.open <= v1.low && v2.close >= v1.high; // Ideal: open below low, close above high

    if (minEngulf) {
      const quality = idealEngulf ? 1.0 : (v2Body >= v1Range ? 0.8 : 0.6);
      return {
        direction: 'long',
        type: 'envolvente',
        category: 'reversal',
        entryPrice: v2.close,
        patternLow: Math.min(v1.low, v2.low),
        patternHigh: v2.close,
        quality,
        reason: idealEngulf ? 'Ideal bullish engulfing' : 'Minimum bullish engulfing',
      };
    }
  }

  // Bearish envolvente: V1 green, V2 red, V2 body engulfs V1 range
  if (v1.close > v1.open && v2.close < v2.open) {
    const minEngulf = v2.close < v1.low;
    const idealEngulf = v2.open >= v1.high && v2.close <= v1.low;

    if (minEngulf) {
      const quality = idealEngulf ? 1.0 : (v2Body >= v1Range ? 0.8 : 0.6);
      return {
        direction: 'short',
        type: 'envolvente',
        category: 'reversal',
        entryPrice: v2.close,
        patternLow: v2.close,
        patternHigh: Math.max(v1.high, v2.high),
        quality,
        reason: idealEngulf ? 'Ideal bearish engulfing' : 'Minimum bearish engulfing',
      };
    }
  }

  return null;
}

/**
 * Detect pinzas (tweezers) pattern
 * V1 and V2 have similar ranges, V2 closes near V1's open
 * Ideal: ranges nearly identical
 * Minimum: ranges similar (within 30%)
 */
function detectPinzas(candles, index) {
  if (index < 1) return null;
  const v1 = candles[index - 1];
  const v2 = candles[index];

  const v1Range = v1.high - v1.low;
  const v2Range = v2.high - v2.low;
  if (v1Range === 0 || v2Range === 0) return null;

  const rangeRatio = Math.min(v1Range, v2Range) / Math.max(v1Range, v2Range);
  if (rangeRatio < 0.7) return null; // Ranges must be similar

  // Bullish pinzas: V1 red, V2 green, similar lows
  if (v1.close < v1.open && v2.close > v2.open) {
    const lowDiff = Math.abs(v1.low - v2.low) / v1Range;
    if (lowDiff <= 0.15) { // Lows within 15% of range
      const quality = rangeRatio >= 0.9 && lowDiff <= 0.05 ? 1.0 : 0.7;
      return {
        direction: 'long',
        type: 'pinzas',
        category: 'reversal',
        entryPrice: v2.close,
        patternLow: Math.min(v1.low, v2.low),
        patternHigh: Math.max(v1.high, v2.high),
        quality,
        reason: `Bullish tweezers (range ratio ${(rangeRatio*100).toFixed(0)}%, low diff ${(lowDiff*100).toFixed(1)}%)`,
      };
    }
  }

  // Bearish pinzas: V1 green, V2 red, similar highs
  if (v1.close > v1.open && v2.close < v2.open) {
    const highDiff = Math.abs(v1.high - v2.high) / v1Range;
    if (highDiff <= 0.15) {
      const quality = rangeRatio >= 0.9 && highDiff <= 0.05 ? 1.0 : 0.7;
      return {
        direction: 'short',
        type: 'pinzas',
        category: 'reversal',
        entryPrice: v2.close,
        patternLow: Math.min(v1.low, v2.low),
        patternHigh: Math.max(v1.high, v2.high),
        quality,
        reason: `Bearish tweezers (range ratio ${(rangeRatio*100).toFixed(0)}%, high diff ${(highDiff*100).toFixed(1)}%)`,
      };
    }
  }

  return null;
}

/**
 * Detect estrella (star) pattern — 3-candle pattern (morning/evening star)
 * V1: trend candle, V2: small body (indecision), V3: reversal candle
 * Ideal: V3 close beyond V1 range
 * Minimum: V3 close past 50% of V1 range
 */
function detectEstrella(candles, index) {
  if (index < 2) return null;
  const v1 = candles[index - 2];
  const v2 = candles[index - 1];
  const v3 = candles[index];

  const v1Range = v1.high - v1.low;
  const v2Body = Math.abs(v2.close - v2.open);
  const v1Body = Math.abs(v1.close - v1.open);
  if (v1Range === 0 || v1Body === 0) return null;

  // V2 must be small relative to V1 (indecision)
  if (v2Body / v1Body > 0.5) return null;

  // Morning star (bullish): V1 red, V3 green
  if (v1.close < v1.open && v3.close > v3.open) {
    const v1Mid = (v1.high + v1.low) / 2;
    const idealClose = v3.close > v1.high; // Beyond V1 range
    const minClose = v3.close > v1Mid; // Past 50%

    if (minClose) {
      const quality = idealClose ? 1.0 : 0.65;
      return {
        direction: 'long',
        type: 'estrella',
        category: 'reversal',
        entryPrice: v3.close,
        patternLow: Math.min(v1.low, v2.low, v3.low),
        patternHigh: v3.close,
        quality,
        reason: idealClose ? 'Ideal morning star' : 'Minimum morning star (V3 past 50% V1)',
      };
    }
  }

  // Evening star (bearish): V1 green, V3 red
  if (v1.close > v1.open && v3.close < v3.open) {
    const v1Mid = (v1.high + v1.low) / 2;
    const idealClose = v3.close < v1.low;
    const minClose = v3.close < v1Mid;

    if (minClose) {
      const quality = idealClose ? 1.0 : 0.65;
      return {
        direction: 'short',
        type: 'estrella',
        category: 'reversal',
        entryPrice: v3.close,
        patternLow: v3.close,
        patternHigh: Math.max(v1.high, v2.high, v3.high),
        quality,
        reason: idealClose ? 'Ideal evening star' : 'Minimum evening star (V3 past 50% V1)',
      };
    }
  }

  return null;
}

/**
 * Detect falso rompimiento (false breakout)
 * Price CROSSES a line and closes on the other side in the same candle
 * This is a reversal trigger — you enter in the direction of the rejection
 */
function detectFalsoRompimiento(candles, index, activeTrendLines) {
  if (index < 0 || activeTrendLines.length === 0) return null;
  const c = candles[index];

  const signals = [];

  for (const line of activeTrendLines) {
    const linePrice = line.slope * index + line.intercept;
    const tolerance = linePrice * 0.002; // 0.2% tolerance

    if (line.role === 'resistance') {
      // False breakout above resistance: high goes above, close comes back below
      if (c.high > linePrice + tolerance && c.close < linePrice - tolerance) {
        signals.push({
          direction: 'short',
          type: 'falso_rompimiento',
          category: 'reversal',
          entryPrice: c.close,
          patternLow: c.close,
          patternHigh: c.high,
          quality: (c.high - linePrice) / (c.high - c.low) > 0.3 ? 0.9 : 0.65,
          nearestLineId: line.id,
          reason: `False breakout above ${line.id} (${line.type} resistance at ${linePrice.toFixed(2)})`,
        });
      }
    }

    if (line.role === 'support') {
      // False breakout below support: low goes below, close comes back above
      if (c.low < linePrice - tolerance && c.close > linePrice + tolerance) {
        signals.push({
          direction: 'long',
          type: 'falso_rompimiento',
          category: 'reversal',
          entryPrice: c.close,
          patternLow: c.low,
          patternHigh: c.close,
          quality: (linePrice - c.low) / (c.high - c.low) > 0.3 ? 0.9 : 0.65,
          nearestLineId: line.id,
          reason: `False breakout below ${line.id} (${line.type} support at ${linePrice.toFixed(2)})`,
        });
      }
    }
  }

  // Return the highest quality signal
  if (signals.length === 0) return null;
  signals.sort((a, b) => b.quality - a.quality);
  return signals[0];
}

// ─── Continuation Triggers (§10.2) ──────────────────────────────────────────

/**
 * Detect pullback patterns after a breakout through a line
 *
 * Three types:
 * 1. Pullback perfecto: price retests the EXACT line, then continues
 * 2. Pullback largo: retest goes BEYOND the line (≥50% on continuation side)
 * 3. Pullback corto: retest doesn't reach the line (gap ≤ correction size)
 *
 * Requires: a prior breakout (line was broken in previous N candles)
 */
function detectPullback(candles, index, activeTrendLines, lookback = 20) {
  if (index < 3) return null;

  const signals = [];

  for (const line of activeTrendLines) {
    // Check if this line was recently broken (within lookback candles)
    let breakoutIndex = -1;
    let breakoutDirection = null;

    for (let i = Math.max(1, index - lookback); i < index - 1; i++) {
      const c = candles[i];
      const prevC = candles[i - 1];
      const linePriceI = line.slope * i + line.intercept;

      if (line.role === 'resistance') {
        // Breakout above resistance
        if (prevC.close < linePriceI && c.close > linePriceI) {
          breakoutIndex = i;
          breakoutDirection = 'long';
        }
      } else if (line.role === 'support') {
        // Breakout below support
        if (prevC.close > linePriceI && c.close < linePriceI) {
          breakoutIndex = i;
          breakoutDirection = 'short';
        }
      }
    }

    if (breakoutIndex < 0) continue;

    // Now check if current candle area is a pullback to the line
    const c = candles[index];
    const lineAtIndex = line.slope * index + line.intercept;
    const recentRange = candles.slice(Math.max(0, index - 5), index + 1)
      .reduce((max, cn) => Math.max(max, cn.high - cn.low), 0);
    const tolerance = recentRange * 0.3; // 30% of recent avg range as tolerance

    if (breakoutDirection === 'long') {
      // After breaking above resistance, pullback means price came back down toward the line
      // The broken resistance should now act as support
      const distToLine = c.low - lineAtIndex;

      if (distToLine >= -tolerance && distToLine <= tolerance * 3) {
        // Price is near the line — classify pullback type
        let pbType, quality;
        if (Math.abs(distToLine) <= tolerance * 0.5) {
          pbType = 'pullback_perfecto';
          quality = 0.95;
        } else if (distToLine < 0) {
          // Went beyond the line
          pbType = 'pullback_largo';
          quality = 0.8;
        } else {
          // Didn't reach the line
          pbType = 'pullback_corto';
          quality = 0.7;
        }

        // Confirm continuation: current candle should show rejection (bullish body)
        if (c.close > c.open && c.close > lineAtIndex) {
          signals.push({
            direction: 'long',
            type: pbType,
            category: 'continuation',
            entryPrice: c.close, // Enter at close for safety (or at line pass)
            patternLow: Math.min(c.low, lineAtIndex),
            patternHigh: c.high,
            quality,
            nearestLineId: line.id,
            reason: `${pbType} to ${line.id} after bullish breakout (line at ${lineAtIndex.toFixed(2)})`,
          });
        }
      }
    } else if (breakoutDirection === 'short') {
      // After breaking below support, pullback means price came back up toward the line
      const distToLine = lineAtIndex - c.high;

      if (distToLine >= -tolerance && distToLine <= tolerance * 3) {
        let pbType, quality;
        if (Math.abs(distToLine) <= tolerance * 0.5) {
          pbType = 'pullback_perfecto';
          quality = 0.95;
        } else if (distToLine < 0) {
          pbType = 'pullback_largo';
          quality = 0.8;
        } else {
          pbType = 'pullback_corto';
          quality = 0.7;
        }

        if (c.close < c.open && c.close < lineAtIndex) {
          signals.push({
            direction: 'short',
            type: pbType,
            category: 'continuation',
            entryPrice: c.close,
            patternLow: c.low,
            patternHigh: Math.max(c.high, lineAtIndex),
            quality,
            nearestLineId: line.id,
            reason: `${pbType} to ${line.id} after bearish breakout (line at ${lineAtIndex.toFixed(2)})`,
          });
        }
      }
    }
  }

  if (signals.length === 0) return null;
  signals.sort((a, b) => b.quality - a.quality);
  return signals[0];
}

// ─── Stop Loss Calculation (§10.1) ──────────────────────────────────────────

/**
 * Calculate stop loss per Fortis rules:
 * Stop = beyond pattern OR beyond line, whichever is FARTHER
 * Add a small buffer (0.1% of price)
 */
function calculateStop(signal, linePrice, slippageBuffer = 0.001) {
  if (signal.direction === 'long') {
    const beyondPattern = signal.patternLow * (1 - slippageBuffer);
    const beyondLine = linePrice ? linePrice * (1 - slippageBuffer) : beyondPattern;
    return Math.min(beyondPattern, beyondLine); // Farther = lower for longs
  } else {
    const beyondPattern = signal.patternHigh * (1 + slippageBuffer);
    const beyondLine = linePrice ? linePrice * (1 + slippageBuffer) : beyondPattern;
    return Math.max(beyondPattern, beyondLine); // Farther = higher for shorts
  }
}

// ─── Main Trigger Scanner ───────────────────────────────────────────────────

/**
 * Scan for all valid Fortis triggers at a given candle index
 *
 * Three conditions MUST be met (§10 Requisitos):
 * 1. ZONE: price near an active trend line (Etapa 1)
 * 2. RATIO: minimum rTarget R:R
 * 3. TRIGGER: valid entry pattern detected
 *
 * @param {Object} params
 * @param {Array} params.candles - OHLCV candles
 * @param {number} params.index - Current candle index to scan
 * @param {TrendLine[]} params.trendLines - All detected trend lines
 * @param {Impulso[]} params.impulsos - For target estimation
 * @param {Object} [params.opts]
 * @param {number} [params.opts.zoneTolerance=0.02] - 2% tolerance for "near a line"
 * @param {number} [params.opts.minRR=1.0] - Minimum R:R (Fortis says 1:1)
 * @param {number} [params.opts.rTarget=2.0] - Default R:R target
 * @param {number} [params.opts.pullbackLookback=20] - Candles to look back for breakout
 * @returns {TriggerSignal[]} Valid signals sorted by quality
 */
export function scanTriggers({ candles, index, trendLines, impulsos = [], opts = {} }) {
  const {
    zoneTolerance = 0.02,
    minRR = 1.0,
    rTarget = 2.0,
    pullbackLookback = 20,
  } = opts;

  if (!candles || index < 2 || index >= candles.length) return [];

  const activeLines = getActiveTrendLines(trendLines || []);
  const c = candles[index];
  const price = c.close;
  const signals = [];

  // ─── Condition 1: ZONE — is price near an active trend line? ────────────

  const nearbyLines = findNearbyLines(activeLines, price, index, zoneTolerance);

  // Even without nearby lines, false breakouts can create their own zone
  // So we check all reversal triggers against all active lines

  // ─── Condition 3: TRIGGER — detect patterns ─────────────────────────────

  // Reversal triggers (at zone)
  const triggers = [
    detectEnvolvente(candles, index),
    detectPinzas(candles, index),
    detectEstrella(candles, index),
    detectFalsoRompimiento(candles, index, activeLines),
  ].filter(Boolean);

  // Continuation triggers (pullback to broken line)
  const pullback = detectPullback(candles, index, activeLines, pullbackLookback);
  if (pullback) triggers.push(pullback);

  // ─── Apply zone filter for reversal triggers ────────────────────────────

  for (const trigger of triggers) {
    // Continuation triggers already validated their zone (the line they pulled back to)
    if (trigger.category === 'reversal' && !trigger.nearestLineId) {
      // Must be near a line
      if (nearbyLines.length === 0) continue;

      // Find the best matching line for this trigger direction
      const matchingLine = nearbyLines.find(l =>
        (trigger.direction === 'long' && l.role === 'support') ||
        (trigger.direction === 'short' && l.role === 'resistance')
      );
      if (!matchingLine) continue;
      trigger.nearestLineId = matchingLine.id;
    }

    // ─── Calculate stop and target ──────────────────────────────────────

    const nearestLine = activeLines.find(l => l.id === trigger.nearestLineId);
    const linePrice = nearestLine
      ? nearestLine.slope * index + nearestLine.intercept
      : null;

    const stopPrice = calculateStop(trigger, linePrice);
    const risk = Math.abs(trigger.entryPrice - stopPrice);

    if (risk === 0 || risk / trigger.entryPrice > 0.15) continue; // Skip invalid/too-wide stops

    // Target: use rTarget R:R by default
    // Could also use next structure level if available
    const targetPrice = trigger.direction === 'long'
      ? trigger.entryPrice + (risk * rTarget)
      : trigger.entryPrice - (risk * rTarget);

    const actualRR = risk > 0 ? Math.abs(targetPrice - trigger.entryPrice) / risk : 0;

    // ─── Condition 2: RATIO — minimum 1:1 ───────────────────────────────
    if (actualRR < minRR) continue;

    // ─── Rule of 50%: at least 50% of reversal pattern on rejection side ──
    if (trigger.category === 'reversal' && linePrice) {
      const patternSize = trigger.patternHigh - trigger.patternLow;
      if (patternSize > 0) {
        let rejectionSidePct;
        if (trigger.direction === 'long') {
          // Rejection side is below the line (support)
          rejectionSidePct = (linePrice - trigger.patternLow) / patternSize;
        } else {
          // Rejection side is above the line (resistance)
          rejectionSidePct = (trigger.patternHigh - linePrice) / patternSize;
        }
        if (rejectionSidePct < 0.5) continue; // Fails 50% rule
      }
    }

    // ─── Build final signal ─────────────────────────────────────────────

    signals.push({
      index,
      direction: trigger.direction,
      type: trigger.type,
      category: trigger.category,
      entryPrice: trigger.entryPrice,
      stopPrice,
      targetPrice,
      riskRewardRatio: parseFloat(actualRR.toFixed(2)),
      quality: trigger.quality,
      nearestLineId: trigger.nearestLineId || null,
      reason: trigger.reason,
    });
  }

  // Sort by quality (highest first)
  signals.sort((a, b) => b.quality - a.quality);

  return signals;
}

/**
 * Scan all candles for trigger signals (for backtesting)
 *
 * @param {Object} params
 * @param {Array} params.candles
 * @param {Object} params.structures - Output from detectStructures()
 * @param {Object} [params.opts] - Options passed to scanTriggers
 * @returns {TriggerSignal[]} All signals found
 */
export function scanAllTriggers({ candles, structures, opts = {} }) {
  const allSignals = [];

  // Start from index 30 to have enough history for structure detection
  for (let i = 30; i < candles.length; i++) {
    const signals = scanTriggers({
      candles,
      index: i,
      trendLines: structures.trendLines || [],
      impulsos: structures.impulsos || [],
      opts,
    });

    allSignals.push(...signals);
  }

  return allSignals;
}

/**
 * Summary statistics for detected triggers
 */
export function summarizeTriggers(signals) {
  if (signals.length === 0) {
    return { total: 0, byType: {}, byCategory: {}, byDirection: {}, avgQuality: 0 };
  }

  const byType = {};
  const byCategory = { reversal: 0, continuation: 0 };
  const byDirection = { long: 0, short: 0 };
  let qualitySum = 0;

  for (const s of signals) {
    byType[s.type] = (byType[s.type] || 0) + 1;
    byCategory[s.category]++;
    byDirection[s.direction]++;
    qualitySum += s.quality;
  }

  return {
    total: signals.length,
    byType,
    byCategory,
    byDirection,
    avgQuality: (qualitySum / signals.length).toFixed(3),
    avgRR: (signals.reduce((s, t) => s + t.riskRewardRatio, 0) / signals.length).toFixed(2),
  };
}

export {
  detectEnvolvente,
  detectPinzas,
  detectEstrella,
  detectFalsoRompimiento,
  detectPullback,
  calculateStop,
};
