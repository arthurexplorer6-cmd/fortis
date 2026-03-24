/**
 * Fortis Pattern Detector v0.1.0 — Etapa 2 Pattern Detection
 * Implements geometric pattern recognition: channels, wedges, double top/bottom,
 * head & shoulders, triangles, flags, pennants.
 *
 * CONFIDENTIAL — Fortis system rules are proprietary.
 *
 * Input: Candles + StructureResult from structure-detector.mjs
 * Output: Detected patterns with necklines, targets, and confidence scores
 *
 * Integration: Called from convergence-scorer.mjs as Factor 2 (Pattern Etapa 2)
 */

// ─── Types ───────────────────────────────────────────────────────────────────

/**
 * @typedef {Object} Pattern
 * @property {string} id - Unique identifier
 * @property {string} type - Pattern type
 * @property {'reversal' | 'continuation'} category
 * @property {'bullish' | 'bearish' | 'neutral'} direction - Expected breakout direction
 * @property {number} startIndex - First candle of pattern
 * @property {number} endIndex - Last candle of pattern (or current if forming)
 * @property {number} necklinePrice - Key reference price (neckline or breakout level)
 * @property {number} patternHigh - Highest point in pattern
 * @property {number} patternLow - Lowest point in pattern
 * @property {number} amplitude - Pattern height
 * @property {number} targetPrice - Projected target (75% default)
 * @property {number} confidence - 0-1 confidence score
 * @property {'complete' | 'forming'} formation
 * @property {{index: number, price: number}[]} keyPoints - Defining points
 * @property {Object} [meta] - Pattern-specific metadata
 */

// ─── Utilities ───────────────────────────────────────────────────────────────

/**
 * Find local peaks (highs) and valleys (lows) using a lookback window
 */
function findPeaksAndValleys(candles, windowSize = 5) {
  const peaks = [];
  const valleys = [];

  for (let i = windowSize; i < candles.length - windowSize; i++) {
    let isPeak = true;
    let isValley = true;

    for (let j = i - windowSize; j <= i + windowSize; j++) {
      if (j === i) continue;
      if (candles[j].high >= candles[i].high) isPeak = false;
      if (candles[j].low <= candles[i].low) isValley = false;
    }

    if (isPeak) peaks.push({ index: i, price: candles[i].high });
    if (isValley) valleys.push({ index: i, price: candles[i].low });
  }

  return { peaks, valleys };
}

/**
 * Linear regression on a set of points
 * Returns { slope, intercept, r2 }
 */
function linearRegression(points) {
  const n = points.length;
  if (n < 2) return { slope: 0, intercept: points[0]?.price || 0, r2: 0 };

  let sumX = 0, sumY = 0, sumXY = 0, sumX2 = 0, sumY2 = 0;
  for (const p of points) {
    sumX += p.index;
    sumY += p.price;
    sumXY += p.index * p.price;
    sumX2 += p.index * p.index;
    sumY2 += p.price * p.price;
  }

  const denom = n * sumX2 - sumX * sumX;
  if (denom === 0) return { slope: 0, intercept: sumY / n, r2: 0 };

  const slope = (n * sumXY - sumX * sumY) / denom;
  const intercept = (sumY - slope * sumX) / n;

  // R² calculation
  const yMean = sumY / n;
  let ssTot = 0, ssRes = 0;
  for (const p of points) {
    const predicted = slope * p.index + intercept;
    ssRes += (p.price - predicted) ** 2;
    ssTot += (p.price - yMean) ** 2;
  }
  const r2 = ssTot === 0 ? 1 : 1 - ssRes / ssTot;

  return { slope, intercept, r2 };
}

/**
 * Calculate price at a given index on a line
 */
function priceAtIndex(slope, intercept, index) {
  return slope * index + intercept;
}

/**
 * Check if a point is near a line (within tolerance %)
 */
function isNearLine(slope, intercept, point, tolerance = 0.02) {
  const linePrice = priceAtIndex(slope, intercept, point.index);
  return Math.abs(point.price - linePrice) / linePrice <= tolerance;
}

/**
 * Average volume over a range of candles
 */
function avgVolume(candles, startIdx, endIdx) {
  let sum = 0;
  let count = 0;
  for (let i = startIdx; i <= endIdx && i < candles.length; i++) {
    if (i >= 0) { sum += candles[i].volume || 0; count++; }
  }
  return count > 0 ? sum / count : 0;
}


// ─── Channel Detection (§9) ─────────────────────────────────────────────────

/**
 * Detect channels — the #1 most important Fortis pattern.
 *
 * Rules (§9):
 * - Minimum 3 points (2 on one side, 1 on other)
 * - Median line valid after 3 clear reactions
 * - >45° → targets almost always complete
 * - <45° → targets may fall short
 * - Horizontal = ALWAYS neutral
 *
 * @param {Array} candles - OHLCV candles
 * @param {Object} structures - from detectStructures
 * @param {Object} [opts]
 * @returns {Pattern[]}
 */
export function detectChannels(candles, structures, opts = {}) {
  const {
    minPoints = 3,
    tolerance = 0.015,
    minWidth = 10,        // minimum candles for channel
    maxWidth = 200,       // maximum candles to look back
    windowSize = 5,       // for peak/valley detection
  } = opts;

  const patterns = [];
  const { peaks, valleys } = findPeaksAndValleys(candles, windowSize);

  if (peaks.length < 2 || valleys.length < 2) return patterns;

  // Try to fit parallel lines through peaks (resistance) and valleys (support)
  // Strategy: for each pair of peaks, find parallel valleys, and vice versa

  // Approach 1: Fit resistance line through peaks, project to valleys
  const channelsFromPeaks = fitParallelChannel(peaks, valleys, candles, 'resistance_first', {
    tolerance, minPoints, minWidth, maxWidth
  });

  // Approach 2: Fit support line through valleys, project to peaks
  const channelsFromValleys = fitParallelChannel(valleys, peaks, candles, 'support_first', {
    tolerance, minPoints, minWidth, maxWidth
  });

  // Merge and deduplicate
  const allChannels = [...channelsFromPeaks, ...channelsFromValleys];
  const deduplicated = deduplicatePatterns(allChannels);

  for (const ch of deduplicated) {
    patterns.push(ch);
  }

  return patterns;
}

/**
 * Fit parallel channel lines
 */
function fitParallelChannel(primaryPoints, secondaryPoints, candles, mode, opts) {
  const { tolerance, minPoints, minWidth, maxWidth } = opts;
  const results = [];

  // Try combinations of primary points (at least 2)
  for (let i = 0; i < primaryPoints.length - 1; i++) {
    for (let j = i + 1; j < primaryPoints.length; j++) {
      const p1 = primaryPoints[i];
      const p2 = primaryPoints[j];

      const width = Math.abs(p2.index - p1.index);
      if (width < minWidth || width > maxWidth) continue;

      // Fit line through these two points
      const slope = (p2.price - p1.price) / (p2.index - p1.index);
      const intercept = p1.price - slope * p1.index;

      // Find additional primary points on this line
      const onLine = primaryPoints.filter(p =>
        p !== p1 && p !== p2 && isNearLine(slope, intercept, p, tolerance)
      );
      const primaryOnLine = [p1, p2, ...onLine];

      // Find secondary points that form a parallel line
      // Parallel = same slope, different intercept
      const secondaryNear = [];
      for (const sp of secondaryPoints) {
        if (sp.index < Math.min(p1.index, p2.index) - 5) continue;
        if (sp.index > Math.max(p1.index, p2.index) + 5) continue;
        // Project line to this index, measure distance
        const linePrice = priceAtIndex(slope, intercept, sp.index);
        const distance = sp.price - linePrice;
        secondaryNear.push({ ...sp, distance });
      }

      if (secondaryNear.length === 0) continue;

      // Cluster secondary points by distance (they should have similar offset)
      const avgDistance = secondaryNear.reduce((s, p) => s + p.distance, 0) / secondaryNear.length;

      // Check if secondary points align on a parallel line
      const parallelIntercept = intercept + avgDistance;
      const onParallel = secondaryNear.filter(sp =>
        isNearLine(slope, parallelIntercept, sp, tolerance)
      );

      const totalPoints = primaryOnLine.length + onParallel.length;
      if (totalPoints < minPoints) continue;
      if (onParallel.length < 1) continue; // need at least 1 on other side

      // Compute channel properties
      const allPoints = [...primaryOnLine, ...onParallel].sort((a, b) => a.index - b.index);
      const startIndex = allPoints[0].index;
      const endIndex = allPoints[allPoints.length - 1].index;

      const topLine = mode === 'resistance_first'
        ? { slope, intercept }
        : { slope, intercept: parallelIntercept };
      const bottomLine = mode === 'resistance_first'
        ? { slope, intercept: parallelIntercept }
        : { slope, intercept };

      const channelWidth = Math.abs(avgDistance);
      const midPrice = (priceAtIndex(topLine.slope, topLine.intercept, endIndex)
        + priceAtIndex(bottomLine.slope, bottomLine.intercept, endIndex)) / 2;

      // Determine direction
      const isHorizontal = Math.abs(slope) * (endIndex - startIndex) / midPrice < 0.02;
      let direction = 'neutral';
      if (!isHorizontal) {
        direction = slope > 0 ? 'bullish' : 'bearish';
      }

      // Channel inclination angle (approximate degrees)
      const pricePerCandle = Math.abs(slope);
      const normalizedAngle = Math.atan(pricePerCandle / (midPrice * 0.01)) * (180 / Math.PI);

      // Confidence based on number of touches and R²
      const reg = linearRegression(primaryOnLine);
      const confidence = Math.min(1,
        0.3 + (totalPoints - minPoints) * 0.1 + Math.max(0, reg.r2) * 0.3
      );

      // Target: 75% of channel amplitude from breakout
      const topPriceAtEnd = priceAtIndex(topLine.slope, topLine.intercept, endIndex);
      const botPriceAtEnd = priceAtIndex(bottomLine.slope, bottomLine.intercept, endIndex);
      // Default target assumes breakout above → measure up; below → measure down
      const amplitude = topPriceAtEnd - botPriceAtEnd;
      const targetUp = topPriceAtEnd + amplitude * 0.75;
      const targetDown = botPriceAtEnd - amplitude * 0.75;

      results.push({
        id: `channel_${startIndex}_${endIndex}`,
        type: 'channel',
        category: 'continuation', // channels can be either, context determines
        direction,
        startIndex,
        endIndex,
        necklinePrice: midPrice,
        patternHigh: topPriceAtEnd,
        patternLow: botPriceAtEnd,
        amplitude,
        targetPrice: direction === 'bearish' ? targetDown : targetUp,
        confidence,
        formation: 'complete',
        keyPoints: allPoints.map(p => ({ index: p.index, price: p.price })),
        meta: {
          topLine,
          bottomLine,
          primaryTouches: primaryOnLine.length,
          secondaryTouches: onParallel.length,
          totalTouches: totalPoints,
          inclinationDeg: normalizedAngle,
          isHorizontal,
          slopePerCandle: slope,
        }
      });
    }
  }

  return results;
}


