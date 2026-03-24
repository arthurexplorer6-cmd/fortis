/**
 * Fortis Convergence Scorer v0.1.0
 * Implements §11: "Convergencia es la palabra más importante del sistema"
 *
 * Ideal convergence set (maximum quality):
 * 1. Zone Etapa 1 (structure line — from structure-detector)
 * 2. Pattern Etapa 2 in same zone (channels, wedges, doubles, H&S, triangles, flags)
 * 3. Volume divergence (volume decreasing at successive peaks/valleys)
 * 4. RSI divergence (price makes new high/low but RSI doesn't)
 * 5. Elliott Wave structure (position within wave count)
 *
 * With 3 of 5 factors = highly reliable trade
 *
 * CONFIDENTIAL — Fortis system rules are proprietary.
 */

import { detectEtapa2Patterns, findRelevantPatterns } from './pattern-detector.mjs';

// ─── Volume Analysis (§12) ──────────────────────────────────────────────────

/**
 * Detect volume divergence at key price points
 * Compares volume at successive peaks or valleys
 *
 * @param {Array} candles - OHLCV candles
 * @param {Array} pivotes - Detected pivot points from structure detector
 * @param {number} lookback - How many pivots to compare
 * @returns {Object[]} Detected volume divergences
 */
export function detectVolumeDivergence(candles, pivotes, lookback = 5) {
  const divergences = [];
  if (pivotes.length < 2) return divergences;

  // Sort pivots by index
  const sorted = [...pivotes].sort((a, b) => a.index - b.index);
  const recent = sorted.slice(-lookback);

  // Find pairs of highs and lows
  for (let i = 1; i < recent.length; i++) {
    const prev = recent[i - 1];
    const curr = recent[i];

    if (prev.index >= candles.length || curr.index >= candles.length) continue;

    const prevVol = candles[prev.index].volume;
    const currVol = candles[curr.index].volume;

    // Check if both are swing highs (same general area)
    const bothHighs = curr.price > candles[curr.index].low + (candles[curr.index].high - candles[curr.index].low) * 0.5
      && prev.price > candles[prev.index].low + (candles[prev.index].high - candles[prev.index].low) * 0.5;

    // Bearish divergence: higher price + lower volume at successive highs
    if (bothHighs && curr.price >= prev.price && currVol < prevVol * 0.85) {
      divergences.push({
        type: 'bearish_volume_divergence',
        index: curr.index,
        prevIndex: prev.index,
        priceChange: ((curr.price - prev.price) / prev.price * 100).toFixed(2) + '%',
        volumeChange: ((currVol - prevVol) / prevVol * 100).toFixed(1) + '%',
        strength: Math.min(1, (prevVol - currVol) / prevVol),
      });
    }

    // Bullish divergence: lower price + lower volume at successive lows
    const bothLows = curr.price < candles[curr.index].low + (candles[curr.index].high - candles[curr.index].low) * 0.5
      && prev.price < candles[prev.index].low + (candles[prev.index].high - candles[prev.index].low) * 0.5;

    if (bothLows && curr.price <= prev.price && currVol < prevVol * 0.85) {
      divergences.push({
        type: 'bullish_volume_divergence',
        index: curr.index,
        prevIndex: prev.index,
        priceChange: ((curr.price - prev.price) / prev.price * 100).toFixed(2) + '%',
        volumeChange: ((currVol - prevVol) / prevVol * 100).toFixed(1) + '%',
        strength: Math.min(1, (prevVol - currVol) / prevVol),
      });
    }
  }

  return divergences;
}

/**
 * Detect the Choki pattern (§12 — H-shaped volume pattern)
 * Spike of climactic volume + second attempt with much lower volume + RSI divergence
 * = high probability reversal entry
 *
 * @param {Array} candles - OHLCV candles
 * @param {number} lookback - Candles to look back
 * @returns {Object[]} Choki patterns found
 */
