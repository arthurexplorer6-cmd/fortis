/**
 * FORTIS ORCHESTRATOR v3.1 — Full 4-Frame Edition
 * ================================================
 * Three-cycle engine that connects all Fortis modules.
 * v2.0: Integrated multi-frame analysis (§6) — signals are gated by higher frame context.
 * v3.0: Per-trigger × per-frame × per-coin rules from 3-phase grid search (1d + 4h).
 * v3.1: Added 1h and 15m frames from grid search (2026-03-24). 4 active timeframes.
 *
 * Cycles:
 *   1. ANALYST  — Runs at candle close per timeframe.
 *                 Downloads fresh data, runs multi-frame analysis,
 *                 detects signals, gates by frame hierarchy + regime + convergence.
 *                 Outputs: trade candidates ready for execution.
 *
 *   2. OPERATOR — Runs every 15 min while positions are open.
 *                 Monitors trailing stops (by structure from entry), partial exits, exhaustion.
 *                 Outputs: stop updates, exit orders, alerts.
 *
 *   3. MANAGER  — Runs once daily (after Analyst).
 *                 Portfolio P&L, drawdown check, risk rule enforcement, reporting.
 *                 Outputs: portfolio state, risk alerts, daily summary.
 *
 * Initialization:
 *   On first run (or --init flag), downloads all historical data fresh,
 *   runs full backtest with current rules, and defines the operative universe.
 *
 * Usage:
 *   node orchestrator.mjs --init          # Full initialization + backtest
 *   node orchestrator.mjs --analyst       # Run analyst cycle once
 *   node orchestrator.mjs --operator      # Run operator cycle once
 *   node orchestrator.mjs --manager       # Run manager cycle once
 *   node orchestrator.mjs --status        # Show current state
 */