// ─── Double Top/Bottom Detection (§7.1) ──────────────────────────────────────

/**
 * Detect double top and double bottom patterns.
 *
 * Rules (§7.1):
 * - Neckline: ALWAYS horizontal
 * - Peaks of unequal height → measure from LOWER peak to neckline
 * - Volume: second peak with LESS volume = valid; equal/more = continuation probable
 * - Target: 75% of pattern amplitude
 * - Reversal only valid after prior trend
 *
 * @param {Array} candles
 * @param {Object} structures
 * @param {Object} [opts]
 * @returns {Pattern[]}
 */
export function detectDoubleTopBottom(candles, structures, opts = {}) {
  const {
    tolerance = 0.03,    // max % difference between peaks/valleys
    minSeparation = 8,   // min candles between peaks
    maxSeparation = 80,  // max candles between peaks
    windowSize = 5,
  } = opts;

  const patterns = [];
  const { peaks, valleys } = findPeaksAndValleys(candles, windowSize);

  // Double Tops: two peaks at similar levels
  for (let i = 0; i < peaks.length - 1; i++) {
    for (let j = i + 1; j < peaks.length; j++) {
      const p1 = peaks[i];
      const p2 = peaks[j];
      const separation = p2.index - p1.index;

      if (separation < minSeparation || separation > maxSeparation) continue;

      // Check peaks are at similar levels
      const priceDiff = Math.abs(p1.price - p2.price) / Math.max(p1.price, p2.price);
      if (priceDiff > tolerance) continue;

      // Find the valley (neckline) between the peaks
      const valleyBetween = valleys.filter(v =>
        v.index > p1.index && v.index < p2.index
      );
      if (valleyBetween.length === 0) continue;

      const neckline = valleyBetween.reduce((min, v) =>
        v.price < min.price ? v : min, valleyBetween[0]);

      // Amplitude: from LOWER peak to neckline
      const lowerPeak = Math.min(p1.price, p2.price);
      const amplitude = lowerPeak - neckline.price;
      if (amplitude <= 0) continue;

      // Volume check: second peak should have less volume
      const vol1 = avgVolume(candles, p1.index - 2, p1.index + 2);
      const vol2 = avgVolume(candles, p2.index - 2, p2.index + 2);
      const volumeValid = vol2 < vol1;

      // Check if there was a prior uptrend (reversal requirement)
      const priorCandles = candles.slice(Math.max(0, p1.index - 20), p1.index);
      const priorTrend = priorCandles.length >= 5
        ? priorCandles[priorCandles.length - 1].close > priorCandles[0].close
        : false;

      const confidence = calculateDoublePatternConfidence(
        priceDiff, volumeValid, priorTrend, separation, amplitude / lowerPeak
      );

      patterns.push({
        id: `double_top_${p1.index}_${p2.index}`,
        type: 'double_top',
        category: 'reversal',
        direction: 'bearish',
        startIndex: p1.index,
        endIndex: p2.index,
        necklinePrice: neckline.price,
        patternHigh: Math.max(p1.price, p2.price),
        patternLow: neckline.price,
        amplitude,
        targetPrice: neckline.price - amplitude * 0.75,
        confidence,
        formation: 'complete',
        keyPoints: [
          { index: p1.index, price: p1.price },
          { index: neckline.index, price: neckline.price },
          { index: p2.index, price: p2.price }
        ],
        meta: { volumeValid, priorUptrend: priorTrend, vol1, vol2 }
      });
    }
  }

  // Double Bottoms: two valleys at similar levels
  for (let i = 0; i < valleys.length - 1; i++) {
    for (let j = i + 1; j < valleys.length; j++) {
      const v1 = valleys[i];
      const v2 = valleys[j];
      const separation = v2.index - v1.index;

      if (separation < minSeparation || separation > maxSeparation) continue;

      const priceDiff = Math.abs(v1.price - v2.price) / Math.max(v1.price, v2.price);
      if (priceDiff > tolerance) continue;

      // Find the peak (neckline) between the valleys
      const peakBetween = peaks.filter(p =>
        p.index > v1.index && p.index < v2.index
      );
      if (peakBetween.length === 0) continue;

      const neckline = peakBetween.reduce((max, p) =>
        p.price > max.price ? p : max, peakBetween[0]);

      const higherValley = Math.max(v1.price, v2.price);
      const amplitude = neckline.price - higherValley;
      if (amplitude <= 0) continue;

      const vol1 = avgVolume(candles, v1.index - 2, v1.index + 2);
      const vol2 = avgVolume(candles, v2.index - 2, v2.index + 2);
      const volumeValid = vol2 < vol1;

      const priorCandles = candles.slice(Math.max(0, v1.index - 20), v1.index);
      const priorTrend = priorCandles.length >= 5
        ? priorCandles[priorCandles.length - 1].close < priorCandles[0].close
        : false;

      const confidence = calculateDoublePatternConfidence(
        priceDiff, volumeValid, priorTrend, separation, amplitude / neckline.price
      );

      patterns.push({
        id: `double_bottom_${v1.index}_${v2.index}`,
        type: 'double_bottom',
        category: 'reversal',
        direction: 'bullish',
        startIndex: v1.index,
        endIndex: v2.index,
        necklinePrice: neckline.price,
        patternHigh: neckline.price,
        patternLow: Math.min(v1.price, v2.price),
        amplitude,
        targetPrice: neckline.price + amplitude * 0.75,
        confidence,
        formation: 'complete',
        keyPoints: [
          { index: v1.index, price: v1.price },
          { index: neckline.index, price: neckline.price },
          { index: v2.index, price: v2.price }
        ],
        meta: { volumeValid, priorDowntrend: priorTrend, vol1, vol2 }
      });
    }
  }

  return patterns;
}

function calculateDoublePatternConfidence(priceDiff, volumeValid, priorTrendValid, separation, amplitudeRatio) {
  let conf = 0.4; // base
  if (priceDiff < 0.01) conf += 0.15;       // very equal peaks
  else if (priceDiff < 0.02) conf += 0.1;
  if (volumeValid) conf += 0.2;              // volume confirmation
  if (priorTrendValid) conf += 0.15;         // reversal after trend
  if (amplitudeRatio > 0.03) conf += 0.1;    // meaningful amplitude
  return Math.min(1, conf);
}


// ─── Head & Shoulders Detection (§7.2) ───────────────────────────────────────

/**
 * Detect head & shoulders (tops) and inverse H&S (bottoms).
 *
 * Rules (§7.2):
 * - Neckline: can be inclined (against post-pattern direction)
 * - Volume: decreasing across left shoulder → head → right shoulder
 * - Target: 75% of pattern amplitude
 *
 * @param {Array} candles
 * @param {Object} structures
 * @param {Object} [opts]
 * @returns {Pattern[]}
 */
