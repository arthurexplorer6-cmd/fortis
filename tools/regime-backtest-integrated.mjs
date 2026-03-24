/**
 * Integrated Backtest — Regime Gate + Convergence + Full Rules
 * Tests ALL pairs with regime filtering applied at trade time
 */

import { runOptimizedBacktest } from './optimized-backtest.mjs';
import { evaluateSignal } from './regime-gate.mjs';
import { loadFromFile } from './data-fetcher.mjs';
import { detectStructures } from './structure-detector.mjs';
import { scanTriggers } from './trigger-detector.mjs';
import { scoreConvergenceSync } from './convergence-scorer.mjs';

// ── BTC Regime Calculator ─────────────────────────────────────────────────

function calcEMA(values, period) {
  const k = 2 / (period + 1);
  const r = [values[0]];
  for (let i = 1; i < values.length; i++) r.push(values[i] * k + r[i-1] * (1-k));
  return r;
}

function calcRSI(closes, period) {
  const r = new Array(period).fill(null);
  let g = 0, l = 0;
  for (let i = 1; i <= period; i++) { const d = closes[i]-closes[i-1]; if(d>0) g+=d; else l-=d; }
  let ag = g/period, al = l/period;
  r.push(al===0 ? 100 : 100-100/(1+ag/al));
  for (let i = period+1; i < closes.length; i++) {
    const d = closes[i]-closes[i-1];
    ag = (ag*(period-1)+Math.max(d,0))/period;
    al = (al*(period-1)+Math.max(-d,0))/period;
    r.push(al===0 ? 100 : 100-100/(1+ag/al));
  }
  return r;
}

function calcATR(candles, period) {
  const trs = [0];
  for (let i = 1; i < candles.length; i++) {
    const h = candles[i].high, l = candles[i].low, pc = candles[i-1].close;
    trs.push(Math.max(h-l, Math.abs(h-pc), Math.abs(l-pc)));
  }
  let atr = trs.slice(1, period+1).reduce((s,v)=>s+v,0) / period;
  const result = new Array(period).fill(null);
  result.push(atr);
  for (let i = period+1; i < trs.length; i++) {
    atr = (atr * (period-1) + trs[i]) / period;
    result.push(atr);
  }
  return result;
}

// Build regime timeline from BTC-4h data
async function buildRegimeTimeline() {
  const btc = await loadFromFile('data/fortis/BTC-4h.json');
  const closes = btc.map(c => c.close);
  const highs = btc.map(c => c.high);
  const lows = btc.map(c => c.low);
  const ema50 = calcEMA(closes, 50);
  const rsi14 = calcRSI(closes, 14);
  const atr14 = calcATR(btc, 14);
  
  const timeline = new Map();
  for (let i = 50; i < btc.length; i++) {
    const price = closes[i], ema = ema50[i], rsi = rsi14[i], atr = atr14[i];
    if (rsi == null || atr == null) continue;
    
    const priceVsEma = ((price - ema) / ema) * 100;
    const atrPct = (atr / price) * 100;
    const nearEma = Math.abs(priceVsEma) <= 1.5;
    const rsiNeutral = rsi >= 40 && rsi <= 60;
    
    // 24h change (6 × 4h candles)
    const price24hAgo = i >= 56 ? closes[i - 6] : null;
    const change24h = price24hAgo ? ((price - price24hAgo) / price24hAgo) * 100 : 0;
    
    // Range position for lateral
    const w = 20;
    const recentHighs = highs.slice(Math.max(0, i-w), i+1);
    const recentLows = lows.slice(Math.max(0, i-w), i+1);
    const rangeHigh = Math.max(...recentHighs);
    const rangeLow = Math.min(...recentLows);
    const rangePosition = rangeLow !== rangeHigh ? (price - rangeLow) / (rangeHigh - rangeLow) : 0.5;
    
    let regime;
    if (price > ema && rsi > 50) regime = 'BULLISH';
    else if (price < ema && rsi < 50) regime = 'BEARISH';
    else if (nearEma && rsiNeutral) regime = 'LATERAL';
    else regime = 'NEUTRAL';
    
    timeline.set(btc[i].timestamp, {
      regime,
      price, ema50: ema, rsi14: rsi, atr14: atr, atrPct,
      priceVsEma, change24h,
      momentumKillSwitch: change24h < -2,
      atr1hEstPct: atrPct / 2,
      allowLong: regime !== 'BEARISH',
      allowShort: regime !== 'BULLISH' || true,
      lateral: {
        detected: regime === 'LATERAL',
        rangePosition: +rangePosition.toFixed(3),
        rangeHigh, rangeLow,
      },
    });
  }
  return timeline;
}

