/**
 * Fortis Regime Gate v4.1.0
 *
 * BTC 4H EMA50 + RSI14 regime filter with TIMEFRAME-SPECIFIC rules.
 *
 * v4.1 NEW: R4-04 REGIME_FRESHNESS_GATE (auto-detection)
 *   - Detects regime flips by walking back through candle history
 *   - Blocks entries aligned with new regime direction for 12h after flip
 *   - Evidence: 0/12 Batches #2-3 failures during regime transitions
 *   - Previously manual (beat #208), now fully automated
 *
 * v4 NEW: LATERAL regime (Fortis gap fix — range-bound market detection)
 *   - RG4-01: Detect lateral/range-bound markets via price-EMA proximity + RSI neutral + range compression
 *   - RG4-02: In LATERAL: allow BOTH longs and shorts with reversal triggers at range borders
 *   - RG4-03: Favor falso_rompimiento in LATERAL (ideal range trigger per Fortis)
 *   - RG4-04: Volume compression in LATERAL = breakout imminent alert
 *
 * v3 rules (preserved):
 *   - RG3-01: Momentum kill switch — BTC 24h change < -2% → block ALL longs
 *   - RG3-02: Enhanced bearish — BTC < EMA50 AND RSI < 45 → block 1h+4h, 1d at 50%
 *   - RG3-03: ATR volatility block — 1h ATR > 1.5% → block 1h entirely
 *   - RG3-04: Correlation gate — > 3 correlated open longs → block new longs
 *   - RG3-05: Batch health — 0/N green after 2h → tighten stops
 *
 * Regimes:
 * - BULLISH: Price > EMA50 AND RSI > 50 → longs OK, shorts gated
 * - BEARISH: Price < EMA50 AND RSI < 50 → timeframe-specific (see evaluateSignal)
 * - LATERAL: Price ±1.5% of EMA50 AND RSI 40-60 AND range compressed → both dirs at borders
 * - NEUTRAL: Mixed signals → both allowed, sizing reduced 50%
 *
 * Usage:
 *   node tools/fortis/regime-gate.mjs [--json]
 *
 *   import { checkRegime, evaluateSignal } from './regime-gate.mjs';
 *   const regime = await checkRegime();
 *   const decision = evaluateSignal({ direction: 'LONG', timeframe: '4h' }, regime);
 *   if (!decision.allowed) { // skip entry }
 *   const adjustedSize = baseSize * decision.sizeModifier;
 *
 * ⛔ CONFIDENCIAL — Fortis trading infrastructure
 */

const HL_API = 'https://api.hyperliquid.xyz/info';

// ─── Configuration ───────────────────────────────────────────────────────────

const CONFIG = {
  coin: 'BTC',
  interval: '4h',
  emaPeriod: 50,
  rsiPeriod: 14,
  // How many candles to fetch (need emaPeriod + buffer for warm-up)
  candleCount: 100,
  // Hours of data to request (100 candles * 4h = 400h + buffer)
  hoursBack: 500,
};

// ─── v4: Lateral Detection Thresholds ────────────────────────────────────────
// Fortis principle: "caja congelada sin impulso nuevo" = range-bound market
// Detection: price hugging EMA + neutral RSI + compressed price range
// ─── R4-04: Regime Freshness Gate ────────────────────────────────────────────
// After a regime flip, wait ≥12 hours before entering positions aligned with
// the new direction. Prevents getting caught in choppy regime transitions.
// Evidence: Batch #2 (0/10 counter-trend) + Batch #3 (0/2 shorts at regime end).
// Regime transitions are high-risk periods — wait for confirmation.
const FRESHNESS_CONFIG = {
  // Minimum hours a regime must be established before allowing aligned entries
  minRegimeAgeHours: 12,
  // How many 4h candles to look back to find the last regime flip
  // 12h = 3 candles, but check further back for robustness
  lookbackCandles: 20,
};

const LATERAL_CONFIG = {
  // Price must be within ±1.5% of EMA50 to be considered range-bound
  priceEmaProximityPct: 1.5,
  // RSI must be in 40-60 range (no momentum extreme)
  rsiLow: 40,
  rsiHigh: 60,
  // Range compression: recent N candles' high-low range vs average
  // If the range of last 20 candles is < 70% of the range of the 20 before that → compressed
  rangeCompressionWindow: 20,
  rangeCompressionThreshold: 0.70,
  // Alternative: ATR declining (current ATR < 80% of ATR from 20 candles ago)
  atrDeclineThreshold: 0.80,
};

// ─── Data Fetching ───────────────────────────────────────────────────────────

async function fetchCandles() {
  const now = Date.now();
  const start = now - CONFIG.hoursBack * 3600 * 1000;

  const res = await fetch(HL_API, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      type: 'candleSnapshot',
      req: {
        coin: CONFIG.coin,
        interval: CONFIG.interval,
        startTime: start,
        endTime: now,
      },
    }),
  });

  if (!res.ok) throw new Error(`HL API error: ${res.status}`);
  return res.json();
}

/**
 * Fetch real-time spot mid-price from Hyperliquid.
 * Returns the current BTC mid-price, not the last candle close.
 * Falls back to null if the request fails.
 */
async function fetchSpotPrice(coin = 'BTC') {
  try {
    const res = await fetch(HL_API, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'allMids' }),
    });
    if (!res.ok) return null;
    const mids = await res.json();
    return mids[coin] ? parseFloat(mids[coin]) : null;
  } catch {
    return null;
  }
}

