/**
 * Fortis Signal Monitor v1.3.0
 * Real-time scanner for high-convergence Fortis triggers
 *
 * Fetches latest candles from Hyperliquid, runs structure + trigger detection,
 * scores convergence, and returns actionable signals.
 *
 * v1.2.0: Raised ATR floors + hard 2% stop floor (beat #127 definitive findings)
 *   - 1h/4h ATR multipliers raised from 1.5x/2.0x to 2.5x/2.5x
 *   - Hard 2.0% minimum stop distance regardless of ATR (slippage protection)
 *   - Batch #1 proof: 0.72% avg stop = 100% failure, 2.48% avg = 100% survival
 *
 * v1.1.0: ATR-based stop floors (paper trade batch #1 finding — beat #120)
 *   - Structural stops are preserved when wider than ATR floor
 *   - ATR floor prevents noise-triggered stops on lower timeframes
 *   - Target recalculated to maintain R:R when stop is widened
 *
 * For use in paper trading and eventually live trading.
 *
 * CONFIDENTIAL — Fortis trading infrastructure
 */

import { detectStructures, getActiveTrendLines } from './structure-detector.mjs';
import { scanTriggers } from './trigger-detector.mjs';
import { scoreConvergenceSync } from './convergence-scorer.mjs';
import { fetchCandles } from './data-fetcher.mjs';
import { checkRegime, evaluateSignal } from './regime-gate.mjs';

// ─── ATR Stop Floor Configuration ────────────────────────────────────────────
// v1.1.0 (beat #120): Initial ATR floors based on early paper trade data.
// v1.2.0 (beat #127): RAISED based on definitive 12h paper trade results:
//   - 4/4 1h signals stopped (100% failure) with avg 0.72% risk window
//   - 6/6 4h signals survived with avg 2.48% risk window
//   - Qwen3.5-Plus analysis: min viable stop = 2.5%, need 2.5-3.0x ATR
//   - ETH slippage 1.01% beyond stop → hard floor needed
const ATR_STOP_FLOOR = {
  '1h': 2.5,   // 2.5x ATR minimum (was 1.5x — still 100% failure in batch #1)
  '4h': 2.5,   // 2.5x ATR minimum (was 2.0x — AVAX/AAVE at <30% survival with 2.0x)
  '1d': 2.0,   // 2.0x ATR (daily has wider structural stops, unchanged)
  '1w': 2.5,   // 2.5x ATR (unchanged)
};

// Hard minimum stop distance as % of entry price, regardless of ATR calculation.
// v1.2.0 (beat #127): 2.0% — derived from batch #1 ETH MAE 1.84% + slippage 1.01%.
// v1.3.0 (beat #210, R4-03): raised to 3.5% — batch #3 shorts breached by 3%+ moves
//   (SUI -3.81%, BTC -3.14%). 2.0% floor insufficient for counter-trend volatility.
//   Formula: Stop = max(ATR_multiplier × ATR, 3.5% of entry).
const MIN_STOP_PCT = 3.5;

/**
 * Calculate ATR (Average True Range) from candles
 * @param {Array} candles - OHLCV candles
 * @param {number} period - ATR lookback period (default 14)
 * @returns {number} ATR value
 */
export function calculateATR(candles, period = 14) {
  if (candles.length < period + 1) return 0;

  const trueRanges = [];
  for (let i = candles.length - period; i < candles.length; i++) {
    const c = candles[i];
    const prev = candles[i - 1];
    if (!c || !prev) continue;
    const tr = Math.max(
      c.high - c.low,
      Math.abs(c.high - prev.close),
      Math.abs(c.low - prev.close)
    );
    trueRanges.push(tr);
  }
  if (trueRanges.length === 0) return 0;
  return trueRanges.reduce((a, b) => a + b, 0) / trueRanges.length;
}

/**
 * Apply ATR-based stop floor to a signal.
 * If structural stop is tighter than ATR floor, widen it.
 * Target is recalculated to maintain the same R:R ratio.
 *
 * @param {Object} signal - Signal with entryPrice, stopPrice, targetPrice, rrRatio
 * @param {number} atr - Current ATR value
 * @param {string} interval - Timeframe (1h, 4h, 1d, 1w)
 * @returns {Object} Signal with possibly widened stop and recalculated target
 */