function getClosestRegime(timeline, ts) {
  if (timeline.has(ts)) return timeline.get(ts);
  let closest = null, minDist = Infinity;
  for (const [mapTs, r] of timeline) {
    const dist = Math.abs(mapTs - ts);
    if (dist < minDist) { minDist = dist; closest = r; }
  }
  return closest;
}

// ── Regime-Integrated Backtest ────────────────────────────────────────────

const OPTIMAL_PARAMS = {
  falso_rompimiento: { rTarget: 3.5, timeoutCandles: 30, minQuality: 0.7, zoneTolerance: 0.015, slippagePct: 0.05 },
  envolvente: { rTarget: 3.0, timeoutCandles: 30, minQuality: 0.6, zoneTolerance: 0.015, slippagePct: 0.05 },
  pinzas: { rTarget: 3.0, timeoutCandles: 50, minQuality: 0.6, zoneTolerance: 0.015, slippagePct: 0.05 },
  pullback_largo: { rTarget: 3.0, timeoutCandles: 75, minQuality: 0.5, zoneTolerance: 0.015, slippagePct: 0.05 },
};

const STRATEGY_TIERS = {
  tier1: ['falso_rompimiento'],
  tier2: ['envolvente', 'pinzas'],
  tier3: ['pullback_largo'],
};

