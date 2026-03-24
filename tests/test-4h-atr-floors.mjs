#!/usr/bin/env node
/**
 * Test different ATR floor levels for 4h to find per-coin sweet spots.
 * The 2.5x ATR / 3.5% floor destroys ZEC/TAO profitability.
 */

import { fetchCandles } from './data-fetcher.mjs';
import { detectStructures } from './structure-detector.mjs';
import { scanTriggers } from './trigger-detector.mjs';
import { scoreConvergenceSync } from './convergence-scorer.mjs';

const COINS = ['BTC', 'ETH', 'SOL', 'ZEC', 'TAO'];

// Test these ATR multiplier / pct floor combos
const FLOOR_CONFIGS = [
  { label: 'No floor', atrMult: 0, pctFloor: 0 },
  { label: '1.0x/1.5%', atrMult: 1.0, pctFloor: 1.5 },
  { label: '1.5x/2.0%', atrMult: 1.5, pctFloor: 2.0 },
  { label: '2.0x/2.5%', atrMult: 2.0, pctFloor: 2.5 },
  { label: '2.5x/3.5%', atrMult: 2.5, pctFloor: 3.5 },
  { label: '3.0x/4.0%', atrMult: 3.0, pctFloor: 4.0 },
];

const BLOCKED = ['pullback_perfecto', 'pullback_corto'];

const OPTIMAL_PARAMS = {
  falso_rompimiento: { rTarget: 3.5, timeoutCandles: 30, minQuality: 0.7, slippagePct: 0.05 },
  envolvente: { rTarget: 3.0, timeoutCandles: 30, minQuality: 0.6, slippagePct: 0.05 },
  pinzas: { rTarget: 3.0, timeoutCandles: 50, minQuality: 0.6, slippagePct: 0.05 },
  pullback_largo: { rTarget: 2.5, timeoutCandles: 50, minQuality: 0.5, slippagePct: 0.05 },
  estrella: { rTarget: 2.5, timeoutCandles: 30, minQuality: 0.6, slippagePct: 0.05 },
};

const TIER1 = ['falso_rompimiento'];
const TIER2 = ['envolvente', 'pinzas'];

function calculateATR(candles, index, period = 14) {
  const start = Math.max(1, index - period + 1);
  let sum = 0, count = 0;
  for (let i = start; i <= index; i++) {
    const c = candles[i], p = candles[i - 1];
    if (!c || !p) continue;
    sum += Math.max(c.high - c.low, Math.abs(c.high - p.close), Math.abs(c.low - p.close));
    count++;
  }
  return count > 0 ? sum / count : 0;
}

