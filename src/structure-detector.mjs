/**
 * Fortis Structure Detector v0.3.0
 * Implements the Fortis fractal hierarchy: Rango → Movimiento → Impulso → Tendencia
 *
 * CONFIDENTIAL — Fortis system rules are proprietary.
 * This code implements structure detection for backtesting only.
 *
 * Input: OHLCV candles
 * Output: Detected structures (rangos, movimientos, cajas, impulsos, checkpoints, pivotes)
 */

// ─── Types ───────────────────────────────────────────────────────────────────

/**
 * @typedef {Object} Candle
 * @property {number} timestamp
 * @property {number} open
 * @property {number} high
 * @property {number} low
 * @property {number} close
 * @property {number} volume
 */

/**
 * @typedef {'green' | 'red' | 'doji'} CandlePath
 * green: O→L→H→C (bullish path)
 * red: O→H→L→C (bearish path)
 * doji: indecision
 */

/**
 * @typedef {Object} Rango
 * @property {number} index - Candle index
 * @property {number} high
 * @property {number} low
 * @property {number} range - high - low
 * @property {CandlePath} path
 * @property {boolean} isNoise - Contained within previous rango
 * @property {'up' | 'down' | 'neutral'} direction - Relative to previous rango
 */

/**
 * @typedef {Object} Movimiento
 * @property {number} startIndex
 * @property {number} endIndex
 * @property {'up' | 'down'} direction
 * @property {Rango[]} rangos - Contributing rangos (noise excluded)
 * @property {number} high - Highest point
 * @property {number} low - Lowest point
 */

/**
 * @typedef {Object} Caja
 * @property {number} startIndex
 * @property {number} endIndex
 * @property {number} high - Top of box
 * @property {number} low - Bottom of box
 * @property {'alive' | 'frozen'} status
 * @property {'up' | 'down'} direction - Direction that created the box
 * @property {number} checkpoint - Last confirmed min (bullish) or max (bearish)
 */

/**
 * @typedef {Object} Impulso
 * @property {number} startIndex
 * @property {number} endIndex
 * @property {'up' | 'down'} direction
 * @property {Movimiento[]} movimientos
 * @property {number} checkpoint - Dynamic support/resistance
 * @property {{index: number, price: number}[]} pivotes
 * @property {boolean} valid - Has zigzag + checkpoint break
 */

/**
 * @typedef {Object} Tendencia
 * @property {number} startIndex
 * @property {number} endIndex
 * @property {'up' | 'down'} direction
 * @property {Impulso[]} impulsos - 2+ impulsos in same direction
 * @property {number} high - Highest point across all impulsos
 * @property {number} low - Lowest point across all impulsos
 * @property {number} strength - Number of impulsos (more = stronger)
 * @property {boolean} accelerating - Cajas growing (true) or shrinking (false)
 */

/**
 * @typedef {Object} Falla
 * @property {number} index - Where the falla was detected
 * @property {'up' | 'down'} originalDirection - Direction that was in play before the break
 * @property {number} brokenCheckpoint - The checkpoint that was broken
 * @property {number} newCheckpoint - Updated checkpoint after falla confirmation
 * @property {string} reason - Why it's a falla (no zigzag, price retook direction)
 */

/**
 * @typedef {Object} StructureResult
 * @property {Rango[]} rangos
 * @property {Movimiento[]} movimientos
 * @property {Caja[]} cajas
 * @property {Impulso[]} impulsos
 * @property {Tendencia[]} tendencias
 * @property {Falla[]} fallas
 * @property {{index: number, price: number, type: 'support' | 'resistance'}[]} checkpoints
 * @property {{index: number, price: number}[]} pivotes
 * @property {TrendLine[]} trendLines
 * @property {'bullish' | 'bearish' | 'neutral'} currentBias
 */

// ─── Core Functions ──────────────────────────────────────────────────────────

/**
 * Determine candle path (camino del precio)
 * Green: O→L→H→C (bullish - went down first, then up)
 * Red: O→H→L→C (bearish - went up first, then down)
 */
export function getCandlePath(candle) {
  const body = Math.abs(candle.close - candle.open);
  const totalRange = candle.high - candle.low;

  if (totalRange === 0 || body / totalRange < 0.1) return 'doji';
  return candle.close >= candle.open ? 'green' : 'red';
}

/**
 * Extract rangos from candles, marking noise
 * A rango is noise if it's completely contained within the previous meaningful rango
 */