function runRegimeBacktest(candles, regimeTimeline, opts = {}) {
  const { allowShorts = true, minConvT2 = 2, minConvT3 = 3, timeframe = '4h' } = opts;
  
  const structures = detectStructures(candles);
  const trendLines = structures.trendLines || [];
  const checkpoints = (structures.checkpoints || []).sort((a, b) => a.index - b.index);
  const trades = [];
  let inPosition = false, currentTrade = null;
  let blocked = 0, modified = 0;

  for (let i = 30; i < candles.length; i++) {
    if (inPosition) {
      const c = candles[i], t = currentTrade;
      const slippage = t.params.slippagePct / 100;
      
      // Trail by checkpoint after partial
      if (t.partialExited) {
        const relevant = checkpoints.filter(cp => cp.index > t.entryIndex && cp.index <= i);
        if (t.direction === 'long') {
          const supports = relevant.filter(cp => cp.type === 'support' && cp.price > t.stopPrice);
          if (supports.length > 0) t.stopPrice = Math.max(...supports.map(cp => cp.price));
        } else {
          const resistances = relevant.filter(cp => cp.type === 'resistance' && cp.price < t.stopPrice);
          if (resistances.length > 0) t.stopPrice = Math.min(...resistances.map(cp => cp.price));
        }
      }
      
      // Stop
      if (t.direction === 'long' && c.low <= t.stopPrice) {
        closeTrade(t, i, t.stopPrice * (1-slippage), t.partialExited ? 'stop_remainder' : 'stop');
        trades.push({...t}); inPosition = false; currentTrade = null; continue;
      }
      if (t.direction === 'short' && c.high >= t.stopPrice) {
        closeTrade(t, i, t.stopPrice * (1+slippage), t.partialExited ? 'stop_remainder' : 'stop');
        trades.push({...t}); inPosition = false; currentTrade = null; continue;
      }
      
      // Partial exit at target
      if (!t.partialExited) {
        const hit = t.direction === 'long' ? c.high >= t.targetPrice : c.low <= t.targetPrice;
        if (hit) {
          t.partialExited = true;
          t.partialExitPrice = t.targetPrice;
          t.partialPnlPct = t.direction === 'long'
            ? ((t.targetPrice - t.entryPrice) / t.entryPrice) * 100
            : ((t.entryPrice - t.targetPrice) / t.entryPrice) * 100;
          t.stopPrice = t.entryPrice; // breakeven
          const risk = Math.abs(t.entryPrice - t.originalStop);
          t.targetPrice = t.direction === 'long'
            ? t.entryPrice + risk * t.params.rTarget * 1.5
            : t.entryPrice - risk * t.params.rTarget * 1.5;
          continue;
        }
      } else {
        const hit = t.direction === 'long' ? c.high >= t.targetPrice : c.low <= t.targetPrice;
        if (hit) {
          closeTrade(t, i, t.targetPrice, 'target_remainder');
          trades.push({...t}); inPosition = false; currentTrade = null; continue;
        }
      }
      
      // Timeout
      if (i - t.entryIndex >= t.params.timeoutCandles) {
        closeTrade(t, i, c.close, t.partialExited ? 'timeout_remainder' : 'timeout');
        trades.push({...t}); inPosition = false; currentTrade = null; continue;
      }
      continue;
    }

    // ── ENTRY LOGIC ──
    const signals = scanTriggers({
      candles, index: i, trendLines,
      impulsos: structures.impulsos || [],
      opts: { rTarget: 3.5, minRR: 1.0, zoneTolerance: 0.015, pullbackLookback: 20 },
    });
    if (signals.length === 0) continue;

    // Get regime at this candle's timestamp
    const regime = getClosestRegime(regimeTimeline, candles[i].timestamp);
    if (!regime) continue;

    let bestSignal = null, bestConv = null, bestParams = null, bestSizeMod = 1;

    for (const sig of signals) {
      const params = OPTIMAL_PARAMS[sig.type];
      if (!params) continue;
      if (!allowShorts && sig.direction === 'short') continue;
      if (sig.quality < params.minQuality) continue;

      // Convergence gate
      let minConv;
      if (STRATEGY_TIERS.tier1.includes(sig.type)) minConv = 0;
      else if (STRATEGY_TIERS.tier2.includes(sig.type)) minConv = minConvT2;
      else if (STRATEGY_TIERS.tier3.includes(sig.type)) minConv = minConvT3;
      else continue;

      const conv = scoreConvergenceSync({ signal: sig, candles, structures, trendLines });
      if (conv.score < minConv) continue;

      // Risk check
      const risk = Math.abs(sig.entryPrice - sig.stopPrice) / sig.entryPrice;
      if (risk > 0.15 || risk < 0.003) continue;

      // ── REGIME GATE ── This is the key integration
      const regimeDecision = evaluateSignal(
        { direction: sig.direction.toUpperCase(), timeframe: timeframe },
        regime
      );

      if (!regimeDecision.allowed) {
        blocked++;
        continue; // Regime blocks this trade
      }

      const sizeMod = regimeDecision.sizeModifier;
      if (sizeMod < 1) modified++;

      // Score: prefer higher convergence, then quality
      if (!bestSignal || conv.score > (bestConv?.score || 0)
          || (conv.score === (bestConv?.score || 0) && sig.quality > bestSignal.quality)) {
        bestSignal = sig;
        bestConv = conv;
        bestParams = params;
        bestSizeMod = sizeMod;
      }
    }

    if (!bestSignal || i >= candles.length - 5) continue;

    const slippage = bestParams.slippagePct / 100;
    const entryPrice = bestSignal.direction === 'long'
      ? bestSignal.entryPrice * (1 + slippage)
      : bestSignal.entryPrice * (1 - slippage);
    const riskAmt = Math.abs(entryPrice - bestSignal.stopPrice);
    const targetPrice = bestSignal.direction === 'long'
      ? entryPrice + riskAmt * bestParams.rTarget
      : entryPrice - riskAmt * bestParams.rTarget;

    currentTrade = {
      entryIndex: i, direction: bestSignal.direction, entryPrice,
      stopPrice: bestSignal.stopPrice, originalStop: bestSignal.stopPrice,
      targetPrice, triggerType: bestSignal.type, triggerQuality: bestSignal.quality,
      convergenceScore: bestConv?.score || 0, params: bestParams,
      sizeModifier: bestSizeMod, regime: regime.regime,
      partialExited: false, partialExitPrice: null, partialPnlPct: 0,
      commissionPct: 0.04,
    };
    inPosition = true;
  }

  if (inPosition && currentTrade) {
    closeTrade(currentTrade, candles.length - 1, candles[candles.length - 1].close, 'timeout');
    trades.push({...currentTrade});
  }

  return { trades, blocked, modified, metrics: computeMetrics(trades) };
}

