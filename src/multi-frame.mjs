/**
 * Multi-Frame Orchestrator v1.0.0 — Fortis §6 Cross-Timeframe Analysis
 *
 * Implements the five rules of multi-frame analysis:
 *   1. Lines are valid in their frame AND ONE frame below
 *   2. Strikes only count in the frame where the line was drawn
 *   3. Higher frame ALWAYS has priority
 *   4. Map construction: from highest frame to lowest
 *   5. Fractal principle: same rules apply at all timeframes
 *
 * Frame hierarchy (high to low): weekly -> daily -> 4h -> 1h -> 15min
 *
 * CONFIDENTIAL — Fortis trading infrastructure
 */

import { detectStructures, getActiveTrendLines } from './structure-detector.mjs';
import { scanPair } from './signal-monitor.mjs';
import { fetchCandles } from './data-fetcher.mjs';
import { scoreConvergenceSync } from './convergence-scorer.mjs';

// ─── Constants ──────────────────────────────────────────────────────────────

/** Frame hierarchy from highest to lowest timeframe */
const FRAME_HIERARCHY = ['1w', '1d', '4h', '1h', '15m'];

/** Frame weight for confluence scoring — higher frame = stronger weight */
const FRAME_WEIGHT = {
  '1w': 5,
  '1d': 4,
  '4h': 3,
  '1h': 2,
  '15m': 1,
};

/** Interval duration in milliseconds */
const INTERVAL_MS = {
  '15m': 15 * 60 * 1000,
  '1h':  60 * 60 * 1000,
  '4h':  4 * 60 * 60 * 1000,
  '1d':  24 * 60 * 60 * 1000,
  '1w':  7 * 24 * 60 * 60 * 1000,
};

/**
 * Candle ratio between adjacent frames.
 * How many lower-frame candles fit in one higher-frame candle.
 */
const FRAME_RATIO = {
  '1w:1d': 7,
  '1d:4h': 6,
  '4h:1h': 4,
  '1h:15m': 4,
};

/** Default lookback days per frame for structure detection */
const LOOKBACK_DAYS = {
  '1w': 365,
  '1d': 180,
  '4h': 60,
  '1h': 30,
  '15m': 7,
};

// ─── Types ──────────────────────────────────────────────────────────────────

/**
 * @typedef {Object} ConfluenceZone
 * @property {number} price       - Central price of the zone
 * @property {number} priceHigh   - Upper bound of the zone
 * @property {number} priceLow    - Lower bound of the zone
 * @property {'support'|'resistance'|'mixed'} role - Zone role
 * @property {number} strength    - Composite score (frames * touches * weight)
 * @property {string[]} frames    - Which frames contribute to this zone
 * @property {Array<{frame: string, type: string, price: number, touches: number}>} sources
 */

/**
 * @typedef {Object} GateDecision
 * @property {boolean} allowed    - Whether signal is allowed through
 * @property {number} modifier    - Size modifier (0.0 = block, 0.5 = reduce, 1.0 = normal, 1.5 = boost)
 * @property {string} reason      - Human-readable explanation
 * @property {ConfluenceZone[]} zones - Nearby confluence zones
 */

/**
 * @typedef {Object} ProjectedTrendLine
 * @property {string} id            - Original line ID prefixed with source frame
 * @property {string} sourceFrame   - Frame where the line was drawn
 * @property {string} targetFrame   - Frame the line is projected into
 * @property {number} slope         - Adjusted slope for target frame indices
 * @property {number} intercept     - Adjusted intercept for target frame indices
 * @property {'support'|'resistance'} role
 * @property {boolean} confirmed
 * @property {number} strikes       - Inherited from source (strikes only count in source frame per §6)
 * @property {boolean} strikesFrozen - Always true for projected lines (§6 rule 2)
 */

/**
 * @typedef {Object} MultiFrameResult
 * @property {Object<string, import('./structure-detector.mjs').StructureResult>} frames
 * @property {ConfluenceZone[]} zones
 * @property {string[]} hierarchy - Frames analyzed, ordered high to low
 * @property {string} coin
 * @property {string} analyzedAt
 */