export function extractRangos(candles) {
  const rangos = [];
  let lastMeaningfulRango = null;

  for (let i = 0; i < candles.length; i++) {
    const c = candles[i];
    const range = c.high - c.low;
    const path = getCandlePath(c);

    let isNoise = false;
    let direction = 'neutral';

    if (lastMeaningfulRango) {
      // Check if contained within previous meaningful rango
      if (c.high <= lastMeaningfulRango.high && c.low >= lastMeaningfulRango.low) {
        isNoise = true;
      }

      // Direction relative to previous meaningful rango
      if (!isNoise) {
        if (c.high > lastMeaningfulRango.high && c.low >= lastMeaningfulRango.low) {
          direction = 'up';
        } else if (c.low < lastMeaningfulRango.low && c.high <= lastMeaningfulRango.high) {
          direction = 'down';
        } else if (c.high > lastMeaningfulRango.high && c.low < lastMeaningfulRango.low) {
          // Breaks both sides — use candle path to determine
          direction = path === 'green' ? 'up' : 'down';
        }
      }
    }

    const rango = {
      index: i,
      high: c.high,
      low: c.low,
      range,
      path,
      isNoise,
      direction,
    };

    rangos.push(rango);

    if (!isNoise) {
      lastMeaningfulRango = rango;
    }
  }

  return rangos;
}

/**
 * Build movimientos from meaningful rangos
 * A movimiento is ≥2 consecutive meaningful rangos in the same direction
 */
export function buildMovimientos(rangos) {
  const meaningful = rangos.filter(r => !r.isNoise && r.direction !== 'neutral');
  const movimientos = [];

  if (meaningful.length < 2) return movimientos;

  let current = {
    startIndex: meaningful[0].index,
    endIndex: meaningful[0].index,
    direction: meaningful[0].direction,
    rangos: [meaningful[0]],
    high: meaningful[0].high,
    low: meaningful[0].low,
  };

  for (let i = 1; i < meaningful.length; i++) {
    const r = meaningful[i];

    if (r.direction === current.direction) {
      // Continue movimiento
      current.endIndex = r.index;
      current.rangos.push(r);
      current.high = Math.max(current.high, r.high);
      current.low = Math.min(current.low, r.low);
    } else {
      // Direction change — save current if valid (≥2 rangos)
      if (current.rangos.length >= 2) {
        movimientos.push({ ...current });
      }
      // Start new movimiento
      current = {
        startIndex: r.index,
        endIndex: r.index,
        direction: r.direction,
        rangos: [r],
        high: r.high,
        low: r.low,
      };
    }
  }

  // Don't forget the last one
  if (current.rangos.length >= 2) {
    movimientos.push({ ...current });
  }

  return movimientos;
}

/**
 * Build cajas (boxes) from movimientos
 * A caja encloses a movimiento. It grows while the direction continues,
 * and freezes when a rango appears in the opposite direction.
 */
export function buildCajas(movimientos, rangos) {
  const cajas = [];

  for (const mov of movimientos) {
    const caja = {
      startIndex: mov.startIndex,
      endIndex: mov.endIndex,
      high: mov.high,
      low: mov.low,
      status: 'alive',
      direction: mov.direction,
      checkpoint: mov.direction === 'up' ? mov.low : mov.high,
    };

    // Look for rangos after the movimiento that would freeze it
    const afterRangos = rangos.filter(r => r.index > mov.endIndex && !r.isNoise);
    for (const r of afterRangos) {
      if (caja.status === 'alive') {
        if (r.direction === mov.direction) {
          // Extend the box
          caja.endIndex = r.index;
          caja.high = Math.max(caja.high, r.high);
          caja.low = Math.min(caja.low, r.low);
        } else {
          // Opposing direction — freeze
          caja.status = 'frozen';
          break;
        }
      }
    }

    // Check if this caja engulfs a previous one
    if (cajas.length > 0) {
      const prev = cajas[cajas.length - 1];
      if (caja.high >= prev.high && caja.low <= prev.low) {
        // Engulf: replace previous
        cajas.pop();
      }
    }

    cajas.push(caja);
  }

  return cajas;
}

/**
 * Detect zigzag structure in a sequence of movimientos
 * STRICT validation per Fortis rules §4.3:
 * Valid zigzag for bullish: 2 DISTINCT higher highs + 2 DISTINCT higher lows
 * Valid zigzag for bearish: 2 DISTINCT lower lows + 2 DISTINCT lower highs
 *
 * The highs come from directional movimientos, lows from counter-movimientos.
 * We extract alternating pivot points (high-low-high-low for bullish)
 * and validate the full zigzag structure.
 */
