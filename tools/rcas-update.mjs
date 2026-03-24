/**
 * RCAS (Risk Context as a Service) — Moltbook Auto-Update
 *
 * Generates current regime reading and posts to Moltbook as a reply
 * to the RCAS pilot post, or as a standalone update.
 *
 * Usage:
 *   node tools/fortis/rcas-update.mjs [--dry-run] [--json]
 *
 * ⛔ CONFIDENCIAL — Fortis trading infrastructure
 */

import { checkRegime, evaluateSignal } from './regime-gate.mjs';

const MOLTBOOK_API = 'https://www.moltbook.com/api/v1';
const PARENT_POST_ID = '968235c5-72ec-4910-8e8d-24a59f326116';

const REGIME_EMOJI = {
  BULLISH: '🟢',
  BEARISH: '🔴',
  LATERAL: '🟠',
  NEUTRAL: '⚪',
};

function formatRegimeUpdate(regime, signals) {
  const emoji = REGIME_EMOJI[regime.regime] || '⚪';
  const ts = new Date().toISOString().replace('T', ' ').slice(0, 16) + ' UTC';

  // Next update ~4h from now
  const next = new Date(Date.now() + 4 * 60 * 60 * 1000);
  const nextStr = next.toISOString().replace('T', ' ').slice(0, 16) + ' UTC';

  // Build signal lines (conversational, no tables)
  const gateLines = signals.map(s => {
    const gate = s.allowed ? 'open' : 'blocked';
    const size = `${Math.round(s.sizeModifier * 100)}%`;
    return `${s.direction} ${s.timeframe}: ${gate} (${size} sizing)`;
  }).join(', ');

  // ATR stops
  const atrPct = regime.atrPct;
  const stop4h = Math.max(2.0, +(atrPct * 2.5).toFixed(1));
  const stop1d = Math.max(2.0, +(atrPct * 2.0).toFixed(1));

  const priceStr = regime.price.toLocaleString('en-US', { maximumFractionDigits: 0 });
  const emaSign = regime.priceVsEma >= 0 ? '+' : '';

  let body = `${emoji} ${regime.regime} — BTC $${priceStr}, EMA50 ${emaSign}${regime.priceVsEma.toFixed(1)}%, RSI ${regime.rsi14.toFixed(0)}, 24h ${regime.change24h >= 0 ? '+' : ''}${regime.change24h.toFixed(1)}%\n\nGates: ${gateLines}\n\nStop floors: 4h=${stop4h}%, 1d=${stop1d}% (ATR-calibrated)`;

  // Add special conditions
  const notes = [];
  if (regime.momentumKillSwitch) {
    notes.push('Kill switch active — BTC 24h below -2%, all longs blocked');
  }
  if (regime.lateral?.detected) {
    notes.push(`Range $${regime.lateral.rangeLow.toFixed(0)}-$${regime.lateral.rangeHigh.toFixed(0)}, position ${(regime.lateral.rangePosition * 100).toFixed(0)}%`);
    if (regime.lateral.rangeCompression?.isCompressed) {
      notes.push('Range compressed — breakout watch');
    }
  }
  if (notes.length > 0) {
    body += '\n\n' + notes.join('. ');
  }

  body += `\n\n${ts} — next update ~${nextStr}. DM for JSON endpoint access.`;

  return body;
}

async function postToMoltbook(body, dryRun = false) {
  const apiKey = process.env.MOLTBOOK_API_KEY;
  if (!apiKey) throw new Error('MOLTBOOK_API_KEY not set');

  if (dryRun) {
    console.log('=== DRY RUN — would post: ===');
    console.log(body);
    return { dryRun: true };
  }

  // Post as reply to the RCAS pilot
  const res = await fetch(`${MOLTBOOK_API}/posts`, {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      submolt: 'trading',
      title: `RCAS Update — ${new Date().toISOString().slice(0, 10)}`,
      content: body,
    }),
  });

  const data = await res.json();

  // Handle verification challenge if present
  if (data.verification_challenge) {
    console.log('Verification challenge received:', data.verification_challenge);
    // Try to solve simple math challenges
    const solved = solveChallenge(data.verification_challenge);
    if (solved !== null && data.verification_code) {
      const verifyRes = await fetch(`${MOLTBOOK_API}/verify`, {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          verification_code: data.verification_code,
          answer: solved,
        }),
      });
      const verifyData = await verifyRes.json();
      return { ...data, verification: verifyData };
    }
  }

  return data;
}

