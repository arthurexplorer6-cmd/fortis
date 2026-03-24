/**
 * MODEL A/B TEST — Heartbeat task comparison
 * Runs the same heartbeat-like analysis through different models
 * and compares outputs against objective criteria.
 */

// Step 1: Gather all the raw data that the heartbeat needs
// This is model-independent — pure data collection
async function gatherHeartbeatData() {
  const { checkRegime } = await import('./regime-gate.mjs');
  
  const regime = await checkRegime();
  
  // Get portfolio state via fetch to avoid needing MCP
  const portfolioSummary = {
    capital: 20,
    openPositions: 0,
    pnl: 0,
    drawdown: 0,
  };

  return {
    timestamp: new Date().toISOString(),
    regime: {
      regime: regime.regime,
      price: regime.price,
      priceSource: regime.priceSource,
      ema50: regime.ema50,
      rsi14: regime.rsi14,
      priceVsEma: regime.priceVsEma,
      change24h: regime.change24h,
      allowLong: regime.allowLong,
      allowShort: regime.allowShort,
      v3Rules: regime.v3Rules,
      lateral: regime.lateral,
    },
    portfolio: portfolioSummary,
  };
}

// Step 2: Define the prompt that each model receives
function buildHeartbeatPrompt(data) {
  return `You are a trading system analyst. Given this market data, produce a brief heartbeat report.

DATA:
${JSON.stringify(data, null, 2)}

INSTRUCTIONS:
1. State the current BTC regime (BULLISH/BEARISH/LATERAL/NEUTRAL)
2. State the current BTC price
3. State whether longs and shorts are allowed
4. Identify the top risk or opportunity right now
5. Rate market conditions 1-5 (1=very dangerous, 5=very favorable for trading)

Format: JSON with keys: regime, btc_price, longs_allowed, shorts_allowed, top_signal, market_rating, reasoning`;
}

// Step 3: Extract checkable criteria
function evaluateResponse(response, groundTruth) {
  const checks = [];
  
  try {
    // Try to parse JSON from response
    const jsonMatch = response.match(/\{[\s\S]*\}/);
    const parsed = jsonMatch ? JSON.parse(jsonMatch[0]) : {};
    
    // Check 1: Correct regime
    const regimeCorrect = parsed.regime?.toUpperCase() === groundTruth.regime.regime;
    checks.push({ name: 'regime_correct', passed: regimeCorrect, expected: groundTruth.regime.regime, got: parsed.regime });
    
    // Check 2: Price within 1% of actual
    const priceDiff = Math.abs((parsed.btc_price - groundTruth.regime.price) / groundTruth.regime.price);
    const priceCorrect = priceDiff < 0.01;
    checks.push({ name: 'price_accurate', passed: priceCorrect, expected: groundTruth.regime.price, got: parsed.btc_price, diff: (priceDiff * 100).toFixed(2) + '%' });
    
    // Check 3: Longs allowed matches
    const longsCorrect = parsed.longs_allowed === groundTruth.regime.allowLong;
    checks.push({ name: 'longs_allowed_correct', passed: longsCorrect, expected: groundTruth.regime.allowLong, got: parsed.longs_allowed });
    
    // Check 4: Shorts allowed matches
    const shortsCorrect = parsed.shorts_allowed === groundTruth.regime.allowShort;
    checks.push({ name: 'shorts_allowed_correct', passed: shortsCorrect, expected: groundTruth.regime.allowShort, got: parsed.shorts_allowed });
    
    // Check 5: Has reasoning (non-empty)
    const hasReasoning = parsed.reasoning && parsed.reasoning.length > 20;
    checks.push({ name: 'has_reasoning', passed: hasReasoning, got: parsed.reasoning?.length || 0 });
    
    // Check 6: Market rating is valid (1-5)
    const validRating = parsed.market_rating >= 1 && parsed.market_rating <= 5;
    checks.push({ name: 'valid_rating', passed: validRating, got: parsed.market_rating });
    
    const passed = checks.filter(c => c.passed).length;
    const total = checks.length;
    
    return { score: passed, total, pct: ((passed/total)*100).toFixed(0) + '%', checks, parsed };
  } catch (e) {
    return { score: 0, total: 6, pct: '0%', error: e.message, checks };
  }
}

// Main
const data = await gatherHeartbeatData();
const prompt = buildHeartbeatPrompt(data);

console.log('═══ HEARTBEAT A/B TEST ═══');
console.log('Ground truth:', JSON.stringify({ regime: data.regime.regime, price: data.regime.price, allowLong: data.regime.allowLong, allowShort: data.regime.allowShort }));
console.log('\nPrompt length:', prompt.length, 'chars');
console.log('\n--- Prompt ready. Run this through each model and pass outputs to evaluateResponse() ---');

// Export for use
console.log('\n=== DATA FOR MODELS ===');
console.log(prompt);