function closeTrade(t, exitIndex, exitPrice, exitReason) {
  t.exitIndex = exitIndex; t.exitPrice = exitPrice; t.exitReason = exitReason;
  const comm = t.commissionPct || 0.04;
  if (t.partialExited) {
    const remainderPnl = t.direction === 'long'
      ? ((exitPrice - t.entryPrice) / t.entryPrice) * 100
      : ((t.entryPrice - exitPrice) / t.entryPrice) * 100;
    t.pnlPctGross = +(t.partialPnlPct * 0.5 + remainderPnl * 0.5).toFixed(4);
    t.pnlPct = +(t.pnlPctGross - comm * 1.5).toFixed(4);
  } else {
    t.pnlPctGross = t.direction === 'long'
      ? +((exitPrice - t.entryPrice) / t.entryPrice * 100).toFixed(4)
      : +((t.entryPrice - exitPrice) / t.entryPrice * 100).toFixed(4);
    t.pnlPct = +(t.pnlPctGross - comm).toFixed(4);
  }
  const risk = Math.abs(t.entryPrice - t.originalStop);
  const reward = t.direction === 'long' ? exitPrice - t.entryPrice : t.entryPrice - exitPrice;
  t.rMultiple = risk > 0 ? +(reward / risk).toFixed(3) : 0;
}

function computeMetrics(trades) {
  if (trades.length === 0) return { n: 0, winRate: 0, pf: 0, totalPnl: 0, maxDD: 0 };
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
  return {
    n: trades.length,
    winRate: +(wins.length / trades.length * 100).toFixed(1),
    pf: totalLoss > 0 ? +(totalWin / totalLoss).toFixed(3) : Infinity,
    totalPnl: +equity.toFixed(2),
    maxDD: +maxDD.toFixed(2),
  };
}

// ── MAIN ─────────────────────────────────────────────────────────────────

console.log('Building BTC regime timeline...');
const regimeTimeline = await buildRegimeTimeline();
console.log('Timeline built:', regimeTimeline.size, 'data points');

// Count regime distribution
const regimeCounts = {};
for (const [, r] of regimeTimeline) {
  regimeCounts[r.regime] = (regimeCounts[r.regime] || 0) + 1;
}
console.log('Regime distribution:', JSON.stringify(regimeCounts));

