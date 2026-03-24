/**
 * Batch Health Monitor v0.2.0
 * Tracks paper/live trade batches and invalidates when stop rate exceeds threshold.
 *
 * Rules:
 * 1. If ≥30% of a batch hits stops within 24h of first trade → INVALIDATED
 * 2. Critical Mass: If ≥50% of batch is within 1% of stop loss → EARLY TERMINATION
 *    (prevents waiting for stops to actually trigger in cascading failures)
 *
 * v0.2.0 changes (beat #139):
 * - Changed threshold from >30% to ≥30% (3/10 should trigger, not just >3/10)
 * - Added Critical Mass clause (≥50% within 1% of stop → terminate early)
 * - Added checkCriticalMass() method
 *
 * Derived from paper trade batch #1 findings (beats #138-#139):
 * - 3/10 stopped in <14h = 30% → threshold triggered
 * - 4 more within 0.5% of stops = effective ~70% failure
 * - Regime-gate v3 would have blocked all 10
 * - Qwen3.5-Plus analysis: market leaders (BTC/ETH) fell first, alts followed beta
 * - All assets fully correlated → diversification provided zero hedge
 *
 * CONFIDENTIAL — Fortis trading infrastructure
 */

const batches = new Map();

const INVALIDATION_THRESHOLD = 0.30; // ≥30% stop rate (changed from >30% in v0.2.0)
const CRITICAL_MASS_THRESHOLD = 0.50; // ≥50% within 1% of stop → early kill
const CRITICAL_MASS_PROXIMITY_PCT = 1.0; // 1% distance from stop = "critical"
const WINDOW_MS = 86400000; // 24 hours

class BatchState {
  constructor(id, metadata = {}) {
    this.id = id;
    this.metadata = metadata; // e.g. { signalType, regime, direction }
    this.trades = new Map();
    this.firstTradeTime = null;
    this.invalidated = false;
    this.invalidationReason = null;
    this.invalidatedAt = null;
  }

  addTrade(tradeId, tradeData) {
    const now = Date.now();
    if (!this.firstTradeTime) this.firstTradeTime = now;
    this.trades.set(tradeId, { ...tradeData, status: 'active', addedAt: now });
  }

  markStopped(tradeId) {
    const trade = this.trades.get(tradeId);
    if (trade) trade.status = 'stopped';
  }

  markClosed(tradeId) {
    const trade = this.trades.get(tradeId);
    if (trade) trade.status = 'closed';
  }

  getStats() {
    let active = 0, stopped = 0, closed = 0;
    for (const t of this.trades.values()) {
      if (t.status === 'stopped') stopped++;
      else if (t.status === 'closed') closed++;
      else active++;
    }
    const total = this.trades.size;
    return {
      total, active, stopped, closed,
      stopRate: total > 0 ? stopped / total : 0,
      elapsedMs: this.firstTradeTime ? Date.now() - this.firstTradeTime : 0,
    };
  }

  checkInvalidation() {
    if (this.invalidated) return true;
    const stats = this.getStats();
    if (stats.elapsedMs < WINDOW_MS && stats.stopRate >= INVALIDATION_THRESHOLD) {
      this.invalidated = true;
      this.invalidatedAt = new Date().toISOString();
      this.invalidationReason = `${(stats.stopRate * 100).toFixed(0)}% stopped (${stats.stopped}/${stats.total}) within ${(stats.elapsedMs / 3600000).toFixed(1)}h`;
      return true;
    }
    return false;
  }