function hasZigzag(movimientos, direction) {
  if (movimientos.length < 3) return false; // Need at least 3 movs for a zigzag

  // Extract alternating pivots from the sequence of movimientos
  // For bullish: we need swing highs from up-movs and swing lows from down-movs
  // For bearish: we need swing lows from down-movs and swing highs from up-movs
  const swingHighs = []; // From directional movimientos
  const swingLows = [];  // From counter movimientos

  for (const m of movimientos) {
    if (m.direction === direction) {
      swingHighs.push(direction === 'up' ? m.high : m.low);
    } else {
      swingLows.push(direction === 'up' ? m.low : m.high);
    }
  }

  if (swingHighs.length < 2 || swingLows.length < 1) return false;

  if (direction === 'up') {
    // Need 2 strictly higher highs AND at least 1 higher low (2 if available)
    const hasHigherHighs = swingHighs[1] > swingHighs[0];
    const hasHigherLows = swingLows.length >= 2 ? swingLows[1] > swingLows[0] : true;
    // Both conditions MUST be true per §4.3
    return hasHigherHighs && hasHigherLows;
  } else {
    // Need 2 strictly lower lows AND at least 1 lower high (2 if available)
    const hasLowerLows = swingHighs[1] < swingHighs[0]; // swingHighs are lows for bearish
    const hasLowerHighs = swingLows.length >= 2 ? swingLows[1] < swingLows[0] : true;
    return hasLowerLows && hasLowerHighs;
  }
}

/**
 * Build impulsos from movimientos
 * An impulso requires:
 * 1. Zigzag structure (2max + 2min in same direction)
 * 2. Break of previous impulso's checkpoint
 */
export function buildImpulsos(movimientos, previousCheckpoint = null) {
  const impulsos = [];

  if (movimientos.length < 3) return impulsos;

  // Sliding window to find impulso candidates
  for (let windowStart = 0; windowStart <= movimientos.length - 3; windowStart++) {
    // Try windows of 3-6 movimientos
    for (let windowEnd = windowStart + 2; windowEnd < Math.min(windowStart + 7, movimientos.length); windowEnd++) {
      const window = movimientos.slice(windowStart, windowEnd + 1);
      const primaryDir = window[0].direction;

      // Check for zigzag
      if (!hasZigzag(window, primaryDir)) continue;

      // Check checkpoint break
      const lastCheckpoint = previousCheckpoint ||
        (impulsos.length > 0 ? impulsos[impulsos.length - 1].checkpoint : null);

      let checkpointBroken = !lastCheckpoint; // No previous checkpoint = auto-pass
      if (lastCheckpoint) {
        if (primaryDir === 'up') {
          checkpointBroken = window[window.length - 1].high > lastCheckpoint;
        } else {
          checkpointBroken = window[window.length - 1].low < lastCheckpoint;
        }
      }

      if (!checkpointBroken) continue;

      // Valid impulso found
      const allHighs = window.map(m => m.high);
      const allLows = window.map(m => m.low);

      // Checkpoint: last confirmed min (bullish) or max (bearish)
      const counterMovs = window.filter(m => m.direction !== primaryDir);
      const checkpoint = primaryDir === 'up'
        ? (counterMovs.length > 0 ? counterMovs[counterMovs.length - 1].low : Math.min(...allLows))
        : (counterMovs.length > 0 ? counterMovs[counterMovs.length - 1].high : Math.max(...allHighs));

      // Pivotes: direction change points
      const pivotes = [];
      for (let j = 1; j < window.length; j++) {
        if (window[j].direction !== window[j - 1].direction) {
          const pivotPrice = window[j - 1].direction === 'up'
            ? window[j - 1].high
            : window[j - 1].low;
          pivotes.push({ index: window[j].startIndex, price: pivotPrice });
        }
      }

      impulsos.push({
        startIndex: window[0].startIndex,
        endIndex: window[window.length - 1].endIndex,
        direction: primaryDir,
        movimientos: window,
        checkpoint,
        pivotes,
        valid: true,
      });

      // Skip ahead past this impulso
      windowStart = windowEnd;
      break;
    }
  }

  return impulsos;
}

/**
 * Build tendencias from consecutive impulsos in the same direction.
 * Fortis §2: Tendencia = sucesión de ≥2 impulsos en misma dirección.
 *
 * Also tracks caja acceleration/deceleration (§19):
 * - Expanding cajas = trend gaining strength
 * - Contracting cajas = trend losing strength / exhaustion
 *
 * @param {Impulso[]} impulsos - All detected impulsos
 * @param {Caja[]} cajas - All detected cajas (for acceleration analysis)
 * @returns {Tendencia[]}
 */