// ─── Helpers ────────────────────────────────────────────────────────────────

/**
 * Sort frames from highest to lowest according to FRAME_HIERARCHY.
 * Unknown frames are placed at the end.
 *
 * @param {string[]} frames
 * @returns {string[]}
 */
function sortFramesHighToLow(frames) {
  return [...frames].sort((a, b) => {
    const ai = FRAME_HIERARCHY.indexOf(a);
    const bi = FRAME_HIERARCHY.indexOf(b);
    return (ai === -1 ? 99 : ai) - (bi === -1 ? 99 : bi);
  });
}

/**
 * Get the frame one level above in the hierarchy.
 * Returns null if already at the top or frame not found.
 *
 * @param {string} frame
 * @returns {string|null}
 */
function getHigherFrame(frame) {
  const idx = FRAME_HIERARCHY.indexOf(frame);
  if (idx <= 0) return null;
  return FRAME_HIERARCHY[idx - 1];
}

/**
 * Get the frame one level below in the hierarchy.
 * Returns null if already at the bottom or frame not found.
 *
 * @param {string} frame
 * @returns {string|null}
 */
function getLowerFrame(frame) {
  const idx = FRAME_HIERARCHY.indexOf(frame);
  if (idx === -1 || idx >= FRAME_HIERARCHY.length - 1) return null;
  return FRAME_HIERARCHY[idx + 1];
}

/**
 * Check if frameA is higher than or equal to frameB in the hierarchy.
 *
 * @param {string} frameA
 * @param {string} frameB
 * @returns {boolean}
 */
function isHigherOrEqual(frameA, frameB) {
  const a = FRAME_HIERARCHY.indexOf(frameA);
  const b = FRAME_HIERARCHY.indexOf(frameB);
  if (a === -1 || b === -1) return false;
  return a <= b;
}

/**
 * Get the price of a trendline at a given candle index.
 *
 * @param {Object} line - TrendLine with slope and intercept
 * @param {number} index
 * @returns {number}
 */
function trendLinePrice(line, index) {
  return line.slope * index + line.intercept;
}

/**
 * Collect all structural price levels from a StructureResult.
 * Returns checkpoints, pivotes, and active trendline levels at the last candle.
 *
 * @param {Object} structures - From detectStructures()
 * @param {number} lastIndex  - Index of the last candle
 * @returns {Array<{price: number, type: string, touches: number}>}
 */
function collectPriceLevels(structures, lastIndex) {
  const levels = [];

  // Checkpoints (support/resistance from impulsos and frozen cajas)
  for (const cp of (structures.checkpoints || [])) {
    levels.push({
      price: cp.price,
      type: cp.type,
      touches: 1,
    });
  }

  // Pivotes (direction change points)
  for (const p of (structures.pivotes || [])) {
    levels.push({
      price: p.price,
      type: 'pivot',
      touches: 1,
    });
  }

  // Active trendline levels at the last candle
  const activeLines = getActiveTrendLines(structures.trendLines || []);
  for (const line of activeLines) {
    const priceAtEnd = trendLinePrice(line, lastIndex);
    if (priceAtEnd > 0) {
      levels.push({
        price: priceAtEnd,
        type: line.role || 'trendline',
        touches: (line.anchors || []).length,
      });
    }
  }

  return levels;
}

// ─── Core Functions ─────────────────────────────────────────────────────────

/**
 * Analyze a coin across all frames, building the structural map
 * from highest to lowest frame per Fortis §6 rule 4.
 *
 * @param {string} coin - Asset symbol (e.g., 'BTC', 'ETH')
 * @param {string[]} [frames=['1d','4h','1h']] - Frames to analyze
 * @returns {Promise<MultiFrameResult>} Multi-frame analysis with structures per frame + cross-frame zones
 */