export function detectChokiPattern(candles, lookback = 30) {
  const patterns = [];
  if (candles.length < lookback) return patterns;

  const start = Math.max(0, candles.length - lookback);

  // Calculate average volume for context
  const avgVol = candles.slice(start).reduce((s, c) => s + c.volume, 0) / (candles.length - start);

  for (let i = start + 5; i < candles.length - 3; i++) {
    // Look for volume spike (climactic volume) — at least 2x average
    if (candles[i].volume < avgVol * 2) continue;

    // After the spike, look for second attempt with much lower volume
    for (let j = i + 2; j < Math.min(i + 15, candles.length); j++) {
      const secondAttempt = candles[j];
      const spikeCandle = candles[i];

      // Second attempt should be in similar price area
      const priceSimilar = Math.abs(secondAttempt.high - spikeCandle.high) / spikeCandle.high < 0.03
        || Math.abs(secondAttempt.low - spikeCandle.low) / spikeCandle.low < 0.03;

      if (!priceSimilar) continue;

      // Volume must be significantly lower (< 50% of spike)
      if (secondAttempt.volume > spikeCandle.volume * 0.5) continue;

      // Determine direction based on spike
      const isBearishChoki = spikeCandle.high >= secondAttempt.high; // Failed to make new high
      const isBullishChoki = spikeCandle.low <= secondAttempt.low;  // Failed to make new low

      if (isBearishChoki || isBullishChoki) {
        patterns.push({
          type: 'choki',
          index: j,
          spikeIndex: i,
          direction: isBearishChoki ? 'short' : 'long',
          spikeVolume: spikeCandle.volume,
          secondVolume: secondAttempt.volume,
          volumeRatio: (secondAttempt.volume / spikeCandle.volume).toFixed(3),
          strength: 1 - (secondAttempt.volume / spikeCandle.volume),
        });
      }
    }
  }

  return patterns;
}

/**
 * Detect volume compression (§12)
 * Progressively decreasing volume in a range = explosive breakout imminent
 *
 * @param {Array} candles
 * @param {number} windowSize - Candles to check
 * @returns {Object|null} Compression data if detected
 */
export function detectVolumeCompression(candles, windowSize = 10) {
  if (candles.length < windowSize) return null;

  const recent = candles.slice(-windowSize);
  const volumes = recent.map(c => c.volume);

  // Check if volumes are consistently declining
  let declines = 0;
  for (let i = 1; i < volumes.length; i++) {
    if (volumes[i] < volumes[i - 1]) declines++;
  }

  const declineRatio = declines / (volumes.length - 1);
  if (declineRatio < 0.6) return null; // Need at least 60% declining bars

  // Overall compression ratio
  const firstHalfAvg = volumes.slice(0, Math.floor(volumes.length / 2))
    .reduce((s, v) => s + v, 0) / Math.floor(volumes.length / 2);
  const secondHalfAvg = volumes.slice(Math.floor(volumes.length / 2))
    .reduce((s, v) => s + v, 0) / Math.ceil(volumes.length / 2);

  if (firstHalfAvg === 0) return null;
  const compressionRatio = secondHalfAvg / firstHalfAvg;

  if (compressionRatio > 0.7) return null; // Not compressed enough

  return {
    type: 'volume_compression',
    index: candles.length - 1,
    windowSize,
    compressionRatio: compressionRatio.toFixed(3),
    declineRatio: declineRatio.toFixed(2),
    signal: 'breakout_imminent',
    strength: 1 - compressionRatio,
  };
}

// ─── RSI Calculation ────────────────────────────────────────────────────────

/**
 * Calculate RSI for candle data
 * @param {Array} candles
 * @param {number} period - RSI period (default 14)
 * @returns {number[]} RSI values (first `period` values are null)
 */