export function buildTendencias(impulsos, cajas = []) {
  const tendencias = [];
  if (impulsos.length < 2) return tendencias;

  let current = {
    startIndex: impulsos[0].startIndex,
    endIndex: impulsos[0].endIndex,
    direction: impulsos[0].direction,
    impulsos: [impulsos[0]],
    high: impulsos[0].movimientos.reduce((h, m) => Math.max(h, m.high), -Infinity),
    low: impulsos[0].movimientos.reduce((l, m) => Math.min(l, m.low), Infinity),
  };

  for (let i = 1; i < impulsos.length; i++) {
    const imp = impulsos[i];

    if (imp.direction === current.direction) {
      // Same direction — extend the tendencia
      current.endIndex = imp.endIndex;
      current.impulsos.push(imp);
      current.high = Math.max(current.high, imp.movimientos.reduce((h, m) => Math.max(h, m.high), -Infinity));
      current.low = Math.min(current.low, imp.movimientos.reduce((l, m) => Math.min(l, m.low), Infinity));
    } else {
      // Direction change — save current if valid (≥2 impulsos), start new
      if (current.impulsos.length >= 2) {
        tendencias.push(finalizeTendencia(current, cajas));
      }
      current = {
        startIndex: imp.startIndex,
        endIndex: imp.endIndex,
        direction: imp.direction,
        impulsos: [imp],
        high: imp.movimientos.reduce((h, m) => Math.max(h, m.high), -Infinity),
        low: imp.movimientos.reduce((l, m) => Math.min(l, m.low), Infinity),
      };
    }
  }

  // Save last tendencia if valid
  if (current.impulsos.length >= 2) {
    tendencias.push(finalizeTendencia(current, cajas));
  }

  return tendencias;
}

/**
 * Finalize a tendencia: calculate strength and acceleration from cajas.
 * §19: Cajas expandiéndose = tendencia fuerte; contrayéndose = agotamiento.
 */
function finalizeTendencia(raw, cajas) {
  // Find cajas within the tendencia's time span
  const tCajas = cajas.filter(c =>
    c.startIndex >= raw.startIndex && c.endIndex <= raw.endIndex
  );

  // Acceleration: compare consecutive caja sizes
  let accelerating = true;
  if (tCajas.length >= 2) {
    const sizes = tCajas.map(c => c.high - c.low);
    let expansions = 0;
    let contractions = 0;
    for (let i = 1; i < sizes.length; i++) {
      if (sizes[i] > sizes[i - 1]) expansions++;
      else if (sizes[i] < sizes[i - 1]) contractions++;
    }
    accelerating = expansions >= contractions;
  }

  return {
    startIndex: raw.startIndex,
    endIndex: raw.endIndex,
    direction: raw.direction,
    impulsos: raw.impulsos,
    high: raw.high,
    low: raw.low,
    strength: raw.impulsos.length,
    accelerating,
  };
}

/**
 * Detect fallas (failures) per Fortis rules §4.6
 * A falla occurs when:
 * 1. A checkpoint is broken (price crosses it)
 * 2. But NO valid zigzag forms in the new direction
 * 3. Price retakes the original direction
 *
 * When falla is confirmed:
 * - Move checkpoint to new extreme
 * - Do NOT create a pivot
 * - This is a signal of STRENGTH in the original direction (failed breakdown/breakup)
 *
 * @param {Movimiento[]} movimientos - All detected movimientos
 * @param {Impulso[]} impulsos - All detected impulsos
 * @param {Rango[]} rangos - All rangos for price reference
 * @returns {Falla[]}
 */