// ─── Indicators ──────────────────────────────────────────────────────────────

function calculateEMA(closes, period) {
  if (closes.length < period) return [];

  // SMA seed
  let ema = closes.slice(0, period).reduce((a, b) => a + b, 0) / period;
  const mult = 2 / (period + 1);
  const result = new Array(period - 1).fill(null);
  result.push(ema);

  for (let i = period; i < closes.length; i++) {
    ema = (closes[i] - ema) * mult + ema;
    result.push(ema);
  }

  return result;
}

function calculateRSI(closes, period) {
  if (closes.length < period + 1) return [];

  let gains = 0, losses = 0;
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

// ─── ATR for stop normalization ──────────────────────────────────────────────

function calculateATR(candles, period = 14) {
  if (candles.length < period + 1) return [];

  const trs = [];
  for (let i = 1; i < candles.length; i++) {
    const h = parseFloat(candles[i].h);
    const l = parseFloat(candles[i].l);
    const pc = parseFloat(candles[i - 1].c);
    trs.push(Math.max(h - l, Math.abs(h - pc), Math.abs(l - pc)));
  }

  // SMA seed
  let atr = trs.slice(0, period).reduce((a, b) => a + b, 0) / period;
  const result = new Array(period).fill(null);
  result.push(atr);

  for (let i = period; i < trs.length; i++) {
    atr = (atr * (period - 1) + trs[i]) / period;
    result.push(atr);
  }

  return result;
}

// ─── v4: Range Compression Detection ─────────────────────────────────────────

/**
 * Detect if price is in a compressed range (lateral market).
 * Compares the high-low range of recent candles vs older candles.
 *
 * @param {number[]} highs - Array of high prices
 * @param {number[]} lows - Array of low prices
 * @param {number} window - Window size for comparison (default 20)
 * @returns {{ isCompressed: boolean, recentRange: number, priorRange: number, ratio: number }}
 */
function detectRangeCompression(highs, lows, window = LATERAL_CONFIG.rangeCompressionWindow) {
  if (highs.length < window * 2) {
    return { isCompressed: false, recentRange: 0, priorRange: 0, ratio: 1 };
  }

  // Recent window: last `window` candles
  const recentHighs = highs.slice(-window);
  const recentLows = lows.slice(-window);
  const recentRange = Math.max(...recentHighs) - Math.min(...recentLows);

  // Prior window: `window` candles before that
  const priorHighs = highs.slice(-window * 2, -window);
  const priorLows = lows.slice(-window * 2, -window);
  const priorRange = Math.max(...priorHighs) - Math.min(...priorLows);

  if (priorRange === 0) {
    return { isCompressed: false, recentRange, priorRange, ratio: 1 };
  }

  const ratio = recentRange / priorRange;
  const isCompressed = ratio < LATERAL_CONFIG.rangeCompressionThreshold;

  return { isCompressed, recentRange, priorRange, ratio };
}

/**
 * Detect ATR decline (volatility compression).
 * Compares current ATR to ATR from N candles ago.
 *
 * @param {Object[]} candles - Raw candle data from HL
 * @param {number} period - ATR period
 * @param {number} lookback - How far back to compare
 * @returns {{ isDeclining: boolean, currentATR: number, pastATR: number, ratio: number }}
 */
function detectATRDecline(candles, period = 14, lookback = 20) {
  if (candles.length < period + lookback + 1) {
    return { isDeclining: false, currentATR: 0, pastATR: 0, ratio: 1 };
  }

  const fullATRs = calculateATR(candles, period);
  const currentATR = fullATRs[fullATRs.length - 1];
  const pastATR = fullATRs[fullATRs.length - 1 - lookback];

  if (!currentATR || !pastATR || pastATR === 0) {
    return { isDeclining: false, currentATR: currentATR || 0, pastATR: pastATR || 0, ratio: 1 };
  }

  const ratio = currentATR / pastATR;
  const isDeclining = ratio < LATERAL_CONFIG.atrDeclineThreshold;

  return { isDeclining, currentATR, pastATR, ratio };
}

// ─── R4-04: Regime Flip Detection ─────────────────────────────────────────────

/**
 * Classify regime for a single candle's indicators (no lateral detection — simplified).
 * Used for historical lookback to find when regime last flipped.
 *
 * @param {number} close - Candle close price
 * @param {number} ema - EMA value at this candle
 * @param {number} rsi - RSI value at this candle
 * @returns {'BULLISH' | 'BEARISH' | 'MIXED'}
 */
function classifyRegimeSimple(close, ema, rsi) {
  if (ema === null || rsi === null) return 'MIXED';
  const aboveEma = close > ema;
  const rsiAbove50 = rsi > 50;
  if (aboveEma && rsiAbove50) return 'BULLISH';
  if (!aboveEma && !rsiAbove50) return 'BEARISH';
  return 'MIXED'; // NEUTRAL or LATERAL — treated as non-directional for flip detection
}

/**
 * Detect when the current regime was established by walking back through candle history.
 * Returns the approximate timestamp of the last regime flip and the regime age in hours.
 *
 * @param {number[]} closes - Close prices
 * @param {number[]} emas - EMA50 values (may contain leading nulls)
 * @param {number[]} rsis - RSI14 values (may contain leading nulls)
 * @param {Object[]} candles - Raw candles (for timestamps)
 * @param {string} currentRegime - Current regime classification
 * @returns {{ regimeAgeHours: number, regimeFlipTimestamp: string | null, regimeStable: boolean, previousRegime: string | null }}
 */
function detectRegimeFlip(closes, emas, rsis, candles, currentRegime) {
  const lookback = Math.min(FRESHNESS_CONFIG.lookbackCandles, closes.length - 1);
  const n = closes.length;

  // Map current regime to simplified classification for comparison
  // LATERAL and NEUTRAL are both 'MIXED' in simplified terms
  const currentSimple = (currentRegime === 'BULLISH' || currentRegime === 'BEARISH')
    ? currentRegime
    : 'MIXED';

  let flipIndex = null;
  let previousRegime = null;

  // Walk backwards from the second-to-last candle
  for (let i = 1; i <= lookback; i++) {
    const idx = n - 1 - i;
    if (idx < 0) break;

    const pastRegime = classifyRegimeSimple(closes[idx], emas[idx], rsis[idx]);

    if (pastRegime !== currentSimple) {
      flipIndex = idx;
      previousRegime = pastRegime;
      break;
    }
  }

  if (flipIndex === null) {
    // Regime has been stable for the entire lookback period
    const hoursBack = lookback * 4; // 4h candles
    return {
      regimeAgeHours: hoursBack,
      regimeFlipTimestamp: null,
      regimeStable: true,
      previousRegime: null,
    };
  }

  // Flip happened between flipIndex and flipIndex+1
  // Use the candle timestamp at flipIndex+1 as the approximate flip time
  const flipCandleIdx = flipIndex + 1;
  const flipTimestamp = candles[flipCandleIdx]?.t
    ? new Date(candles[flipCandleIdx].t).toISOString()
    : null;

  const candlesSinceFlip = n - 1 - flipIndex;
  const hoursSinceFlip = candlesSinceFlip * 4; // 4h candles

  return {
    regimeAgeHours: hoursSinceFlip,
    regimeFlipTimestamp: flipTimestamp,
    regimeStable: hoursSinceFlip >= FRESHNESS_CONFIG.minRegimeAgeHours,
    previousRegime,
  };
}

// ─── Regime Assessment ───────────────────────────────────────────────────────

/**
 * @returns {Promise<{
 *   regime: 'BULLISH' | 'BEARISH' | 'LATERAL' | 'NEUTRAL',
 *   allowLong: boolean,
 *   allowShort: boolean,
 *   price: number,
 *   ema50: number,
 *   rsi14: number,
 *   priceVsEma: number,
 *   atr14: number,
 *   atrPct: number,
 *   timestamp: string,
 *   caution: string | null,
 *   lateral: Object | null,
 * }>}
 */
export async function checkRegime() {
  const candles = await fetchCandles();
  const closes = candles.map(c => parseFloat(c.c));
  const highs = candles.map(c => parseFloat(c.h));
  const lows = candles.map(c => parseFloat(c.l));

  const emas = calculateEMA(closes, CONFIG.emaPeriod);
  const rsis = calculateRSI(closes, CONFIG.rsiPeriod);
  const atrs = calculateATR(candles, 14);

  const candleClose = closes[closes.length - 1];
  // Use real-time spot price if available, fall back to last candle close
  const spotPrice = await fetchSpotPrice(CONFIG.coin);
  const price = spotPrice || candleClose;
  const priceSource = spotPrice ? 'spot' : 'candle_close';
  const ema50 = emas[emas.length - 1];
  const rsi14 = rsis[rsis.length - 1];
  const atr14 = atrs[atrs.length - 1];
  const atrPct = (atr14 / price) * 100;
  const priceVsEma = ((price - ema50) / ema50) * 100;

  // ─── v3: 24h momentum calculation ───
  // 4h candles → 6 candles = 24h lookback
  const candlesFor24h = 6;
  const price24hAgo = closes.length >= candlesFor24h + 1
    ? closes[closes.length - 1 - candlesFor24h]
    : null;
  const change24h = price24hAgo
    ? ((price - price24hAgo) / price24hAgo) * 100
    : null;

  // ─── v3: 1h ATR estimation from 4h data ───
  const atr1hEstPct = atrPct / 2;

  // ─── v4: Lateral detection ───
  const rangeComp = detectRangeCompression(highs, lows);
  const atrDecline = detectATRDecline(candles, 14, LATERAL_CONFIG.rangeCompressionWindow);

  const priceNearEma = Math.abs(priceVsEma) <= LATERAL_CONFIG.priceEmaProximityPct;
  const rsiNeutral = rsi14 >= LATERAL_CONFIG.rsiLow && rsi14 <= LATERAL_CONFIG.rsiHigh;
  const rangeCompressed = rangeComp.isCompressed || atrDecline.isDeclining;

  // Lateral requires: price near EMA + RSI neutral + at least one compression signal
  // Score lateral confidence (0-3): each condition adds 1
  const lateralScore = (priceNearEma ? 1 : 0) + (rsiNeutral ? 1 : 0) + (rangeCompressed ? 1 : 0);
  const isLateral = lateralScore >= 2 && priceNearEma; // Price near EMA is mandatory

  // Calculate range borders for lateral trading context
  const recentWindow = LATERAL_CONFIG.rangeCompressionWindow;
  const recentHighs = highs.slice(-recentWindow);
  const recentLows = lows.slice(-recentWindow);
  const rangeHigh = Math.max(...recentHighs);
  const rangeLow = Math.min(...recentLows);
  const rangeMid = (rangeHigh + rangeLow) / 2;

  // Where is price within the range? 0 = at low, 1 = at high
  const rangePosition = rangeLow !== rangeHigh
    ? (price - rangeLow) / (rangeHigh - rangeLow)
    : 0.5;

  const lateralData = {
    detected: isLateral,
    score: lateralScore,
    priceNearEma,
    rsiNeutral,
    rangeCompressed,
    rangeCompression: rangeComp,
    atrDecline,
    rangeHigh,
    rangeLow,
    rangeMid,
    rangePosition: +rangePosition.toFixed(3),
    rangePct: +((rangeHigh - rangeLow) / rangeLow * 100).toFixed(2),
  };

  // Regime determination
  const priceAboveEma = price > ema50;
  const rsiAbove50 = rsi14 > 50;

  let regime, allowLong, allowShort, caution;
  const v3Rules = []; // Track which rules are active

  // RG3-01: Momentum kill switch
  const momentumKillSwitch = change24h !== null && change24h < -2;
  if (momentumKillSwitch) {
    v3Rules.push(`RG3-01: BTC 24h change ${change24h.toFixed(1)}% < -2% → ALL longs blocked`);
  }

  // ─── v4: LATERAL takes priority over NEUTRAL when detected ───
  // LATERAL is NOT checked if clear BULLISH or BEARISH conditions exist
  // It captures the "mixed signals" space that was previously all NEUTRAL
  if (priceAboveEma && rsiAbove50) {
    regime = 'BULLISH';
    allowLong = !momentumKillSwitch;
    allowShort = false;
    caution = momentumKillSwitch
      ? 'RG3-01 ACTIVE: BTC 24h momentum < -2%, longs blocked despite bullish EMA/RSI'
      : null;
  } else if (!priceAboveEma && !rsiAbove50) {
    regime = 'BEARISH';
    allowLong = false;
    allowShort = true;
    caution = null;
    if (rsi14 < 45) {
      v3Rules.push(`RG3-02: RSI ${rsi14.toFixed(1)} < 45 → enhanced bearish (4h blocked, 1d at 50%)`);
    }
  } else if (isLateral) {
    // v4: LATERAL regime — price range-bound, both directions allowed at borders
    regime = 'LATERAL';
    allowLong = !momentumKillSwitch; // Kill switch still overrides
    allowShort = true;
    caution = momentumKillSwitch
      ? 'RG3-01 ACTIVE: BTC 24h momentum < -2%, longs blocked even in lateral'
      : `Range-bound: $${rangeLow.toFixed(0)}-$${rangeHigh.toFixed(0)} (${lateralData.rangePct}%), favor reversals at borders`;
    v3Rules.push(`RG4-01: LATERAL detected (score ${lateralScore}/3) — both dirs allowed at range borders`);
    if (rangeComp.isCompressed) {
      v3Rules.push(`RG4-04: Range compressed (ratio ${rangeComp.ratio.toFixed(2)}) — breakout imminent, watch volume`);
    }
    if (atrDecline.isDeclining) {
      v3Rules.push(`RG4-04: ATR declining (ratio ${atrDecline.ratio.toFixed(2)}) — volatility contracting`);
    }
  } else {
    regime = 'NEUTRAL';
    allowLong = !momentumKillSwitch;
    allowShort = true;
    caution = momentumKillSwitch
      ? 'RG3-01 ACTIVE: BTC 24h momentum < -2%, longs blocked in neutral regime'
      : priceAboveEma
        ? 'Price above EMA but RSI weak — momentum fading'
        : 'Price below EMA but RSI recovering — possible reversal';
  }

  // RG3-03: ATR block for 1h
  if (atr1hEstPct > 1.5) {
    v3Rules.push(`RG3-03: 1h ATR est. ${atr1hEstPct.toFixed(2)}% > 1.5% → 1h blocked entirely`);
  }

  // ─── R4-04: Regime Freshness Detection ───
  const regimeFreshness = detectRegimeFlip(closes, emas, rsis, candles, regime);
  if (!regimeFreshness.regimeStable) {
    v3Rules.push(
      `R4-04: Regime ${regime} is FRESH (${regimeFreshness.regimeAgeHours}h < ${FRESHNESS_CONFIG.minRegimeAgeHours}h threshold)` +
      `${regimeFreshness.previousRegime ? ` — flipped from ${regimeFreshness.previousRegime}` : ''}`
    );
  }

  return {
    regime,
    allowLong,
    allowShort,
    price,
    priceSource, // 'spot' = real-time, 'candle_close' = last 4H close (fallback)
    ema50,
    rsi14,
    priceVsEma,
    atr14,
    atrPct,
    // v3 additions
    change24h,
    atr1hEstPct,
    momentumKillSwitch,
    v3Rules,
    // v4 additions
    lateral: lateralData,
    // R4-04: Regime freshness
    regimeFreshness,
    timestamp: new Date().toISOString(),
    caution,
  };
}

/**
 * Get ATR-normalized stop distance for an asset.
 * Uses BTC ATR as baseline, scales by asset's own ATR.
 * @param {number} entryPrice - Entry price of the asset
 * @param {number} assetAtrPct - Asset's ATR as % of price
 * @param {number} btcAtrPct - BTC's ATR as % of price (from regime check)
 * @param {number} rMultiple - How many ATRs for stop (default 1.5)
 * @returns {{ stopPrice: number, stopPct: number }}
 */
export function atrNormalizedStop(entryPrice, assetAtrPct, btcAtrPct, rMultiple = 1.5) {
  // Beta-adjusted: if asset is 2x as volatile as BTC, stop is 2x wider
  const beta = assetAtrPct / btcAtrPct;
  const stopPct = assetAtrPct * rMultiple;
  const stopPrice = entryPrice * (1 - stopPct / 100);

  return {
    stopPrice,
    stopPct,
    beta,
    rMultiple,
  };
}

// ─── Signal Evaluation (v3) ──────────────────────────────────────────────────

/**
 * Evaluate a signal against the current regime with timeframe-specific rules.
 *
 * v2 rules (Paper Trade Batch #1 evidence, 10 trades):
 *   - 1h longs: 4/4 stopped → BLOCK
 *   - 4h longs: 100% underwater → REDUCE 50%
 *   - 1d longs: Historical +53% → ALLOW with RSI filter
 *
 * v3 rules (beats #99-#100, regime-gate v3 spec):
 *   - RG3-01: 24h momentum < -2% → block ALL longs (any timeframe, any regime)
 *   - RG3-02: RSI < 45 in bearish → block 4h longs too (not just 1h)
 *   - RG3-03: 1h ATR > 1.5% → block 1h entirely (both directions)
 *   - RG3-04: Correlation gate (portfolio level, checked externally via openLongsCount param)
 *
 * v5 price-coherence rule:
 *   Signals should only be evaluated at or near the candle close for their timeframe.
 *   - 1d signals: evaluate after daily close (00:00 UTC). Execute with spot price.
 *   - 4h signals: evaluate after 4h close. Execute with spot price.
 *   - Regime is always computed with spot price for current state.
 *   - Between candle closes: regime = context only, no new signal generation.
 *   opts.candleCloseTime (ms) = when the triggering candle closed.
 *   If provided, signals older than 1.5× the candle interval are flagged as stale.
 *
 * @param {{ direction: string, timeframe: string }} signal
 * @param {Object} regime - Result from checkRegime()
 * @param {{ openLongsCount?: number, candleCloseTime?: number }} opts - Optional portfolio context
 * @returns {{ allowed: boolean, sizeModifier: number, reason: string, rulesApplied: string[], stale?: boolean }}
 */
export function evaluateSignal(signal, regime, opts = {}) {
  const result = _evaluateSignalCore(signal, regime, opts);

  // ── v5: Staleness check — signal should be fresh relative to its timeframe ──
  const tf = (signal.timeframe || '').toLowerCase();
  const tfHours = { '1h': 1, '4h': 4, '1d': 24 };
  const maxAgeMs = (tfHours[tf] || 4) * 1.5 * 3600 * 1000;
  let stale = false;
  if (opts.candleCloseTime) {
    const age = Date.now() - opts.candleCloseTime;
    if (age > maxAgeMs) {
      stale = true;
      result.rulesApplied.push('RG5-01-stale');
      result.reason = `[STALE] ${result.reason} — signal age exceeds 1.5× ${tf} candle interval`;
    }
  }
  result.stale = stale;
  return result;
}

function _evaluateSignalCore(signal, regime, opts = {}) {
  const { direction, timeframe } = signal;
  const dir = (direction || '').toUpperCase();
  const tf = (timeframe || '').toLowerCase();
  const rulesApplied = [];

  // ── RG3-01: Momentum Kill Switch (overrides everything) ──
  if (regime.momentumKillSwitch && dir === 'LONG') {
    rulesApplied.push('RG3-01');
    return {
      allowed: false,
      sizeModifier: 0,
      reason: `BLOCKED [RG3-01]: ALL longs blocked — BTC 24h change ${regime.change24h?.toFixed(1)}% < -2%`,
      rulesApplied,
    };
  }

  // ── RG3-05: 1h LONG permanent kill switch ──
  // Paper trade batch #1: 3/4 1h longs stopped in <10h (75% failure).
  // Backtest data: 1h longs net negative across all pairs.
  // Defense-in-depth: signal-monitor also filters these, but block here too.
  if (tf === '1h' && dir === 'LONG') {
    rulesApplied.push('RG3-05');
    return {
      allowed: false,
      sizeModifier: 0,
      reason: 'BLOCKED [RG3-05]: 1h longs permanently disabled — paper trade evidence: 75%+ failure rate',
      rulesApplied,
    };
  }

  // ── RG3-03: ATR Volatility Block (1h) ──
  if (tf === '1h' && regime.atr1hEstPct > 1.5) {
    rulesApplied.push('RG3-03');
    return {
      allowed: false,
      sizeModifier: 0,
      reason: `BLOCKED [RG3-03]: 1h blocked entirely — ATR est. ${regime.atr1hEstPct?.toFixed(2)}% > 1.5% (too volatile)`,
      rulesApplied,
    };
  }

  // ── RG3-04: Correlation Gate (portfolio level) ──
  if (dir === 'LONG' && opts.openLongsCount !== undefined && opts.openLongsCount >= 3) {
    rulesApplied.push('RG3-04');
    return {
      allowed: false,
      sizeModifier: 0,
      reason: `BLOCKED [RG3-04]: ${opts.openLongsCount} correlated longs already open (max 3)`,
      rulesApplied,
    };
  }

  // ── R4-04: Regime Freshness Gate ──
  // After a regime flip, block entries aligned with the new regime for 12h.
  // Evidence: 0/12 counter-regime + 0/2 stale-regime entries across Batches #2-3.
  // Regime transitions are choppy — wait for confirmation before entering.
  if (regime.regimeFreshness && !regime.regimeFreshness.regimeStable) {
    const freshness = regime.regimeFreshness;
    const isAlignedWithNewRegime =
      (regime.regime === 'BULLISH' && dir === 'LONG') ||
      (regime.regime === 'BEARISH' && dir === 'SHORT') ||
      (regime.regime === 'LATERAL'); // All entries gated in fresh lateral

    if (isAlignedWithNewRegime) {
      rulesApplied.push('R4-04');
      return {
        allowed: false,
        sizeModifier: 0,
        reason: `BLOCKED [R4-04]: Regime ${regime.regime} is fresh (${freshness.regimeAgeHours}h < ${FRESHNESS_CONFIG.minRegimeAgeHours}h)` +
          ` — flipped from ${freshness.previousRegime || 'unknown'}. Wait for regime to stabilize.`,
        rulesApplied,
      };
    }
  }

  // ── LATERAL REGIME (v4) ──
  // Fortis: in range-bound markets, trade reversals at box borders
  // Both directions allowed. Favor falso_rompimiento (reversal at range edge).
  // Size reduced slightly (range = mean-reverting, not trending).
  if (regime.regime === 'LATERAL') {
    const lateral = regime.lateral || {};

    // No 1h in lateral — too noisy for range trading
    if (tf === '1h') {
      rulesApplied.push('RG4-02-1h');
      return {
        allowed: false,
        sizeModifier: 0,
        reason: 'BLOCKED [RG4-02]: 1h blocked in lateral regime — noise within range',
        rulesApplied,
      };
    }

    // Position within range determines directional bias
    // rangePosition: 0 = at bottom, 1 = at top
    const pos = lateral.rangePosition || 0.5;

    if (dir === 'LONG') {
      // Longs favored at lower part of range (< 0.35)
      if (pos < 0.35) {
        rulesApplied.push('RG4-02-long-bottom');
        return {
          allowed: true,
          sizeModifier: 0.75,
          reason: `ALLOWED [RG4-02]: Long at range bottom (pos=${pos.toFixed(2)}) — reversal zone, 75% size`,
          rulesApplied,
        };
      }
      // Longs at top of range — counter to reversal logic, reduce heavily
      if (pos > 0.65) {
        rulesApplied.push('RG4-02-long-top');
        return {
          allowed: true,
          sizeModifier: 0.25,
          reason: `MODIFIED [RG4-02]: Long near range top (pos=${pos.toFixed(2)}) — reduced to 25%, likely to revert`,
          rulesApplied,
        };
      }
      // Mid-range long — normal lateral sizing
      rulesApplied.push('RG4-02-long-mid');
      return {
        allowed: true,
        sizeModifier: 0.5,
        reason: `MODIFIED [RG4-02]: Long mid-range (pos=${pos.toFixed(2)}) — 50% size, no clear edge`,
        rulesApplied,
      };
    }

    if (dir === 'SHORT') {
      // Shorts favored at upper part of range (> 0.65)
      if (pos > 0.65) {
        rulesApplied.push('RG4-02-short-top');
        return {
          allowed: true,
          sizeModifier: 0.75,
          reason: `ALLOWED [RG4-02]: Short at range top (pos=${pos.toFixed(2)}) — reversal zone, 75% size`,
          rulesApplied,
        };
      }
      // Shorts at bottom — against the range, reduce heavily
      if (pos < 0.35) {
        rulesApplied.push('RG4-02-short-bottom');
        return {
          allowed: true,
          sizeModifier: 0.25,
          reason: `MODIFIED [RG4-02]: Short near range bottom (pos=${pos.toFixed(2)}) — reduced to 25%, likely to revert`,
          rulesApplied,
        };
      }
      // Mid-range short
      rulesApplied.push('RG4-02-short-mid');
      return {
        allowed: true,
        sizeModifier: 0.5,
        reason: `MODIFIED [RG4-02]: Short mid-range (pos=${pos.toFixed(2)}) — 50% size, no clear edge`,
        rulesApplied,
      };
    }
  }

  // ── BEARISH REGIME ──
  if (regime.regime === 'BEARISH') {
    if (dir === 'LONG') {
      // RG3-06: Total Bearish Long Block (beat #140)
      // Paper trade batch #2: 10/10 longs failed in bearish regime across ALL timeframes.
      // 1h: 4/4 stopped (avg -0.72%). 4h: 3/3 stopped (avg -2.33%). 1d: 2/2 stopped (avg -2.30%).
      // Reduced sizing (50%) does NOT fix counter-trend longs. 0% win rate = negative expectancy.
      // Block ALL longs in BEARISH. Only allow longs after regime shifts to LATERAL or BULLISH.
      rulesApplied.push('RG3-06');
      return {
        allowed: false,
        sizeModifier: 0,
        reason: `BLOCKED [RG3-06]: ALL longs blocked in BEARISH regime — batch #2 evidence: 0/10 success rate across all timeframes`,
        rulesApplied,
      };

      // ── LEGACY RULES (kept for reference, superseded by RG3-06) ──
      // v2-1h-block: 1h longs 100% failure
      // RG3-02: 4h longs blocked if RSI < 45, 1d at 50% if RSI < 45
      // v2-1d-deep-bear: 1d blocked if RSI < 30
    }

    /* PRESERVED BELOW — short logic in bearish (still valid) */
    if (false && dir === 'LONG') { // DISABLED by RG3-06 above
      // HARD RULE: Block ALL 1h longs (100% failure rate in paper trades)
      if (tf === '1h') {
        rulesApplied.push('v2-1h-block');
        return {
          allowed: false,
          sizeModifier: 0,
          reason: 'BLOCKED: 1h longs prohibited in bearish regime (100% stop rate in paper trades)',
          rulesApplied,
        };
      }

      // RG3-02: Enhanced bearish — RSI < 45 blocks 4h longs too
      if (tf === '4h') {
        if (regime.rsi14 < 45) {
          rulesApplied.push('RG3-02');
          return {
            allowed: false,
            sizeModifier: 0,
            reason: `BLOCKED [RG3-02]: 4h longs blocked — RSI ${regime.rsi14?.toFixed(1)} < 45 (enhanced bearish)`,
            rulesApplied,
          };
        }
        rulesApplied.push('v2-4h-reduce');
        return {
          allowed: true,
          sizeModifier: 0.5,
          reason: 'MODIFIED: 4h longs reduced 50% in bearish regime (erosion risk)',
          rulesApplied,
        };
      }

      // 1d: Allow only with RSI > 30, reduce to 50% if RSI < 45 (RG3-02)
      if (tf === '1d') {
        if (regime.rsi14 < 30) {
          rulesApplied.push('v2-1d-deep-bear');
          return {
            allowed: false,
            sizeModifier: 0,
            reason: 'BLOCKED: 1d longs blocked when RSI < 30 (deep bear, no confirmation)',
            rulesApplied,
          };
        }
        // RG3-02: 1d at 50% when RSI < 45 (enhanced bearish)
        if (regime.rsi14 < 45) {
          rulesApplied.push('RG3-02');
          return {
            allowed: true,
            sizeModifier: 0.5,
            reason: `MODIFIED [RG3-02]: 1d longs at 50% — RSI ${regime.rsi14?.toFixed(1)} < 45 (enhanced bearish)`,
            rulesApplied,
          };
        }
        rulesApplied.push('v2-1d-allow');
        return {
          allowed: true,
          sizeModifier: 0.75,
          reason: 'ALLOWED: 1d longs permitted with 25% size reduction in bearish regime',
          rulesApplied,
        };
      }

      // Unknown timeframe in bear: block longs by default
      return {
        allowed: false,
        sizeModifier: 0,
        reason: `BLOCKED: ${tf} longs not allowed in bearish regime (no rule defined)`,
        rulesApplied,
      };
    }

    // Shorts in bear = trend-following, but gated by RSI oversold
    if (dir === 'SHORT') {
      // R4-02: Block shorts when BTC RSI < 40 (oversold bounce risk)
      // Paper trade batch #3 evidence: 0/2 shorts survived when RSI was ~34.
      // Both killed by 2-3% bounce within bearish regime. Oversold = mean-reversion risk.
      if (regime.rsi14 < 40) {
        rulesApplied.push('R4-02');
        return {
          allowed: false,
          sizeModifier: 0,
          reason: `BLOCKED [R4-02]: Shorts blocked — BTC RSI ${regime.rsi14?.toFixed(1)} < 40 (oversold bounce risk, batch #3 evidence: 0/2 survival)`,
          rulesApplied,
        };
      }
      rulesApplied.push('bearish-short-ok');
      return { allowed: true, sizeModifier: 1.0, reason: 'ALLOWED: shorts align with bearish regime (RSI > 40)', rulesApplied };
    }
  }

  // ── BULLISH REGIME (mirror logic) ──
  if (regime.regime === 'BULLISH') {
    if (dir === 'SHORT') {
      if (tf === '1h') {
        rulesApplied.push('bullish-short-1h-block');
        return { allowed: false, sizeModifier: 0, reason: 'BLOCKED: 1h shorts prohibited in bullish regime', rulesApplied };
      }
      if (tf === '4h') {
        rulesApplied.push('bullish-short-4h-reduce');
        return { allowed: true, sizeModifier: 0.5, reason: 'MODIFIED: 4h shorts reduced 50% in bullish regime', rulesApplied };
      }
      // 1d shorts in bullish: counter-trend, reduce to 25%
      // Mirror of bearish long logic — counter-trend trades need heavy reduction
      rulesApplied.push('bullish-short-1d-reduce');
      return { allowed: true, sizeModifier: 0.25, reason: `MODIFIED: 1d shorts reduced 75% in bullish regime — counter-trend, high risk`, rulesApplied };
    }
    if (dir === 'LONG') {
      rulesApplied.push('bullish-long-ok');
      return { allowed: true, sizeModifier: 1.0, reason: 'ALLOWED: longs align with bullish regime', rulesApplied };
    }
  }

  // ── NEUTRAL REGIME ──
  // All directions allowed but sizing reduced
  return {
    allowed: true,
    sizeModifier: 0.5,
    reason: 'MODIFIED: all sizing reduced 50% in neutral regime (mixed signals)',
    rulesApplied,
  };
}

// ─── CLI ─────────────────────────────────────────────────────────────────────

async function main() {
  const jsonMode = process.argv.includes('--json');

  try {
    const regime = await checkRegime();

    if (jsonMode) {
      console.log(JSON.stringify(regime, null, 2));
      return;
    }

    const icon = regime.regime === 'BULLISH' ? '🟢'
      : regime.regime === 'BEARISH' ? '🔴'
      : regime.regime === 'LATERAL' ? '🟠'
      : '🟡';

    console.log(`\n${icon} BTC 4H REGIME: ${regime.regime} (v4)`);
    console.log(`─────────────────────────────────`);
    console.log(`Price:      $${regime.price.toLocaleString()}`);
    console.log(`EMA50:      $${regime.ema50.toFixed(0).toLocaleString()}`);
    console.log(`RSI14:      ${regime.rsi14.toFixed(1)}`);
    console.log(`Price/EMA:  ${regime.priceVsEma > 0 ? '+' : ''}${regime.priceVsEma.toFixed(2)}%`);
    console.log(`ATR14:      $${regime.atr14.toFixed(0)} (${regime.atrPct.toFixed(2)}%)`);
    if (regime.change24h !== null) {
      console.log(`24h Chg:    ${regime.change24h > 0 ? '+' : ''}${regime.change24h.toFixed(2)}%${regime.momentumKillSwitch ? ' 🚨 KILL SWITCH' : ''}`);
    }
    console.log(`1h ATR est: ${regime.atr1hEstPct.toFixed(2)}%${regime.atr1hEstPct > 1.5 ? ' 🚨 VOLATILE' : ''}`);

    // v4: Lateral detection info
    if (regime.lateral) {
      const lat = regime.lateral;
      console.log(`─── Lateral Analysis ───────────`);
      console.log(`Lateral:    ${lat.detected ? '🟠 DETECTED' : '⚪ Not detected'} (score ${lat.score}/3)`);
      console.log(`  EMA prox: ${lat.priceNearEma ? '✓' : '✗'} (${regime.priceVsEma > 0 ? '+' : ''}${regime.priceVsEma.toFixed(2)}%, threshold ±${LATERAL_CONFIG.priceEmaProximityPct}%)`);
      console.log(`  RSI neut: ${lat.rsiNeutral ? '✓' : '✗'} (RSI ${regime.rsi14.toFixed(1)}, range ${LATERAL_CONFIG.rsiLow}-${LATERAL_CONFIG.rsiHigh})`);
      console.log(`  Compress: ${lat.rangeCompressed ? '✓' : '✗'} (range ratio ${lat.rangeCompression.ratio.toFixed(2)}, ATR ratio ${lat.atrDecline.ratio.toFixed(2)})`);
      if (lat.detected) {
        console.log(`  Range:    $${lat.rangeLow.toFixed(0)} - $${lat.rangeHigh.toFixed(0)} (${lat.rangePct}%)`);
        console.log(`  Position: ${(lat.rangePosition * 100).toFixed(0)}% (0=bottom, 100=top)`);
      }
    }

    // R4-04: Regime freshness info
    if (regime.regimeFreshness) {
      const rf = regime.regimeFreshness;
      console.log(`─── Regime Freshness (R4-04) ───`);
      const freshIcon = rf.regimeStable ? '✅' : '⏳';
      console.log(`  Status:   ${freshIcon} ${rf.regimeStable ? 'STABLE' : 'FRESH (gated)'} — ${rf.regimeAgeHours}h old (min ${FRESHNESS_CONFIG.minRegimeAgeHours}h)`);
      if (rf.previousRegime) {
        console.log(`  Flipped:  ${rf.previousRegime} → ${regime.regime} at ${rf.regimeFlipTimestamp || 'unknown'}`);
      } else {
        console.log(`  History:  Stable for >${rf.regimeAgeHours}h (no flip in lookback window)`);
      }
    }

    console.log(`─────────────────────────────────`);
    console.log(`Longs:      ${regime.allowLong ? '✅ ALLOWED' : '❌ BLOCKED'}`);
    console.log(`Shorts:     ${regime.allowShort ? '✅ ALLOWED' : '❌ BLOCKED'}`);
    if (regime.caution) {
      console.log(`⚠️ Caution: ${regime.caution}`);
    }
    if (regime.v3Rules.length > 0) {
      console.log(`\n🛡️ Rules Active:`);
      for (const rule of regime.v3Rules) {
        console.log(`   → ${rule}`);
      }
    }
    console.log(`\nTimestamp:   ${regime.timestamp}`);

    // Show v3 timeframe-specific evaluation
    console.log(`\n📝 Signal Evaluation (v3 timeframe rules):`);
    for (const tf of ['1h', '4h', '1d']) {
      const longDecision = evaluateSignal({ direction: 'LONG', timeframe: tf }, regime);
      const shortDecision = evaluateSignal({ direction: 'SHORT', timeframe: tf }, regime);
      const longIcon = longDecision.allowed ? (longDecision.sizeModifier < 1 ? '⚠️' : '✅') : '❌';
      const shortIcon = shortDecision.allowed ? (shortDecision.sizeModifier < 1 ? '⚠️' : '✅') : '❌';
      const longRules = longDecision.rulesApplied?.length ? ` [${longDecision.rulesApplied.join(',')}]` : '';
      const shortRules = shortDecision.rulesApplied?.length ? ` [${shortDecision.rulesApplied.join(',')}]` : '';
      console.log(`   ${tf} LONG:  ${longIcon} ${longDecision.reason}${longRules}`);
      console.log(`   ${tf} SHORT: ${shortIcon} ${shortDecision.reason}${shortRules}`);
    }

  } catch (err) {
    console.error('❌ Regime check failed:', err.message);
    process.exit(1);
  }
}

// Run if called directly
if (import.meta.url === `file://${process.argv[1]}`) {
  main();
}