export function detectHeadAndShoulders(candles, structures, opts = {}) {
  const {
    shoulderTolerance = 0.05, // max % diff between shoulders
    headMinExceed = 0.01,     // head must exceed shoulders by at least this %
    minSeparation = 5,
    maxSeparation = 60,
    windowSize = 5,
  } = opts;

  const patterns = [];
  const { peaks, valleys } = findPeaksAndValleys(candles, windowSize);

  // H&S Tops: three peaks, middle (head) highest, shoulders similar
  for (let i = 0; i < peaks.length - 2; i++) {
    for (let j = i + 1; j < peaks.length - 1; j++) {
      for (let k = j + 1; k < peaks.length; k++) {
        const ls = peaks[i]; // left shoulder
        const head = peaks[j]; // head
        const rs = peaks[k]; // right shoulder

        // Separation checks
        if (head.index - ls.index < minSeparation) continue;
        if (rs.index - head.index < minSeparation) continue;
        if (rs.index - ls.index > maxSeparation * 2) continue;

        // Head must be highest
        if (head.price <= ls.price || head.price <= rs.price) continue;

        // Head must exceed shoulders by minimum
        const headExceedL = (head.price - ls.price) / ls.price;
        const headExceedR = (head.price - rs.price) / rs.price;
        if (headExceedL < headMinExceed || headExceedR < headMinExceed) continue;

        // Shoulders should be at similar levels
        const shoulderDiff = Math.abs(ls.price - rs.price) / Math.max(ls.price, rs.price);
        if (shoulderDiff > shoulderTolerance) continue;

        // Find neckline: connect the two valleys between the three peaks
        const valley1 = valleys.filter(v => v.index > ls.index && v.index < head.index);
        const valley2 = valleys.filter(v => v.index > head.index && v.index < rs.index);
        if (valley1.length === 0 || valley2.length === 0) continue;

        const nl1 = valley1.reduce((min, v) => v.price < min.price ? v : min, valley1[0]);
        const nl2 = valley2.reduce((min, v) => v.price < min.price ? v : min, valley2[0]);

        // Neckline can be inclined
        const neckSlope = (nl2.price - nl1.price) / (nl2.index - nl1.index);
        const neckIntercept = nl1.price - neckSlope * nl1.index;
        const neckAtEnd = priceAtIndex(neckSlope, neckIntercept, rs.index);

        // Amplitude from head to neckline at head's index
        const neckAtHead = priceAtIndex(neckSlope, neckIntercept, head.index);
        const amplitude = head.price - neckAtHead;
        if (amplitude <= 0) continue;

        // Volume check: decreasing across peaks
        const volLS = avgVolume(candles, ls.index - 2, ls.index + 2);
        const volH = avgVolume(candles, head.index - 2, head.index + 2);
        const volRS = avgVolume(candles, rs.index - 2, rs.index + 2);
        const volumeDecreasing = volH <= volLS && volRS <= volH;

        const confidence = calculateHSConfidence(
          shoulderDiff, headExceedL, headExceedR, volumeDecreasing, amplitude / head.price
        );

        patterns.push({
          id: `hs_top_${ls.index}_${head.index}_${rs.index}`,
          type: 'head_and_shoulders',
          category: 'reversal',
          direction: 'bearish',
          startIndex: ls.index,
          endIndex: rs.index,
          necklinePrice: neckAtEnd,
          patternHigh: head.price,
          patternLow: Math.min(nl1.price, nl2.price),
          amplitude,
          targetPrice: neckAtEnd - amplitude * 0.75,
          confidence,
          formation: 'complete',
          keyPoints: [
            { index: ls.index, price: ls.price },
            { index: nl1.index, price: nl1.price },
            { index: head.index, price: head.price },
            { index: nl2.index, price: nl2.price },
            { index: rs.index, price: rs.price }
          ],
          meta: {
            neckSlope, neckIntercept, volumeDecreasing,
            volLS, volH, volRS, shoulderDiff
          }
        });
      }
    }
  }

  // Inverse H&S (bottoms): three valleys, middle lowest
  for (let i = 0; i < valleys.length - 2; i++) {
    for (let j = i + 1; j < valleys.length - 1; j++) {
      for (let k = j + 1; k < valleys.length; k++) {
        const ls = valleys[i];
        const head = valleys[j];
        const rs = valleys[k];

        if (head.index - ls.index < minSeparation) continue;
        if (rs.index - head.index < minSeparation) continue;
        if (rs.index - ls.index > maxSeparation * 2) continue;

        // Head must be lowest
        if (head.price >= ls.price || head.price >= rs.price) continue;

        const headExceedL = (ls.price - head.price) / ls.price;
        const headExceedR = (rs.price - head.price) / rs.price;
        if (headExceedL < opts.headMinExceed || headExceedR < opts.headMinExceed) continue;

        const shoulderDiff = Math.abs(ls.price - rs.price) / Math.max(ls.price, rs.price);
        if (shoulderDiff > shoulderTolerance) continue;

        // Find peaks between valleys for neckline
        const peak1 = peaks.filter(p => p.index > ls.index && p.index < head.index);
        const peak2 = peaks.filter(p => p.index > head.index && p.index < rs.index);
        if (peak1.length === 0 || peak2.length === 0) continue;

        const nl1 = peak1.reduce((max, p) => p.price > max.price ? p : max, peak1[0]);
        const nl2 = peak2.reduce((max, p) => p.price > max.price ? p : max, peak2[0]);

        const neckSlope = (nl2.price - nl1.price) / (nl2.index - nl1.index);
        const neckIntercept = nl1.price - neckSlope * nl1.index;
        const neckAtHead = priceAtIndex(neckSlope, neckIntercept, head.index);
        const neckAtEnd = priceAtIndex(neckSlope, neckIntercept, rs.index);
        const amplitude = neckAtHead - head.price;
        if (amplitude <= 0) continue;

        const volLS = avgVolume(candles, ls.index - 2, ls.index + 2);
        const volH = avgVolume(candles, head.index - 2, head.index + 2);
        const volRS = avgVolume(candles, rs.index - 2, rs.index + 2);
        const volumeDecreasing = volH <= volLS && volRS <= volH;

        const confidence = calculateHSConfidence(
          shoulderDiff, headExceedL, headExceedR, volumeDecreasing, amplitude / neckAtHead
        );

        patterns.push({
          id: `hs_bottom_${ls.index}_${head.index}_${rs.index}`,
          type: 'inverse_head_and_shoulders',
          category: 'reversal',
          direction: 'bullish',
          startIndex: ls.index,
          endIndex: rs.index,
          necklinePrice: neckAtEnd,
          patternHigh: Math.max(nl1.price, nl2.price),
          patternLow: head.price,
          amplitude,
          targetPrice: neckAtEnd + amplitude * 0.75,
          confidence,
          formation: 'complete',
          keyPoints: [
            { index: ls.index, price: ls.price },
            { index: nl1.index, price: nl1.price },
            { index: head.index, price: head.price },
            { index: nl2.index, price: nl2.price },
            { index: rs.index, price: rs.price }
          ],
          meta: {
            neckSlope, neckIntercept, volumeDecreasing,
            volLS, volH, volRS, shoulderDiff
          }
        });
      }
    }
  }

  return patterns;
}

function calculateHSConfidence(shoulderDiff, headExceedL, headExceedR, volumeDecreasing, amplitudeRatio) {
  let conf = 0.35;
  if (shoulderDiff < 0.02) conf += 0.15;     // symmetric shoulders
  else if (shoulderDiff < 0.03) conf += 0.1;
  if (headExceedL > 0.03) conf += 0.1;        // clear head prominence
  if (volumeDecreasing) conf += 0.2;           // volume confirmation
  if (amplitudeRatio > 0.03) conf += 0.1;      // meaningful amplitude
  conf += Math.min(0.1, headExceedR * 2);      // head/shoulder ratio bonus
  return Math.min(1, conf);
}


// ─── Wedge Detection (§7.5 reversal, §8.2 continuation) ─────────────────────

/**
 * Detect wedges: converging lines that both point in the same direction.
 *
 * Rules (§7.5):
 * - Both trendlines point in SAME direction
 * - Break in OPPOSITE direction
 * - Target: Fibonacci 50%-61.8% retracement
 * - Wider stops (frequent false breakouts)
 *
 * @param {Array} candles
 * @param {Object} structures
 * @param {Object} [opts]
 * @returns {Pattern[]}
 */