export function detectFallas(movimientos, impulsos, rangos) {
  const fallas = [];

  if (impulsos.length < 1 || movimientos.length < 2) return fallas;

  // For each impulso, check if subsequent price action breaks its checkpoint
  // without forming a valid counter-impulso
  for (let i = 0; i < impulsos.length; i++) {
    const imp = impulsos[i];
    const nextImp = impulsos[i + 1];

    // Get movimientos that come AFTER this impulso but BEFORE the next one
    const afterMovs = movimientos.filter(m => {
      const afterThis = m.startIndex > imp.endIndex;
      const beforeNext = !nextImp || m.startIndex < nextImp.startIndex;
      return afterThis && beforeNext;
    });

    if (afterMovs.length < 1) continue;

    // Check if any movimiento breaks the checkpoint
    const counterDir = imp.direction === 'up' ? 'down' : 'up';

    for (let j = 0; j < afterMovs.length; j++) {
      const mov = afterMovs[j];
      let checkpointBroken = false;

      if (imp.direction === 'up') {
        // Bullish impulso → checkpoint is support (low)
        // Break = price goes below checkpoint
        checkpointBroken = mov.low < imp.checkpoint;
      } else {
        // Bearish impulso → checkpoint is resistance (high)
        // Break = price goes above checkpoint
        checkpointBroken = mov.high > imp.checkpoint;
      }

      if (!checkpointBroken) continue;

      // Checkpoint was broken. Now check: did a valid counter-impulso form?
      // If the next impulso exists and is in the counter direction → NOT a falla
      if (nextImp && nextImp.direction === counterDir && nextImp.valid) {
        break; // Valid counter-impulso → this is a real reversal, not a falla
      }

      // Check if price retook the original direction after the break
      const subsequentMovs = afterMovs.slice(j + 1);
      const retookDirection = subsequentMovs.some(m => m.direction === imp.direction);

      // Also check: did the break form a valid zigzag in the counter direction?
      const breakMovs = afterMovs.slice(0, j + 2); // Include some after the break
      const hasCounterZigzag = breakMovs.length >= 3 && hasZigzag(breakMovs, counterDir);

      if (!hasCounterZigzag && (retookDirection || subsequentMovs.length === 0)) {
        // FALLA CONFIRMED: checkpoint broken without valid structure
        // Calculate new checkpoint
        let newCheckpoint;
        if (imp.direction === 'up') {
          // After bullish falla, new checkpoint = the extreme low reached during the falla
          newCheckpoint = Math.min(...afterMovs.slice(0, j + 1).map(m => m.low));
        } else {
          // After bearish falla, new checkpoint = the extreme high reached during the falla
          newCheckpoint = Math.max(...afterMovs.slice(0, j + 1).map(m => m.high));
        }

        fallas.push({
          index: mov.endIndex,
          originalDirection: imp.direction,
          brokenCheckpoint: imp.checkpoint,
          newCheckpoint,
          reason: retookDirection
            ? 'checkpoint_broken_no_zigzag_direction_retaken'
            : 'checkpoint_broken_no_valid_counter_impulso',
        });

        break; // Only one falla per impulso
      }
    }
  }

  return fallas;
}

// ─── Trend Lines (§5) ────────────────────────────────────────────────────────

/**
 * @typedef {Object} TrendLine
 * @property {string} id - Unique identifier
 * @property {'horizontal' | 'inclined'} type
 * @property {'support' | 'resistance'} role
 * @property {{index: number, price: number}[]} anchors - Pivot points that define the line
 * @property {boolean} confirmed - ≥2 pivots = confirmed
 * @property {number} strikes - Movimientos that crossed without creating a pivot (3 removes unconfirmed, 4 removes confirmed)
 * @property {number} maxStrikes - 3 for unconfirmed, 4 for confirmed/inclined
 * @property {boolean} eliminated - True if strikes exceeded maxStrikes
 * @property {number} slope - Price change per candle index (0 for horizontal)
 * @property {number} intercept - Price at index 0 (for line equation: price = slope * index + intercept)
 */

/**
 * Get the price of a trend line at a given candle index
 */
function trendLinePrice(line, index) {
  return line.slope * index + line.intercept;
}

/**
 * Build trend lines from pivotes and impulsos per Fortis §5
 *
 * Two types:
 * 1. Horizontal lines: from pivots. Unconfirmed (1 pivot, 3 strikes) or confirmed (≥2 pivots, 4 strikes)
 * 2. Inclined lines: max→max or min→min connections. Always confirmed (4 strikes).
 *
 * Strike rules:
 * - A movimiento (not individual candle) that crosses the line counts as a strike
 * - If a new pivot forms ON the line → strikes reset to 0
 * - Line eliminated → pivot remains forever
 *
 * @param {Impulso[]} impulsos
 * @param {Movimiento[]} movimientos
 * @param {{index: number, price: number}[]} pivotes
 * @param {Rango[]} rangos
 * @returns {TrendLine[]}
 */