  /**
   * Critical Mass check: if ≥50% of active trades are within 1% of stop,
   * the batch should be terminated early (don't wait for cascade).
   * @param {Object} proximityData - { tradeId: distanceToStopPct, ... }
   * @returns {{ critical: boolean, criticalCount: number, activeCount: number, criticalPct: number }}
   */
  checkCriticalMass(proximityData) {
    let activeCount = 0, criticalCount = 0;
    for (const [id, trade] of this.trades.entries()) {
      if (trade.status !== 'active') continue;
      activeCount++;
      const dist = proximityData[id];
      if (dist !== undefined && dist <= CRITICAL_MASS_PROXIMITY_PCT) {
        criticalCount++;
      }
    }
    const criticalPct = activeCount > 0 ? criticalCount / activeCount : 0;
    const critical = criticalPct >= CRITICAL_MASS_THRESHOLD;
    if (critical && !this.invalidated) {
      this.invalidated = true;
      this.invalidatedAt = new Date().toISOString();
      this.invalidationReason = `Critical Mass: ${criticalCount}/${activeCount} active trades (${(criticalPct * 100).toFixed(0)}%) within ${CRITICAL_MASS_PROXIMITY_PCT}% of stop`;
    }
    return { critical, criticalCount, activeCount, criticalPct: +(criticalPct * 100).toFixed(0) };
  }
}

/**
 * Register a new trade in a batch.
 * @param {string} batchId
 * @param {{ id: string, [key: string]: any }} trade
 * @param {Object} [metadata] - Batch metadata (only used on first trade)
 * @returns {{ invalidated: boolean, reason?: string }}
 */
export function registerTrade(batchId, trade, metadata) {
  if (!batches.has(batchId)) {
    batches.set(batchId, new BatchState(batchId, metadata));
  }
  const batch = batches.get(batchId);
  batch.addTrade(trade.id, trade);
  const inv = batch.checkInvalidation();
  return inv ? { invalidated: true, reason: batch.invalidationReason } : { invalidated: false };
}

/**
 * Report a stop loss hit.
 * @param {string} batchId
 * @param {string} tradeId
 * @returns {{ invalidated: boolean, reason?: string, stats: Object }}
 */
export function reportStop(batchId, tradeId) {
  const batch = batches.get(batchId);
  if (!batch) throw new Error(`Batch ${batchId} not found`);
  batch.markStopped(tradeId);
  batch.checkInvalidation();
  return {
    invalidated: batch.invalidated,
    reason: batch.invalidationReason,
    stats: batch.getStats(),
  };
}

/**
 * Check Critical Mass — call with current proximity data to detect imminent cascade.
 * @param {string} batchId
 * @param {Object} proximityData - { tradeId: distanceToStopPct, ... }
 * @returns {{ critical: boolean, criticalCount: number, activeCount: number, criticalPct: number, invalidated: boolean }}
 */
export function checkCriticalMass(batchId, proximityData) {
  const batch = batches.get(batchId);
  if (!batch) throw new Error(`Batch ${batchId} not found`);
  const result = batch.checkCriticalMass(proximityData);
  return { ...result, invalidated: batch.invalidated, reason: batch.invalidationReason };
}

/**
 * Report a trade closed (target hit or manual close).
 */
export function reportClose(batchId, tradeId) {
  const batch = batches.get(batchId);
  if (!batch) throw new Error(`Batch ${batchId} not found`);
  batch.markClosed(tradeId);
  return { stats: batch.getStats() };
}

/**
 * Get batch health summary.
 * @param {string} batchId
 * @returns {Object|null}
 */
export function getBatchHealth(batchId) {
  const batch = batches.get(batchId);
  if (!batch) return null;
  const stats = batch.getStats();
  return {
    batchId,
    valid: !batch.invalidated,
    invalidated: batch.invalidated,
    invalidationReason: batch.invalidationReason,
    invalidatedAt: batch.invalidatedAt,
    metadata: batch.metadata,
    stats,
    elapsedHours: +(stats.elapsedMs / 3600000).toFixed(1),
    stopRatePct: +(stats.stopRate * 100).toFixed(0),
  };
}

/**
 * Check if batch is still valid for new entries.
 * @param {string} batchId
 * @returns {boolean}
 */
export function isBatchValid(batchId) {
  const batch = batches.get(batchId);
  if (!batch) return false;
  batch.checkInvalidation();
  return !batch.invalidated;
}

/**
 * List all tracked batches with their health status.
 * @returns {Array<Object>}
 */
export function listBatches() {
  return [...batches.keys()].map(id => getBatchHealth(id));
}
