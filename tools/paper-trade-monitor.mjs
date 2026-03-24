/**
 * Fortis Paper Trade Monitor v2.0.0
 * Checks all open paper trades against current Hyperliquid prices.
 * Supports LONG and SHORT trades, multiple batches.
 *
 * Usage: node tools/fortis/paper-trade-monitor.mjs [--json] [--batch 2|3|all]
 *
 * CONFIDENTIAL — Fortis trading infrastructure
 */

const HL_API = 'https://api.hyperliquid.xyz/info';

// ─── Paper Trade Definitions ─────────────────────────────────────────────────

const PAPER_TRADES = [
  // ── Batch #2: ALL LONGS — CONCLUDED (10/10 failed, beat #140) ──
  { id: 1,  batch: 2, asset: 'SOL',  direction: 'long', entry: 88.56,   stop: 86.18,   target: 96.89,   interval: '4h', opened: '2026-03-22T03:49Z', concluded: true },
  { id: 2,  batch: 2, asset: 'SUI',  direction: 'long', entry: 0.9391,  stop: 0.9146,  target: 1.025,   interval: '4h', opened: '2026-03-22T03:49Z', concluded: true },
  { id: 3,  batch: 2, asset: 'ETH',  direction: 'long', entry: 2118,    stop: 2100.30, target: 2179.96, interval: '1h', opened: '2026-03-22T04:48Z', concluded: true },
  { id: 4,  batch: 2, asset: 'BTC',  direction: 'long', entry: 69228,   stop: 68835.10,target: 70603.16,interval: '1h', opened: '2026-03-22T04:48Z', concluded: true },
  { id: 5,  batch: 2, asset: 'LINK', direction: 'long', entry: 8.9047,  stop: 8.6913,  target: 9.6516, interval: '4h', opened: '2026-03-22T05:17Z', concluded: true },
  { id: 6,  batch: 2, asset: 'AVAX', direction: 'long', entry: 9.275,   stop: 9.0367,  target: 10.1092,interval: '4h', opened: '2026-03-22T05:17Z', concluded: true },
  { id: 7,  batch: 2, asset: 'DOGE', direction: 'long', entry: 0.0923,  stop: 0.0916,  target: 0.0946, interval: '1h', opened: '2026-03-22T05:17Z', concluded: true },
  { id: 8,  batch: 2, asset: 'ATOM', direction: 'long', entry: 1.7934,  stop: 1.7796,  target: 1.8416, interval: '1h', opened: '2026-03-22T05:32Z', concluded: true },
  { id: 9,  batch: 2, asset: 'UNI',  direction: 'long', entry: 3.506,   stop: 3.4232,  target: 3.7959, interval: '4h', opened: '2026-03-22T05:47Z', concluded: true },
  { id: 10, batch: 2, asset: 'AAVE', direction: 'long', entry: 109.16,  stop: 106.71,  target: 117.72, interval: '4h', opened: '2026-03-22T05:47Z', concluded: true },

  // ── Batch #3: SHORTS in BEARISH regime ──
  { id: 11, batch: 3, asset: 'SUI', direction: 'short', entry: 0.9134, stop: 0.952866, target: 0.775269, interval: '4h', opened: '2026-03-22T19:04Z', concluded: false },
];

// Validation windows per batch
const BATCH_WINDOWS = {
  2: new Date('2026-03-24T05:47:00Z'),  // 48h from first trade
  3: new Date('2026-03-24T19:04:00Z'),  // 48h from SUI SHORT
};

// ─── Price Fetcher ───────────────────────────────────────────────────────────

async function fetchAllMids() {
  const res = await fetch(HL_API, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ type: 'allMids' }),
  });
  if (!res.ok) throw new Error(`HL API error: ${res.status}`);
  return res.json();
}

// ─── Analysis ────────────────────────────────────────────────────────────────

function analyzeTrade(trade, currentPrice) {
  const { entry, stop, target, direction } = trade;
  const isShort = direction === 'short';

  // PnL: for shorts, profit when price goes DOWN
  const pnlPct = isShort
    ? ((entry - currentPrice) / entry) * 100
    : ((currentPrice - entry) / entry) * 100;

  // Risk: distance from entry to stop (always positive)
  const riskPct = isShort
    ? ((stop - entry) / entry) * 100
    : ((entry - stop) / entry) * 100;

  // Distance to stop as % of total risk range (100% = at entry, 0% = at stop)
  const stopDistance = isShort
    ? ((stop - currentPrice) / (stop - entry)) * 100
    : ((currentPrice - stop) / (entry - stop)) * 100;

  // Progress toward target as % of total reward range
  const targetProgress = isShort
    ? ((entry - currentPrice) / (entry - target)) * 100
    : ((currentPrice - entry) / (target - entry)) * 100;

  // Status logic (works for both directions)
  const stopped = isShort ? currentPrice >= stop : currentPrice <= stop;
  const targetHit = isShort ? currentPrice <= target : currentPrice >= target;

  let status = '✅';
  if (stopped) status = '🛑 STOPPED';
  else if (targetHit) status = '🎯 TARGET HIT';
  else if (stopDistance < 30) status = '⚠️ DANGER';
  else if (stopDistance < 50) status = '⚠️ WATCH';
  else if (pnlPct > 0) status = '🟢';

  return {
    ...trade,
    currentPrice,
    pnlPct: pnlPct.toFixed(2),
    riskPct: riskPct.toFixed(2),
    stopDistance: stopDistance.toFixed(0),
    targetProgress: Math.max(0, targetProgress).toFixed(0),
    status,
  };
}