export function buildTrendLines(impulsos, movimientos, pivotes, rangos) {
  const lines = [];
  if (pivotes.length === 0) return lines;

  const TOLERANCE = 0.003; // 0.3% tolerance for "on the line"
  let lineIdCounter = 0;

  // ─── Step 1: Build horizontal lines from pivots ───────────────────────────

  // Group pivots by proximity (within tolerance)
  const usedPivots = new Set();

  for (let i = 0; i < pivotes.length; i++) {
    if (usedPivots.has(i)) continue;

    const anchor = pivotes[i];
    const nearbyAnchors = [anchor];
    usedPivots.add(i);

    // Find other pivots at similar price level
    for (let j = i + 1; j < pivotes.length; j++) {
      if (usedPivots.has(j)) continue;
      const priceDiff = Math.abs(pivotes[j].price - anchor.price) / anchor.price;
      if (priceDiff <= TOLERANCE) {
        nearbyAnchors.push(pivotes[j]);
        usedPivots.add(j);
      }
    }

    // Average price for the horizontal line
    const avgPrice = nearbyAnchors.reduce((s, a) => s + a.price, 0) / nearbyAnchors.length;
    const confirmed = nearbyAnchors.length >= 2;

    // Determine role: support if most anchors come from lows, resistance from highs
    // Use the impulso context to determine role
    const lastAnchorIdx = Math.max(...nearbyAnchors.map(a => a.index));
    const relevantImpulso = impulsos.find(imp =>
      imp.pivotes.some(p => p.index === anchor.index && p.price === anchor.price)
    );
    const role = relevantImpulso
      ? (relevantImpulso.direction === 'up' ? 'resistance' : 'support')
      : (anchor.price > (rangos[anchor.index]?.low + rangos[anchor.index]?.high) / 2 ? 'resistance' : 'support');

    lines.push({
      id: `HL-${lineIdCounter++}`,
      type: 'horizontal',
      role,
      anchors: nearbyAnchors,
      confirmed,
      strikes: 0,
      maxStrikes: confirmed ? 4 : 3,
      eliminated: false,
      slope: 0,
      intercept: avgPrice,
    });
  }

  // ─── Step 2: Build inclined lines (max→max, min→min) ──────────────────────

  // Collect swing highs and swing lows from impulsos
  const swingHighs = [];
  const swingLows = [];

  for (const imp of impulsos) {
    if (!imp.movimientos || imp.movimientos.length === 0) continue;

    if (imp.direction === 'up') {
      // High of bullish impulso = swing high
      const impHigh = Math.max(...imp.movimientos.map(m => m.high));
      const highIdx = imp.movimientos.reduce((best, m) => m.high > best.high ? m : best).endIndex;
      swingHighs.push({ index: highIdx, price: impHigh });

      // Low of counter-movimiento = swing low
      const counterMovs = imp.movimientos.filter(m => m.direction === 'down');
      for (const cm of counterMovs) {
        swingLows.push({ index: cm.endIndex, price: cm.low });
      }
    } else {
      // Low of bearish impulso = swing low
      const impLow = Math.min(...imp.movimientos.map(m => m.low));
      const lowIdx = imp.movimientos.reduce((best, m) => m.low < best.low ? m : best).endIndex;
      swingLows.push({ index: lowIdx, price: impLow });

      // High of counter-movimiento = swing high
      const counterMovs = imp.movimientos.filter(m => m.direction === 'up');
      for (const cm of counterMovs) {
        swingHighs.push({ index: cm.endIndex, price: cm.high });
      }
    }
  }

  // Build resistance lines from swing highs (max→max)
  for (let i = 0; i < swingHighs.length - 1; i++) {
    for (let j = i + 1; j < swingHighs.length; j++) {
      const a = swingHighs[i];
      const b = swingHighs[j];
      if (a.index === b.index) continue;

      const slope = (b.price - a.price) / (b.index - a.index);
      const intercept = a.price - slope * a.index;

      // Validate: line must NOT cross through price action between anchors
      let crosses = false;
      for (const r of rangos) {
        if (r.index <= a.index || r.index >= b.index) continue;
        const lineP = slope * r.index + intercept;
        // If line cuts through the candle body, it's invalid
        if (lineP < r.high && lineP > r.low) {
          // Line passes through the rango — check if it's below the high
          // Resistance line should be ABOVE price, so if line < high it may cross
          if (r.high > lineP * (1 + TOLERANCE)) {
            crosses = true;
            break;
          }
        }
      }

      if (!crosses) {
        lines.push({
          id: `IR-${lineIdCounter++}`,
          type: 'inclined',
          role: 'resistance',
          anchors: [a, b],
          confirmed: true, // Inclined always confirmed
          strikes: 0,
          maxStrikes: 4,
          eliminated: false,
          slope,
          intercept,
        });
      }
    }
  }

  // Build support lines from swing lows (min→min)
  for (let i = 0; i < swingLows.length - 1; i++) {
    for (let j = i + 1; j < swingLows.length; j++) {
      const a = swingLows[i];
      const b = swingLows[j];
      if (a.index === b.index) continue;

      const slope = (b.price - a.price) / (b.index - a.index);
      const intercept = a.price - slope * a.index;

      // Validate: line should stay below price
      let crosses = false;
      for (const r of rangos) {
        if (r.index <= a.index || r.index >= b.index) continue;
        const lineP = slope * r.index + intercept;
        if (lineP > r.low && lineP < r.high) {
          if (r.low < lineP * (1 - TOLERANCE)) {
            crosses = true;
            break;
          }
        }
      }

      if (!crosses) {
        lines.push({
          id: `IS-${lineIdCounter++}`,
          type: 'inclined',
          role: 'support',
          anchors: [a, b],
          confirmed: true,
          strikes: 0,
          maxStrikes: 4,
          eliminated: false,
          slope,
          intercept,
        });
      }
    }
  }

  // ─── Step 3: Count strikes for all lines ──────────────────────────────────

  for (const line of lines) {
    if (line.eliminated) continue;

    const lastAnchorIndex = Math.max(...line.anchors.map(a => a.index));

    // Only count strikes from movimientos AFTER the last anchor
    const relevantMovs = movimientos.filter(m => m.startIndex > lastAnchorIndex);

    for (const mov of relevantMovs) {
      // Check if this movimiento crosses the line
      const lineAtStart = trendLinePrice(line, mov.startIndex);
      const lineAtEnd = trendLinePrice(line, mov.endIndex);

      let crossed = false;
      if (line.role === 'resistance') {
        // Resistance crossed if movimiento high goes above line
        crossed = mov.high > Math.max(lineAtStart, lineAtEnd) * (1 + TOLERANCE);
      } else {
        // Support crossed if movimiento low goes below line
        crossed = mov.low < Math.min(lineAtStart, lineAtEnd) * (1 - TOLERANCE);
      }

      if (crossed) {
        // Check if a new pivot formed at the line → reset strikes
        const pivotOnLine = pivotes.some(p => {
          if (p.index < mov.startIndex || p.index > mov.endIndex) return false;
          const lineAtPivot = trendLinePrice(line, p.index);
          return Math.abs(p.price - lineAtPivot) / lineAtPivot <= TOLERANCE;
        });

        if (pivotOnLine) {
          line.strikes = 0;
          // Add this pivot as an anchor
          const matchingPivot = pivotes.find(p => {
            if (p.index < mov.startIndex || p.index > mov.endIndex) return false;
            const lineAtPivot = trendLinePrice(line, p.index);
            return Math.abs(p.price - lineAtPivot) / lineAtPivot <= TOLERANCE;
          });
          if (matchingPivot && !line.anchors.some(a => a.index === matchingPivot.index)) {
            line.anchors.push(matchingPivot);
            if (!line.confirmed && line.anchors.length >= 2) {
              line.confirmed = true;
              line.maxStrikes = 4;
            }
          }
        } else {
          line.strikes++;
        }

        if (line.strikes >= line.maxStrikes) {
          line.eliminated = true;
          break;
        }
      }
    }
  }

  return lines;
}

