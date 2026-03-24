/**
 * Fortis Data Fetcher v0.1.0
 * Fetches historical OHLCV candle data from Hyperliquid API
 *
 * Supports: BTC, ETH, SOL, HYPE, ZEC, TAO, SUI perps
 * Intervals: 15m, 1h, 4h, 1d, 1w
 * Pagination: auto-pages through 5000-candle API limit
 *
 * CONFIDENTIAL — Fortis backtesting infrastructure
 */

const HL_API = 'https://api.hyperliquid.xyz/info';
const MAX_CANDLES_PER_REQUEST = 5000;

// Interval → milliseconds
const INTERVAL_MS = {
  '15m': 15 * 60 * 1000,
  '1h':  60 * 60 * 1000,
  '4h':  4 * 60 * 60 * 1000,
  '1d':  24 * 60 * 60 * 1000,
  '1w':  7 * 24 * 60 * 60 * 1000,
};

/**
 * Fetch a single page of candles from Hyperliquid
 * @param {string} coin - Asset symbol (e.g., "BTC", "ETH")
 * @param {string} interval - Candle interval
 * @param {number} startTime - Start time in ms
 * @param {number} endTime - End time in ms
 * @returns {Promise<Array>} Raw candle data
 */
async function fetchPage(coin, interval, startTime, endTime) {
  const body = {
    type: 'candleSnapshot',
    req: { coin, interval, startTime, endTime },
  };

  const res = await fetch(HL_API, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });

  if (!res.ok) {
    throw new Error(`Hyperliquid API error: ${res.status} ${res.statusText}`);
  }

  return res.json();
}

/**
 * Parse raw Hyperliquid candle to standard OHLCV format
 */
function parseCandle(raw) {
  return {
    timestamp: raw.t,
    open: parseFloat(raw.o),
    high: parseFloat(raw.h),
    low: parseFloat(raw.l),
    close: parseFloat(raw.c),
    volume: parseFloat(raw.v),
  };
}

/**
 * Fetch historical OHLCV data with automatic pagination
 * @param {Object} opts
 * @param {string} opts.coin - Asset symbol
 * @param {string} opts.interval - Candle interval (15m, 1h, 4h, 1d, 1w)
 * @param {number} [opts.days=365] - Days of history to fetch
 * @param {number} [opts.endTime] - End timestamp (ms), defaults to now
 * @param {Function} [opts.onPage] - Callback per page: (pageNum, candleCount)
 * @returns {Promise<Array<{timestamp,open,high,low,close,volume}>>}
 */
export async function fetchCandles({ coin, interval, days = 365, endTime = null, onPage = null }) {
  if (!INTERVAL_MS[interval]) {
    throw new Error(`Unsupported interval: ${interval}. Use: ${Object.keys(INTERVAL_MS).join(', ')}`);
  }

  const end = endTime || Date.now();
  const start = end - (days * 24 * 60 * 60 * 1000);
  const intervalMs = INTERVAL_MS[interval];
  const allCandles = [];
  let currentStart = start;
  let pageNum = 0;

  while (currentStart < end) {
    pageNum++;
    const pageEnd = Math.min(
      currentStart + (MAX_CANDLES_PER_REQUEST * intervalMs),
      end
    );

    try {
      const raw = await fetchPage(coin, interval, currentStart, pageEnd);

      if (!Array.isArray(raw) || raw.length === 0) {
        break;
      }

      const candles = raw.map(parseCandle);
      allCandles.push(...candles);

      if (onPage) onPage(pageNum, candles.length);

      // Move past last candle to avoid duplicates
      const lastTimestamp = candles[candles.length - 1].timestamp;
      currentStart = lastTimestamp + intervalMs;

      // If we got fewer than expected, check if API actually covered the window.
      // Hyperliquid has a soft limit on time windows — for 1h candles it returns
      // ~1200 candles max per request even if we asked for 5000. Only break if
      // the last candle timestamp is past our target end, or if we truly got nothing useful.
      if (raw.length < MAX_CANDLES_PER_REQUEST * 0.9) {
        // If we still haven't reached the end of our overall range, keep paginating
        if (currentStart < end) {
          await new Promise(r => setTimeout(r, 200));
          continue;
        }
        break;
      }

      // Rate limiting: be respectful
      await new Promise(r => setTimeout(r, 200));
    } catch (err) {
      console.error(`Page ${pageNum} failed for ${coin} ${interval}: ${err.message}`);
      break;
    }
  }

  // Deduplicate by timestamp
  const seen = new Set();
  const deduped = allCandles.filter(c => {
    if (seen.has(c.timestamp)) return false;
    seen.add(c.timestamp);
    return true;
  });

  // Sort chronologically
  deduped.sort((a, b) => a.timestamp - b.timestamp);

  return deduped;
}

/**
 * Fetch data for multiple coins and intervals
 * @param {Object} opts
 * @param {string[]} opts.coins - List of coins
 * @param {string[]} opts.intervals - List of intervals
 * @param {number} opts.days - Days of history
 * @returns {Promise<Object>} { "BTC-1h": [...candles], ... }
 */
export async function fetchMultiple({ coins, intervals, days = 365 }) {
  const results = {};

  for (const coin of coins) {
    for (const interval of intervals) {
      const key = `${coin}-${interval}`;
      console.log(`Fetching ${key} (${days}d)...`);

      try {
        const candles = await fetchCandles({
          coin,
          interval,
          days,
          onPage: (p, n) => console.log(`  page ${p}: ${n} candles`),
        });

        results[key] = candles;
        console.log(`  ✓ ${key}: ${candles.length} candles`);

        // Rate limit between requests
        await new Promise(r => setTimeout(r, 500));
      } catch (err) {
        console.error(`  ✗ ${key}: ${err.message}`);
        results[key] = [];
      }
    }
  }

  return results;
}