export function applyATRStopFloor(signal, atr, interval) {
  const multiplier = ATR_STOP_FLOOR[interval] || 2.5;
  const atrStopDistance = atr * multiplier;
  // Hard floor: minimum stop distance as % of entry price (beat #127)
  const pctFloorDistance = signal.entryPrice * (MIN_STOP_PCT / 100);
  // Use the wider of ATR floor and percentage floor
  const minStopDistance = Math.max(atrStopDistance, pctFloorDistance);
  const currentStopDistance = Math.abs(signal.entryPrice - signal.stopPrice);

  if (currentStopDistance >= minStopDistance) {
    // Structural stop is already wider — keep it
    signal.atrFloorApplied = false;
    signal.atrValue = +atr.toFixed(signal.entryPrice > 100 ? 2 : 6);
    signal.atrMultiplier = multiplier;
    signal.pctFloorApplied = false;
    return signal;
  }

  // Widen stop to the floor (ATR or hard %)
  const newStop = signal.direction === 'long'
    ? signal.entryPrice - minStopDistance
    : signal.entryPrice + minStopDistance;

  // Recalculate target to maintain R:R
  const newTarget = signal.direction === 'long'
    ? signal.entryPrice + minStopDistance * signal.rrRatio
    : signal.entryPrice - minStopDistance * signal.rrRatio;

  const newRiskPct = (minStopDistance / signal.entryPrice) * 100;

  signal.stopPrice = +(newStop.toFixed(signal.entryPrice > 100 ? 2 : 6));
  signal.targetPrice = +(newTarget.toFixed(signal.entryPrice > 100 ? 2 : 6));
  signal.riskPct = +newRiskPct.toFixed(2);
  signal.atrFloorApplied = true;
  signal.pctFloorApplied = (pctFloorDistance > atrStopDistance);
  signal.atrValue = +atr.toFixed(signal.entryPrice > 100 ? 2 : 6);
  signal.atrMultiplier = multiplier;
  signal.minStopPct = MIN_STOP_PCT;
  signal.structuralStopDistance = +(currentStopDistance.toFixed(signal.entryPrice > 100 ? 2 : 6));
  signal.atrStopDistance = +(minStopDistance.toFixed(signal.entryPrice > 100 ? 2 : 6));

  return signal;
}

// ─── Optimal Parameters (from autoresearch) ─────────────────────────────────

const OPTIMAL_PARAMS = {
  falso_rompimiento: { rTarget: 3.5, minQuality: 0.7, zoneTolerance: 0.015, tier: 1 },
  envolvente: { rTarget: 3.0, minQuality: 0.6, zoneTolerance: 0.015, tier: 2 },
  pinzas: { rTarget: 3.0, minQuality: 0.6, zoneTolerance: 0.015, tier: 2 },
  pullback_largo: { rTarget: 3.0, minQuality: 0.5, zoneTolerance: 0.015, tier: 3, pullbackLookback: 20 },
  pullback_perfecto: { rTarget: 3.0, minQuality: 0.5, zoneTolerance: 0.015, tier: 3, pullbackLookback: 20 },
  pullback_corto: { rTarget: 3.0, minQuality: 0.5, zoneTolerance: 0.015, tier: 3, pullbackLookback: 8 },
  estrella: { rTarget: 3.0, minQuality: 0.7, zoneTolerance: 0.015, tier: 3 },
};

const MIN_CONVERGENCE = { 1: 0, 2: 2, 3: 3 };

// Assets and intervals to scan
const DEFAULT_UNIVERSE = {
  coins: ['BTC', 'ETH', 'SOL', 'HYPE', 'SUI', 'TAO'],
  intervals: ['4h', '1d'],
};

// ─── Core Scanner ────────────────────────────────────────────────────────────

/**
 * Scan a single coin-interval for actionable Fortis signals
 *
 * @param {string} coin
 * @param {string} interval
 * @param {number} [lookback=200] - Candles to fetch for structure context
 * @returns {Object[]} Array of actionable signals with convergence scores
 */