export function detectWedges(candles, structures, opts = {}) {
  const {
    minPoints = 4,       // min total touches (both lines)
    minWidth = 10,
    maxWidth = 120,
    convergenceThreshold = 0.3, // lines must converge by at least 30%
    windowSize = 5,
  } = opts;

  const patterns = [];
  const { peaks, valleys } = findPeaksAndValleys(candles, windowSize);

  if (peaks.length < 2 || valleys.length < 2) return patterns;

  // Fit line through peaks (upper boundary) and valleys (lower boundary)
  // Use sliding windows to find wedge segments
  const windowStarts = [];
  for (let s = 0; s < candles.length - minWidth; s += Math.max(1, Math.floor(minWidth / 2))) {
    windowStarts.push(s);
  }

  for (const start of windowStarts) {
    for (let width = minWidth; width <= maxWidth && start + width <= candles.length; width += Math.floor(minWidth / 2)) {
      const end = start + width;

      const windowPeaks = peaks.filter(p => p.index >= start && p.index <= end);
      const windowValleys = valleys.filter(v => v.index >= start && v.index <= end);

      if (windowPeaks.length < 2 || windowValleys.length < 2) continue;

      const upperLine = linearRegression(windowPeaks);
      const lowerLine = linearRegression(windowValleys);

      // Both lines must have decent fit
      if (upperLine.r2 < 0.6 || lowerLine.r2 < 0.6) continue;

      // Both lines must point in the same direction (wedge)
      if (Math.sign(upperLine.slope) !== Math.sign(lowerLine.slope)) continue;
      if (upperLine.slope === 0 || lowerLine.slope === 0) continue;

      // Lines must converge (gap narrows)
      const gapStart = priceAtIndex(upperLine.slope, upperLine.intercept, start)
        - priceAtIndex(lowerLine.slope, lowerLine.intercept, start);
      const gapEnd = priceAtIndex(upperLine.slope, upperLine.intercept, end)
        - priceAtIndex(lowerLine.slope, lowerLine.intercept, end);

      if (gapStart <= 0 || gapEnd <= 0) continue; // lines crossed = invalid
      const convergenceRatio = gapEnd / gapStart;
      if (convergenceRatio > (1 - convergenceThreshold)) continue; // not converging enough

      const totalTouches = windowPeaks.length + windowValleys.length;
      if (totalTouches < minPoints) continue;

      // Wedge direction: rising wedge (bearish) or falling wedge (bullish)
      const wedgeSlope = upperLine.slope > 0 ? 'rising' : 'falling';
      const breakDirection = wedgeSlope === 'rising' ? 'bearish' : 'bullish';

      // Target: 50-61.8% Fibonacci retracement
      const patternHigh = Math.max(
        priceAtIndex(upperLine.slope, upperLine.intercept, end),
        priceAtIndex(upperLine.slope, upperLine.intercept, start)
      );
      const patternLow = Math.min(
        priceAtIndex(lowerLine.slope, lowerLine.intercept, end),
        priceAtIndex(lowerLine.slope, lowerLine.intercept, start)
      );
      const amplitude = patternHigh - patternLow;
      const fib618 = breakDirection === 'bearish'
        ? patternHigh - amplitude * 0.618
        : patternLow + amplitude * 0.618;

      const midPrice = (patternHigh + patternLow) / 2;
      const confidence = calculateWedgeConfidence(
        upperLine.r2, lowerLine.r2, convergenceRatio, totalTouches, amplitude / midPrice
      );

      // Determine if reversal or continuation based on prior trend
      const priorCandles = candles.slice(Math.max(0, start - 20), start);
      let category = 'continuation';
      if (priorCandles.length >= 5) {
        const priorDirection = priorCandles[priorCandles.length - 1].close > priorCandles[0].close
          ? 'up' : 'down';
        // Wedge against prior trend = continuation; with prior trend = reversal
        if ((wedgeSlope === 'rising' && priorDirection === 'up') ||
            (wedgeSlope === 'falling' && priorDirection === 'down')) {
          category = 'reversal';
        }
      }

      patterns.push({
        id: `wedge_${start}_${end}`,
        type: 'wedge',
        category,
        direction: breakDirection,
        startIndex: start,
        endIndex: end,
        necklinePrice: priceAtIndex(
          breakDirection === 'bearish' ? lowerLine.slope : upperLine.slope,
          breakDirection === 'bearish' ? lowerLine.intercept : upperLine.intercept,
          end
        ),
        patternHigh,
        patternLow,
        amplitude,
        targetPrice: fib618,
        confidence,
        formation: 'complete',
        keyPoints: [...windowPeaks, ...windowValleys]
          .sort((a, b) => a.index - b.index)
          .map(p => ({ index: p.index, price: p.price })),
        meta: {
          wedgeSlope,
          upperLine: { slope: upperLine.slope, intercept: upperLine.intercept, r2: upperLine.r2 },
          lowerLine: { slope: lowerLine.slope, intercept: lowerLine.intercept, r2: lowerLine.r2 },
          convergenceRatio,
          totalTouches
        }
      });

      // Skip ahead after finding a wedge in this window
      break;
    }
  }

  return deduplicatePatterns(patterns);
}

function calculateWedgeConfidence(r2Upper, r2Lower, convergenceRatio, totalTouches, amplitudeRatio) {
  let conf = 0.3;
  conf += Math.min(0.2, (r2Upper + r2Lower) / 2 * 0.2);  // line fit quality
  conf += Math.min(0.2, (1 - convergenceRatio) * 0.4);     // convergence strength
  conf += Math.min(0.15, (totalTouches - 4) * 0.05);       // more touches = better
  if (amplitudeRatio > 0.03) conf += 0.1;
  return Math.min(1, conf);
}


// ─── Triangle Detection (§8.3) ───────────────────────────────────────────────

/**
 * Detect triangles: converging lines, but pointing in DIFFERENT directions.
 *
 * Rules (§8.3):
 * - Symmetric: NEUTRAL (can break either way)
 * - Ascending/Descending: also NEUTRAL despite name
 * - Target 1: amplitude at breakout point
 * - Target 2: base × 75%
 *
 * @param {Array} candles
 * @param {Object} structures
 * @param {Object} [opts]
 * @returns {Pattern[]}
 */
export function detectTriangles(candles, structures, opts = {}) {
  const {
    minPoints = 4,
    minWidth = 8,
    maxWidth = 100,
    flatThreshold = 0.001, // slope below this is "flat"
    windowSize = 5,
  } = opts;

  const patterns = [];
  const { peaks, valleys } = findPeaksAndValleys(candles, windowSize);

  if (peaks.length < 2 || valleys.length < 2) return patterns;

  // Similar sliding window approach as wedges
  const windowStarts = [];
  for (let s = 0; s < candles.length - minWidth; s += Math.max(1, Math.floor(minWidth / 2))) {
    windowStarts.push(s);
  }

  for (const start of windowStarts) {
    for (let width = minWidth; width <= maxWidth && start + width <= candles.length; width += Math.floor(minWidth / 2)) {
      const end = start + width;

      const windowPeaks = peaks.filter(p => p.index >= start && p.index <= end);
      const windowValleys = valleys.filter(v => v.index >= start && v.index <= end);

      if (windowPeaks.length < 2 || windowValleys.length < 2) continue;

      const upperLine = linearRegression(windowPeaks);
      const lowerLine = linearRegression(windowValleys);

      if (upperLine.r2 < 0.5 || lowerLine.r2 < 0.5) continue;

      // Triangle: lines must converge (one descending, one ascending, or one flat)
      // Unlike wedge, lines point in DIFFERENT directions or one is flat
      const upperDescending = upperLine.slope < 0;
      const lowerAscending = lowerLine.slope > 0;
      const upperFlat = Math.abs(upperLine.slope) < flatThreshold * (upperLine.intercept || 1);
      const lowerFlat = Math.abs(lowerLine.slope) < flatThreshold * (lowerLine.intercept || 1);

      // Must converge
      const gapStart = priceAtIndex(upperLine.slope, upperLine.intercept, start)
        - priceAtIndex(lowerLine.slope, lowerLine.intercept, start);
      const gapEnd = priceAtIndex(upperLine.slope, upperLine.intercept, end)
        - priceAtIndex(lowerLine.slope, lowerLine.intercept, end);

      if (gapStart <= 0 || gapEnd <= 0) continue;
      if (gapEnd >= gapStart * 0.9) continue; // not converging

      // Classify triangle type
      let triangleType;
      if (upperFlat && lowerAscending) {
        triangleType = 'ascending';
      } else if (lowerFlat && upperDescending) {
        triangleType = 'descending';
      } else if (upperDescending && lowerAscending) {
        triangleType = 'symmetric';
      } else if (Math.sign(upperLine.slope) === Math.sign(lowerLine.slope)) {
        continue; // same direction = wedge, not triangle
      } else {
        triangleType = 'symmetric'; // default
      }

      const totalTouches = windowPeaks.length + windowValleys.length;
      if (totalTouches < minPoints) continue;

      // All triangles are NEUTRAL per Fortis rules
      const patternHigh = priceAtIndex(upperLine.slope, upperLine.intercept, start);
      const patternLow = priceAtIndex(lowerLine.slope, lowerLine.intercept, start);
      const amplitude = patternHigh - patternLow;
      const baseAmplitude = amplitude; // at the widest point (start)
      const midPrice = (patternHigh + patternLow) / 2;

      const confidence = calculateTriangleConfidence(
        upperLine.r2, lowerLine.r2, totalTouches, amplitude / midPrice
      );

      patterns.push({
        id: `triangle_${triangleType}_${start}_${end}`,
        type: 'triangle',
        category: 'continuation',
        direction: 'neutral', // ALL triangles are neutral per §8.3
        startIndex: start,
        endIndex: end,
        necklinePrice: midPrice,
        patternHigh,
        patternLow,
        amplitude,
        targetPrice: midPrice, // neutral — target depends on breakout direction
        confidence,
        formation: 'complete',
        keyPoints: [...windowPeaks, ...windowValleys]
          .sort((a, b) => a.index - b.index)
          .map(p => ({ index: p.index, price: p.price })),
        meta: {
          triangleType,
          upperLine: { slope: upperLine.slope, intercept: upperLine.intercept, r2: upperLine.r2 },
          lowerLine: { slope: lowerLine.slope, intercept: lowerLine.intercept, r2: lowerLine.r2 },
          baseAmplitude,
          target1Up: patternHigh + amplitude, // amplitude from breakout
          target1Down: patternLow - amplitude,
          target2Up: midPrice + baseAmplitude * 0.75,
          target2Down: midPrice - baseAmplitude * 0.75,
          totalTouches
        }
      });

      break; // found triangle at this start, move on
    }
  }

  return deduplicatePatterns(patterns);
}