/**
 * Save candle data to JSON file
 */
export async function saveToFile(data, filepath) {
  const { writeFile, mkdir } = await import('node:fs/promises');
  const { dirname } = await import('node:path');

  await mkdir(dirname(filepath), { recursive: true });
  await writeFile(filepath, JSON.stringify(data, null, 2));
  console.log(`Saved to ${filepath}`);
}

/**
 * Load candle data from JSON file
 */
export async function loadFromFile(filepath) {
  const { readFile } = await import('node:fs/promises');
  const raw = await readFile(filepath, 'utf-8');
  return JSON.parse(raw);
}

/**
 * Incremental append: Load existing data, fetch only new candles, merge & save.
 * Avoids re-downloading the entire history every time.
 * @param {string} coin
 * @param {string} interval
 * @param {string} filepath - Where to load/save
 * @param {number} [days=365] - Max days of history (only fetches gap)
 * @returns {Promise<Array>} Full merged candle array
 */
export async function fetchIncremental(coin, interval, filepath, days = 365) {
  let existing = [];
  try {
    existing = await loadFromFile(filepath);
  } catch {}

  if (existing.length > 0) {
    // Find the last candle timestamp and fetch from there
    const lastTs = existing[existing.length - 1].timestamp;
    const intervalMs = INTERVAL_MS[interval];
    const startFrom = lastTs + intervalMs; // Next candle after last saved
    const now = Date.now();

    if (startFrom >= now - intervalMs) {
      // Already up to date
      return existing;
    }

    const gapDays = Math.ceil((now - startFrom) / (24 * 60 * 60 * 1000)) + 1;
    console.log(`  ${coin}-${interval}: ${existing.length} cached, fetching ${gapDays}d gap...`);

    const newCandles = await fetchCandles({
      coin, interval, days: gapDays,
      endTime: now,
    });

    // Filter to only candles AFTER our last saved
    const fresh = newCandles.filter(c => c.timestamp > lastTs);
    if (fresh.length === 0) return existing;

    const merged = [...existing, ...fresh];
    // Deduplicate
    const seen = new Set();
    const deduped = merged.filter(c => {
      if (seen.has(c.timestamp)) return false;
      seen.add(c.timestamp);
      return true;
    }).sort((a, b) => a.timestamp - b.timestamp);

    // Trim to max days
    const cutoff = now - (days * 24 * 60 * 60 * 1000);
    const trimmed = deduped.filter(c => c.timestamp >= cutoff);

    await saveToFile(trimmed, filepath);
    console.log(`  ${coin}-${interval}: +${fresh.length} new → ${trimmed.length} total`);
    return trimmed;
  } else {
    // No existing data — full fetch
    console.log(`  ${coin}-${interval}: no cache, full fetch (${days}d)...`);
    const candles = await fetchCandles({ coin, interval, days });
    if (candles.length > 0) {
      await saveToFile(candles, filepath);
    }
    console.log(`  ${coin}-${interval}: ${candles.length} candles saved`);
    return candles;
  }
}

// ─── CLI ─────────────────────────────────────────────────────────────────────

const FORTIS_COINS = ['BTC', 'ETH', 'SOL', 'HYPE', 'ZEC', 'TAO', 'SUI'];
const FORTIS_INTERVALS = ['15m', '1h', '4h', '1d', '1w'];

if (process.argv[1] && process.argv[1].endsWith('data-fetcher.mjs')) {
  const coin = process.argv[2] || 'BTC';
  const interval = process.argv[3] || '1h';
  const days = parseInt(process.argv[4] || '30', 10);

  if (process.argv[2] === '--all') {
    // Fetch all Fortis pairs
    console.log('Fetching ALL Fortis pairs...');
    console.log(`Coins: ${FORTIS_COINS.join(', ')}`);
    console.log(`Intervals: ${FORTIS_INTERVALS.join(', ')}`);
    console.log(`Days: ${days}`);
    console.log('');

    const data = await fetchMultiple({
      coins: FORTIS_COINS,
      intervals: FORTIS_INTERVALS,
      days,
    });

    // Save each pair separately
    for (const [key, candles] of Object.entries(data)) {
      if (candles.length > 0) {
        await saveToFile(candles, `data/fortis/${key}.json`);
      }
    }

    // Summary
    console.log('\n=== Summary ===');
    for (const [key, candles] of Object.entries(data)) {
      console.log(`${key}: ${candles.length} candles`);
    }
  } else {
    console.log(`Fetching ${coin} ${interval} (${days}d)...`);
    const candles = await fetchCandles({
      coin,
      interval,
      days,
      onPage: (p, n) => console.log(`  page ${p}: ${n} candles`),
    });

    console.log(`\nTotal: ${candles.length} candles`);
    if (candles.length > 0) {
      console.log(`First: ${new Date(candles[0].timestamp).toISOString()}`);
      console.log(`Last:  ${new Date(candles[candles.length - 1].timestamp).toISOString()}`);
      console.log(`Price range: $${Math.min(...candles.map(c => c.low)).toFixed(2)} - $${Math.max(...candles.map(c => c.high)).toFixed(2)}`);

      await saveToFile(candles, `data/fortis/${coin}-${interval}.json`);
    }
  }
}