// ─── Output ──────────────────────────────────────────────────────────────────

function formatBatch(results, batchNum) {
  const now = new Date();
  const window = BATCH_WINDOWS[batchNum];
  const hoursRemaining = window ? ((window - now) / 3600000).toFixed(1) : '?';
  const concluded = results[0]?.concluded;

  const dir = results[0]?.direction === 'short' ? 'SHORT' : 'LONG';
  const label = concluded ? `BATCH #${batchNum} [CONCLUDED]` : `BATCH #${batchNum} — ${dir}`;

  console.log(`\n━━━ ${label} ━━━`);
  if (!concluded) {
    console.log(`⏰ 48h window: ${hoursRemaining}h remaining (ends ${window?.toISOString() || '?'})`);
  }

  const stopped = results.filter(r => r.status === '🛑 STOPPED');
  const targets = results.filter(r => r.status === '🎯 TARGET HIT');
  const dangers = results.filter(r => r.status.includes('DANGER'));

  if (stopped.length) console.log(`🛑 STOPS HIT: ${stopped.map(s => s.asset).join(', ')}`);
  if (targets.length) console.log(`🎯 TARGETS HIT: ${targets.map(t => t.asset).join(', ')}`);
  if (dangers.length) console.log(`⚠️ DANGER ZONE: ${dangers.map(d => d.asset).join(', ')}`);

  console.log('\n' + '─'.repeat(100));
  console.log(
    '#'.padEnd(4) +
    'Dir'.padEnd(6) +
    'Asset'.padEnd(7) +
    'Entry'.padEnd(12) +
    'Current'.padEnd(12) +
    'Stop'.padEnd(12) +
    'Target'.padEnd(12) +
    'PnL%'.padEnd(8) +
    'StopDist'.padEnd(9) +
    'TgtProg'.padEnd(8) +
    'Status'
  );
  console.log('─'.repeat(100));

  for (const r of results) {
    const dirIcon = r.direction === 'short' ? '🔻' : '🔺';
    console.log(
      String(r.id).padEnd(4) +
      dirIcon.padEnd(4) + '  ' +
      r.asset.padEnd(7) +
      String(r.entry).padEnd(12) +
      String(r.currentPrice).padEnd(12) +
      String(r.stop).padEnd(12) +
      String(r.target).padEnd(12) +
      (r.pnlPct + '%').padEnd(8) +
      (r.stopDistance + '%').padEnd(9) +
      (r.targetProgress + '%').padEnd(8) +
      r.status
    );
  }
  console.log('─'.repeat(100));

  const pnls = results.map(r => parseFloat(r.pnlPct));
  const avgPnl = (pnls.reduce((a, b) => a + b, 0) / pnls.length).toFixed(2);
  const winners = pnls.filter(p => p > 0).length;
  const losers = pnls.filter(p => p < 0).length;

  console.log(`📈 Avg PnL: ${avgPnl}% | Winners: ${winners} | Losers: ${losers} | Stopped: ${stopped.length} | Targets: ${targets.length}`);
}

// ─── Main ────────────────────────────────────────────────────────────────────

async function main() {
  const jsonMode = process.argv.includes('--json');
  const batchArg = process.argv.find((a, i) => process.argv[i - 1] === '--batch');
  const batchFilter = batchArg === 'all' ? null : batchArg ? parseInt(batchArg) : null;

  // Default: show active batches only (not concluded)
  const showConcluded = batchArg === 'all' || (batchFilter && batchFilter === 2);

  try {
    const mids = await fetchAllMids();

    let trades = PAPER_TRADES;
    if (batchFilter && batchFilter !== 'all') {
      trades = trades.filter(t => t.batch === batchFilter);
    } else if (!showConcluded) {
      trades = trades.filter(t => !t.concluded);
    }

    const results = trades.map(trade => {
      const price = parseFloat(mids[trade.asset]);
      if (!price) {
        console.error(`⚠️ No price for ${trade.asset}`);
        return analyzeTrade(trade, trade.entry);
      }
      return analyzeTrade(trade, price);
    });

    if (jsonMode) {
      console.log(JSON.stringify(results, null, 2));
    } else {
      const now = new Date();
      console.log(`\n📊 FORTIS PAPER TRADE MONITOR v2.0 — ${now.toISOString()}`);

      // Group by batch
      const batches = {};
      for (const r of results) {
        if (!batches[r.batch]) batches[r.batch] = [];
        batches[r.batch].push(r);
      }

      for (const [batchNum, batchResults] of Object.entries(batches)) {
        formatBatch(batchResults, parseInt(batchNum));
      }
    }

    const alerts = results.filter(r => r.status.includes('STOPPED') || r.status.includes('DANGER'));
    process.exit(alerts.length > 0 ? 1 : 0);
  } catch (err) {
    console.error('❌ Monitor error:', err.message);
    process.exit(2);
  }
}

main();