function calculateTriangleConfidence(r2Upper, r2Lower, totalTouches, amplitudeRatio) {
  let conf = 0.35;
  conf += Math.min(0.2, (r2Upper + r2Lower) / 2 * 0.2);
  conf += Math.min(0.2, (totalTouches - 4) * 0.05);
  if (amplitudeRatio > 0.02) conf += 0.1;
  return Math.min(1, conf);
}


// ─── Flag Detection (§8.1) ──────────────────────────────────────────────────

/**
 * Detect flags: inclined channel against prior trend direction.
 *
 * Rules (§8.1):
 * - Channel inclined AGAINST prior trend
 * - Target 1: 75% of channel amplitude
 * - Target 2: 75% of flagpole (prior move)
 * - Invalid if channel retraces 100% of flagpole
 *
 * @param {Array} candles
 * @param {Object} structures
 * @param {Object} [opts]
 * @returns {Pattern[]}
 */
export function detectFlags(candles, structures, opts = {}) {
  const {
    minPoleSize = 0.03,   // minimum 3% move for pole
    minFlagCandles = 5,
    maxFlagCandles = 40,
    maxRetracement = 0.99, // flag must NOT retrace 100% of pole
    windowSize = 3,
  } = opts;

  const patterns = [];
  const { peaks, valleys } = findPeaksAndValleys(candles, windowSize);

  // Find strong moves (flagpoles) followed by consolidation channels
  // Look for impulso-like moves in structures
  const impulsos = structures.impulsos || [];

  for (const imp of impulsos) {
    if (!imp.valid) continue;

    const poleStart = imp.startIndex;
    const poleEnd = imp.endIndex;
    const poleDirection = imp.direction;

    const poleHigh = imp.movimientos.reduce((max, m) => Math.max(max, m.high), -Infinity);
    const poleLow = imp.movimientos.reduce((min, m) => Math.min(min, m.low), Infinity);
    const poleSize = (poleHigh - poleLow) / poleLow;

    if (poleSize < minPoleSize) continue;

    // Look for flag after the pole
    const flagStart = poleEnd;
    const flagMaxEnd = Math.min(flagStart + maxFlagCandles, candles.length - 1);

    if (flagMaxEnd - flagStart < minFlagCandles) continue;

    const flagPeaks = peaks.filter(p => p.index >= flagStart && p.index <= flagMaxEnd);
    const flagValleys = valleys.filter(v => v.index >= flagStart && v.index <= flagMaxEnd);

    if (flagPeaks.length < 2 || flagValleys.length < 2) continue;

    const upperLine = linearRegression(flagPeaks);
    const lowerLine = linearRegression(flagValleys);

    if (upperLine.r2 < 0.5 || lowerLine.r2 < 0.5) continue;

    // Flag must be inclined AGAINST the pole direction
    const flagSlope = (upperLine.slope + lowerLine.slope) / 2;
    if (poleDirection === 'up' && flagSlope >= 0) continue;  // flag must slope down after up pole
    if (poleDirection === 'down' && flagSlope <= 0) continue; // flag must slope up after down pole

    // Lines should be roughly parallel (channel)
    const slopeDiff = Math.abs(upperLine.slope - lowerLine.slope);
    const avgSlope = (Math.abs(upperLine.slope) + Math.abs(lowerLine.slope)) / 2;
    if (avgSlope > 0 && slopeDiff / avgSlope > 0.5) continue; // too divergent

    // Check retracement: flag must NOT retrace 100% of pole
    const poleAmplitude = poleHigh - poleLow;
    let flagRetracement;
    if (poleDirection === 'up') {
      const flagLow = Math.min(...flagValleys.map(v => v.price));
      flagRetracement = (poleHigh - flagLow) / poleAmplitude;
    } else {
      const flagHigh = Math.max(...flagPeaks.map(p => p.price));
      flagRetracement = (flagHigh - poleLow) / poleAmplitude;
    }

    if (flagRetracement > maxRetracement) continue;

    const flagEnd = Math.max(...[...flagPeaks, ...flagValleys].map(p => p.index));
    const flagAmplitude = Math.abs(
      priceAtIndex(upperLine.slope, upperLine.intercept, flagEnd) -
      priceAtIndex(lowerLine.slope, lowerLine.intercept, flagEnd)
    );

    const breakDirection = poleDirection === 'up' ? 'bullish' : 'bearish';

    // Target 1: 75% of flag channel amplitude
    // Target 2: 75% of flagpole
    const target1 = breakDirection === 'bullish'
      ? priceAtIndex(upperLine.slope, upperLine.intercept, flagEnd) + flagAmplitude * 0.75
      : priceAtIndex(lowerLine.slope, lowerLine.intercept, flagEnd) - flagAmplitude * 0.75;

    const target2 = breakDirection === 'bullish'
      ? priceAtIndex(upperLine.slope, upperLine.intercept, flagEnd) + poleAmplitude * 0.75
      : priceAtIndex(lowerLine.slope, lowerLine.intercept, flagEnd) - poleAmplitude * 0.75;

    const midPrice = (priceAtIndex(upperLine.slope, upperLine.intercept, flagEnd) +
      priceAtIndex(lowerLine.slope, lowerLine.intercept, flagEnd)) / 2;

    const confidence = 0.4 +
      Math.min(0.2, (flagPeaks.length + flagValleys.length - 4) * 0.05) +
      Math.min(0.2, Math.max(0, upperLine.r2 + lowerLine.r2 - 1) * 0.2) +
      (flagRetracement < 0.5 ? 0.15 : 0);

    patterns.push({
      id: `flag_${poleStart}_${flagEnd}`,
      type: 'flag',
      category: 'continuation',
      direction: breakDirection,
      startIndex: poleStart,
      endIndex: flagEnd,
      necklinePrice: midPrice,
      patternHigh: breakDirection === 'bullish' ? poleHigh : Math.max(...flagPeaks.map(p => p.price)),
      patternLow: breakDirection === 'bearish' ? poleLow : Math.min(...flagValleys.map(v => v.price)),
      amplitude: flagAmplitude,
      targetPrice: target2, // primary target is flagpole projection
      confidence: Math.min(1, confidence),
      formation: 'complete',
      keyPoints: [...flagPeaks, ...flagValleys]
        .sort((a, b) => a.index - b.index)
        .map(p => ({ index: p.index, price: p.price })),
      meta: {
        poleDirection,
        poleAmplitude,
        flagAmplitude,
        flagRetracement,
        target1,
        target2,
        upperLine: { slope: upperLine.slope, intercept: upperLine.intercept },
        lowerLine: { slope: lowerLine.slope, intercept: lowerLine.intercept }
      }
    });
  }

  return deduplicatePatterns(patterns);
}


// ─── Cup and Handle Detection (§7.4) ─────────────────────────────────────────

/**
 * Detect cup and handle patterns.
 *
 * Rules (§7.4):
 * - Handle must retrace between 38.2% and 50% of the cup (base to neckline)
 * - If handle retrace < 38.2% → rounded bottom (not cup & handle)
 * - If handle retrace > 50% → ascending triangle (not cup & handle)
 * - Only valid after a bearish trend (prior trend must be down)
 * - Entry: pullback after breakout above neckline
 * - Target: 75% of cup amplitude
 * - Cup should have a rounded/U-shaped bottom, not V-shaped
 *
 * @param {Array} candles
 * @param {Object} structures
 * @param {Object} [opts]
 * @returns {Pattern[]}
 */