export async function analyzeMultiFrame(coin, frames = ['1d', '4h', '1h']) {
  const orderedFrames = sortFramesHighToLow(frames);
  const frameStructures = {};
  const frameCandles = {};

  // §6 Rule 4: Build map from highest frame to lowest
  for (const frame of orderedFrames) {
    const days = LOOKBACK_DAYS[frame] || 90;
    try {
      const candles = await fetchCandles({ coin, interval: frame, days });
      if (!candles || candles.length < 30) {
        console.warn(`[multi-frame] ${coin} ${frame}: insufficient data (${candles?.length || 0} candles)`);
        continue;
      }

      const structures = detectStructures(candles);
      frameStructures[frame] = structures;
      frameCandles[frame] = candles;
    } catch (err) {
      console.warn(`[multi-frame] ${coin} ${frame}: fetch/detect failed — ${err.message}`);
    }
  }

  // Find confluence zones across frames
  const zones = findConfluenceZones(frameStructures, 0.015);

  return {
    frames: frameStructures,
    candles: frameCandles,
    zones,
    hierarchy: orderedFrames.filter(f => f in frameStructures),
    coin,
    analyzedAt: new Date().toISOString(),
  };
}

/**
 * Find zones where structures from multiple frames converge.
 * A confluence zone = price level with support/resistance from 2+ frames.
 *
 * Scoring: (number of frames) * sum(frame weight * touches per source)
 *
 * @param {Object<string, Object>} frameStructures - { '1d': structures, '4h': structures, ... }
 * @param {number} [tolerance=0.015] - Price tolerance for matching (default 1.5%)
 * @returns {ConfluenceZone[]} Sorted confluence zones with frame sources (strongest first)
 */
export function findConfluenceZones(frameStructures, tolerance = 0.015) {
  // Step 1: Collect all price levels from all frames
  /** @type {Array<{price: number, type: string, touches: number, frame: string}>} */
  const allLevels = [];

  for (const [frame, structures] of Object.entries(frameStructures)) {
    const candles = structures.rangos || [];
    const lastIndex = candles.length > 0 ? candles.length - 1 : 0;
    const levels = collectPriceLevels(structures, lastIndex);

    for (const lvl of levels) {
      allLevels.push({ ...lvl, frame });
    }
  }

  if (allLevels.length === 0) return [];

  // Step 2: Group by proximity (within tolerance %)
  // Sort by price to make clustering efficient
  allLevels.sort((a, b) => a.price - b.price);

  const zones = [];
  const used = new Set();

  for (let i = 0; i < allLevels.length; i++) {
    if (used.has(i)) continue;

    const cluster = [allLevels[i]];
    used.add(i);
    const anchor = allLevels[i].price;

    // Find all levels within tolerance of the anchor
    for (let j = i + 1; j < allLevels.length; j++) {
      if (used.has(j)) continue;
      if (Math.abs(allLevels[j].price - anchor) / anchor <= tolerance) {
        cluster.push(allLevels[j]);
        used.add(j);
      } else {
        // Sorted — once we exceed tolerance, stop
        break;
      }
    }

    // Only keep clusters with 2+ sources
    if (cluster.length < 2) continue;

    // Check how many distinct frames contribute
    const distinctFrames = [...new Set(cluster.map(c => c.frame))];

    // Build sources list
    const sources = cluster.map(c => ({
      frame: c.frame,
      type: c.type,
      price: c.price,
      touches: c.touches,
    }));

    // Determine zone role
    const supportCount = cluster.filter(c => c.type === 'support' || c.type === 'pivot').length;
    const resistanceCount = cluster.filter(c => c.type === 'resistance').length;
    let role = 'mixed';
    if (supportCount > 0 && resistanceCount === 0) role = 'support';
    else if (resistanceCount > 0 && supportCount === 0) role = 'resistance';

    // Calculate zone price bounds
    const prices = cluster.map(c => c.price);
    const avgPrice = prices.reduce((s, p) => s + p, 0) / prices.length;
    const minPrice = Math.min(...prices);
    const maxPrice = Math.max(...prices);

    // Score: frames count * sum(frameWeight * touches)
    let weightedScore = 0;
    for (const c of cluster) {
      weightedScore += (FRAME_WEIGHT[c.frame] || 1) * Math.max(1, c.touches);
    }
    const strength = distinctFrames.length * weightedScore;

    zones.push({
      price: +avgPrice.toFixed(avgPrice > 100 ? 2 : 6),
      priceHigh: +maxPrice.toFixed(maxPrice > 100 ? 2 : 6),
      priceLow: +minPrice.toFixed(minPrice > 100 ? 2 : 6),
      role,
      strength,
      frames: distinctFrames,
      frameCount: distinctFrames.length,
      sources,
    });
  }

  // Sort by strength descending
  zones.sort((a, b) => b.strength - a.strength);
  return zones;
}