/**
 * Get active (non-eliminated) trend lines
 */
export function getActiveTrendLines(trendLines) {
  return trendLines.filter(l => !l.eliminated);
}

/**
 * Find trend lines near a given price level
 * @param {TrendLine[]} trendLines
 * @param {number} price - Current price
 * @param {number} index - Current candle index
 * @param {number} tolerance - Price tolerance (default 1%)
 * @returns {TrendLine[]} Lines within tolerance
 */
export function findNearbyLines(trendLines, price, index, tolerance = 0.01) {
  return trendLines
    .filter(l => !l.eliminated)
    .filter(l => {
      const lineP = trendLinePrice(l, index);
      return Math.abs(lineP - price) / price <= tolerance;
    });
}

/**
 * Main entry point: detect all Fortis structures in candle data
 */
export function detectStructures(candles) {
  if (!candles || candles.length === 0) {
    return {
      rangos: [],
      movimientos: [],
      cajas: [],
      impulsos: [],
      fallas: [],
      checkpoints: [],
      pivotes: [],
      currentBias: 'neutral',
    };
  }

  // Step 1: Extract rangos (filter noise)
  const rangos = extractRangos(candles);

  // Step 2: Build movimientos from meaningful rangos
  const movimientos = buildMovimientos(rangos);

  // Step 3: Build cajas from movimientos
  const cajas = buildCajas(movimientos, rangos);

  // Step 4: Build impulsos from movimientos
  const impulsos = buildImpulsos(movimientos);

  // Step 4b: Build tendencias from consecutive impulsos (§2)
  const tendencias = buildTendencias(impulsos, cajas);

  // Step 4c: Detect fallas (checkpoint broken without valid counter-impulso)
  const fallas = detectFallas(movimientos, impulsos, rangos);

  // Step 5: Collect all checkpoints and pivotes
  // Include falla-adjusted checkpoints
  const checkpoints = [];
  const pivotes = [];

  for (const imp of impulsos) {
    checkpoints.push({
      index: imp.endIndex,
      price: imp.checkpoint,
      type: imp.direction === 'up' ? 'support' : 'resistance',
    });
    pivotes.push(...imp.pivotes);
  }

  // Also add frozen caja checkpoints
  for (const caja of cajas.filter(c => c.status === 'frozen')) {
    checkpoints.push({
      index: caja.endIndex,
      price: caja.checkpoint,
      type: caja.direction === 'up' ? 'support' : 'resistance',
    });
  }

  // Add falla-adjusted checkpoints (these override broken checkpoints)
  for (const falla of fallas) {
    checkpoints.push({
      index: falla.index,
      price: falla.newCheckpoint,
      type: falla.originalDirection === 'up' ? 'support' : 'resistance',
    });
  }

  // Step 6: Build trend lines from pivotes and impulsos (§5)
  const trendLines = buildTrendLines(impulsos, movimientos, pivotes, rangos);

  // Step 7: Determine current bias
  let currentBias = 'neutral';
  if (impulsos.length > 0) {
    const lastImpulso = impulsos[impulsos.length - 1];
    currentBias = lastImpulso.direction === 'up' ? 'bullish' : 'bearish';
  }

  return {
    rangos,
    movimientos,
    cajas,
    impulsos,
    tendencias,
    fallas,
    checkpoints,
    pivotes,
    trendLines,
    currentBias,
  };
}