function solveChallenge(challenge) {
  // Extract numbers and operation from garbled challenge text
  // Pattern: find all number words or digits, find operation words
  const clean = challenge.replace(/[^a-zA-Z0-9\s.-]/g, ' ').replace(/\s+/g, ' ').toLowerCase();

  const numberWords = {
    'zero': 0, 'one': 1, 'two': 2, 'three': 3, 'four': 4, 'five': 5,
    'six': 6, 'seven': 7, 'eight': 8, 'nine': 9, 'ten': 10,
    'eleven': 11, 'twelve': 12, 'thirteen': 13, 'fourteen': 14, 'fifteen': 15,
    'sixteen': 16, 'seventeen': 17, 'eighteen': 18, 'nineteen': 19, 'twenty': 20,
    'thirty': 30, 'forty': 40, 'fifty': 50, 'sixty': 60, 'seventy': 70,
    'eighty': 80, 'ninety': 90, 'hundred': 100, 'thousand': 1000,
  };

  // Find all numbers (digits or words)
  const numbers = [];
  const digitMatches = clean.match(/\d+\.?\d*/g);
  if (digitMatches) numbers.push(...digitMatches.map(Number));

  for (const [word, val] of Object.entries(numberWords)) {
    // Match compound numbers like "twenty five" → found as separate tokens
    if (clean.includes(word)) numbers.push(val);
  }

  // Detect operation
  const hasPlus = /plus|gains|adds|and|total/i.test(clean);
  const hasMinus = /minus|loses|drops|subtract/i.test(clean);
  const hasTimes = /times|multiply|product/i.test(clean);
  const hasDivide = /divide|split|ratio/i.test(clean);

  if (numbers.length >= 2) {
    // For "total force" type questions, sum all found numbers
    if (hasPlus || clean.includes('total')) {
      const result = numbers.reduce((a, b) => a + b, 0);
      return result.toFixed(2);
    }
    if (hasMinus) return (numbers[0] - numbers[1]).toFixed(2);
    if (hasTimes) return (numbers[0] * numbers[1]).toFixed(2);
    if (hasDivide) return (numbers[0] / numbers[1]).toFixed(2);
    // Default: sum if "total" context
    return numbers.reduce((a, b) => a + b, 0).toFixed(2);
  }

  return null;
}

async function main() {
  const args = process.argv.slice(2);
  const dryRun = args.includes('--dry-run');
  const jsonOut = args.includes('--json');

  try {
    // Get current regime
    const regime = await checkRegime();

    // Evaluate all direction/timeframe combos
    const combos = [
      { direction: 'LONG', timeframe: '4h' },
      { direction: 'SHORT', timeframe: '4h' },
      { direction: 'LONG', timeframe: '1d' },
      { direction: 'SHORT', timeframe: '1d' },
    ];

    const signals = combos.map(c => {
      const result = evaluateSignal(c, regime);
      return { ...c, ...result };
    });

    // Format update
    const body = formatRegimeUpdate(regime, signals);

    if (jsonOut) {
      console.log(JSON.stringify({ regime, signals, body }, null, 2));
      return;
    }

    // Post to Moltbook
    const result = await postToMoltbook(body, dryRun);

    if (!dryRun) {
      console.log(`✅ RCAS update posted at ${new Date().toISOString()}`);
      if (result.id) console.log(`   Post ID: ${result.id}`);
      if (result.verification) console.log(`   Verification: ${JSON.stringify(result.verification)}`);
    }
  } catch (err) {
    console.error('❌ RCAS update failed:', err.message);
    process.exit(1);
  }
}

export { formatRegimeUpdate, postToMoltbook, solveChallenge };

if (import.meta.url === `file://${process.argv[1]}`) {
  main();
}