/**
 * Gate a signal from a lower frame using higher frame context.
 * Implements "frame superior SIEMPRE tiene prioridad" (§6 rule 3).
 *
 * Gating logic:
 * - Signal AGAINST higher-frame impulso direction: blocked (modifier=0) or reduced (modifier=0.5)
 * - Signal WITH higher-frame direction + near higher-frame zone: boosted (modifier=1.5)
 * - Signal WITH higher-frame direction, no zone nearby: normal (modifier=1.0)
 * - Higher frame is neutral: allow with slight reduction (modifier=0.8)
 *
 * @param {Object} signal - Signal from scanPair() with direction, entryPrice, coin, interval
 * @param {Object} higherFrameStructures - StructureResult from the frame ABOVE
 * @param {string} signalFrame - The frame the signal was generated in (e.g., '1h')
 * @returns {GateDecision}
 */
export function gateByHigherFrame(signal, higherFrameStructures, signalFrame) {
  const higherFrame = getHigherFrame(signalFrame);
  const result = {
    allowed: true,
    modifier: 1.0,
    reason: '',
    zones: [],
  };

  if (!higherFrameStructures) {
    result.reason = `No higher-frame data available above ${signalFrame}`;
    return result;
  }

  // Determine higher-frame bias
  const bias = higherFrameStructures.currentBias || 'neutral'; // 'bullish', 'bearish', 'neutral'
  const sigDir = signal.direction; // 'long' or 'short'

  // Map signal direction to structural direction
  const sigStructDir = sigDir === 'long' ? 'bullish' : 'bearish';

  // Check if entry price is near a higher-frame checkpoint
  const checkpoints = higherFrameStructures.checkpoints || [];
  const entryPrice = signal.entryPrice;
  const nearbyCheckpoints = checkpoints.filter(cp =>
    Math.abs(cp.price - entryPrice) / entryPrice <= 0.02
  );

  // Check for higher-frame trendlines near entry
  const activeLines = getActiveTrendLines(higherFrameStructures.trendLines || []);
  const rangos = higherFrameStructures.rangos || [];
  const lastIndex = rangos.length > 0 ? rangos.length - 1 : 0;
  const nearbyLines = activeLines.filter(line => {
    const lineP = trendLinePrice(line, lastIndex);
    return Math.abs(lineP - entryPrice) / entryPrice <= 0.02;
  });

  // Collect nearby zones for the response
  const nearbyZones = [];
  for (const cp of nearbyCheckpoints) {
    nearbyZones.push({
      price: cp.price,
      type: cp.type,
      source: `${higherFrame || 'higher'} checkpoint`,
    });
  }
  for (const line of nearbyLines) {
    nearbyZones.push({
      price: trendLinePrice(line, lastIndex),
      type: line.role,
      source: `${higherFrame || 'higher'} trendline`,
    });
  }
  result.zones = nearbyZones;

  // §6 Rule 3: Higher frame ALWAYS has priority
  if (bias === 'neutral') {
    // Higher frame has no clear direction — allow with caution
    result.modifier = 0.8;
    result.reason = `Higher frame (${higherFrame || '?'}) is neutral — reduced sizing`;
    return result;
  }

  const aligned = sigStructDir === bias;

  if (!aligned) {
    // Signal goes AGAINST higher frame direction
    // Check if near a higher-frame support/resistance that could act as reversal zone
    const atReversalZone = nearbyCheckpoints.some(cp => {
      if (sigDir === 'long' && cp.type === 'support') return true;
      if (sigDir === 'short' && cp.type === 'resistance') return true;
      return false;
    });

    if (atReversalZone) {
      // Counter-trend but at a strong higher-frame level — allow with reduction
      result.modifier = 0.5;
      result.reason = `Counter to ${higherFrame} ${bias} bias, but at higher-frame ${sigDir === 'long' ? 'support' : 'resistance'} — reduced sizing`;
    } else {
      // Counter-trend and not at a meaningful level — block
      result.allowed = false;
      result.modifier = 0;
      result.reason = `Blocked: ${sigDir} signal against ${higherFrame} ${bias} bias, no higher-frame reversal zone nearby`;
    }
    return result;
  }

  // Signal aligns with higher frame
  if (nearbyCheckpoints.length > 0 || nearbyLines.length > 0) {
    // At a higher-frame structural level — boost
    result.modifier = 1.5;
    const levelTypes = [
      ...nearbyCheckpoints.map(cp => cp.type),
      ...nearbyLines.map(l => l.role),
    ];
    result.reason = `Aligned with ${higherFrame} ${bias} bias + near higher-frame ${[...new Set(levelTypes)].join('/')} — boosted`;
  } else {
    // Aligned but no nearby structure
    result.modifier = 1.0;
    result.reason = `Aligned with ${higherFrame} ${bias} bias`;
  }

  return result;
}