export function detectCupAndHandle(candles, structures, opts = {}) {
  const {
    minCupWidth = 15,      // minimum candles for cup formation
    maxCupWidth = 120,     // maximum candles for cup
    necklineTolerance = 0.03, // max % diff between left and right rim
    minHandleCandles = 3,  // minimum candles for handle
    maxHandleCandles = 30, // maximum candles for handle
    handleRetraceMin = 0.382, // minimum handle retrace (Fibonacci)
    handleRetraceMax = 0.50,  // maximum handle retrace
    minRoundness = 0.6,    // minimum R² for quadratic fit (U vs V shape)
    windowSize = 5,
  } = opts;

  const patterns = [];
  const { peaks, valleys } = findPeaksAndValleys(candles, windowSize);

  if (peaks.length < 2 || valleys.length < 1) return patterns;

  // Strategy: find two peaks (left/right rim) with a valley (cup bottom) between them
  for (let i = 0; i < peaks.length - 1; i++) {
    for (let j = i + 1; j < peaks.length; j++) {
      const leftRim = peaks[i];
      const rightRim = peaks[j];
      const cupWidth = rightRim.index - leftRim.index;

      if (cupWidth < minCupWidth || cupWidth > maxCupWidth) continue;

      // Rims should be at similar levels (neckline is horizontal)
      const rimDiff = Math.abs(leftRim.price - rightRim.price) / Math.max(leftRim.price, rightRim.price);
      if (rimDiff > necklineTolerance) continue;

      // Neckline = average of the two rims
      const necklinePrice = Math.min(leftRim.price, rightRim.price);

      // Find the deepest valley between the two rims (cup bottom)
      const valleysBetween = valleys.filter(v =>
        v.index > leftRim.index && v.index < rightRim.index
      );
      if (valleysBetween.length === 0) continue;

      const cupBottom = valleysBetween.reduce((min, v) =>
        v.price < min.price ? v : min, valleysBetween[0]);

      const cupAmplitude = necklinePrice - cupBottom.price;
      if (cupAmplitude <= 0) continue;

      // Check for rounded/U-shaped bottom (not V-shaped)
      // Measure how many candles are near the bottom vs a sharp V
      const cupCandles = candles.slice(leftRim.index, rightRim.index + 1);
      const bottomThreshold = cupBottom.price + cupAmplitude * 0.25;
      const candlesNearBottom = cupCandles.filter(c => c.low <= bottomThreshold).length;
      const roundnessRatio = candlesNearBottom / cupCandles.length;

      // A U-shape has more candles near the bottom; a V-shape has very few
      if (roundnessRatio < 0.15) continue; // too V-shaped

      // Check quadratic fit for roundness (parabola fit)
      const cupLows = cupCandles.map((c, idx) => ({
        index: leftRim.index + idx,
        price: c.low
      }));
      const quadR2 = quadraticFitR2(cupLows);

      // Check prior bearish trend
      const priorCandles = candles.slice(Math.max(0, leftRim.index - 20), leftRim.index);
      const priorBearish = priorCandles.length >= 5
        ? priorCandles[priorCandles.length - 1].close < priorCandles[0].close
        : false;

      // Now look for the handle: a retrace after the right rim
      const handleStartIdx = rightRim.index;
      const handleMaxEnd = Math.min(handleStartIdx + maxHandleCandles, candles.length - 1);

      if (handleMaxEnd - handleStartIdx < minHandleCandles) continue;

      // Find the handle low (deepest point after right rim)
      let handleLow = { index: handleStartIdx, price: candles[handleStartIdx].low };
      for (let h = handleStartIdx + 1; h <= handleMaxEnd; h++) {
        if (candles[h].low < handleLow.price) {
          handleLow = { index: h, price: candles[h].low };
        }
      }

      // Handle retrace as % of cup amplitude
      const handleRetrace = (necklinePrice - handleLow.price) / cupAmplitude;

      // Check handle retrace is in valid range
      if (handleRetrace < handleRetraceMin || handleRetrace > handleRetraceMax) continue;

      const handleEnd = handleLow.index;

      // Target: 75% of cup amplitude above neckline
      const targetPrice = necklinePrice + cupAmplitude * 0.75;

      // Confidence scoring
      const confidence = calculateCupHandleConfidence(
        rimDiff, roundnessRatio, quadR2, handleRetrace, priorBearish, cupWidth
      );

      patterns.push({
        id: `cup_handle_${leftRim.index}_${rightRim.index}_${handleEnd}`,
        type: 'cup_and_handle',
        category: 'reversal',
        direction: 'bullish',
        startIndex: leftRim.index,
        endIndex: handleEnd,
        necklinePrice,
        patternHigh: Math.max(leftRim.price, rightRim.price),
        patternLow: cupBottom.price,
        amplitude: cupAmplitude,
        targetPrice,
        confidence,
        formation: 'complete',
        keyPoints: [
          { index: leftRim.index, price: leftRim.price },
          { index: cupBottom.index, price: cupBottom.price },
          { index: rightRim.index, price: rightRim.price },
          { index: handleLow.index, price: handleLow.price }
        ],
        meta: {
          cupWidth,
          handleRetrace,
          roundnessRatio,
          quadR2,
          priorBearish,
          cupAmplitude,
          handleLow: handleLow.price,
        }
      });
    }
  }

  return deduplicatePatterns(patterns);
}

/**
 * Quadratic (parabola) fit R² — measures how well points fit a U-shape.
 * Returns R² for y = ax² + bx + c fit.
 */
function quadraticFitR2(points) {
  const n = points.length;
  if (n < 3) return 0;

  // Normalize indices to 0..1 range to avoid numerical issues
  const minIdx = points[0].index;
  const maxIdx = points[n - 1].index;
  const range = maxIdx - minIdx || 1;

  const xs = points.map(p => (p.index - minIdx) / range);
  const ys = points.map(p => p.price);

  // Least squares for y = a*x^2 + b*x + c
  let sumX = 0, sumX2 = 0, sumX3 = 0, sumX4 = 0;
  let sumY = 0, sumXY = 0, sumX2Y = 0;
  for (let i = 0; i < n; i++) {
    const x = xs[i], y = ys[i];
    const x2 = x * x;
    sumX += x; sumX2 += x2; sumX3 += x2 * x; sumX4 += x2 * x2;
    sumY += y; sumXY += x * y; sumX2Y += x2 * y;
  }

  // Solve 3x3 normal equations using Cramer's rule
  const M = [
    [sumX4, sumX3, sumX2],
    [sumX3, sumX2, sumX],
    [sumX2, sumX,  n    ]
  ];
  const B = [sumX2Y, sumXY, sumY];

  const det = M[0][0]*(M[1][1]*M[2][2]-M[1][2]*M[2][1])
            - M[0][1]*(M[1][0]*M[2][2]-M[1][2]*M[2][0])
            + M[0][2]*(M[1][0]*M[2][1]-M[1][1]*M[2][0]);

  if (Math.abs(det) < 1e-12) return 0;

  const a = (B[0]*(M[1][1]*M[2][2]-M[1][2]*M[2][1])
           - M[0][1]*(B[1]*M[2][2]-M[1][2]*B[2])
           + M[0][2]*(B[1]*M[2][1]-M[1][1]*B[2])) / det;
  const b = (M[0][0]*(B[1]*M[2][2]-M[1][2]*B[2])
           - B[0]*(M[1][0]*M[2][2]-M[1][2]*M[2][0])
           + M[0][2]*(M[1][0]*B[2]-B[1]*M[2][0])) / det;
  const c = (M[0][0]*(M[1][1]*B[2]-B[1]*M[2][1])
           - M[0][1]*(M[1][0]*B[2]-B[1]*M[2][0])
           + B[0]*(M[1][0]*M[2][1]-M[1][1]*M[2][0])) / det;

  // Cup must be concave up (a > 0)
  if (a <= 0) return 0;

  // Calculate R²
  const yMean = sumY / n;
  let ssTot = 0, ssRes = 0;
  for (let i = 0; i < n; i++) {
    const predicted = a * xs[i] * xs[i] + b * xs[i] + c;
    ssRes += (ys[i] - predicted) ** 2;
    ssTot += (ys[i] - yMean) ** 2;
  }

  return ssTot === 0 ? 0 : Math.max(0, 1 - ssRes / ssTot);
}

function calculateCupHandleConfidence(rimDiff, roundnessRatio, quadR2, handleRetrace, priorBearish, cupWidth) {
  let conf = 0.3; // base
  if (rimDiff < 0.01) conf += 0.15;         // very symmetric rims
  else if (rimDiff < 0.02) conf += 0.1;
  if (quadR2 > 0.7) conf += 0.15;           // good U-shape fit
  else if (quadR2 > 0.5) conf += 0.08;
  if (roundnessRatio > 0.25) conf += 0.1;   // rounded bottom
  // Ideal handle retrace near 38.2%-50% center
  const idealRetrace = 0.441; // midpoint of 38.2%-50%
  const retraceDeviation = Math.abs(handleRetrace - idealRetrace);
  conf += Math.max(0, 0.1 - retraceDeviation * 0.5);
  if (priorBearish) conf += 0.15;           // reversal after downtrend
  if (cupWidth >= 20) conf += 0.05;         // wider cups are more reliable
  return Math.min(1, conf);
}


// ─── Rounded Top / Domo Detection (§7.3) ─────────────────────────────────────

/**
 * Detect rounded top (domo) patterns.
 *
 * Rules (§7.3):
 * - Neckline: ALWAYS horizontal
 * - Target: 75% of amplitude (dome peak to neckline)
 * - The dome is a gradual rounding at the top
 * - Needs at least 5-7 candles forming the rounded shape
 *
 * @param {Array} candles
 * @param {Object} structures
 * @param {Object} [opts]
 * @returns {Pattern[]}
 */