export async function scanPair(coin, interval, lookback = 200) {
  const candles = await fetchCandles({ coin, interval, days: Math.ceil(lookback / 6) });
  if (!candles || candles.length < 50) return [];

  const structures = detectStructures(candles);
  const trendLines = structures.trendLines || [];
  const lastIndex = candles.length - 1;

  // Scan triggers at last 3 candles (in case we just missed one)
  const signals = [];
  for (let offset = 0; offset < 3; offset++) {
    const idx = lastIndex - offset;
    if (idx < 30) continue;

    const rawSignals = scanTriggers({
      candles,
      index: idx,
      trendLines,
      impulsos: structures.impulsos || [],
      opts: { rTarget: 3.5, minRR: 1.0, zoneTolerance: 0.015, pullbackLookback: 20 },
    });

    for (const sig of rawSignals) {
      const params = OPTIMAL_PARAMS[sig.type];
      if (!params) continue;
      if (sig.quality < params.minQuality) continue;

      // BUILD #20: Enable SHORT falso_rompimiento for bearish regimes
      // Backtest evidence (beat #130): shorts outperform longs on ALL 6 coins on 4h
      // SOL +34.7%, AAVE +18.1% at 50% WR. Three Voices approved.
      // RESTRICTION: Only falso_rompimiento validated for shorts. Pullbacks NOT backtested
      // for shorts — allow only T1 shorts until pullback shorts are separately validated.
      // 1h shorts blocked entirely (noise). Regime-gate handles bullish gating.
      if (sig.direction === 'short' && interval === '1h') continue;
      if (sig.direction === 'short' && sig.type !== 'falso_rompimiento') continue;

      // BUILD #21: Disable 1h LONG signals permanently
      // Paper trade batch #1 evidence: 3/4 stopped within 10h (75% failure rate)
      // All 3 stops were 1h longs (ETH, BTC, DOGE). 4th (ATOM) flat at -0.01%.
      // 4h signals: 0/4 stopped in same period. 1h longs are noise, not signal.
      if (sig.direction === 'long' && interval === '1h') continue;

      // Convergence check
      const conv = scoreConvergenceSync({ signal: sig, candles, structures, trendLines });
      const minConv = MIN_CONVERGENCE[params.tier] || 0;
      if (conv.score < minConv) continue;

      // R4-05 (beat #210): Shorts require convergence 4/5 (A+) minimum.
      // Batch #3 evidence: A-grade (3/5) shorts failed 100%. Only A+ survived in backtests.
      if (sig.direction === 'short' && conv.score < 4) continue;

      // R4-06 (beat #213, BUILD #28): LONGs also require convergence 4/5 (A+) minimum.
      // Match SHORT requirement. Evidence: Batch #2 UNI survived at 3/5 but n=1,
      // insufficient to justify lower bar. Higher conviction filter for real capital.
      if (sig.direction === 'long' && conv.score < 4) continue;

      // Risk sanity
      const risk = Math.abs(sig.entryPrice - sig.stopPrice) / sig.entryPrice;
      if (risk > 0.15 || risk < 0.003) continue;

      // Calculate proper target with optimized R:R
      const riskAbs = Math.abs(sig.entryPrice - sig.stopPrice);
      const target = sig.direction === 'long'
        ? sig.entryPrice + riskAbs * params.rTarget
        : sig.entryPrice - riskAbs * params.rTarget;

      signals.push({
        coin,
        interval,
        triggerType: sig.type,
        direction: sig.direction,
        quality: sig.quality,
        tier: params.tier,
        convergence: conv.score,
        convergenceLabel: conv.label,
        convergenceFactors: conv.factors.filter(f => f.present).map(f => f.name),
        entryPrice: +sig.entryPrice.toFixed(sig.entryPrice > 100 ? 2 : 4),
        stopPrice: +sig.stopPrice.toFixed(sig.stopPrice > 100 ? 2 : 4),
        targetPrice: +target.toFixed(target > 100 ? 2 : 4),
        riskPct: +(risk * 100).toFixed(2),
        rrRatio: params.rTarget,
        candleTime: candles[idx].time ? new Date(candles[idx].time).toISOString() : `index-${idx}`,
        candlesAgo: offset,
        currentPrice: candles[lastIndex].close,
      });
    }
  }

  // Calculate ATR for stop floor enforcement
  const atr = calculateATR(candles, 14);

  // Apply ATR stop floor to all signals
  for (const sig of signals) {
    applyATRStopFloor(sig, atr, interval);
    // Re-check risk bounds after ATR widening
    const newRisk = Math.abs(sig.entryPrice - sig.stopPrice) / sig.entryPrice;
    if (newRisk > 0.15) {
      sig._filtered = true; // Mark for removal — ATR-widened stop exceeds max risk
    }
  }

  // Deduplicate and sort by convergence then quality
  const seen = new Set();
  const unique = signals.filter(s => {
    if (s._filtered) return false;
    const key = `${s.triggerType}-${s.direction}-${s.candleTime}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });

  unique.sort((a, b) => b.convergence - a.convergence || b.quality - a.quality);
  return unique;
}

/**
 * Full universe scan — check all coins and intervals
 *
 * @param {Object} [universe] - { coins, intervals }
 * @returns {Object} { signals, scannedAt, pairsScanned }
 */
export async function scanUniverse(universe = DEFAULT_UNIVERSE, { skipRegime = false } = {}) {
  const { coins, intervals } = universe;
  const allSignals = [];
  let pairsScanned = 0;
  let regime = null;
  let regimeFiltered = 0;

  // P0: Check BTC macro regime BEFORE scanning any pairs
  if (!skipRegime) {
    try {
      regime = await checkRegime();
    } catch (err) {
      console.warn(`⚠️ Regime gate failed (${err.message}) — scanning without filter`);
    }
  }

  for (const coin of coins) {
    for (const interval of intervals) {
      try {
        const signals = await scanPair(coin, interval);
        allSignals.push(...signals);
        pairsScanned++;
      } catch (err) {
        console.warn(`[${coin}-${interval}] Scan failed: ${err.message}`);
      }
    }
  }

  // Apply regime gate v3: evaluate each signal individually (timeframe-aware)
  const passedSignals = [];
  const regimeDecisions = []; // Track decisions for transparency
  for (const sig of allSignals) {
    if (regime) {
      const decision = evaluateSignal(
        { direction: sig.direction.toUpperCase(), timeframe: sig.interval },
        regime,
        {} // openLongsCount would come from portfolio state if available
      );
      if (!decision.allowed) {
        regimeFiltered++;
        regimeDecisions.push({ signal: `${sig.coin}-${sig.interval} ${sig.direction}`, decision: decision.reason });
        continue;
      }
      // Apply size modifier to signal metadata
      sig.regimeSizeModifier = decision.sizeModifier;
      sig.regimeReason = decision.reason;
      sig.regimeRulesApplied = decision.rulesApplied;
    }
    passedSignals.push(sig);
  }

  // Sort: convergence desc, then tier asc (tier 1 first), then quality desc
  passedSignals.sort((a, b) =>
    b.convergence - a.convergence
    || a.tier - b.tier
    || b.quality - a.quality
  );

  return {
    signals: passedSignals,
    scannedAt: new Date().toISOString(),
    pairsScanned,
    universe,
    regime: regime ? {
      state: regime.regime,
      allowLong: regime.allowLong,
      allowShort: regime.allowShort,
      btcPrice: regime.price,
      ema50: regime.ema50,
      rsi14: regime.rsi14,
      priceVsEma: regime.priceVsEma,
      change24h: regime.change24h,
      momentumKillSwitch: regime.momentumKillSwitch,
      atr1hEstPct: regime.atr1hEstPct,
      v3Rules: regime.v3Rules,
      caution: regime.caution,
      // v4: lateral data
      lateral: regime.lateral || null,
    } : null,
    regimeFiltered,
  };
}

/**
 * Format signals as human-readable text
 */
export function formatSignals(result) {
  let text = '';

  // Regime header
  if (result.regime) {
    const r = result.regime;
    const icon = r.state === 'BULLISH' ? '🟢' : r.state === 'BEARISH' ? '🔴' : r.state === 'LATERAL' ? '🟠' : '🟡';
    text += `${icon} REGIME: ${r.state} (v4) | BTC $${r.btcPrice?.toLocaleString()} | EMA50 ${r.priceVsEma > 0 ? '+' : ''}${r.priceVsEma?.toFixed(1)}% | RSI ${r.rsi14?.toFixed(0)}`;
    if (r.change24h !== null && r.change24h !== undefined) {
      text += ` | 24h: ${r.change24h > 0 ? '+' : ''}${r.change24h.toFixed(1)}%`;
    }
    text += '\n';
    text += `   Longs: ${r.allowLong ? '✅' : '❌'} | Shorts: ${r.allowShort ? '✅' : '❌'}`;
    if (r.momentumKillSwitch) text += ' | 🚨 MOMENTUM KILL SWITCH';
    if (result.regimeFiltered > 0) {
      text += ` | 🚫 ${result.regimeFiltered} signal(s) blocked by regime`;
    }
    // v4: Show lateral range info
    if (r.state === 'LATERAL' && r.lateral?.detected) {
      const lat = r.lateral;
      text += `\n   🟠 LATERAL: $${lat.rangeLow?.toFixed(0)}-$${lat.rangeHigh?.toFixed(0)} (${lat.rangePct}%) | Pos: ${(lat.rangePosition * 100).toFixed(0)}%`;
      if (lat.rangeCompression?.isCompressed) text += ' | 📦 Range compressed';
      if (lat.atrDecline?.isDeclining) text += ' | 📉 ATR declining';
    }
    if (r.v3Rules?.length > 0) {
      text += `\n   🛡️ Rules: ${r.v3Rules.join('; ')}`;
    }
    if (r.caution) text += `\n   ⚠️ ${r.caution}`;
    text += '\n\n';
  }

  if (result.signals.length === 0) {
    text += `🔍 Scan complete (${result.pairsScanned} pairs) — No actionable signals right now.`;
    return text;
  }

  text += `🔍 Fortis Scan — ${result.signals.length} signal(s) found (${result.pairsScanned} pairs)\n`;
  text += `⏰ ${result.scannedAt}\n\n`;

  for (const s of result.signals) {
    const arrow = s.direction === 'long' ? '🟢 LONG' : '🔴 SHORT';
    const tierLabel = s.tier === 1 ? '⭐T1' : s.tier === 2 ? 'T2' : 'T3';
    text += `${arrow} ${s.coin} ${s.interval} — ${s.triggerType} [${tierLabel}]\n`;
    text += `  Convergence: ${s.convergence}/5 (${s.convergenceLabel})\n`;
    text += `  Factors: ${s.convergenceFactors.join(', ') || 'zone only'}\n`;
    text += `  Entry: $${s.entryPrice} | Stop: $${s.stopPrice} | Target: $${s.targetPrice}\n`;
    text += `  Risk: ${s.riskPct}% | R:R ${s.rrRatio}:1 | Quality: ${(s.quality * 100).toFixed(0)}%\n`;
    if (s.atrFloorApplied) {
      text += `  🔧 ATR floor applied: structural stop ${s.structuralStopDistance?.toFixed?.(4) || '?'} → ATR stop ${s.atrStopDistance?.toFixed?.(4) || '?'} (${s.atrMultiplier}x ATR)\n`;
    }
    text += `  Current: $${s.currentPrice} | ${s.candlesAgo === 0 ? 'Current candle' : s.candlesAgo + ' candles ago'}\n\n`;
  }

  return text;
}

// ─── CLI ─────────────────────────────────────────────────────────────────────

if (process.argv[1]?.endsWith('signal-monitor.mjs')) {
  const coin = process.argv[2]; // Optional: scan single coin
  const interval = process.argv[3]; // Optional: single interval

  if (coin && interval) {
    console.log(`Scanning ${coin} ${interval}...`);
    const signals = await scanPair(coin, interval);
    console.log(`Found ${signals.length} signal(s)`);
    for (const s of signals) {
      console.log(JSON.stringify(s, null, 2));
    }
  } else {
    console.log('Scanning full universe...');
    const result = await scanUniverse();
    console.log(formatSignals(result));
  }
}