/**
 * Project higher-frame trendlines into a lower frame.
 * "Lines are valid in their frame AND ONE frame below" (§6 rule 1).
 *
 * Projected lines inherit their source frame's strike rules but strikes are FROZEN
 * in the projected frame (§6 rule 2: strikes only count in the original frame).
 *
 * @param {Array} trendLines - TrendLines from higher frame
 * @param {string} sourceFrame - e.g. '4h'
 * @param {string} targetFrame - e.g. '1h' (must be exactly one frame below sourceFrame)
 * @param {Array} targetCandles - Candles in the target frame (need timestamps for alignment)
 * @param {Array} sourceCandles - Candles in the source frame (need timestamps for alignment)
 * @returns {ProjectedTrendLine[]} Projected trendlines with adjusted indices
 */
export function projectTrendLines(trendLines, sourceFrame, targetFrame, targetCandles, sourceCandles) {
  // Validate that targetFrame is exactly one below sourceFrame
  const expectedTarget = getLowerFrame(sourceFrame);
  if (expectedTarget !== targetFrame) {
    console.warn(`[multi-frame] projectTrendLines: ${targetFrame} is not one below ${sourceFrame} (expected ${expectedTarget}). Projection may be inaccurate.`);
  }

  if (!targetCandles || targetCandles.length === 0 || !sourceCandles || sourceCandles.length === 0) {
    return [];
  }

  const activeLines = trendLines.filter(l => !l.eliminated);
  if (activeLines.length === 0) return [];

  // Build timestamp-to-index map for target frame
  // We need to convert source frame candle indices to target frame candle indices
  const targetTimestamps = targetCandles.map(c => c.timestamp);

  /**
   * Find the closest target-frame candle index for a given timestamp.
   * Uses binary search for efficiency.
   */
  function findTargetIndex(timestamp) {
    let lo = 0;
    let hi = targetTimestamps.length - 1;

    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      if (targetTimestamps[mid] < timestamp) lo = mid + 1;
      else if (targetTimestamps[mid] > timestamp) hi = mid - 1;
      else return mid;
    }

    // Return closest
    if (lo >= targetTimestamps.length) return targetTimestamps.length - 1;
    if (hi < 0) return 0;
    return (Math.abs(targetTimestamps[lo] - timestamp) < Math.abs(targetTimestamps[hi] - timestamp))
      ? lo : hi;
  }

  const projected = [];

  for (const line of activeLines) {
    // Get two points on the source-frame line using anchor indices or synthetic points
    const anchors = line.anchors || [];
    let srcIdx1, srcIdx2, price1, price2;

    if (anchors.length >= 2) {
      srcIdx1 = anchors[0].index;
      srcIdx2 = anchors[anchors.length - 1].index;
    } else {
      // Use first and last source candle for horizontal/single-anchor lines
      srcIdx1 = 0;
      srcIdx2 = sourceCandles.length - 1;
    }

    price1 = trendLinePrice(line, srcIdx1);
    price2 = trendLinePrice(line, srcIdx2);

    // Convert source indices to timestamps
    const ts1 = sourceCandles[Math.min(srcIdx1, sourceCandles.length - 1)]?.timestamp;
    const ts2 = sourceCandles[Math.min(srcIdx2, sourceCandles.length - 1)]?.timestamp;

    if (ts1 == null || ts2 == null) continue;

    // Map timestamps to target-frame indices
    const tgtIdx1 = findTargetIndex(ts1);
    const tgtIdx2 = findTargetIndex(ts2);

    // Compute new slope and intercept in target-frame index space
    let newSlope, newIntercept;
    if (tgtIdx1 === tgtIdx2) {
      // Horizontal line (or same index — treat as horizontal)
      newSlope = 0;
      newIntercept = price1;
    } else {
      newSlope = (price2 - price1) / (tgtIdx2 - tgtIdx1);
      newIntercept = price1 - newSlope * tgtIdx1;
    }

    projected.push({
      id: `${sourceFrame}:${line.id}`,
      sourceFrame,
      targetFrame,
      slope: newSlope,
      intercept: newIntercept,
      role: line.role,
      type: line.type,
      confirmed: line.confirmed,
      strikes: line.strikes,
      maxStrikes: line.maxStrikes,
      strikesFrozen: true, // §6 rule 2: strikes only count in original frame
      anchors: [
        { index: tgtIdx1, price: price1 },
        { index: tgtIdx2, price: price2 },
      ],
    });
  }

  return projected;
}

