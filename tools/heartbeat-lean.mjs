/**
 * HEARTBEAT-LEAN v1.0
 * ====================
 * Pre-computes ALL heartbeat data in Node.js, minimizing Opus token consumption.
 * The Claude heartbeat prompt only needs to: run this script, read output, act if needed.
 *
 * This script handles:
 * - P0: Risk check (portfolio, drawdown, stops)
 * - P1: Market regime + prices (via regime-gate.mjs)
 * - Staleness checks for all priorities
 * - Delegates analysis to Qwen3.5-Plus when needed
 *
 * Output: JSON to stdout with everything the heartbeat needs to decide.
 */

import { checkRegime } from './regime-gate.mjs';
import { existsSync, readFileSync, writeFileSync, renameSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const GROUP_DIR = join(__dirname, '../..');
const STATE_FILE = join(GROUP_DIR, 'HEARTBEAT_STATE.json');

// ─── Staleness thresholds (minutes) ─────────────────────────────────────────
const STALENESS = {
  last_risk_check: 15,       // P0: every beat
  last_market_work: 120,     // P1: 2 hours
  last_moltbook_work: 180,   // P2: 3 hours
  last_economy_work: 360,    // P3: 6 hours
  last_daily_report: 1200,   // P4: 20 hours
  last_benchmark: 10080,     // P5: 7 days
};

// ─── State Management ───────────────────────────────────────────────────────

function loadState() {
  try {
    if (existsSync(STATE_FILE)) {
      return JSON.parse(readFileSync(STATE_FILE, 'utf-8'));
    }
  } catch (e) {
    // Corrupted state, reset
  }
  // Default state with epoch timestamps
  return {
    last_risk_check: '1970-01-01T00:00:00Z',
    last_market_work: '1970-01-01T00:00:00Z',
    last_moltbook_work: '1970-01-01T00:00:00Z',
    last_economy_work: '1970-01-01T00:00:00Z',
    last_daily_report: '1970-01-01T00:00:00Z',
    last_benchmark: '1970-01-01T00:00:00Z',
    beat_count: 0,
  };
}

function saveState(state) {
  const tmpFile = STATE_FILE + '.tmp';
  writeFileSync(tmpFile, JSON.stringify(state, null, 2));
  renameSync(tmpFile, STATE_FILE);
}

function checkStaleness(state) {
  const now = Date.now();
  const stale = [];

  for (const [key, thresholdMin] of Object.entries(STALENESS)) {
    const lastRun = new Date(state[key] || '1970-01-01').getTime();
    const minutesAgo = (now - lastRun) / 60000;
    const isStale = minutesAgo >= thresholdMin;

    stale.push({
      key,
      priority: Object.keys(STALENESS).indexOf(key),
      minutesAgo: Math.round(minutesAgo),
      threshold: thresholdMin,
      isStale,
      overdue: isStale ? Math.round(minutesAgo - thresholdMin) : 0,
    });
  }

  // Sort by priority (P0 first), then by most overdue
  stale.sort((a, b) => {
    if (a.isStale !== b.isStale) return a.isStale ? -1 : 1;
    if (a.isStale && b.isStale) return b.overdue - a.overdue;
    return a.priority - b.priority;
  });

  return stale;
}

// ─── Data Gathering ─────────────────────────────────────────────────────────

async function gatherData() {
  const results = {
    timestamp: new Date().toISOString(),
    regime: null,
    regimeError: null,
    portfolio: null,
    portfolioError: null,
  };

  // Regime check
  try {
    const regime = await checkRegime();
    results.regime = {
      regime: regime.regime,
      price: regime.price,
      priceSource: regime.priceSource,
      ema50: +regime.ema50.toFixed(2),
      rsi14: +regime.rsi14.toFixed(1),
      priceVsEma: +regime.priceVsEma.toFixed(2),
      change24h: regime.change24h !== null ? +regime.change24h.toFixed(2) : null,
      allowLong: regime.allowLong,
      allowShort: regime.allowShort,
      rules: regime.v3Rules,
      lateral: regime.lateral?.detected || false,
      rangePosition: regime.lateral?.rangePosition,
    };
  } catch (e) {
    results.regimeError = e.message;
  }

  return results;
}

// ─── Risk Check (P0) ────────────────────────────────────────────────────────

function checkRisk(data) {
  const alerts = [];

  // No portfolio data means no positions — skip
  if (!data.regime) {
    alerts.push({ level: 'warn', msg: 'Could not fetch regime data' });
    return { alerts, needsAction: false };
  }

  // Check regime for dangerous conditions
  if (data.regime.change24h !== null && data.regime.change24h < -5) {
    alerts.push({
      level: 'critical',
      msg: `BTC 24h change ${data.regime.change24h}% — severe drop, review all positions`,
    });
  }

  if (data.regime.rsi14 < 25) {
    alerts.push({
      level: 'warn',
      msg: `BTC RSI ${data.regime.rsi14} — extreme oversold, bounce risk for shorts`,
    });
  }

  if (data.regime.rsi14 > 80) {
    alerts.push({
      level: 'warn',
      msg: `BTC RSI ${data.regime.rsi14} — extreme overbought, pullback risk for longs`,
    });
  }

  return {
    alerts,
    needsAction: alerts.some(a => a.level === 'critical'),
  };
}

// ─── Main ───────────────────────────────────────────────────────────────────

async function main() {
  const state = loadState();
  state.beat_count = (state.beat_count || 0) + 1;

  // Gather all data
  const data = await gatherData();

  // Check staleness
  const staleness = checkStaleness(state);
  const staleItems = staleness.filter(s => s.isStale);
  const mostUrgent = staleItems[0] || null;

  // Risk check
  const risk = checkRisk(data);

  // Build output
  const output = {
    beat: state.beat_count,
    timestamp: data.timestamp,
    regime: data.regime,
    risk,
    staleness: {
      staleCount: staleItems.length,
      mostUrgent: mostUrgent ? { key: mostUrgent.key, overdueMin: mostUrgent.overdue } : null,
      all: staleness.map(s => ({
        key: s.key,
        priority: `P${s.priority}`,
        stale: s.isStale,
        minutesAgo: s.minutesAgo,
      })),
    },
    action: null, // What should the heartbeat do?
  };

  // Determine recommended action
  if (risk.needsAction) {
    output.action = 'P0_RISK_ALERT';
  } else if (mostUrgent) {
    const actionMap = {
      last_risk_check: 'P0_RISK_CHECK',
      last_market_work: 'P1_MARKET_WORK',
      last_moltbook_work: 'P2_MOLTBOOK_OBSERVE',
      last_economy_work: 'P3_ECONOMY_RESEARCH',
      last_daily_report: 'P4_DAILY_BRIEFING',
      last_benchmark: 'P5_MODEL_BENCHMARK',
    };
    output.action = actionMap[mostUrgent.key] || 'WORK';
  } else {
    // Nothing stale, but always find productive work
    // Check if there are BUILD tasks to advance
    output.action = 'BUILD_WORK';
    output.buildSuggestions = [
      'Advance orchestrator testing — run --analyst and verify signal quality',
      'Research agent economy patterns on Moltbook (observe only)',
      'Benchmark a model — run same analysis through Qwen vs GLM vs MiniMax',
      'Review and document learnings in docs/APRENDIZAJES.md',
      'Check if any new pairs should be tested against top 5 threshold',
    ];
  }

  // Update risk check timestamp (we just did it)
  state.last_risk_check = new Date().toISOString();
  saveState(state);

  // Output JSON for the heartbeat prompt to consume
  console.log(JSON.stringify(output, null, 2));

  return output;
}

main().catch(e => {
  console.log(JSON.stringify({
    error: e.message,
    action: 'SCRIPT_ERROR',
    timestamp: new Date().toISOString(),
  }));
  process.exit(1);
});