import { fetchCandles, saveToFile, loadFromFile } from './data-fetcher.mjs';
import { detectStructures, getActiveTrendLines } from './structure-detector.mjs';
import { scanTriggers } from './trigger-detector.mjs';
import { scoreConvergence } from './convergence-scorer.mjs';
import { checkRegime, evaluateSignal } from './regime-gate.mjs';
import { managePosition, detectAgotamiento } from './trailing-stop.mjs';
import { initCapital, calculatePosition, recordTrade, getStateSummary } from './capital-manager.mjs';
import { analyzeMultiFrame, gateByHigherFrame, findConfluenceZones, FRAME_HIERARCHY } from './multi-frame.mjs';
import { existsSync, mkdirSync, writeFileSync, readFileSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';

const __dirname = dirname(fileURLToPath(import.meta.url));

// ─── Configuration ──────────────────────────────────────────────────────────

const CONFIG = {
  // ═══ UNIVERSE ═══════════════════════════════════════════════════════════════
  // v3.1: All coins × 4 frames derived from grid search (2026-03-24)
  // Frame hierarchy: 1d → 4h → 1h → 15m (each gated by frame above)
  universe: [
    // Daily
    { coin: 'SOL', interval: '1d' },
    { coin: 'DOGE', interval: '1d' },
    { coin: 'NEAR', interval: '1d' },
    { coin: 'ARB', interval: '1d' },
    { coin: 'TIA', interval: '1d' },
    { coin: 'BTC', interval: '1d' },
    { coin: 'ETH', interval: '1d' },
    { coin: 'ZEC', interval: '1d' },
    { coin: 'TAO', interval: '1d' },
    // 4h with daily reference
    { coin: 'SOL', interval: '4h', referenceFrame: '1d' },
    { coin: 'DOGE', interval: '4h', referenceFrame: '1d' },
    { coin: 'NEAR', interval: '4h', referenceFrame: '1d' },
    { coin: 'ARB', interval: '4h', referenceFrame: '1d' },
    { coin: 'TIA', interval: '4h', referenceFrame: '1d' },
    { coin: 'BTC', interval: '4h', referenceFrame: '1d' },
    { coin: 'ETH', interval: '4h', referenceFrame: '1d' },
    { coin: 'ZEC', interval: '4h', referenceFrame: '1d' },
    { coin: 'TAO', interval: '4h', referenceFrame: '1d' },
    // 1h with 4h reference — NEAR blocked entirely on 1h (0/7 triggers profitable)
    { coin: 'SOL', interval: '1h', referenceFrame: '4h' },
    { coin: 'DOGE', interval: '1h', referenceFrame: '4h' },
    { coin: 'ARB', interval: '1h', referenceFrame: '4h' },
    { coin: 'TIA', interval: '1h', referenceFrame: '4h' },
    { coin: 'BTC', interval: '1h', referenceFrame: '4h' },
    { coin: 'ETH', interval: '1h', referenceFrame: '4h' },
    { coin: 'ZEC', interval: '1h', referenceFrame: '4h' },
    { coin: 'TAO', interval: '1h', referenceFrame: '4h' },
    // 15m with 1h reference — BTC blocked entirely (0/7). Very selective per trigger.
    { coin: 'SOL', interval: '15m', referenceFrame: '1h' },
    { coin: 'DOGE', interval: '15m', referenceFrame: '1h' },
    { coin: 'NEAR', interval: '15m', referenceFrame: '1h' },
    { coin: 'ARB', interval: '15m', referenceFrame: '1h' },
    { coin: 'TIA', interval: '15m', referenceFrame: '1h' },
    { coin: 'ETH', interval: '15m', referenceFrame: '1h' },
    { coin: 'ZEC', interval: '15m', referenceFrame: '1h' },
    { coin: 'TAO', interval: '15m', referenceFrame: '1h' },
  ],

  // ═══ MULTI-FRAME ═══════════════════════════════════════════════════════════
  multiFrame: {
    enabled: true,
    frameMap: { '4h': '1d', '1h': '4h', '15m': '1h' },
    minModifier: 0.5,
  },

  // ═══ SIZING & LIMITS ═══════════════════════════════════════════════════════
  sizingPct: 10,
  maxOpenPositions: 3,

  // ═══ PER-TRIGGER × PER-FRAME × PER-COIN RULES ═════════════════════════════
  // v3.0: Derived from 3-phase grid search (direction+conv → ATR floor → R:R+timeout)
  // Each trigger has different optimal rules per frame and sometimes per coin.
  // Format: triggerRules[frame][trigger] = { default config, overrides per coin }
  //
  // When a signal fires, the engine looks up:
  //   1. triggerRules[frame][trigger] — if not found, signal is BLOCKED
  //   2. If coinOverrides[coin] exists, merge it over the defaults
  //   3. Apply the merged config (convergence, direction, ATR floor, R:R, timeout)

  triggerRules: {
    '1d': {
      falso_rompimiento: {
        // 1d edge: profitable on 7/9 coins. SOL/NEAR best without ATR, BTC/ETH/TIA/ZEC need conv≥3
        minConvergence: 0, allowShorts: true, atrFloorMult: 0, minStopPct: 0,
        rTarget: 3.5, timeoutCandles: 50,
        coinOverrides: {
          DOGE: { atrFloorMult: 0.5, minStopPct: 1.0, timeoutCandles: 30 },
          ARB:  { allowShorts: false, atrFloorMult: 1.0, minStopPct: 1.5, rTarget: 2.0, timeoutCandles: 20 },
          TIA:  { minConvergence: 3, rTarget: 4.0 },
          BTC:  { minConvergence: 3, rTarget: 4.0, timeoutCandles: 20 },
          ETH:  { minConvergence: 2, atrFloorMult: 0.5, minStopPct: 1.0, timeoutCandles: 20 },
          ZEC:  { minConvergence: 3, rTarget: 4.0, timeoutCandles: 30 },
        },
      },
      envolvente: {
        // 1d: works on SOL (atr=2/3.5%), BTC (conv≥3), ETH (conv≥3)
        minConvergence: 3, allowShorts: true, atrFloorMult: 0, minStopPct: 0,
        rTarget: 3.0, timeoutCandles: 20,
        coinOverrides: {
          SOL: { minConvergence: 0, atrFloorMult: 2.0, minStopPct: 3.5, rTarget: 4.0, timeoutCandles: 50 },
          ETH: { atrFloorMult: 1.5, minStopPct: 2.0, rTarget: 4.0 },
        },
      },
      pinzas: {
        // 1d: limited data, SOL/BTC/TAO profitable with conv≥3
        minConvergence: 3, allowShorts: true, atrFloorMult: 0, minStopPct: 0,
        rTarget: 3.0, timeoutCandles: 20,
        coinOverrides: {
          SOL: { minConvergence: 0, atrFloorMult: 1.0, minStopPct: 1.5 },
          BTC: { rTarget: 2.5 },
          TAO: { rTarget: 3.5 },
        },
      },
      estrella: {
        // 1d: profitable on SOL, ETH, TAO with right config
        minConvergence: 3, allowShorts: true, atrFloorMult: 1.5, minStopPct: 2.0,
        rTarget: 3.5, timeoutCandles: 20,
        coinOverrides: {
          SOL: { minConvergence: 0, rTarget: 4.0 },
          ETH: { minConvergence: 0, allowShorts: false, atrFloorMult: 0, minStopPct: 0, rTarget: 2.0, timeoutCandles: 30 },
        },
      },
      pullback_perfecto: {
        // 1d: profitable on SOL(conv≥3,longs), TIA, BTC(conv≥3), ETH(conv≥3,longs), ZEC, TAO(conv≥3)
        minConvergence: 3, allowShorts: true, atrFloorMult: 0.5, minStopPct: 1.0,
        rTarget: 3.0, timeoutCandles: 20,
        coinOverrides: {
          SOL: { allowShorts: false, atrFloorMult: 2.0, minStopPct: 3.5, rTarget: 2.0, timeoutCandles: 30 },
          TIA: { minConvergence: 0, atrFloorMult: 1.5, minStopPct: 2.0, rTarget: 2.5, timeoutCandles: 50 },
          BTC: { rTarget: 2.5 },
          ETH: { allowShorts: false, atrFloorMult: 1.5, minStopPct: 2.0, rTarget: 4.0 },
          ZEC: { minConvergence: 0, rTarget: 2.0 },
        },
      },
      pullback_largo: {
        // 1d: profitable on NEAR, BTC(conv≥3), ZEC, TAO(conv≥3). SOL/ETH unprofitable.
        minConvergence: 3, allowShorts: true, atrFloorMult: 0.5, minStopPct: 1.0,
        rTarget: 3.0, timeoutCandles: 20,
        coinOverrides: {
          ZEC: { minConvergence: 0, atrFloorMult: 1.0, minStopPct: 1.5, rTarget: 2.5 },
          TAO: { rTarget: 3.5 },
          BTC: { rTarget: 2.0 },
        },
        // Block on coins where it's unprofitable
        blockedCoins: ['SOL', 'ETH'],
      },
      pullback_corto: {
        // 1d: profitable on SOL(conv≥3), DOGE, TIA, ETH(longs), ZEC. Unprofitable on NEAR/BTC/TAO.
        minConvergence: 3, allowShorts: true, atrFloorMult: 0, minStopPct: 0,
        rTarget: 4.0, timeoutCandles: 20,
        coinOverrides: {
          SOL: { atrFloorMult: 2.0, minStopPct: 3.5, rTarget: 3.0 },
          TIA: { minConvergence: 0, timeoutCandles: 50 },
          ETH: { minConvergence: 0, allowShorts: false, atrFloorMult: 2.0, minStopPct: 3.5 },
          ZEC: { minConvergence: 0 },
        },
        blockedCoins: ['NEAR', 'BTC', 'TAO'],
      },
    },
    '4h': {
      falso_rompimiento: {
        // 4h: profitable on 7/9 coins but needs per-coin tuning. SOL unprofitable.
        minConvergence: 0, allowShorts: true, atrFloorMult: 0, minStopPct: 0,
        rTarget: 3.5, timeoutCandles: 30,
        coinOverrides: {
          DOGE: { minConvergence: 3, atrFloorMult: 1.5, minStopPct: 2.0, rTarget: 4.0, timeoutCandles: 50 },
          NEAR: { minConvergence: 3, atrFloorMult: 2.0, minStopPct: 3.5, rTarget: 4.0 },
          ARB:  { atrFloorMult: 1.0, minStopPct: 1.5, rTarget: 4.0, timeoutCandles: 20 },
          TIA:  { atrFloorMult: 0.5, minStopPct: 1.0, rTarget: 3.0, timeoutCandles: 50 },
          BTC:  { rTarget: 2.5 },
          ETH:  { allowShorts: false, atrFloorMult: 1.5, minStopPct: 2.0 },
          ZEC:  { atrFloorMult: 0.5, minStopPct: 1.0, rTarget: 4.0 },
          TAO:  { allowShorts: false, rTarget: 3.0, timeoutCandles: 20 },
        },
        blockedCoins: ['SOL'],
      },
      envolvente: {
        // 4h: best trigger on 4h aggregate. Profitable on all 9 coins.
        minConvergence: 0, allowShorts: true, atrFloorMult: 0, minStopPct: 0,
        rTarget: 3.5, timeoutCandles: 30,
        coinOverrides: {
          SOL:  { minConvergence: 3, allowShorts: false, atrFloorMult: 0.5, minStopPct: 1.0 },
          DOGE: { minConvergence: 3, allowShorts: false, rTarget: 4.0, timeoutCandles: 50 },
          NEAR: { allowShorts: false, rTarget: 4.0, timeoutCandles: 20 },
          ARB:  { minConvergence: 3, atrFloorMult: 2.0, minStopPct: 3.5, rTarget: 4.0 },
          TIA:  { minConvergence: 3, atrFloorMult: 1.0, minStopPct: 1.5, rTarget: 4.0 },
          ETH:  { allowShorts: false, atrFloorMult: 0.5, minStopPct: 1.0, timeoutCandles: 50 },
          ZEC:  { minConvergence: 3, allowShorts: false, atrFloorMult: 1.0, minStopPct: 1.5, rTarget: 3.0, timeoutCandles: 20 },
          TAO:  { atrFloorMult: 2.0, minStopPct: 3.5, rTarget: 2.0, timeoutCandles: 20 },
        },
      },
      pinzas: {
        // 4h: profitable on 7/9. BTC and TIA unprofitable.
        minConvergence: 3, allowShorts: true, atrFloorMult: 0, minStopPct: 0,
        rTarget: 3.0, timeoutCandles: 30,
        coinOverrides: {
          SOL:  { rTarget: 3.5 },
          DOGE: { atrFloorMult: 1.0, minStopPct: 1.5, timeoutCandles: 20 },
          NEAR: { minConvergence: 0, atrFloorMult: 2.0, minStopPct: 3.5, rTarget: 2.0, timeoutCandles: 50 },
          ARB:  { rTarget: 3.5, timeoutCandles: 20 },
          ETH:  { minConvergence: 0, atrFloorMult: 1.5, minStopPct: 2.0, rTarget: 2.0, timeoutCandles: 50 },
          ZEC:  { minConvergence: 0, atrFloorMult: 1.0, minStopPct: 1.5 },
          TAO:  { minConvergence: 2, allowShorts: false, rTarget: 2.0, timeoutCandles: 20 },
        },
        blockedCoins: ['BTC', 'TIA'],
      },
      estrella: {
        // 4h: profitable on ALL 9 coins with right config. High WR trigger.
        minConvergence: 0, allowShorts: true, atrFloorMult: 1.0, minStopPct: 1.5,
        rTarget: 3.0, timeoutCandles: 30,
        coinOverrides: {
          SOL:  { minConvergence: 3, atrFloorMult: 0.5, minStopPct: 1.0, rTarget: 4.0 },
          DOGE: { atrFloorMult: 2.0, minStopPct: 3.5, rTarget: 2.0 },
          NEAR: { rTarget: 2.0, timeoutCandles: 50 },
          ARB:  { minConvergence: 3, atrFloorMult: 2.0, minStopPct: 3.5, rTarget: 2.0, timeoutCandles: 50 },
          TIA:  { atrFloorMult: 0, minStopPct: 0, timeoutCandles: 20 },
          BTC:  { atrFloorMult: 1.5, minStopPct: 2.0 },
          ETH:  { allowShorts: false, rTarget: 3.5, timeoutCandles: 20 },
          ZEC:  { allowShorts: false, atrFloorMult: 0, minStopPct: 0, timeoutCandles: 50 },
          TAO:  { minConvergence: 3, allowShorts: false, timeoutCandles: 20 },
        },
      },
      pullback_perfecto: {
        // 4h: profitable on 7/9. SOL unprofitable.
        minConvergence: 0, allowShorts: true, atrFloorMult: 0, minStopPct: 0,
        rTarget: 3.0, timeoutCandles: 30,
        coinOverrides: {
          DOGE: { atrFloorMult: 0.5, minStopPct: 1.0 },
          NEAR: { allowShorts: false, atrFloorMult: 1.5, minStopPct: 2.0, rTarget: 3.5, timeoutCandles: 20 },
          ARB:  { minConvergence: 3, rTarget: 2.5, timeoutCandles: 20 },
          TIA:  { minConvergence: 2, atrFloorMult: 1.5, minStopPct: 2.0, timeoutCandles: 50 },
          BTC:  { allowShorts: false, rTarget: 2.5, timeoutCandles: 20 },
          ETH:  { allowShorts: false, atrFloorMult: 1.5, minStopPct: 2.0, rTarget: 3.5 },
          ZEC:  { minConvergence: 3, allowShorts: false, atrFloorMult: 1.5, minStopPct: 2.0, rTarget: 3.5 },
          TAO:  { allowShorts: false, atrFloorMult: 1.0, minStopPct: 1.5, rTarget: 3.5, timeoutCandles: 50 },
        },
        blockedCoins: ['SOL'],
      },
      pullback_largo: {
        // 4h: profitable on 6/9. DOGE/ARB/ETH unprofitable.
        minConvergence: 3, allowShorts: true, atrFloorMult: 0, minStopPct: 0,
        rTarget: 3.0, timeoutCandles: 30,
        coinOverrides: {
          SOL:  { allowShorts: false, atrFloorMult: 0.5, minStopPct: 1.0 },
          NEAR: { allowShorts: false, rTarget: 2.5, timeoutCandles: 20 },
          TIA:  { minConvergence: 2, atrFloorMult: 2.0, minStopPct: 3.5, timeoutCandles: 50 },
          BTC:  { allowShorts: false, atrFloorMult: 1.0, minStopPct: 1.5, rTarget: 4.0, timeoutCandles: 50 },
          ZEC:  { minConvergence: 0, allowShorts: false, atrFloorMult: 1.5, minStopPct: 2.0, rTarget: 3.5, timeoutCandles: 20 },
          TAO:  { minConvergence: 0, atrFloorMult: 1.0, minStopPct: 1.5, rTarget: 2.5, timeoutCandles: 20 },
        },
        blockedCoins: ['DOGE', 'ARB', 'ETH'],
      },
      pullback_corto: {
        // 4h: profitable on 3/9 (ARB, ETH, ZEC). Most coins unprofitable.
        minConvergence: 3, allowShorts: true, atrFloorMult: 2.0, minStopPct: 3.5,
        rTarget: 4.0, timeoutCandles: 20,
        coinOverrides: {
          ARB: { rTarget: 4.0 },
          ETH: { minConvergence: 0, allowShorts: false, rTarget: 3.5, timeoutCandles: 30 },
          ZEC: { allowShorts: false, atrFloorMult: 1.5, minStopPct: 2.0, rTarget: 3.5 },
        },
        blockedCoins: ['SOL', 'DOGE', 'NEAR', 'TIA', 'BTC', 'TAO'],
      },
    },
    '1h': {
      falso_rompimiento: {
        // 1h: profitable on 8/9 coins. Best trigger on 1h aggregate (+190.6%). NEAR blocked.
        minConvergence: 0, allowShorts: true, atrFloorMult: 0.5, minStopPct: 1.0,
        rTarget: 2.5, timeoutCandles: 15,
        coinOverrides: {
          DOGE: { allowShorts: false, atrFloorMult: 0, minStopPct: 0, rTarget: 3.0, timeoutCandles: 20 },
          ARB:  { atrFloorMult: 1.0, minStopPct: 1.5, rTarget: 2.0, timeoutCandles: 30 },
          TIA:  { minConvergence: 3, atrFloorMult: 2.0, minStopPct: 3.5, rTarget: 2.0 },
          BTC:  { atrFloorMult: 1.0, minStopPct: 1.5, rTarget: 2.0, timeoutCandles: 20 },
          ETH:  { allowShorts: false, atrFloorMult: 1.0, minStopPct: 1.5, rTarget: 2.0 },
          SOL:  { rTarget: 3.0 },
          TAO:  { minConvergence: 3, allowShorts: false, atrFloorMult: 0, minStopPct: 0 },
        },
        blockedCoins: ['NEAR'],
      },
      envolvente: {
        // 1h: profitable on 6/9 coins. NEAR/BTC/ZEC blocked.
        minConvergence: 0, allowShorts: true, atrFloorMult: 0.5, minStopPct: 1.0,
        rTarget: 3.0, timeoutCandles: 20,
        coinOverrides: {
          DOGE: { atrFloorMult: 0, minStopPct: 0, rTarget: 4.0, timeoutCandles: 50 },
          ARB:  { atrFloorMult: 2.0, minStopPct: 3.5, rTarget: 4.0, timeoutCandles: 30 },
          TIA:  { minConvergence: 3, atrFloorMult: 1.0, minStopPct: 1.5, timeoutCandles: 15 },
          SOL:  { rTarget: 3.5 },
          ETH:  { minConvergence: 3 },
          TAO:  { minConvergence: 3, allowShorts: false, atrFloorMult: 0, minStopPct: 0, rTarget: 2.5 },
        },
        blockedCoins: ['NEAR', 'BTC', 'ZEC'],
      },
      pinzas: {
        // 1h: profitable on 6/9 coins. SOL/NEAR/ARB blocked.
        minConvergence: 3, allowShorts: true, atrFloorMult: 1.0, minStopPct: 1.5,
        rTarget: 2.0, timeoutCandles: 15,
        coinOverrides: {
          DOGE: { rTarget: 3.5 },
          TIA:  { minConvergence: 2, timeoutCandles: 20 },
          BTC:  { rTarget: 2.0 },
          ETH:  { allowShorts: false, atrFloorMult: 0, minStopPct: 0, rTarget: 3.5, timeoutCandles: 30 },
          ZEC:  { rTarget: 3.5, timeoutCandles: 50 },
          TAO:  { minConvergence: 0, allowShorts: false, rTarget: 2.5 },
        },
        blockedCoins: ['SOL', 'NEAR', 'ARB'],
      },
      estrella: {
        // 1h: profitable on 7/9 coins. NEAR/ZEC blocked. High WR on some coins.
        minConvergence: 0, allowShorts: true, atrFloorMult: 1.0, minStopPct: 1.5,
        rTarget: 2.0, timeoutCandles: 20,
        coinOverrides: {
          SOL:  { atrFloorMult: 1.5, minStopPct: 2.0 },
          DOGE: { allowShorts: false, rTarget: 4.0 },
          ARB:  { minConvergence: 3, rTarget: 4.0 },
          TIA:  { atrFloorMult: 0.5, minStopPct: 1.0, timeoutCandles: 50 },
          BTC:  { allowShorts: false, atrFloorMult: 0, minStopPct: 0, rTarget: 4.0 },
          ETH:  { minConvergence: 3, atrFloorMult: 0, minStopPct: 0, rTarget: 4.0, timeoutCandles: 50 },
          TAO:  { minConvergence: 3, allowShorts: false, rTarget: 3.5 },
        },
        blockedCoins: ['NEAR', 'ZEC'],
      },
      pullback_perfecto: {
        // 1h: profitable on 4/9. SOL/DOGE/ETH/ZEC profitable. Rest blocked.
        minConvergence: 0, allowShorts: true, atrFloorMult: 0, minStopPct: 0,
        rTarget: 3.0, timeoutCandles: 50,
        coinOverrides: {
          SOL:  { minConvergence: 3, allowShorts: false, rTarget: 2.5 },
          DOGE: { atrFloorMult: 0.5, minStopPct: 1.0, timeoutCandles: 30 },
          ETH:  { allowShorts: false, atrFloorMult: 1.5, minStopPct: 2.0, timeoutCandles: 20 },
        },
        blockedCoins: ['NEAR', 'ARB', 'TIA', 'BTC', 'TAO'],
      },
      pullback_largo: {
        // 1h: profitable on 7/9 coins. NEAR/TIA blocked. Strong across most coins.
        minConvergence: 0, allowShorts: true, atrFloorMult: 0, minStopPct: 0,
        rTarget: 3.0, timeoutCandles: 30,
        coinOverrides: {
          SOL:  { atrFloorMult: 2.0, minStopPct: 3.5 },
          DOGE: { allowShorts: false, atrFloorMult: 1.0, minStopPct: 1.5, rTarget: 4.0, timeoutCandles: 20 },
          ARB:  { minConvergence: 3, atrFloorMult: 2.0, minStopPct: 3.5, timeoutCandles: 50 },
          BTC:  { allowShorts: false, atrFloorMult: 2.0, minStopPct: 3.5 },
          ETH:  { rTarget: 3.5, timeoutCandles: 20 },
          ZEC:  { rTarget: 2.0, timeoutCandles: 50 },
          TAO:  { minConvergence: 3, atrFloorMult: 1.0, minStopPct: 1.5, rTarget: 2.0, timeoutCandles: 50 },
        },
        blockedCoins: ['NEAR', 'TIA'],
      },
      pullback_corto: {
        // 1h: profitable on 5/9. SOL/DOGE/TIA/ETH/ZEC. Rest blocked.
        minConvergence: 0, allowShorts: true, atrFloorMult: 0, minStopPct: 0,
        rTarget: 3.0, timeoutCandles: 20,
        coinOverrides: {
          SOL:  { atrFloorMult: 0.5, minStopPct: 1.0, timeoutCandles: 50 },
          TIA:  { minConvergence: 3, atrFloorMult: 2.0, minStopPct: 3.5, rTarget: 3.5, timeoutCandles: 30 },
          ETH:  { allowShorts: false, atrFloorMult: 1.0, minStopPct: 1.5, rTarget: 4.0, timeoutCandles: 50 },
          ZEC:  { allowShorts: false, atrFloorMult: 1.0, minStopPct: 1.5, rTarget: 4.0, timeoutCandles: 15 },
        },
        blockedCoins: ['NEAR', 'ARB', 'BTC', 'TAO'],
      },
    },
    '15m': {
      falso_rompimiento: {
        // 15m: profitable on 4/9 only. Very selective. SOL/DOGE/ARB/TAO.
        minConvergence: 0, allowShorts: false, atrFloorMult: 1.5, minStopPct: 2.0,
        rTarget: 2.0, timeoutCandles: 30,
        coinOverrides: {
          DOGE: { allowShorts: true, atrFloorMult: 2.0, minStopPct: 3.5, rTarget: 3.5 },
          ARB:  { minConvergence: 3, allowShorts: true, atrFloorMult: 0.5, minStopPct: 1.0, rTarget: 3.5, timeoutCandles: 15 },
          TAO:  { minConvergence: 3, allowShorts: true, atrFloorMult: 1.5, minStopPct: 2.0, rTarget: 4.0, timeoutCandles: 50 },
        },
        blockedCoins: ['NEAR', 'TIA', 'BTC', 'ETH', 'ZEC'],
      },
      envolvente: {
        // 15m: profitable on 5/9. SOL/DOGE/NEAR/ETH/TAO.
        minConvergence: 0, allowShorts: false, atrFloorMult: 0.5, minStopPct: 1.0,
        rTarget: 3.5, timeoutCandles: 30,
        coinOverrides: {
          SOL:  { atrFloorMult: 2.0, minStopPct: 3.5, rTarget: 2.0, timeoutCandles: 20 },
          DOGE: { allowShorts: true, rTarget: 3.5, timeoutCandles: 50 },
          NEAR: { minConvergence: 3, atrFloorMult: 2.0, minStopPct: 3.5 },
          ETH:  { atrFloorMult: 0, minStopPct: 0, rTarget: 2.5 },
          TAO:  { minConvergence: 3, atrFloorMult: 1.5, minStopPct: 2.0, rTarget: 4.0 },
        },
        blockedCoins: ['ARB', 'TIA', 'BTC', 'ZEC'],
      },
      pinzas: {
        // 15m: BEST trigger on 15m! Profitable on 7/9. BTC/ZEC blocked.
        minConvergence: 0, allowShorts: false, atrFloorMult: 1.0, minStopPct: 1.5,
        rTarget: 4.0, timeoutCandles: 30,
        coinOverrides: {
          SOL:  { rTarget: 4.0, timeoutCandles: 50 },
          DOGE: { allowShorts: true, atrFloorMult: 2.0, minStopPct: 3.5, rTarget: 3.5, timeoutCandles: 50 },
          NEAR: { atrFloorMult: 2.0, minStopPct: 3.5, rTarget: 2.5, timeoutCandles: 15 },
          ARB:  { atrFloorMult: 0, minStopPct: 0 },
          TIA:  { minConvergence: 3, allowShorts: true, timeoutCandles: 50 },
          ETH:  { allowShorts: true, atrFloorMult: 0, minStopPct: 0, rTarget: 3.5 },
          TAO:  { atrFloorMult: 2.0, minStopPct: 3.5, rTarget: 2.0 },
        },
        blockedCoins: ['BTC', 'ZEC'],
      },
      estrella: {
        // 15m: profitable on 3/9 only. SOL/NEAR/TAO. Very selective.
        minConvergence: 0, allowShorts: false, atrFloorMult: 1.0, minStopPct: 1.5,
        rTarget: 3.0, timeoutCandles: 30,
        coinOverrides: {
          NEAR: { minConvergence: 3, atrFloorMult: 2.0, minStopPct: 3.5 },
          TAO:  { atrFloorMult: 0.5, minStopPct: 1.0, rTarget: 4.0 },
        },
        blockedCoins: ['DOGE', 'ARB', 'TIA', 'BTC', 'ETH', 'ZEC'],
      },
      pullback_perfecto: {
        // 15m: profitable on 2/9 only. NEAR/TAO. Extremely selective.
        minConvergence: 0, allowShorts: false, atrFloorMult: 0.5, minStopPct: 1.0,
        rTarget: 3.5, timeoutCandles: 30,
        coinOverrides: {
          NEAR: { minConvergence: 3, atrFloorMult: 1.5, minStopPct: 2.0, rTarget: 4.0, timeoutCandles: 20 },
        },
        blockedCoins: ['SOL', 'DOGE', 'ARB', 'TIA', 'BTC', 'ETH', 'ZEC'],
      },
      pullback_largo: {
        // 15m: profitable on 4/9. SOL/DOGE/NEAR/TAO.
        minConvergence: 0, allowShorts: false, atrFloorMult: 2.0, minStopPct: 3.5,
        rTarget: 3.0, timeoutCandles: 30,
        coinOverrides: {
          DOGE: { allowShorts: true, rTarget: 3.5 },
          NEAR: { atrFloorMult: 0, minStopPct: 0, timeoutCandles: 50 },
          TAO:  { minConvergence: 3, atrFloorMult: 1.0, minStopPct: 1.5 },
        },
        blockedCoins: ['ARB', 'TIA', 'BTC', 'ETH', 'ZEC'],
      },
      pullback_corto: {
        // 15m: profitable on 4/9. DOGE/NEAR/ZEC/TAO.
        minConvergence: 0, allowShorts: false, atrFloorMult: 1.0, minStopPct: 1.5,
        rTarget: 3.5, timeoutCandles: 30,
        coinOverrides: {
          NEAR: { atrFloorMult: 1.5, minStopPct: 2.0 },
          ZEC:  { atrFloorMult: 0.5, minStopPct: 1.0, rTarget: 3.0, timeoutCandles: 20 },
          TAO:  { minConvergence: 3, atrFloorMult: 2.0, minStopPct: 3.5, rTarget: 3.0, timeoutCandles: 20 },
        },
        blockedCoins: ['SOL', 'ARB', 'TIA', 'BTC', 'ETH'],
      },
    },
  },

  // ═══ ATR FLOOR DEFAULTS ════════════════════════════════════════════════════
  // Fallback only — per-trigger rules above take priority
  atrFloorDefaults: {
    '15m': { mult: 1.5, minPct: 1.0 },
    '1h':  { mult: 1.5, minPct: 1.5 },
    '4h':  { mult: 1.0, minPct: 1.5 },
    '1d':  { mult: 0, minPct: 0 },     // v3: 1d ATR off by default (grid search showed it hurts)
    '1w':  { mult: 2.5, minPct: 5.0 },
  },

  // Risk rules (hardcoded, cannot be overridden)
  risk: {
    maxPortfolioDrawdownPct: 30,
    maxPerTradeRiskPct: 15,
    partialExitAtTarget: 0.5,   // 50% at target
    maxLeverage: 5,
    preferredLeverage: 1,
  },

  // Data
  dataDir: join(__dirname, '../../data/fortis'),
  stateFile: join(__dirname, '../../data/fortis/orchestrator-state.json'),
  historyDays: 365,

  // Backtest params (from optimized-backtest validation)
  backtestParams: {
    rTarget: 3.5,
    slippagePct: 0.04,
    commissionPct: 0.04,
  },
};

// ─── ATR Stop Floor (C-1 FIX: match backtest/signal-monitor) ────────────────

function calculateATR(candles, index, period = 14) {
  const start = Math.max(1, index - period + 1);
  let sum = 0, count = 0;
  for (let i = start; i <= index; i++) {
    const c = candles[i];
    const p = candles[i - 1];
    if (!c || !p) continue;
    sum += Math.max(c.high - c.low, Math.abs(c.high - p.close), Math.abs(c.low - p.close));
    count++;
  }
  return count > 0 ? sum / count : 0;
}

function applyATRFloor(entryPrice, structuralStop, direction, atr, interval, overrides = {}) {
  const defaults = CONFIG.atrFloorDefaults[interval] || { mult: 2.0, minPct: 3.5 };
  const multiplier = overrides.atrFloorMult ?? defaults.mult;
  const minStopPct = overrides.minStopPct ?? defaults.minPct;
  const atrFloor = atr * multiplier;
  const pctFloor = entryPrice * (minStopPct / 100);
  const minDist = Math.max(atrFloor, pctFloor);

  const currentDist = Math.abs(entryPrice - structuralStop);
  if (currentDist >= minDist) return structuralStop;

  return direction === 'long'
    ? entryPrice - minDist
    : entryPrice + minDist;
}

// ─── State Management ───────────────────────────────────────────────────────

function loadState() {
  if (existsSync(CONFIG.stateFile)) {
    return JSON.parse(readFileSync(CONFIG.stateFile, 'utf-8'));
  }
  return {
    initialized: false,
    lastInit: null,
    lastAnalyst: null,
    lastOperator: null,
    lastManager: null,
    openPositions: [],
    closedTrades: [],
    capitalState: null,
    universe: CONFIG.universe,
    backtestResults: null,
    regime: null,
  };
}

function saveState(state) {
  const dir = dirname(CONFIG.stateFile);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  writeFileSync(CONFIG.stateFile, JSON.stringify(state, null, 2));
}

// ─── INITIALIZATION ─────────────────────────────────────────────────────────

/**
 * Full clean initialization:
 * 1. Download fresh data for all universe pairs
 * 2. Run regime check
 * 3. Run structure detection + signal scan on each pair
 * 4. Store baseline state
 */
export async function initialize(totalCapital = 20) {
  console.log('═══ FORTIS ORCHESTRATOR — INITIALIZATION ═══\n');
  const state = loadState();

  // Step 1: Download fresh candle data
  console.log('Step 1: Downloading fresh data...');
  const dataResults = {};
  for (const { coin, interval } of CONFIG.universe) {
    const label = `${coin}-${interval}`;
    try {
      const candles = await fetchCandles({
        coin,
        interval,
        days: CONFIG.historyDays,
      });
      const filepath = join(CONFIG.dataDir, `${coin}-${interval}.json`);
      await saveToFile(candles, filepath);
      dataResults[label] = { candles: candles.length, status: 'ok' };
      console.log(`  ✓ ${label}: ${candles.length} candles`);
    } catch (err) {
      dataResults[label] = { candles: 0, status: 'error', error: err.message };
      console.log(`  ✗ ${label}: ${err.message}`);
    }
  }

  // Step 2: Check current regime
  console.log('\nStep 2: Regime check...');
  const regime = await checkRegime();
  console.log(`  Regime: ${regime.regime} | BTC: $${regime.price} (${regime.priceSource}) | RSI: ${regime.rsi14.toFixed(1)}`);

  // Step 3: Initialize capital
  console.log('\nStep 3: Capital initialization...');
  const capitalState = initCapital(totalCapital, {
    maxPositionPct: CONFIG.sizingPct,
    maxOpenPositions: CONFIG.maxOpenPositions,
  });
  console.log(`  Capital: $${totalCapital} | Max per trade: ${CONFIG.sizingPct}% ($${(totalCapital * CONFIG.sizingPct / 100).toFixed(2)})`);

  // Step 4: Save state
  state.initialized = true;
  state.lastInit = new Date().toISOString();
  state.capitalState = capitalState;
  state.regime = regime;
  state.openPositions = [];
  state.closedTrades = [];
  state.backtestResults = dataResults;
  saveState(state);

  console.log('\n═══ INITIALIZATION COMPLETE ═══');
  return state;
}

// ─── ANALYST CYCLE ──────────────────────────────────────────────────────────

/**
 * Analyst cycle — run at daily candle close (00:00 UTC).
 *
 * For each pair in the universe:
 * 1. Load latest candle data
 * 2. Detect structures (support/resistance, trendlines)
 * 3. Scan for trigger signals on the latest candle
 * 4. Score convergence
 * 5. Filter through regime gate
 * 6. Output trade candidates
 */
export async function runAnalyst() {
  console.log('═══ FORTIS ANALYST CYCLE ═══');
  console.log(`Time: ${new Date().toISOString()}\n`);

  const state = loadState();
  if (!state.initialized) {
    console.log('ERROR: Not initialized. Run --init first.');
    return { error: 'not_initialized', candidates: [] };
  }

  // Step 1: Fresh regime check
  const regime = await checkRegime();
  state.regime = regime;
  console.log(`Regime: ${regime.regime} | BTC: $${regime.price} (${regime.priceSource}) | RSI: ${regime.rsi14.toFixed(1)}`);
  console.log(`Allow Long: ${regime.allowLong} | Allow Short: ${regime.allowShort}`);
  if (regime.v3Rules.length > 0) {
    regime.v3Rules.forEach(r => console.log(`  Rule: ${r}`));
  }

  // Count current open longs for correlation gate
  const openLongsCount = state.openPositions.filter(p => p.direction === 'long').length;

  // Step 2: Multi-frame analysis for coins that need it (§6)
  // Group universe by coin to avoid redundant multi-frame analysis
  const multiFrameCache = {}; // coin -> { frames, zones, biases }

  if (CONFIG.multiFrame.enabled) {
    const coinsNeedingMF = [...new Set(
      CONFIG.universe
        .filter(u => u.referenceFrame)
        .map(u => u.coin)
    )];
    if (coinsNeedingMF.length > 0) {
      console.log('\n─── Multi-Frame Analysis (§6) ───');
      for (const coin of coinsNeedingMF) {
        try {
          const mfResult = await analyzeMultiFrame(coin, ['1d', '4h', '1h']);
          multiFrameCache[coin] = mfResult;
          const biases = Object.entries(mfResult.frames)
            .map(([f, s]) => `${f}:${s.currentBias || 'neutral'}`)
            .join(', ');
          console.log(`  ${coin}: ${biases} | ${mfResult.zones.length} confluence zone(s)`);
          if (mfResult.zones.length > 0) {
            const topZone = mfResult.zones[0];
            console.log(`    Top zone: $${topZone.price} [${topZone.role}] (${topZone.frames.join(',')} str=${topZone.strength})`);
          }
        } catch (err) {
          console.log(`  ${coin}: multi-frame FAILED — ${err.message}`);
        }
      }
    }
  }

  // Step 3: Scan each pair
  const candidates = [];
  console.log('\n─── Scanning Universe ───');

  for (const pairConfig of CONFIG.universe) {
    const { coin, interval, referenceFrame } = pairConfig;
    const label = `${coin}-${interval}`;
    console.log(`\n[${label}]${referenceFrame ? ` (gated by ${referenceFrame})` : ''}`);

    try {
      // Load candle data — need 100+ candles for structure detection
      // For 1d: 120 days; for 4h: 60 days (~360 candles); for 1h: 30 days
      const fetchDays = interval === '1d' ? 120 : interval === '4h' ? 60 : 30;
      const candles = await fetchCandles({ coin, interval, days: fetchDays });
      if (!candles || candles.length < 50) {
        console.log(`  SKIP: insufficient data (${candles?.length || 0} candles)`);
        continue;
      }

      // Detect structures
      const structures = detectStructures(candles);
      const activeTrendLines = getActiveTrendLines(structures.trendLines || []);

      // Get higher-frame structures if available (for multi-frame gating)
      const higherFrameStructures = referenceFrame && multiFrameCache[coin]
        ? multiFrameCache[coin].frames[referenceFrame]
        : null;
      const confluenceZones = referenceFrame && multiFrameCache[coin]
        ? multiFrameCache[coin].zones
        : [];

      // Scan triggers — only on the last 2 candles (current close + previous)
      const lastIndex = candles.length - 1;
      const signals = [];
      for (let i = Math.max(30, lastIndex - 1); i <= lastIndex; i++) {
        const sigs = scanTriggers({
          candles,
          index: i,
          trendLines: structures.trendLines || [],
          impulsos: structures.impulsos || [],
          opts: {},
        });
        signals.push(...sigs);
      }

      if (!signals || signals.length === 0) {
        console.log('  No signals detected');
        continue;
      }

      console.log(`  ${signals.length} raw signal(s) detected`);

      // Filter & evaluate each signal
      for (const signal of signals) {
        // ═══ v3.0: Per-trigger × per-frame × per-coin rules lookup ═══
        const frameRules = CONFIG.triggerRules[interval];
        if (!frameRules) {
          console.log(`  SKIP: ${signal.type} (no rules for frame ${interval})`);
          continue;
        }
        const triggerRule = frameRules[signal.type];
        if (!triggerRule) {
          console.log(`  BLOCKED: ${signal.type} (no rule defined for ${interval})`);
          continue;
        }
        // Check if this coin is blocked for this trigger
        if (triggerRule.blockedCoins && triggerRule.blockedCoins.includes(coin)) {
          console.log(`  BLOCKED: ${signal.type} (unprofitable on ${coin}-${interval})`);
          continue;
        }
        // Merge coin-specific overrides over defaults
        const coinOverride = triggerRule.coinOverrides?.[coin] || {};
        const rules = {
          minConvergence: coinOverride.minConvergence ?? triggerRule.minConvergence,
          allowShorts: coinOverride.allowShorts ?? triggerRule.allowShorts,
          allowLongs: coinOverride.allowLongs ?? triggerRule.allowLongs ?? true,
          atrFloorMult: coinOverride.atrFloorMult ?? triggerRule.atrFloorMult,
          minStopPct: coinOverride.minStopPct ?? triggerRule.minStopPct,
          rTarget: coinOverride.rTarget ?? triggerRule.rTarget,
          timeoutCandles: coinOverride.timeoutCandles ?? triggerRule.timeoutCandles,
        };

        // Direction filter
        if (signal.direction === 'short' && rules.allowShorts === false) {
          console.log(`  BLOCKED: ${signal.type} short on ${coin}-${interval} (longs only)`);
          continue;
        }
        if (signal.direction === 'long' && rules.allowLongs === false) {
          console.log(`  BLOCKED: ${signal.type} long on ${coin}-${interval} (shorts only)`);
          continue;
        }

        // === MULTI-FRAME GATE (§6 Rule 3: Higher frame ALWAYS has priority) ===
        let multiFrameModifier = 1.0;
        let multiFrameReason = '';

        if (CONFIG.multiFrame.enabled && referenceFrame && higherFrameStructures) {
          const gate = gateByHigherFrame(signal, higherFrameStructures, interval);

          if (!gate.allowed) {
            console.log(`  MF-BLOCKED: ${gate.reason}`);
            continue;
          }

          multiFrameModifier = gate.modifier;
          multiFrameReason = gate.reason;

          if (multiFrameModifier < CONFIG.multiFrame.minModifier) {
            console.log(`  MF-FILTERED: modifier ${multiFrameModifier} < ${CONFIG.multiFrame.minModifier} (${gate.reason})`);
            continue;
          }

          // Confluence zone boost
          const entryPrice = signal.entryPrice;
          const nearbyZones = confluenceZones.filter(z =>
            Math.abs(z.price - entryPrice) / entryPrice <= 0.02
          );
          if (nearbyZones.length > 0 && nearbyZones[0].frameCount >= 2) {
            multiFrameModifier = Math.min(2.0, multiFrameModifier + 0.3);
            multiFrameReason += ` | Confluence zone ($${nearbyZones[0].price}, ${nearbyZones[0].frames.join(',')})`;
          }

          console.log(`  MF-GATE: ${multiFrameModifier.toFixed(1)}x — ${multiFrameReason}`);
        }

        // Score convergence
        const convergence = scoreConvergence({
          signal,
          candles,
          structures,
          trendLines: activeTrendLines,
        });

        // Check per-trigger convergence minimum
        if (convergence.score < rules.minConvergence) {
          console.log(`  FILTERED: ${signal.type} convergence ${convergence.score} < ${rules.minConvergence} (${coin}-${interval} rule)`);
          continue;
        }

        // Regime gate evaluation
        const regimeEval = evaluateSignal(
          { direction: signal.direction, timeframe: interval },
          regime,
          { openLongsCount }
        );

        if (!regimeEval.allowed) {
          console.log(`  REGIME BLOCKED: ${regimeEval.reason}`);
          continue;
        }

        // Apply ATR stop floor per trigger rule
        const atr = calculateATR(candles, candles.length - 1);
        const effectiveStop = applyATRFloor(
          signal.entryPrice, signal.stopPrice, signal.direction,
          atr, interval, { atrFloorMult: rules.atrFloorMult, minStopPct: rules.minStopPct }
        );
        const atrFloorApplied = effectiveStop !== signal.stopPrice;
        if (atrFloorApplied) {
          console.log(`  ATR-FLOOR: stop ${signal.stopPrice.toFixed(4)} → ${effectiveStop.toFixed(4)} (atr=${rules.atrFloorMult}x/${rules.minStopPct}%)`);
        }

        // Risk sanity check after ATR floor
        const riskCheck = Math.abs(signal.entryPrice - effectiveStop) / signal.entryPrice;
        if (riskCheck > 0.15 || riskCheck < 0.003) {
          console.log(`  FILTERED: risk ${(riskCheck * 100).toFixed(1)}% outside bounds [0.3%-15%]`);
          continue;
        }

        // Calculate position sizing — apply BOTH regime and multi-frame modifiers
        // HARDCODED CAP: Never exceed CONFIG.sizingPct (10%) per risk rules
        const rawSizing = CONFIG.sizingPct * regimeEval.sizeModifier * multiFrameModifier;
        const effectiveSizing = Math.min(rawSizing, CONFIG.sizingPct);

        // Build candidate
        const candidate = {
          coin,
          interval,
          label,
          referenceFrame: referenceFrame || null,
          signal: {
            type: signal.type,
            direction: signal.direction,
            entryPrice: signal.entryPrice,
            stopPrice: effectiveStop,
            originalStop: signal.stopPrice,
            atrFloorApplied,
            quality: signal.quality,
          },
          convergence: {
            score: convergence.score,
            maxScore: convergence.maxScore,
            label: convergence.label,
            factors: convergence.factors,
          },
          multiFrame: {
            enabled: CONFIG.multiFrame.enabled && !!referenceFrame,
            modifier: multiFrameModifier,
            reason: multiFrameReason,
            higherFrameBias: higherFrameStructures?.currentBias || 'none',
            confluenceZones: confluenceZones.filter(z =>
              Math.abs(z.price - signal.entryPrice) / signal.entryPrice <= 0.03
            ).slice(0, 3),
          },
          regime: {
            regime: regime.regime,
            sizeModifier: regimeEval.sizeModifier,
            reason: regimeEval.reason,
            rulesApplied: regimeEval.rulesApplied,
          },
          sizing: {
            basePct: CONFIG.sizingPct,
            regimeModifier: regimeEval.sizeModifier,
            multiFrameModifier: multiFrameModifier,
            effectivePct: effectiveSizing,
          },
          rules: {
            minConvergence: rules.minConvergence,
            atrFloorMult: rules.atrFloorMult,
            minStopPct: rules.minStopPct,
            rTarget: rules.rTarget,
            timeoutCandles: rules.timeoutCandles,
            allowShorts: rules.allowShorts,
          },
          timestamp: new Date().toISOString(),
        };

        // Calculate R:R using per-trigger rTarget from grid search
        const risk = Math.abs(candidate.signal.entryPrice - candidate.signal.stopPrice);
        const target = candidate.signal.direction === 'long'
          ? candidate.signal.entryPrice + risk * rules.rTarget
          : candidate.signal.entryPrice - risk * rules.rTarget;
        candidate.signal.targetPrice = target;
        candidate.signal.riskPct = (risk / candidate.signal.entryPrice) * 100;
        candidate.signal.rrRatio = rules.rTarget;
        candidate.signal.atrAtEntry = atr;

        candidates.push(candidate);
        console.log(`  ✓ CANDIDATE: ${signal.direction.toUpperCase()} ${label} via ${signal.type}`);
        console.log(`    Entry: $${signal.entryPrice} | Stop: $${effectiveStop.toFixed(6)} | Target: $${target.toFixed(4)}`);
        console.log(`    Convergence: ${convergence.score}/${convergence.maxScore} (${convergence.label})`);
        console.log(`    Sizing: ${effectiveSizing.toFixed(1)}% (regime: ${regimeEval.sizeModifier}x, mf: ${multiFrameModifier.toFixed(1)}x)`);
      }
    } catch (err) {
      console.log(`  ERROR: ${err.message}`);
    }
  }

  // Sort candidates: highest convergence first, then by R:R ratio descending
  candidates.sort((a, b) => {
    if (b.convergence.score !== a.convergence.score) return b.convergence.score - a.convergence.score;
    return b.signal.rrRatio - a.signal.rrRatio;
  });

  // Limit to available slots
  const availableSlots = CONFIG.maxOpenPositions - state.openPositions.length;
  const selectedCandidates = candidates.slice(0, Math.max(0, availableSlots));

  // Summary
  console.log('\n─── Analyst Summary ───');
  console.log(`Total signals scanned: ${candidates.length + (candidates.length === 0 ? 0 : 0)}`);
  console.log(`Candidates passed all gates: ${candidates.length}`);
  console.log(`Open positions: ${state.openPositions.length}/${CONFIG.maxOpenPositions}`);
  console.log(`Available slots: ${availableSlots}`);
  console.log(`Selected for execution: ${selectedCandidates.length}`);

  if (selectedCandidates.length > 0) {
    console.log('\n─── Selected Candidates ───');
    selectedCandidates.forEach((c, i) => {
      console.log(`${i + 1}. ${c.signal.direction.toUpperCase()} ${c.label} (${c.signal.type}, rr=${c.rules.rTarget})`);
      console.log(`   Entry: $${c.signal.entryPrice} → Target: $${c.signal.targetPrice.toFixed(4)} | Stop: $${c.signal.stopPrice}`);
      console.log(`   Conv: ${c.convergence.score}/${c.convergence.maxScore} | Sizing: ${c.sizing.effectivePct.toFixed(1)}% | ATR: ${c.rules.atrFloorMult}x/${c.rules.minStopPct}% | TO: ${c.rules.timeoutCandles}c`);
    });
  }

  state.lastAnalyst = new Date().toISOString();
  state.lastCandidates = selectedCandidates;
  saveState(state);

  console.log('\n═══ ANALYST CYCLE COMPLETE ═══');
  return { regime, candidates: selectedCandidates, allCandidates: candidates };
}

// ─── OPERATOR CYCLE ─────────────────────────────────────────────────────────

/**
 * Operator cycle — run every 15 min while positions are open.
 *
 * For each open position:
 * 1. Fetch latest candle data
 * 2. Check if stop was hit
 * 3. Check if target was hit (partial exit)
 * 4. Update trailing stop
 * 5. Detect exhaustion
 */
export async function runOperator() {
  console.log('═══ FORTIS OPERATOR CYCLE ═══');
  console.log(`Time: ${new Date().toISOString()}\n`);

  const state = loadState();
  if (!state.initialized) {
    console.log('ERROR: Not initialized. Run --init first.');
    return { error: 'not_initialized' };
  }

  if (state.openPositions.length === 0) {
    console.log('No open positions. Operator idle.');
    state.lastOperator = new Date().toISOString();
    saveState(state);
    return { actions: [], positions: [] };
  }

  // Fresh regime for context
  const regime = await checkRegime();
  state.regime = regime;

  const actions = [];

  console.log(`Open positions: ${state.openPositions.length}`);
  console.log(`Regime: ${regime.regime} | BTC: $${regime.price}\n`);

  for (const position of state.openPositions) {
    const label = `${position.coin}-${position.interval}`;
    console.log(`[${label}] ${position.direction.toUpperCase()} @ $${position.entryPrice}`);

    try {
      // Fetch recent data for this pair
      // 4h needs more days than 1d for adequate structure detection
      const monitorDays = position.interval === '4h' ? 21 : position.interval === '1h' ? 7 : 7;
      const candles = await fetchCandles({
        coin: position.coin,
        interval: position.interval,
        days: monitorDays,
      });

      if (!candles || candles.length < 10) {
        console.log('  WARN: insufficient data for monitoring');
        continue;
      }

      const currentPrice = candles[candles.length - 1].close;
      const pnlPct = position.direction === 'long'
        ? ((currentPrice - position.entryPrice) / position.entryPrice) * 100
        : ((position.entryPrice - currentPrice) / position.entryPrice) * 100;

      console.log(`  Current: $${currentPrice} | PnL: ${pnlPct >= 0 ? '+' : ''}${pnlPct.toFixed(2)}%`);
      console.log(`  Stop: $${position.stopPrice} | Target: $${position.targetPrice}`);

      // Check stop hit
      const stopHit = position.direction === 'long'
        ? currentPrice <= position.stopPrice
        : currentPrice >= position.stopPrice;

      if (stopHit) {
        console.log(`  ⚠ STOP HIT at $${currentPrice}`);
        actions.push({
          type: 'stop_exit',
          position: label,
          direction: position.direction,
          entryPrice: position.entryPrice,
          exitPrice: position.stopPrice,
          pnlPct,
          reason: 'stop_hit',
        });
        position.status = 'stopped';
        continue;
      }

      // Check target hit (partial exit)
      const targetHit = position.direction === 'long'
        ? currentPrice >= position.targetPrice
        : currentPrice <= position.targetPrice;

      if (targetHit && !position.partialExited) {
        console.log(`  ✓ TARGET HIT — partial exit 50% at $${currentPrice}`);
        actions.push({
          type: 'partial_exit',
          position: label,
          direction: position.direction,
          exitPrice: currentPrice,
          exitPct: CONFIG.risk.partialExitAtTarget * 100,
          pnlPct,
          reason: 'target_hit',
        });
        position.partialExited = true;
        position.partialExitPrice = currentPrice;
        // Move stop to breakeven after partial
        position.stopPrice = position.entryPrice;
        console.log(`  Stop moved to breakeven: $${position.entryPrice}`);
      }

      // Trailing stop update via structure — ALWAYS, not just after partial exit
      // §14: "NUNCA usar trailing stop automático (porcentaje). Trail por estructura."
      // The stop moves to the latest confirmed checkpoint that improves the position.
      const structures = detectStructures(candles);
      const managed = managePosition(position, candles, structures);

      if (managed.newStop && managed.newStop !== position.stopPrice) {
        const improved = position.direction === 'long'
          ? managed.newStop > position.stopPrice
          : managed.newStop < position.stopPrice;

        if (improved) {
          const oldStop = position.stopPrice;
          position.stopPrice = managed.newStop;
          console.log(`  TRAIL: Stop moved $${oldStop} → $${managed.newStop} (${managed.reason || 'structure'})`);
          actions.push({
            type: 'trailing_stop_update',
            position: label,
            oldStop,
            newStop: managed.newStop,
            reason: managed.reason || 'checkpoint',
          });
        }
      }

      // Exhaustion detection
      const exhaustion = detectAgotamiento(candles, structures);
      if (exhaustion && exhaustion.detected) {
        console.log(`  ⚠ EXHAUSTION detected: ${exhaustion.reason}`);
        actions.push({
          type: 'exhaustion_alert',
          position: label,
          reason: exhaustion.reason,
          severity: exhaustion.severity,
        });
      }

    } catch (err) {
      console.log(`  ERROR: ${err.message}`);
    }
  }

  // Remove stopped/closed positions
  const stopped = state.openPositions.filter(p => p.status === 'stopped');
  for (const p of stopped) {
    state.closedTrades.push({
      ...p,
      exitTime: new Date().toISOString(),
      exitReason: 'stop_hit',
    });
  }
  state.openPositions = state.openPositions.filter(p => p.status !== 'stopped');

  state.lastOperator = new Date().toISOString();
  saveState(state);

  console.log(`\n─── Operator Summary ───`);
  console.log(`Actions taken: ${actions.length}`);
  console.log(`Positions still open: ${state.openPositions.length}`);
  console.log(`Positions stopped: ${stopped.length}`);
  console.log('═══ OPERATOR CYCLE COMPLETE ═══');

  return { actions, positions: state.openPositions };
}

// ─── MANAGER CYCLE ──────────────────────────────────────────────────────────

/**
 * Manager cycle — daily portfolio review.
 *
 * 1. Calculate total P&L
 * 2. Check drawdown against limits
 * 3. Validate risk rules
 * 4. Generate summary report
 */
export async function runManager(totalCapital = 20) {
  console.log('═══ FORTIS MANAGER CYCLE ═══');
  console.log(`Time: ${new Date().toISOString()}\n`);

  const state = loadState();
  if (!state.initialized) {
    console.log('ERROR: Not initialized. Run --init first.');
    return { error: 'not_initialized' };
  }

  const regime = await checkRegime();

  // Calculate portfolio metrics
  const closedPnL = state.closedTrades.reduce((sum, t) => {
    const pnl = t.direction === 'long'
      ? ((t.exitPrice || t.stopPrice) - t.entryPrice) / t.entryPrice
      : (t.entryPrice - (t.exitPrice || t.stopPrice)) / t.entryPrice;
    return sum + (pnl * t.sizingPct / 100 * totalCapital);
  }, 0);

  const totalTrades = state.closedTrades.length;
  const wins = state.closedTrades.filter(t => {
    const pnl = t.direction === 'long'
      ? (t.exitPrice || t.stopPrice) - t.entryPrice
      : t.entryPrice - (t.exitPrice || t.stopPrice);
    return pnl > 0;
  }).length;

  const winRate = totalTrades > 0 ? (wins / totalTrades * 100) : 0;
  const portfolioValue = totalCapital + closedPnL;
  const drawdownPct = ((totalCapital - portfolioValue) / totalCapital) * 100;

  // Risk check
  const riskAlerts = [];
  if (drawdownPct >= CONFIG.risk.maxPortfolioDrawdownPct) {
    riskAlerts.push(`🚨 CRITICAL: Portfolio drawdown ${drawdownPct.toFixed(1)}% >= ${CONFIG.risk.maxPortfolioDrawdownPct}% — ALL TRADING HALTED`);
  } else if (drawdownPct >= CONFIG.risk.maxPortfolioDrawdownPct * 0.7) {
    riskAlerts.push(`⚠ WARNING: Portfolio drawdown ${drawdownPct.toFixed(1)}% approaching limit (${CONFIG.risk.maxPortfolioDrawdownPct}%)`);
  }

  // Check position concentration
  const openCount = state.openPositions.length;
  if (openCount >= CONFIG.maxOpenPositions) {
    riskAlerts.push(`⚠ Max positions reached: ${openCount}/${CONFIG.maxOpenPositions}`);
  }

  const report = {
    timestamp: new Date().toISOString(),
    regime: {
      current: regime.regime,
      btcPrice: regime.price,
      priceSource: regime.priceSource,
      rsi: regime.rsi14,
      priceVsEma: regime.priceVsEma,
    },
    portfolio: {
      initialCapital: totalCapital,
      currentValue: portfolioValue,
      pnlUsd: closedPnL,
      pnlPct: (closedPnL / totalCapital) * 100,
      drawdownPct: Math.max(0, drawdownPct),
    },
    trades: {
      total: totalTrades,
      wins,
      losses: totalTrades - wins,
      winRate,
      openPositions: openCount,
    },
    riskAlerts,
    universe: CONFIG.universe.map(u => `${u.coin}-${u.interval}`),
    halted: drawdownPct >= CONFIG.risk.maxPortfolioDrawdownPct,
  };

  // Print report
  console.log('─── Portfolio Report ───');
  console.log(`Capital: $${portfolioValue.toFixed(2)} (${closedPnL >= 0 ? '+' : ''}$${closedPnL.toFixed(2)} | ${report.portfolio.pnlPct >= 0 ? '+' : ''}${report.portfolio.pnlPct.toFixed(1)}%)`);
  console.log(`Drawdown: ${report.portfolio.drawdownPct.toFixed(1)}% (limit: ${CONFIG.risk.maxPortfolioDrawdownPct}%)`);
  console.log(`Trades: ${totalTrades} (${wins}W/${totalTrades - wins}L, ${winRate.toFixed(0)}% WR)`);
  console.log(`Open: ${openCount}/${CONFIG.maxOpenPositions}`);

  console.log('\n─── Regime ───');
  console.log(`${regime.regime} | BTC $${regime.price} (${regime.priceSource}) | RSI ${regime.rsi14.toFixed(1)} | vs EMA: ${regime.priceVsEma.toFixed(1)}%`);

  if (riskAlerts.length > 0) {
    console.log('\n─── Risk Alerts ───');
    riskAlerts.forEach(a => console.log(a));
  }

  if (report.halted) {
    console.log('\n🚨🚨🚨 TRADING HALTED — DRAWDOWN LIMIT REACHED 🚨🚨🚨');
  }

  state.lastManager = new Date().toISOString();
  state.lastReport = report;
  saveState(state);

  console.log('\n═══ MANAGER CYCLE COMPLETE ═══');
  return report;
}

// ─── STATUS ─────────────────────────────────────────────────────────────────

export function getStatus() {
  const state = loadState();

  console.log('═══ FORTIS ORCHESTRATOR STATUS ═══\n');
  console.log(`Initialized: ${state.initialized}`);
  console.log(`Last init: ${state.lastInit || 'never'}`);
  console.log(`Last analyst: ${state.lastAnalyst || 'never'}`);
  console.log(`Last operator: ${state.lastOperator || 'never'}`);
  console.log(`Last manager: ${state.lastManager || 'never'}`);
  console.log(`Open positions: ${state.openPositions.length}`);
  console.log(`Closed trades: ${state.closedTrades.length}`);
  console.log(`Universe: ${state.universe.map(u => `${u.coin}-${u.interval}`).join(', ')}`);

  if (state.regime) {
    console.log(`\nRegime: ${state.regime.regime} | BTC: $${state.regime.price}`);
  }

  return state;
}

// ─── POSITION MANAGEMENT HELPERS ────────────────────────────────────────────

/**
 * Register a new position from an analyst candidate.
 * Call this after confirming execution (paper or real).
 */
export function openPosition(candidate, opts = {}) {
  const state = loadState();

  const position = {
    id: `${candidate.coin}-${Date.now()}`,
    coin: candidate.coin,
    interval: candidate.interval,
    direction: candidate.signal.direction,
    entryPrice: candidate.signal.entryPrice,
    stopPrice: candidate.signal.stopPrice,
    originalStop: candidate.signal.stopPrice,
    targetPrice: candidate.signal.targetPrice,
    triggerType: candidate.signal.type,
    convergenceScore: candidate.convergence.score,
    sizingPct: candidate.sizing.effectivePct,
    regime: candidate.regime.regime,
    openTime: new Date().toISOString(),
    status: 'open',
    partialExited: false,
    partialExitPrice: null,
    paper: opts.paper !== false, // Default to paper
  };

  state.openPositions.push(position);
  saveState(state);

  console.log(`Position opened: ${position.direction.toUpperCase()} ${position.coin} @ $${position.entryPrice} (${position.paper ? 'PAPER' : 'LIVE'})`);
  return position;
}

/**
 * Close a position manually.
 */
export function closePosition(positionId, exitPrice, reason = 'manual') {
  const state = loadState();
  const idx = state.openPositions.findIndex(p => p.id === positionId);

  if (idx === -1) {
    console.log(`Position ${positionId} not found`);
    return null;
  }

  const position = state.openPositions[idx];
  position.exitPrice = exitPrice;
  position.exitTime = new Date().toISOString();
  position.exitReason = reason;
  position.status = 'closed';

  const pnlPct = position.direction === 'long'
    ? ((exitPrice - position.entryPrice) / position.entryPrice) * 100
    : ((position.entryPrice - exitPrice) / position.entryPrice) * 100;
  position.pnlPct = pnlPct;

  state.closedTrades.push(position);
  state.openPositions.splice(idx, 1);
  saveState(state);

  console.log(`Position closed: ${position.coin} @ $${exitPrice} (${pnlPct >= 0 ? '+' : ''}${pnlPct.toFixed(2)}%) — ${reason}`);
  return position;
}

// ─── CLI ─────────────────────────────────────────────────────────────────────

async function main() {
  const args = process.argv.slice(2);

  if (args.includes('--init')) {
    const capital = parseFloat(args[args.indexOf('--capital') + 1]) || 20;
    await initialize(capital);
  } else if (args.includes('--analyst')) {
    await runAnalyst();
  } else if (args.includes('--operator')) {
    await runOperator();
  } else if (args.includes('--manager')) {
    const capital = parseFloat(args[args.indexOf('--capital') + 1]) || 20;
    await runManager(capital);
  } else if (args.includes('--status')) {
    getStatus();
  } else {
    console.log('Usage:');
    console.log('  node orchestrator.mjs --init [--capital N]    Initialize with fresh data');
    console.log('  node orchestrator.mjs --analyst               Run analyst cycle');
    console.log('  node orchestrator.mjs --operator              Run operator cycle');
    console.log('  node orchestrator.mjs --manager [--capital N] Run manager cycle');
    console.log('  node orchestrator.mjs --status                Show current state');
  }
}

// Run if called directly
if (process.argv[1] && process.argv[1].includes('orchestrator')) {
  main().catch(console.error);
}