/**
 * Full multi-frame scan — analyze coin across frames and produce gated signals.
 *
 * Pipeline:
 *   1. analyzeMultiFrame for the coin (structures per frame)
 *   2. Find confluence zones across frames
 *   3. Scan signals in each frame via scanPair
 *   4. Gate lower-frame signals by higher-frame context (§6 rule 3)
 *   5. Boost signals at confluence zones
 *   6. Project higher-frame trendlines into lower frames (§6 rule 1)
 *
 * @param {string} coin - Asset symbol
 * @param {Object} [opts]
 * @param {string[]} [opts.frames=['1d','4h','1h']] - Frames to analyze
 * @param {Object} [opts.universe] - Not used directly but forwarded for compatibility
 * @returns {Promise<Object>} Enhanced signal list with multi-frame context
 */
export async function multiFrameScan(coin, opts = {}) {
  const { frames = ['1d', '4h', '1h'] } = opts;

  // Step 1: Analyze all frames (structures + candles)
  const mfAnalysis = await analyzeMultiFrame(coin, frames);

  // Step 2: Confluence zones are already computed in analyzeMultiFrame
  const zones = mfAnalysis.zones;

  // Step 3: Scan signals in each frame
  const orderedFrames = sortFramesHighToLow(frames);
  const allSignals = [];

  for (const frame of orderedFrames) {
    if (!(frame in mfAnalysis.frames)) continue;
    try {
      const signals = await scanPair(coin, frame);
      for (const sig of signals) {
        sig._sourceFrame = frame;
      }
      allSignals.push(...signals);
    } catch (err) {
      console.warn(`[multi-frame] scanPair ${coin} ${frame} failed: ${err.message}`);
    }
  }

  // Step 4: Gate lower-frame signals by higher-frame context
  const gatedSignals = [];
  const gateDecisions = [];

  for (const sig of allSignals) {
    const frame = sig._sourceFrame || sig.interval;
    const higherFrame = getHigherFrame(frame);

    if (!higherFrame || !(higherFrame in mfAnalysis.frames)) {
      // Top frame or no higher data — allow without gating
      sig.multiFrame = {
        gated: false,
        modifier: 1.0,
        reason: higherFrame ? `No ${higherFrame} data for gating` : 'Top frame — no gating needed',
        confluenceZones: [],
      };
      gatedSignals.push(sig);
      continue;
    }

    const decision = gateByHigherFrame(sig, mfAnalysis.frames[higherFrame], frame);
    gateDecisions.push({
      signal: `${sig.coin} ${frame} ${sig.direction} ${sig.triggerType}`,
      ...decision,
    });

    if (!decision.allowed) {
      continue; // Signal blocked by higher frame
    }

    sig.multiFrame = {
      gated: true,
      modifier: decision.modifier,
      reason: decision.reason,
      higherFrameBias: mfAnalysis.frames[higherFrame]?.currentBias || 'unknown',
      confluenceZones: [],
    };

    gatedSignals.push(sig);
  }

  // Step 5: Boost signals at confluence zones
  for (const sig of gatedSignals) {
    const entryPrice = sig.entryPrice;
    const nearbyZones = zones.filter(z =>
      Math.abs(z.price - entryPrice) / entryPrice <= 0.02
    );

    if (nearbyZones.length > 0) {
      sig.multiFrame.confluenceZones = nearbyZones;

      // Apply confluence boost: strongest zone with 2+ frames gets +0.3 modifier
      const bestZone = nearbyZones[0]; // Already sorted by strength
      if (bestZone.frameCount >= 2) {
        const confluenceBoost = 0.3;
        sig.multiFrame.modifier = Math.min(2.0, (sig.multiFrame.modifier || 1.0) + confluenceBoost);
        sig.multiFrame.reason += ` | Confluence zone (${bestZone.frameCount} frames, strength ${bestZone.strength})`;
      }
    }
  }

  // Step 6: Project higher-frame trendlines into lower frames
  const projectedLines = {};
  for (let i = 0; i < orderedFrames.length - 1; i++) {
    const sourceFrame = orderedFrames[i];
    const targetFrame = orderedFrames[i + 1];

    // Only project one level down per §6 rule 1
    if (getLowerFrame(sourceFrame) !== targetFrame) continue;

    const sourceStructures = mfAnalysis.frames[sourceFrame];
    const sourceCandles = mfAnalysis.candles?.[sourceFrame];
    const targetCandles = mfAnalysis.candles?.[targetFrame];

    if (!sourceStructures?.trendLines || !sourceCandles || !targetCandles) continue;

    const projected = projectTrendLines(
      sourceStructures.trendLines,
      sourceFrame,
      targetFrame,
      targetCandles,
      sourceCandles,
    );

    if (projected.length > 0) {
      projectedLines[`${sourceFrame}->${targetFrame}`] = projected;
    }
  }

  // Sort: higher modifier first, then convergence, then quality
  gatedSignals.sort((a, b) =>
    (b.multiFrame?.modifier || 1) - (a.multiFrame?.modifier || 1)
    || (b.convergence || 0) - (a.convergence || 0)
    || (b.quality || 0) - (a.quality || 0)
  );

  return {
    coin,
    signals: gatedSignals,
    zones,
    projectedLines,
    hierarchy: mfAnalysis.hierarchy,
    frameBiases: Object.fromEntries(
      mfAnalysis.hierarchy.map(f => [f, mfAnalysis.frames[f]?.currentBias || 'neutral'])
    ),
    gateDecisions,
    scannedAt: new Date().toISOString(),
    framesAnalyzed: mfAnalysis.hierarchy.length,
    totalSignalsBeforeGating: allSignals.length,
    totalSignalsAfterGating: gatedSignals.length,
  };
}