/**
 * Generate a human-readable summary of detected structures
 */
export function summarize(result) {
  const { rangos, movimientos, cajas, impulsos, tendencias = [], fallas = [], trendLines = [], currentBias } = result;
  const meaningful = rangos.filter(r => !r.isNoise);
  const noise = rangos.filter(r => r.isNoise);
  const activeLines = trendLines.filter(l => !l.eliminated);

  return {
    totalCandles: rangos.length,
    meaningfulRangos: meaningful.length,
    noiseRangos: noise.length,
    noiseRatio: (noise.length / rangos.length * 100).toFixed(1) + '%',
    movimientos: movimientos.length,
    cajas: {
      total: cajas.length,
      alive: cajas.filter(c => c.status === 'alive').length,
      frozen: cajas.filter(c => c.status === 'frozen').length,
    },
    impulsos: {
      total: impulsos.length,
      valid: impulsos.filter(i => i.valid).length,
      bullish: impulsos.filter(i => i.direction === 'up').length,
      bearish: impulsos.filter(i => i.direction === 'down').length,
    },
    tendencias: {
      total: tendencias.length,
      bullish: tendencias.filter(t => t.direction === 'up').length,
      bearish: tendencias.filter(t => t.direction === 'down').length,
      accelerating: tendencias.filter(t => t.accelerating).length,
      decelerating: tendencias.filter(t => !t.accelerating).length,
      maxStrength: tendencias.length > 0 ? Math.max(...tendencias.map(t => t.strength)) : 0,
    },
    fallas: {
      total: fallas.length,
      bullishFallas: fallas.filter(f => f.originalDirection === 'up').length,
      bearishFallas: fallas.filter(f => f.originalDirection === 'down').length,
    },
    trendLines: {
      total: trendLines.length,
      active: activeLines.length,
      eliminated: trendLines.length - activeLines.length,
      horizontal: activeLines.filter(l => l.type === 'horizontal').length,
      inclined: activeLines.filter(l => l.type === 'inclined').length,
      support: activeLines.filter(l => l.role === 'support').length,
      resistance: activeLines.filter(l => l.role === 'resistance').length,
    },
    activeCheckpoints: result.checkpoints.slice(-5),
    currentBias,
  };
}

// ─── CLI ─────────────────────────────────────────────────────────────────────

if (process.argv[1] && process.argv[1].endsWith('structure-detector.mjs')) {
  // Demo with synthetic data
  console.log('Fortis Structure Detector v0.3.0');
  console.log('Usage: import and call detectStructures(candles)');
  console.log('');

  // Generate simple test data
  const testCandles = [];
  let price = 100;
  for (let i = 0; i < 50; i++) {
    const change = (Math.random() - 0.45) * 4; // Slight upward bias
    const high = price + Math.abs(change) + Math.random() * 2;
    const low = price - Math.abs(change) - Math.random() * 2;
    const close = price + change;
    testCandles.push({
      timestamp: Date.now() - (50 - i) * 3600000,
      open: price,
      high,
      low,
      close,
      volume: 1000 + Math.random() * 500,
    });
    price = close;
  }

  const result = detectStructures(testCandles);
  console.log('Test Results (50 random candles):');
  console.log(JSON.stringify(summarize(result), null, 2));
}