export function calculateRSI(candles, period = 14) {
  const rsi = new Array(candles.length).fill(null);
  if (candles.length < period + 1) return rsi;

  let avgGain = 0;
  let avgLoss = 0;

  // Initial calculation
  for (let i = 1; i <= period; i++) {
    const change = candles[i].close - candles[i - 1].close;
    if (change > 0) avgGain += change;
    else avgLoss += Math.abs(change);
  }

  avgGain /= period;
  avgLoss /= period;

  rsi[period] = avgLoss === 0 ? 100 : 100 - (100 / (1 + avgGain / avgLoss));

  // Subsequent calculations (Wilder's smoothing)
  for (let i = period + 1; i < candles.length; i++) {
    const change = candles[i].close - candles[i - 1].close;
    const gain = change > 0 ? change : 0;
    const loss = change < 0 ? Math.abs(change) : 0;

    avgGain = (avgGain * (period - 1) + gain) / period;
    avgLoss = (avgLoss * (period - 1) + loss) / period;

    rsi[i] = avgLoss === 0 ? 100 : 100 - (100 / (1 + avgGain / avgLoss));
  }

  return rsi;
}

/**
 * Detect RSI divergence
 * Bearish: price makes higher high, RSI makes lower high
 * Bullish: price makes lower low, RSI makes higher low
 */
export function detectRSIDivergence(candles, pivotes, rsiPeriod = 14) {
  const rsi = calculateRSI(candles, rsiPeriod);
  const divergences = [];

  const sorted = [...pivotes].sort((a, b) => a.index - b.index);

  for (let i = 1; i < sorted.length; i++) {
    const prev = sorted[i - 1];
    const curr = sorted[i];

    if (!rsi[prev.index] || !rsi[curr.index]) continue;

    // Bearish divergence: higher price, lower RSI
    if (curr.price > prev.price && rsi[curr.index] < rsi[prev.index]) {
      divergences.push({
        type: 'bearish_rsi_divergence',
        index: curr.index,
        prevIndex: prev.index,
        priceDelta: ((curr.price - prev.price) / prev.price * 100).toFixed(2) + '%',
        rsiDelta: (rsi[curr.index] - rsi[prev.index]).toFixed(1),
        currentRSI: rsi[curr.index].toFixed(1),
        strength: Math.min(1, Math.abs(rsi[prev.index] - rsi[curr.index]) / 30),
      });
    }

    // Bullish divergence: lower price, higher RSI
    if (curr.price < prev.price && rsi[curr.index] > rsi[prev.index]) {
      divergences.push({
        type: 'bullish_rsi_divergence',
        index: curr.index,
        prevIndex: prev.index,
        priceDelta: ((curr.price - prev.price) / prev.price * 100).toFixed(2) + '%',
        rsiDelta: (rsi[curr.index] - rsi[prev.index]).toFixed(1),
        currentRSI: rsi[curr.index].toFixed(1),
        strength: Math.min(1, Math.abs(rsi[prev.index] - rsi[curr.index]) / 30),
      });
    }
  }

  return divergences;
}

// ─── Convergence Scorer ─────────────────────────────────────────────────────

/**
 * Score a trigger signal based on convergence factors
 *
 * Returns score 0-6 based on how many factors align:
 * 1. Zone Etapa 1 (already validated by trigger detector — always 1 if trigger exists)
 * 2. Pattern Etapa 2 (connected to pattern-detector.mjs)
 * 3. Multi-line confluence (multiple trendlines converging at entry)
 * 4. Volume divergence (declining volume at successive peaks/valleys)
 * 5. RSI divergence
 * 6. Volume compression (squeeze before breakout)
 * Note: Elliott Wave (§11 factor 5) replaced by volume_compression + multi_line_confluence
 *
 * @param {Object} params
 * @param {Object} params.signal - TriggerSignal from trigger-detector
 * @param {Array} params.candles
 * @param {Object} params.structures - from detectStructures
 * @param {Object} [params.opts]
 * @returns {Object} { score, factors, label }
 */
/**
 * Score convergence for a trigger signal
 * Uses scoreConvergenceSync internally
 */
export function scoreConvergence({ signal, candles, structures, trendLines = [] }) {
  return scoreConvergenceSync({ signal, candles, structures, trendLines });
}