// ALL pairs to test
const ALL_PAIRS = [
  // Original proven
  {coin:'ETH',tf:'4h'},{coin:'ETH',tf:'1d'},{coin:'SOL',tf:'4h'},{coin:'SOL',tf:'1d'},
  {coin:'HYPE',tf:'4h'},{coin:'HYPE',tf:'1d'},{coin:'TAO',tf:'4h'},{coin:'TAO',tf:'1d'},
  {coin:'ZEC',tf:'4h'},{coin:'ZEC',tf:'1d'},
  // New candidates
  {coin:'NEAR',tf:'4h'},{coin:'NEAR',tf:'1d'},{coin:'DOGE',tf:'4h'},{coin:'DOGE',tf:'1d'},
  {coin:'WIF',tf:'4h'},{coin:'WIF',tf:'1d'},{coin:'JUP',tf:'4h'},{coin:'JUP',tf:'1d'},
  {coin:'ARB',tf:'4h'},{coin:'ARB',tf:'1d'},{coin:'AVAX',tf:'4h'},{coin:'AVAX',tf:'1d'},
  {coin:'SEI',tf:'1d'},{coin:'LINK',tf:'4h'},{coin:'LINK',tf:'1d'},
  {coin:'AAVE',tf:'4h'},{coin:'AAVE',tf:'1d'},{coin:'TIA',tf:'4h'},{coin:'TIA',tf:'1d'},
  {coin:'INJ',tf:'4h'},{coin:'INJ',tf:'1d'},{coin:'PENDLE',tf:'4h'},{coin:'PENDLE',tf:'1d'},
  {coin:'OP',tf:'4h'},{coin:'OP',tf:'1d'},{coin:'RENDER',tf:'4h'},{coin:'RENDER',tf:'1d'},
];

const results = [];
let totalBlocked = 0, totalModified = 0;

for (const {coin, tf} of ALL_PAIRS) {
  const key = coin + '-' + tf;
  let candles;
  try { candles = await loadFromFile('data/fortis/' + key + '.json'); }
  catch { continue; }
  if (candles.length < 50) continue;

  const r = runRegimeBacktest(candles, regimeTimeline, {
    allowShorts: tf === '1d',
    timeframe: tf,
    minConvT2: 2,
    minConvT3: 3,
  });
  
  totalBlocked += r.blocked;
  totalModified += r.modified;
  
  if (r.metrics.n > 0) {
    results.push({ pair: key, ...r.metrics, blocked: r.blocked, modified: r.modified });
  }
}

// Sort by totalPnl
results.sort((a, b) => b.totalPnl - a.totalPnl);

console.log('\n╔══════════════════════════════════════════════════════════════════╗');
console.log('║   INTEGRATED BACKTEST — Regime Gate + Convergence + Rules      ║');
console.log('║   No pullback_perfecto, no pullback_corto, no estrella         ║');
console.log('╚══════════════════════════════════════════════════════════════════╝');
console.log('Trades blocked by regime:', totalBlocked);
console.log('Trades with modified sizing:', totalModified);

console.log('\n── ALL PAIRS (sorted by PnL) ──');
let aggN = 0, aggPnl = 0;
for (const r of results) {
  const flag = r.pf >= 1.5 ? '🟢' : r.pf >= 1.0 ? '🟡' : '🔴';
  console.log(flag + ' ' + r.pair.padEnd(12) + ' n=' + String(r.n).padStart(3) + ' WR=' + String(r.winRate).padStart(5) + '% PF=' + String(r.pf).padStart(6) + ' PnL=' + String(r.totalPnl).padStart(8) + '% MaxDD=' + String(r.maxDD).padStart(6) + '% blk=' + r.blocked + ' mod=' + r.modified);
  aggN += r.n;
  aggPnl += r.totalPnl;
}

console.log('\n── TOP 5 ──');
const top5 = results.slice(0, 5);
for (const r of top5) {
  console.log('⭐ ' + r.pair.padEnd(12) + ' n=' + String(r.n).padStart(3) + ' WR=' + String(r.winRate).padStart(5) + '% PF=' + String(r.pf).padStart(6) + ' PnL=' + String(r.totalPnl).padStart(8) + '%');
}

console.log('\nTotal trades (with regime gate):', aggN);
console.log('Total PnL:', aggPnl.toFixed(2) + '%');
console.log('Trades blocked:', totalBlocked, '(' + (totalBlocked / (aggN + totalBlocked) * 100).toFixed(1) + '% of signals)');
