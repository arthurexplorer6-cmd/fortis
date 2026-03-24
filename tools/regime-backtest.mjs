/**
 * Regime Gate Historical Analysis v1.0.0
 *
 * Fetches BTC 4H data, calculates EMA50 + RSI14 at every candle,
 * and quantifies how often each regime occurs.
 *
 * This tells us: what % of Fortis long entries would the regime gate block?
 *
 * ⛔ CONFIDENCIAL — Fortis trading infrastructure
 */

const HL_API = 'https://api.hyperliquid.xyz/info';

// ─── Configuration ──────────────────────────────────────────────────────────

const CONFIG = {
  coin: 'BTC',
  interval: '4h',
  emaPeriod: 50,
  rsiPeriod: 14,
};

// ─── Data Fetching (paginated) ──────────────────────────────────────────────

async function fetchAllCandles() {
  const now = Date.now();
  // ~208 days of 4h data = ~1248 candles
  const daysBack = 200;
  const start = now - daysBack * 24 * 3600 * 1000;

  let allCandles = [];
  let currentStart = start;

  while (currentStart < now) {
    const res = await fetch(HL_API, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        type: 'candleSnapshot',
        req: {
          coin: CONFIG.coin,
          interval: CONFIG.interval,
          startTime: currentStart,
          endTime: now,
        },
      }),
    });

    if (!res.ok) throw new Error(`HL API error: ${res.status}`);
    const raw = await res.json();

    if (!raw.length) break;
    allCandles.push(...raw);

    const lastTime = raw[raw.length - 1].t;
    if (lastTime <= currentStart) break;
    currentStart = lastTime + 1;

    if (raw.length < 500) break; // Last page
  }

  // Deduplicate by timestamp
  const seen = new Set();
  return allCandles.filter(c => {
    if (seen.has(c.t)) return false;
    seen.add(c.t);
    return true;
  }).sort((a, b) => a.t - b.t);
}

// ─── Indicators ─────────────────────────────────────────────────────────────

function calculateEMA(closes, period) {
  if (closes.length < period) return [];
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
  const result = new Array(period).fill(null);
  let avgGain = 0, avgLoss = 0;

  for (let i = 1; i <= period; i++) {
    const delta = closes[i] - closes[i - 1];
    if (delta > 0) avgGain += delta;
    else avgLoss += Math.abs(delta);
  }
  avgGain /= period;
  avgLoss /= period;

  result.push(avgLoss === 0 ? 100 : 100 - 100 / (1 + avgGain / avgLoss));

  for (let i = period + 1; i < closes.length; i++) {
    const delta = closes[i] - closes[i - 1];
    avgGain = (avgGain * (period - 1) + (delta > 0 ? delta : 0)) / period;
    avgLoss = (avgLoss * (period - 1) + (delta < 0 ? Math.abs(delta) : 0)) / period;
    result.push(avgLoss === 0 ? 100 : 100 - 100 / (1 + avgGain / avgLoss));
  }

  return result;
}

// ─── Main ───────────────────────────────────────────────────────────────────

async function main() {
  console.log('Fetching BTC 4H historical data...');
  const candles = await fetchAllCandles();
  console.log(`Got ${candles.length} candles (${Math.round(candles.length * 4 / 24)} days)`);

  const closes = candles.map(c => parseFloat(c.c));
  const ema50 = calculateEMA(closes, CONFIG.emaPeriod);
  const rsi14 = calculateRSI(closes, CONFIG.rsiPeriod);

  // Classify each candle
  let bullish = 0, bearish = 0, neutral = 0, total = 0;
  const monthly = {};

  for (let i = CONFIG.emaPeriod; i < candles.length; i++) {
    if (ema50[i] === null || rsi14[i] === null) continue;

    const price = closes[i];
    const emaVal = ema50[i];
    const rsiVal = rsi14[i];
    const aboveEma = price > emaVal;
    const rsiAbove50 = rsiVal > 50;

    let regime;
    if (aboveEma && rsiAbove50) { regime = 'BULLISH'; bullish++; }
    else if (!aboveEma && !rsiAbove50) { regime = 'BEARISH'; bearish++; }
    else { regime = 'NEUTRAL'; neutral++; }

    total++;

    // Monthly breakdown
    const date = new Date(candles[i].t);
    const monthKey = `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, '0')}`;
    if (!monthly[monthKey]) monthly[monthKey] = { bullish: 0, bearish: 0, neutral: 0, total: 0 };
    monthly[monthKey][regime.toLowerCase()]++;
    monthly[monthKey].total++;
  }

  console.log('\n═══ REGIME DISTRIBUTION (BTC 4H) ═══');
  console.log(`Total candles analyzed: ${total}`);
  console.log(`BULLISH: ${bullish} (${(bullish/total*100).toFixed(1)}%) — longs OK`);
  console.log(`BEARISH: ${bearish} (${(bearish/total*100).toFixed(1)}%) — longs BLOCKED`);
  console.log(`NEUTRAL: ${neutral} (${(neutral/total*100).toFixed(1)}%) — both allowed with caution`);

  console.log('\n═══ MONTHLY BREAKDOWN ═══');
  for (const [month, data] of Object.entries(monthly).sort()) {
    const b = (data.bullish / data.total * 100).toFixed(0);
    const br = (data.bearish / data.total * 100).toFixed(0);
    const n = (data.neutral / data.total * 100).toFixed(0);
    console.log(`${month}: BULL ${b}% | BEAR ${br}% | NEUT ${n}% (${data.total} candles)`);
  }

  // Filter impact estimate
  console.log('\n═══ FILTER IMPACT ═══');
  console.log(`If Fortis entries are uniformly distributed:`);
  console.log(`  ${(bearish/total*100).toFixed(1)}% of long entries would be BLOCKED`);
  console.log(`  ${((bullish+neutral)/total*100).toFixed(1)}% of long entries would PASS`);
  console.log(`\nGiven that losing trades concentrate in bearish regimes,`);
  console.log(`the actual win-rate improvement should be MUCH higher than ${(bearish/total*100).toFixed(1)}%.`);

  // Current regime
  const lastIdx = candles.length - 1;
  const lastPrice = closes[lastIdx];
  const lastEma = ema50[lastIdx];
  const lastRsi = rsi14[lastIdx];
  const emaGap = ((lastPrice - lastEma) / lastEma * 100).toFixed(2);

  console.log('\n═══ CURRENT REGIME ═══');
  console.log(`BTC: $${lastPrice.toFixed(0)} | EMA50: $${lastEma.toFixed(0)} (${emaGap}%) | RSI: ${lastRsi.toFixed(1)}`);
  console.log(`Regime: ${lastPrice > lastEma && lastRsi > 50 ? 'BULLISH' : (!lastPrice > lastEma && lastRsi < 50 ? 'BEARISH' : 'BEARISH')}`);

  // Output JSON for further analysis
  if (process.argv.includes('--json')) {
    console.log(JSON.stringify({
      total, bullish, bearish, neutral,
      pctBullish: (bullish/total*100).toFixed(1),
      pctBearish: (bearish/total*100).toFixed(1),
      pctNeutral: (neutral/total*100).toFixed(1),
      monthly,
      current: { price: lastPrice, ema50: lastEma, rsi: lastRsi, emaGap },
    }, null, 2));
  }
}

main().catch(err => { console.error('Error:', err.message); process.exit(1); });