export function scoreConvergenceSync({ signal, candles, structures, trendLines = [] }) {
  const factors = [];
  let score = 0;

  // Factor 1: Zone Etapa 1
  if (signal.nearestLineId) {
    factors.push({ name: 'zone_etapa1', present: true, detail: signal.nearestLineId });
    score++;
  }

  // Factor 2: Pattern Etapa 2 (channels, wedges, doubles, H&S, triangles, flags)
  try {
    const etapa2Patterns = detectEtapa2Patterns(candles, structures);
    const relevantPatterns = findRelevantPatterns(
      etapa2Patterns, signal.index, signal.entryPrice, signal.direction, 0.03
    );
    if (relevantPatterns.length > 0) {
      const best = relevantPatterns.reduce((a, b) => a.confidence > b.confidence ? a : b);
      factors.push({
        name: 'pattern_etapa2',
        present: true,
        detail: `${best.type} (${best.direction}, conf=${best.confidence.toFixed(2)})`
      });
      score++;
    } else {
      factors.push({ name: 'pattern_etapa2', present: false });
    }
  } catch (e) {
    factors.push({ name: 'pattern_etapa2', present: false, detail: 'error: ' + e.message });
  }

  // Factor 2b: Multiple lines converging
  // Simple check: count lines near entry from trendLines array
  const nearLines = (trendLines || []).filter(l => {
    if (l.eliminated) return false;
    const lineP = l.slope * signal.index + l.intercept;
    return Math.abs(lineP - signal.entryPrice) / signal.entryPrice <= 0.02;
  });
  if (nearLines.length >= 2) {
    factors.push({ name: 'multi_line_confluence', present: true, detail: `${nearLines.length} lines` });
    score++;
  } else {
    factors.push({ name: 'multi_line_confluence', present: false });
  }

  // Factor 3: Volume divergence
  const pivotes = structures.pivotes || [];
  const volumeDivs = detectVolumeDivergence(candles, pivotes, 8);
  const relevantVolDiv = volumeDivs.find(d => {
    const matchDir = (signal.direction === 'long' && d.type === 'bullish_volume_divergence')
      || (signal.direction === 'short' && d.type === 'bearish_volume_divergence');
    return matchDir && Math.abs(d.index - signal.index) <= 10;
  });
  if (relevantVolDiv) {
    factors.push({ name: 'volume_divergence', present: true, detail: relevantVolDiv.type });
    score++;
  } else {
    factors.push({ name: 'volume_divergence', present: false });
  }

  // Factor 4: RSI divergence
  const rsiDivs = detectRSIDivergence(candles, pivotes);
  const relevantRsiDiv = rsiDivs.find(d => {
    const matchDir = (signal.direction === 'long' && d.type === 'bullish_rsi_divergence')
      || (signal.direction === 'short' && d.type === 'bearish_rsi_divergence');
    return matchDir && Math.abs(d.index - signal.index) <= 10;
  });
  if (relevantRsiDiv) {
    factors.push({ name: 'rsi_divergence', present: true, detail: `RSI ${relevantRsiDiv.currentRSI}` });
    score++;
  } else {
    factors.push({ name: 'rsi_divergence', present: false });
  }

  // Factor 5: Volume compression
  const compression = detectVolumeCompression(candles.slice(0, signal.index + 1), 10);
  if (compression) {
    factors.push({ name: 'volume_compression', present: true, detail: compression.compressionRatio });
    score++;
  } else {
    factors.push({ name: 'volume_compression', present: false });
  }

  // C-2 FIX: Labels calibrated for 6-factor scale
  let label;
  if (score >= 5) label = 'A+ (outstanding)';
  else if (score >= 4) label = 'A (highly reliable)';
  else if (score >= 3) label = 'B+ (solid)';
  else if (score >= 2) label = 'B (tradeable)';
  else if (score >= 1) label = 'C (weak)';
  else label = 'D (skip)';

  return { score, maxScore: 6, factors, label };
}