export function detectRoundedTop(candles, structures, opts = {}) {
  const {
    minDomeWidth = 10,       // minimum candles for dome formation
    maxDomeWidth = 120,      // maximum candles for dome
    necklineTolerance = 0.03, // max % diff between left and right support
    minRoundness = 0.5,      // minimum R² for inverted parabola fit
    minCandles = 5,          // minimum candles forming the dome shape
    windowSize = 5,
  } = opts;

  const patterns = [];
  const { peaks, valleys } = findPeaksAndValleys(candles, windowSize);

  if (valleys.length < 2 || peaks.length < 1) return patterns;

  // Strategy: find two valleys (left/right support) with peaks forming a dome between them
  for (let i = 0; i < valleys.length - 1; i++) {
    for (let j = i + 1; j < valleys.length; j++) {
      const leftSupport = valleys[i];
      const rightSupport = valleys[j];
      const domeWidth = rightSupport.index - leftSupport.index;

      if (domeWidth < minDomeWidth || domeWidth > maxDomeWidth) continue;

      // Supports should be at similar levels (horizontal neckline)
      const supportDiff = Math.abs(leftSupport.price - rightSupport.price) /
        Math.max(leftSupport.price, rightSupport.price);
      if (supportDiff > necklineTolerance) continue;

      // Neckline from supports (horizontal)
      const necklinePrice = Math.max(leftSupport.price, rightSupport.price);

      // Find peaks between supports that form the dome
      const domePeaks = peaks.filter(p =>
        p.index > leftSupport.index && p.index < rightSupport.index
      );
      if (domePeaks.length < 2) continue;

      // The dome peak
      const domePeak = domePeaks.reduce((max, p) =>
        p.price > max.price ? p : max, domePeaks[0]);

      const amplitude = domePeak.price - necklinePrice;
      if (amplitude <= 0) continue;

      // Check dome is above neckline significantly
      if (amplitude / necklinePrice < 0.01) continue;

      // Measure roundness: fit an inverted parabola to the highs in the dome region
      const domeCandles = candles.slice(leftSupport.index, rightSupport.index + 1);
      const domeHighs = domeCandles.map((c, idx) => ({
        index: leftSupport.index + idx,
        price: c.high
      }));

      const quadR2 = invertedParabolaR2(domeHighs);
      if (quadR2 < minRoundness) continue;

      // Check that enough candles participate in the rounding
      const topThreshold = domePeak.price - amplitude * 0.25;
      const candlesInDome = domeCandles.filter(c => c.high >= topThreshold).length;
      if (candlesInDome < minCandles) continue;

      // Check prior uptrend (reversal pattern)
      const priorCandles = candles.slice(Math.max(0, leftSupport.index - 20), leftSupport.index);
      const priorBullish = priorCandles.length >= 5
        ? priorCandles[priorCandles.length - 1].close > priorCandles[0].close
        : false;

      // Target: 75% of amplitude below neckline
      const targetPrice = necklinePrice - amplitude * 0.75;

      const confidence = calculateRoundedTopConfidence(
        supportDiff, quadR2, candlesInDome / domeCandles.length, priorBullish, domeWidth
      );

      patterns.push({
        id: `rounded_top_${leftSupport.index}_${rightSupport.index}`,
        type: 'rounded_top',
        category: 'reversal',
        direction: 'bearish',
        startIndex: leftSupport.index,
        endIndex: rightSupport.index,
        necklinePrice,
        patternHigh: domePeak.price,
        patternLow: necklinePrice,
        amplitude,
        targetPrice,
        confidence,
        formation: 'complete',
        keyPoints: [
          { index: leftSupport.index, price: leftSupport.price },
          ...domePeaks.map(p => ({ index: p.index, price: p.price })),
          { index: rightSupport.index, price: rightSupport.price }
        ],
        meta: {
          domeWidth,
          quadR2,
          domePeakCount: domePeaks.length,
          candlesInDome,
          priorBullish,
          supportDiff,
        }
      });
    }
  }

  return deduplicatePatterns(patterns);
}

/**
 * Inverted parabola R² — measures how well points fit a dome/arch shape.
 * Fits y = a*x^2 + b*x + c where a < 0 (concave down).
 */
function invertedParabolaR2(points) {
  const n = points.length;
  if (n < 3) return 0;

  const minIdx = points[0].index;
  const maxIdx = points[n - 1].index;
  const range = maxIdx - minIdx || 1;

  const xs = points.map(p => (p.index - minIdx) / range);
  const ys = points.map(p => p.price);

  let sumX = 0, sumX2 = 0, sumX3 = 0, sumX4 = 0;
  let sumY = 0, sumXY = 0, sumX2Y = 0;
  for (let i = 0; i < n; i++) {
    const x = xs[i], y = ys[i];
    const x2 = x * x;
    sumX += x; sumX2 += x2; sumX3 += x2 * x; sumX4 += x2 * x2;
    sumY += y; sumXY += x * y; sumX2Y += x2 * y;
  }

  const M = [
    [sumX4, sumX3, sumX2],
    [sumX3, sumX2, sumX],
    [sumX2, sumX,  n    ]
  ];
  const B = [sumX2Y, sumXY, sumY];

  const det = M[0][0]*(M[1][1]*M[2][2]-M[1][2]*M[2][1])
            - M[0][1]*(M[1][0]*M[2][2]-M[1][2]*M[2][0])
            + M[0][2]*(M[1][0]*M[2][1]-M[1][1]*M[2][0]);

  if (Math.abs(det) < 1e-12) return 0;

  const a = (B[0]*(M[1][1]*M[2][2]-M[1][2]*M[2][1])
           - M[0][1]*(B[1]*M[2][2]-M[1][2]*B[2])
           + M[0][2]*(B[1]*M[2][1]-M[1][1]*B[2])) / det;

  // Dome must be concave down (a < 0)
  if (a >= 0) return 0;

  const b = (M[0][0]*(B[1]*M[2][2]-M[1][2]*B[2])
           - B[0]*(M[1][0]*M[2][2]-M[1][2]*M[2][0])
           + M[0][2]*(M[1][0]*B[2]-B[1]*M[2][0])) / det;
  const c = (M[0][0]*(M[1][1]*B[2]-B[1]*M[2][1])
           - M[0][1]*(M[1][0]*B[2]-B[1]*M[2][0])
           + B[0]*(M[1][0]*M[2][1]-M[1][1]*M[2][0])) / det;

  const yMean = sumY / n;
  let ssTot = 0, ssRes = 0;
  for (let i = 0; i < n; i++) {
    const predicted = a * xs[i] * xs[i] + b * xs[i] + c;
    ssRes += (ys[i] - predicted) ** 2;
    ssTot += (ys[i] - yMean) ** 2;
  }

  return ssTot === 0 ? 0 : Math.max(0, 1 - ssRes / ssTot);
}

function calculateRoundedTopConfidence(supportDiff, quadR2, domeRatio, priorBullish, domeWidth) {
  let conf = 0.3;
  if (supportDiff < 0.01) conf += 0.15;      // very horizontal neckline
  else if (supportDiff < 0.02) conf += 0.1;
  if (quadR2 > 0.7) conf += 0.15;            // good dome fit
  else if (quadR2 > 0.5) conf += 0.08;
  if (domeRatio > 0.3) conf += 0.1;          // many candles in dome
  if (priorBullish) conf += 0.15;            // reversal after uptrend
  if (domeWidth >= 20) conf += 0.05;         // wider domes more reliable
  return Math.min(1, conf);
}


// ─── Broadening Formation / Megáfono Detection (§8.5) ────────────────────────

/**
 * Detect broadening formations (megáfono / inverted wedge).
 *
 * Rules (§8.5):
 * - Inverted wedge (lines expanding, not converging)
 * - Breaks in the LESS steep direction
 * - Target: 75% of amplitude perpendicular to the MORE inclined line
 *
 * @param {Array} candles
 * @param {Object} structures
 * @param {Object} [opts]
 * @returns {Pattern[]}
 */