/**
 * Format multi-frame scan results as human-readable text.
 *
 * @param {Object} result - From multiFrameScan()
 * @returns {string}
 */
export function formatMultiFrameScan(result) {
  let text = `=== Multi-Frame Scan: ${result.coin} ===\n`;
  text += `Frames: ${result.hierarchy.join(' > ')} (high to low)\n`;
  text += `Scanned: ${result.scannedAt}\n\n`;

  // Frame biases
  text += `Frame Biases:\n`;
  for (const [frame, bias] of Object.entries(result.frameBiases)) {
    const icon = bias === 'bullish' ? '+' : bias === 'bearish' ? '-' : '~';
    text += `  [${icon}] ${frame}: ${bias}\n`;
  }
  text += '\n';

  // Confluence zones
  if (result.zones.length > 0) {
    text += `Confluence Zones (${result.zones.length}):\n`;
    for (const z of result.zones.slice(0, 5)) {
      text += `  $${z.price} [${z.role}] — ${z.frameCount} frames (${z.frames.join(', ')}) — strength ${z.strength}\n`;
    }
    text += '\n';
  }

  // Projected trendlines
  const projKeys = Object.keys(result.projectedLines || {});
  if (projKeys.length > 0) {
    text += `Projected Trendlines:\n`;
    for (const key of projKeys) {
      const lines = result.projectedLines[key];
      text += `  ${key}: ${lines.length} line(s)\n`;
    }
    text += '\n';
  }

  // Gating summary
  if (result.totalSignalsBeforeGating > result.totalSignalsAfterGating) {
    const blocked = result.totalSignalsBeforeGating - result.totalSignalsAfterGating;
    text += `Gating: ${blocked}/${result.totalSignalsBeforeGating} signal(s) blocked by higher-frame context\n\n`;
  }

  // Signals
  if (result.signals.length === 0) {
    text += `No actionable multi-frame signals found.\n`;
    return text;
  }

  text += `Signals (${result.signals.length}):\n\n`;
  for (const s of result.signals) {
    const arrow = s.direction === 'long' ? 'LONG' : 'SHORT';
    const tierLabel = s.tier === 1 ? 'T1' : s.tier === 2 ? 'T2' : 'T3';
    const mod = s.multiFrame?.modifier?.toFixed(1) || '1.0';

    text += `  ${arrow} ${s.coin} ${s.interval} — ${s.triggerType} [${tierLabel}]\n`;
    text += `    Entry: $${s.entryPrice} | Stop: $${s.stopPrice} | Target: $${s.targetPrice}\n`;
    text += `    Convergence: ${s.convergence}/5 | Quality: ${(s.quality * 100).toFixed(0)}%\n`;
    text += `    Multi-frame modifier: ${mod}x\n`;
    if (s.multiFrame?.reason) {
      text += `    Reason: ${s.multiFrame.reason}\n`;
    }
    if (s.multiFrame?.confluenceZones?.length > 0) {
      const z = s.multiFrame.confluenceZones[0];
      text += `    Near confluence: $${z.price} (${z.frames.join(',')})\n`;
    }
    text += '\n';
  }

  return text;
}

// ─── Exports ────────────────────────────────────────────────────────────────

export { FRAME_HIERARCHY, FRAME_WEIGHT, INTERVAL_MS };

// ─── CLI ────────────────────────────────────────────────────────────────────

if (process.argv[1]?.endsWith('multi-frame.mjs')) {
  const coin = process.argv[2] || 'BTC';
  const framesArg = process.argv[3]; // e.g. "1d,4h,1h"
  const frames = framesArg ? framesArg.split(',') : ['1d', '4h', '1h'];

  console.log(`Multi-frame scan: ${coin} [${frames.join(' > ')}]`);
  console.log('');

  const result = await multiFrameScan(coin, { frames });
  console.log(formatMultiFrameScan(result));
}