function simpleBacktest(candles, { atrMult, pctFloor }) {
  const structures = detectStructures(candles);
  const trendLines = structures.trendLines || [];
  const checkpoints = (structures.checkpoints || []).sort((a, b) => a.index - b.index);
  const trades = [];
  let inPosition = false, currentTrade = null;

  for (let i = 30; i < candles.length; i++) {
    if (inPosition) {
      const c = candles[i], t = currentTrade;
      // Trail by checkpoint
      for (const cp of checkpoints) {
        if (cp.index > t.entryIndex && cp.index < i) {
          if (t.direction === 'long' && cp.price > t.stopPrice && cp.price < c.close) {
            t.stopPrice = cp.price;
          }
        }
      }
      // Stop
      if (t.direction === 'long' && c.low <= t.stopPrice) {
        t.exitPrice = t.stopPrice; t.exitIndex = i; t.exitReason = 'stop';
        const pnl = ((t.exitPrice - t.entryPrice) / t.entryPrice * 100) - 0.08;
        t.pnlPct = +pnl.toFixed(2);
        trades.push(t); inPosition = false; currentTrade = null; continue;
      }
      // Target
      if (c.high >= t.targetPrice) {
        t.exitPrice = t.targetPrice; t.exitIndex = i; t.exitReason = 'target';
        const pnl = ((t.exitPrice - t.entryPrice) / t.entryPrice * 100) - 0.08;
        t.pnlPct = +pnl.toFixed(2);
        trades.push(t); inPosition = false; currentTrade = null; continue;
      }
      // Timeout
      if (i - t.entryIndex >= (t.params?.timeoutCandles || 30)) {
        t.exitPrice = c.close; t.exitIndex = i; t.exitReason = 'timeout';
        const pnl = ((t.exitPrice - t.entryPrice) / t.entryPrice * 100) - 0.08;
        t.pnlPct = +pnl.toFixed(2);
        trades.push(t); inPosition = false; currentTrade = null; continue;
      }
      continue;
    }

    const signals = scanTriggers({
      candles, index: i, trendLines, impulsos: structures.impulsos || [],
      opts: { rTarget: 3.5, minRR: 1.0, zoneTolerance: 0.015, pullbackLookback: 20 },
    });
    if (signals.length === 0) continue;

    let best = null, bestParams = null;
    for (const sig of signals) {
      if (sig.direction === 'short') continue; // Longs only
      if (BLOCKED.includes(sig.type)) continue;
      const params = OPTIMAL_PARAMS[sig.type];
      if (!params || sig.quality < params.minQuality) continue;

      const isTier1 = TIER1.includes(sig.type);
      if (!isTier1) {
        const conv = scoreConvergenceSync({ signal: sig, candles, structures, trendLines });
        if (conv.score < 2) continue;
      }

      if (!best || sig.quality > best.quality) { best = sig; bestParams = params; }
    }
    if (!best || i >= candles.length - 5) continue;

    const slip = (bestParams.slippagePct || 0.05) / 100;
    const entryPrice = best.entryPrice * (1 + slip);
    let stopPrice = best.stopPrice;

    // Apply ATR floor
    if (atrMult > 0 || pctFloor > 0) {
      const atr = calculateATR(candles, i);
      const atrDist = atr * atrMult;
      const pctDist = entryPrice * (pctFloor / 100);
      const minDist = Math.max(atrDist, pctDist);
      const currentDist = Math.abs(entryPrice - stopPrice);
      if (currentDist < minDist) {
        stopPrice = entryPrice - minDist;
      }
    }

    const risk = Math.abs(entryPrice - stopPrice);
    if (risk / entryPrice > 0.15 || risk / entryPrice < 0.003) continue;
    const targetPrice = entryPrice + risk * bestParams.rTarget;

    currentTrade = {
      entryIndex: i, direction: 'long', entryPrice, stopPrice,
      originalStop: stopPrice, targetPrice, triggerType: best.type,
      params: bestParams,
    };
    inPosition = true;
  }

  const totalPnl = trades.reduce((s, t) => s + t.pnlPct, 0);
  const wins = trades.filter(t => t.pnlPct > 0);
  const losses = trades.filter(t => t.pnlPct <= 0);
  const totalWin = wins.reduce((s, t) => s + t.pnlPct, 0);
  const totalLoss = Math.abs(losses.reduce((s, t) => s + t.pnlPct, 0));
  const pf = totalLoss > 0 ? (totalWin / totalLoss).toFixed(3) : 'Inf';
  const wr = trades.length > 0 ? (wins.length / trades.length * 100).toFixed(1) : '0';

  return { n: trades.length, pnl: +totalPnl.toFixed(2), wr, pf, trades };
}

async function main() {
  console.log('═══ ATR FLOOR SWEEP (longs only, blocked triggers) ═══\n');

  for (const coin of COINS) {
    const c4h = await fetchCandles({ coin, interval: '4h', days: 365 });
    if (!c4h || c4h.length < 100) continue;

    console.log(`=== ${coin} ===`);
    let bestPnl = -Infinity, bestLabel = '';

    for (const fc of FLOOR_CONFIGS) {
      const r = simpleBacktest(c4h, fc);
      const ok = r.pnl > 0 ? '✅' : '❌';
      console.log(`  ${ok} ${fc.label.padEnd(12)} n=${String(r.n).padStart(4)} WR=${r.wr.padStart(5)}% PF=${r.pf.padStart(6)} PnL=${String(r.pnl).padStart(8)}%`);
      if (r.pnl > bestPnl) { bestPnl = r.pnl; bestLabel = fc.label; }
    }
    console.log(`  → Best: ${bestLabel} (${bestPnl}%)\n`);
  }
}

main().catch(err => { console.error(err); process.exit(1); });