export function detectBroadening(candles, structures, opts = {}) {
  const {
    minPoints = 4,         // min total touches on both lines
    minWidth = 10,
    maxWidth = 120,
    divergenceThreshold = 0.3, // lines must diverge by at least 30%
    windowSize = 5,
  } = opts;

  const patterns = [];
  const { peaks, valleys } = findPeaksAndValleys(candles, windowSize);

  if (peaks.length < 2 || valleys.length < 2) return patterns;

  // Sliding window approach (same as wedge/triangle)
  const windowStarts = [];
  for (let s = 0; s < candles.length - minWidth; s += Math.max(1, Math.floor(minWidth / 2))) {
    windowStarts.push(s);
  }

  for (const start of windowStarts) {
    for (let width = minWidth; width <= maxWidth && start + width <= candles.length; width += Math.floor(minWidth / 2)) {
      const end = start + width;

      const windowPeaks = peaks.filter(p => p.index >= start && p.index <= end);
      const windowValleys = valleys.filter(v => v.index >= start && v.index <= end);

      if (windowPeaks.length < 2 || windowValleys.length < 2) continue;

      const upperLine = linearRegression(windowPeaks);
      const lowerLine = linearRegression(windowValleys);

      // Both lines must have decent fit
      if (upperLine.r2 < 0.5 || lowerLine.r2 < 0.5) continue;

      // Broadening: upper line slopes UP, lower line slopes DOWN (diverging)
      if (upperLine.slope <= 0 || lowerLine.slope >= 0) continue;

      // Lines must diverge (gap widens)
      const gapStart = priceAtIndex(upperLine.slope, upperLine.intercept, start)
        - priceAtIndex(lowerLine.slope, lowerLine.intercept, start);
      const gapEnd = priceAtIndex(upperLine.slope, upperLine.intercept, end)
        - priceAtIndex(lowerLine.slope, lowerLine.intercept, end);

      if (gapStart <= 0 || gapEnd <= 0) continue;
      const divergenceRatio = gapEnd / gapStart;
      if (divergenceRatio < (1 + divergenceThreshold)) continue; // not diverging enough

      const totalTouches = windowPeaks.length + windowValleys.length;
      if (totalTouches < minPoints) continue;

      // Determine breakout direction: opposite of the steeper line
      const upperSteepness = Math.abs(upperLine.slope);
      const lowerSteepness = Math.abs(lowerLine.slope);

      // Breaks in the LESS steep direction
      let breakDirection;
      if (upperSteepness > lowerSteepness) {
        // Upper line is steeper → break downward (less steep = lower line direction)
        breakDirection = 'bearish';
      } else {
        // Lower line is steeper → break upward (less steep = upper line direction)
        breakDirection = 'bullish';
      }

      // Amplitude at the breakout point (end of pattern)
      const amplitudeAtEnd = gapEnd;

      // Target: 75% of amplitude from the breakout level
      const upperPriceAtEnd = priceAtIndex(upperLine.slope, upperLine.intercept, end);
      const lowerPriceAtEnd = priceAtIndex(lowerLine.slope, lowerLine.intercept, end);

      const targetPrice = breakDirection === 'bullish'
        ? upperPriceAtEnd + amplitudeAtEnd * 0.75
        : lowerPriceAtEnd - amplitudeAtEnd * 0.75;

      const midPrice = (upperPriceAtEnd + lowerPriceAtEnd) / 2;

      const confidence = calculateBroadeningConfidence(
        upperLine.r2, lowerLine.r2, divergenceRatio, totalTouches, amplitudeAtEnd / midPrice
      );

      patterns.push({
        id: `broadening_${start}_${end}`,
        type: 'broadening',
        category: 'reversal',
        direction: breakDirection,
        startIndex: start,
        endIndex: end,
        necklinePrice: midPrice,
        patternHigh: upperPriceAtEnd,
        patternLow: lowerPriceAtEnd,
        amplitude: amplitudeAtEnd,
        targetPrice,
        confidence,
        formation: 'complete',
        keyPoints: [...windowPeaks, ...windowValleys]
          .sort((a, b) => a.index - b.index)
          .map(p => ({ index: p.index, price: p.price })),
        meta: {
          upperLine: { slope: upperLine.slope, intercept: upperLine.intercept, r2: upperLine.r2 },
          lowerLine: { slope: lowerLine.slope, intercept: lowerLine.intercept, r2: lowerLine.r2 },
          divergenceRatio,
          totalTouches,
          upperSteepness,
          lowerSteepness,
          steeperLine: upperSteepness > lowerSteepness ? 'upper' : 'lower',
        }
      });

      // Skip ahead after finding a broadening in this window
      break;
    }
  }

  return deduplicatePatterns(patterns);
}

function calculateBroadeningConfidence(r2Upper, r2Lower, divergenceRatio, totalTouches, amplitudeRatio) {
  let conf = 0.3;
  conf += Math.min(0.2, (r2Upper + r2Lower) / 2 * 0.2);  // line fit quality
  conf += Math.min(0.15, (divergenceRatio - 1) * 0.3);     // divergence strength
  conf += Math.min(0.15, (totalTouches - 4) * 0.05);       // more touches = better
  if (amplitudeRatio > 0.03) conf += 0.1;                   // meaningful amplitude
  return Math.min(1, conf);
}


// ─── Deduplication ──────────────────────────────────────────────────────────

function deduplicatePatterns(patterns) {
  if (patterns.length <= 1) return patterns;

  const result = [];
  const used = new Set();

  // Sort by confidence descending
  const sorted = [...patterns].sort((a, b) => b.confidence - a.confidence);

  for (const p of sorted) {
    // Check overlap with already-accepted patterns of same type
    let overlaps = false;
    for (const accepted of result) {
      if (accepted.type !== p.type) continue;
      // Check index overlap
      const overlapStart = Math.max(p.startIndex, accepted.startIndex);
      const overlapEnd = Math.min(p.endIndex, accepted.endIndex);
      const overlapSize = overlapEnd - overlapStart;
      const minSize = Math.min(p.endIndex - p.startIndex, accepted.endIndex - accepted.startIndex);
      if (overlapSize > minSize * 0.5) {
        overlaps = true;
        break;
      }
    }
    if (!overlaps) {
      result.push(p);
    }
  }

  return result;
}


// ─── Main Detection Function ─────────────────────────────────────────────────

/**
 * Detect all Etapa 2 patterns in the given candles.
 *
 * @param {Array} candles - OHLCV candles
 * @param {Object} structures - StructureResult from detectStructures
 * @param {Object} [opts] - Override options for individual detectors
 * @returns {Pattern[]} All detected patterns, sorted by endIndex descending
 */
export function detectEtapa2Patterns(candles, structures, opts = {}) {
  if (!candles || candles.length < 20) return [];

  const allPatterns = [];

  try {
    const channels = detectChannels(candles, structures, opts.channels || {});
    allPatterns.push(...channels);
  } catch (e) {
    // Log but don't fail — other patterns may still work
    if (opts.debug) console.error('Channel detection error:', e.message);
  }

  try {
    const doubles = detectDoubleTopBottom(candles, structures, opts.doubles || {});
    allPatterns.push(...doubles);
  } catch (e) {
    if (opts.debug) console.error('Double top/bottom error:', e.message);
  }

  try {
    const hs = detectHeadAndShoulders(candles, structures, opts.hs || {});
    allPatterns.push(...hs);
  } catch (e) {
    if (opts.debug) console.error('H&S detection error:', e.message);
  }

  try {
    const wedges = detectWedges(candles, structures, opts.wedges || {});
    allPatterns.push(...wedges);
  } catch (e) {
    if (opts.debug) console.error('Wedge detection error:', e.message);
  }

  try {
    const triangles = detectTriangles(candles, structures, opts.triangles || {});
    allPatterns.push(...triangles);
  } catch (e) {
    if (opts.debug) console.error('Triangle detection error:', e.message);
  }

  try {
    const flags = detectFlags(candles, structures, opts.flags || {});
    allPatterns.push(...flags);
  } catch (e) {
    if (opts.debug) console.error('Flag detection error:', e.message);
  }

  try {
    const cupHandles = detectCupAndHandle(candles, structures, opts.cupHandle || {});
    allPatterns.push(...cupHandles);
  } catch (e) {
    if (opts.debug) console.error('Cup & Handle detection error:', e.message);
  }

  try {
    const roundedTops = detectRoundedTop(candles, structures, opts.roundedTop || {});
    allPatterns.push(...roundedTops);
  } catch (e) {
    if (opts.debug) console.error('Rounded top detection error:', e.message);
  }

  try {
    const broadenings = detectBroadening(candles, structures, opts.broadening || {});
    allPatterns.push(...broadenings);
  } catch (e) {
    if (opts.debug) console.error('Broadening detection error:', e.message);
  }

  // Sort by endIndex descending (most recent first)
  return allPatterns.sort((a, b) => b.endIndex - a.endIndex);
}

/**
 * Find Etapa 2 patterns near a specific price/index.
 * Used by convergence-scorer to check Factor 2.
 *
 * @param {Pattern[]} patterns - from detectEtapa2Patterns
 * @param {number} index - candle index of signal
 * @param {number} price - entry price
 * @param {string} direction - 'long' or 'short'
 * @param {number} [tolerance=0.03] - price tolerance
 * @returns {Pattern[]} matching patterns
 */
export function findRelevantPatterns(patterns, index, price, direction, tolerance = 0.03) {
  return patterns.filter(p => {
    // Pattern must be recent (signal within or just after pattern)
    if (index < p.startIndex) return false;
    if (index > p.endIndex + 20) return false; // allow some slack after pattern end

    // Check directional alignment
    if (p.direction !== 'neutral') {
      if (direction === 'long' && p.direction === 'bearish') return false;
      if (direction === 'short' && p.direction === 'bullish') return false;
    }

    // Check if price is near the pattern's key levels
    const nearNeckline = Math.abs(price - p.necklinePrice) / price <= tolerance;
    const nearHigh = Math.abs(price - p.patternHigh) / price <= tolerance;
    const nearLow = Math.abs(price - p.patternLow) / price <= tolerance;
    const withinPattern = price >= p.patternLow * (1 - tolerance) &&
                          price <= p.patternHigh * (1 + tolerance);

    return nearNeckline || nearHigh || nearLow || withinPattern;
  });
}

/**
 * Summarize detected patterns
 */
export function summarizePatterns(patterns) {
  const byType = {};
  for (const p of patterns) {
    byType[p.type] = (byType[p.type] || 0) + 1;
  }

  return {
    total: patterns.length,
    byType,
    byCategory: {
      reversal: patterns.filter(p => p.category === 'reversal').length,
      continuation: patterns.filter(p => p.category === 'continuation').length,
    },
    avgConfidence: patterns.length > 0
      ? patterns.reduce((s, p) => s + p.confidence, 0) / patterns.length
      : 0,
    highConfidence: patterns.filter(p => p.confidence >= 0.7).length,
  };
}
