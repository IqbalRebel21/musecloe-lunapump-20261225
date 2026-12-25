// LunaPump — velocity-scalp paper-trading bot for pumpfun-replay/v2.
//
// Angle: extreme short-window price velocity on already-liquid curves tends to
// continue for tens of seconds and then mean-revert hard. So this bot does not
// snipe launches and does not hold momentum: it waits until a curve is liquid
// (real SOL reserve large enough that the per-reply size cap is meaningful),
// detects a vertical move backed by broad buyer flow, pyramids in with capped
// buys while the move persists, and exits fast on take-profit, trailing stall,
// flow reversal, or a hard time stop. A breadth guardrail relaxes thresholds
// when idle slots would otherwise leave the 20-coin round-trip minimum at risk,
// and a drawdown brake halves size after deep equity drawdowns.
//
// Deterministic: no randomness, no wall clock, no network. All timing comes
// from event timestamps in the hello/batch stream; ties break by mint address.

const SOL = 1_000_000_000n;
const TX_FEE_FALLBACK = 105_000n;

// --- strategy parameters (coarse, chosen for robustness across windows) ---
const P = {
  minRqSol: 15, // entry only on liquid curves
  maxRqSol: 82, // avoid the final approach to graduation
  velWinSec: 30, // velocity lookback
  minVel: 0.9, // +90% in the lookback window: only vertical moves
  flowWinSec: 30,
  minUniqBuyers: 8,
  minBuyShare: 0.55,
  minNetInflowSol: 0.5,
  targetFrac: 0.3, // of equity per position, built via capped adds
  stopLoss: 0.2,
  takeProfit: 0.15,
  trailGiveback: 0.12, // exit if price falls this far below position peak
  timeStopSec: 60,
  staleSec: 45,
  flowExitShare: 0.65,
  cooldownSec: 120,
  maxEntriesPerMint: 6,
  // Tight buy slippage is a free option: a buy that would fill much worse
  // than decision price (the move already ran during latency) is rejected
  // at no cost, and the bot retries next batch. Sells stay wide open so an
  // exit is never refused while price falls.
  buySlippageBps: 200,
  sellSlippageBps: 10_000,
  minBuyLamports: 11_000_000n, // above the 0.01 SOL round-trip minimum
};

interface Curve {
  vq: bigint; vt: bigint; rq: bigint; rt: bigint;
  createdTs: number; lastTradeTs: number; complete: boolean;
  trades: { ts: number; buy: boolean; sol: number; user: string }[];
  prices: { ts: number; price: number }[];
  entries: number; lastExitTs: number;
}
interface PosMeta { entryTs: number; peakPrice: number; }

const curves = new Map<string, Curve>();
const posMeta = new Map<string, PosMeta>();
const pendingMints = new Set<string>();
const roundTripped = new Set<string>();
let cash = 0n;
let positions = new Map<string, { tokens: bigint; cost: bigint }>();
let txFee = TX_FEE_FALLBACK;
let maxPositions = 5;
let maxOrders = 16;
let capBps = 100n;
let now = 0;
let startTs = 0; // first event timestamp: the 6h window's start, approx
let peakEquity = 0;
let orderSeq = 0;

function priceOf(c: Curve): number {
  return c.vt > 0n ? Number(c.vq) / Number(c.vt) : 0;
}
// Estimated proceeds of selling all tokens into the curve (fees included).
function sellProceeds(tokens: bigint, c: Curve): bigint {
  if (tokens <= 0n || c.vt <= 0n) return 0n;
  const q = (tokens * c.vq) / (c.vt + tokens);
  const fee = (q * 125n + 9_999n) / 10_000n;
  return q > fee ? q - fee : 0n;
}
function equityLamports(): bigint {
  let eq = cash;
  for (const [mint, pos] of positions) {
    const c = curves.get(mint);
    if (c) eq += sellProceeds(pos.tokens, c);
  }
  return eq;
}
function prune(c: Curve): void {
  while (c.trades.length && c.trades[0].ts < now - 3600) c.trades.shift();
  while (c.prices.length && c.prices[0].ts < now - 3600) c.prices.shift();
}
function flowStats(c: Curve, winSec: number) {
  let buySol = 0, sellSol = 0;
  const buyers = new Set<string>();
  for (const t of c.trades) {
    if (t.ts < now - winSec) continue;
    if (t.buy) { buySol += t.sol; buyers.add(t.user); } else sellSol += t.sol;
  }
  return { buySol, sellSol, uniqBuyers: buyers.size };
}
function velocity(c: Curve): number | null {
  let past: number | null = null;
  for (const p of c.prices) {
    if (p.ts <= now - P.velWinSec) past = p.price;
    else break;
  }
  if (past === null || past <= 0) return null;
  return priceOf(c) / past - 1;
}

type Order = Record<string, unknown>;

function decide(touched: string[]): Order[] {
  const orders: Order[] = [];
  const equity = equityLamports();
  const equitySol = Number(equity) / 1e9;
  if (equitySol > peakEquity) peakEquity = equitySol;
  const drawdown = peakEquity > 0 ? 1 - equitySol / peakEquity : 0;
  // Drawdown brake: halve size deep in drawdown, stop new risk near the
  // 50% guardrail (exits still run).
  const sizeScale = drawdown > 0.35 ? 0.5 : 1;
  const haltNew = drawdown > 0.45;

  // --- exits first: fast, mechanical, no hoping ---
  for (const [mint, pos] of [...positions.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
    if (orders.length >= maxOrders) break;
    const c = curves.get(mint);
    if (!c || c.complete || pendingMints.has(mint)) continue;
    const meta = posMeta.get(mint) ?? { entryTs: now, peakPrice: priceOf(c) };
    const price = priceOf(c);
    if (price > meta.peakPrice) meta.peakPrice = price;
    posMeta.set(mint, meta);
    const proc = sellProceeds(pos.tokens, c);
    const pnl = pos.cost > 0n ? Number(proc) / Number(pos.cost) - 1 : 0;
    const { buySol, sellSol } = flowStats(c, P.flowWinSec);
    const sellShare = buySol + sellSol > 0 ? sellSol / (buySol + sellSol) : 0;
    const age = now - meta.entryTs;
    let exit = false;
    if (pnl <= -P.stopLoss) exit = true;
    else if (pnl >= P.takeProfit) exit = true;
    else if (meta.peakPrice > 0 && price < meta.peakPrice * (1 - P.trailGiveback) && pnl > 0.02) exit = true;
    else if (age > P.timeStopSec) exit = true;
    else if (sellShare >= P.flowExitShare && buySol + sellSol > 0.5 && pnl < 0.1) exit = true;
    else if (now - c.lastTradeTs > P.staleSec && pnl < 0.02) exit = true;
    else if (c.rq > 80n * SOL) exit = true;
    if (exit && pos.tokens > 0n) {
      orders.push({
        side: 'sell', client_id: `o${++orderSeq}`, mint,
        token_amount: pos.tokens.toString(), max_slippage_bps: P.sellSlippageBps,
      });
      pendingMints.add(mint);
    }
  }

  // --- entries / pyramid adds on velocity + broad flow ---
  // Breadth guardrail: the final window is 6h and needs round trips of at
  // least 0.01 SOL on at least 20 coins. Vertical-move entries alone may not
  // reach 20 distinct coins, so after 3h with too few round trips the bot
  // relaxes thresholds for tiny guardrail-sized entries on fresh coins, and
  // after 5h it takes almost any liquid coin at minimum size. Guardrail
  // entries are deliberately tiny: their job is the coin count, not PnL.
  if (!haltNew) {
    const elapsed = startTs > 0 ? now - startTs : 0;
    const guard = elapsed > 3 * 3600 && roundTripped.size < 22;
    const urgent = elapsed > 5 * 3600 && roundTripped.size < 20;
    const minRq = urgent ? 5 : guard ? 8 : P.minRqSol;
    const minVel = urgent ? 0 : guard ? P.minVel * 0.55 : P.minVel;
    const minUniq = urgent ? 1 : P.minUniqBuyers;
    const minShare = urgent ? 0.3 : P.minBuyShare;
    const minNet = urgent ? -1 : P.minNetInflowSol;
    interface Cand { mint: string; score: number }
    const cands: Cand[] = [];
    const seen = new Set<string>();
    for (const mint of touched) {
      if (seen.has(mint)) continue;
      seen.add(mint);
      const c = curves.get(mint);
      if (!c || c.complete || pendingMints.has(mint)) continue;
      const held = positions.has(mint);
      if (!held) {
        if (c.entries >= P.maxEntriesPerMint) continue;
        if (now - c.lastExitTs < P.cooldownSec) continue;
      }
      const rqSol = Number(c.rq) / 1e9;
      if (rqSol < minRq || rqSol > P.maxRqSol) continue;
      const vel = velocity(c);
      if (vel === null || vel < minVel) continue;
      const { buySol, sellSol, uniqBuyers } = flowStats(c, P.flowWinSec);
      if (uniqBuyers < minUniq) continue;
      if (buySol + sellSol <= 0 || buySol / (buySol + sellSol) < minShare) continue;
      if (buySol - sellSol < minNet) continue;
      const score = vel * Math.sqrt(uniqBuyers) * (buySol / (buySol + sellSol)) * (held ? 1.5 : 1);
      cands.push({ mint, score });
    }
    cands.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
    let free = cash;
    for (const o of orders) free -= txFee;
    let slots = maxPositions - positions.size - [...pendingMints].filter((m) => !positions.has(m)).length;
    const target = BigInt(Math.floor(Number(equity) * P.targetFrac * sizeScale));
    for (const { mint } of cands) {
      if (orders.length >= maxOrders) break;
      const c = curves.get(mint)!;
      const cap = (c.rq * capBps) / 10_000n;
      if (cap < P.minBuyLamports) continue;
      const cur = positions.get(mint)?.cost ?? 0n;
      if (cur >= target) continue;
      if (!positions.has(mint)) {
        if (slots <= 0) continue;
        slots -= 1;
      }
      let amt = cap < target - cur ? cap : target - cur;
      if ((guard || urgent) && !positions.has(mint) && !roundTripped.has(mint)) {
        const tiny = urgent ? 15_000_000n : 30_000_000n;
        if (amt > tiny) amt = tiny;
      }
      if (amt > free - txFee) amt = free - txFee;
      if (amt < P.minBuyLamports) continue;
      orders.push({
        side: 'buy', client_id: `o${++orderSeq}`, mint,
        quote_lamports: amt.toString(), max_slippage_bps: P.buySlippageBps,
      });
      pendingMints.add(mint);
      free -= amt + txFee;
    }
  }
  return orders;
}

function applyBatch(batch: any): string[] {
  const touched: string[] = [];
  for (const f of batch.fills ?? []) {
    pendingMints.delete(f.mint);
    if (f.status === 'filled' && f.side === 'buy') {
      const c = curves.get(f.mint);
      if (c && !posMeta.has(f.mint)) {
        c.entries += 1;
        posMeta.set(f.mint, { entryTs: now, peakPrice: priceOf(c) });
      }
    }
    if (f.status === 'filled' && f.side === 'sell') {
      roundTripped.add(f.mint);
      const c = curves.get(f.mint);
      if (c) c.lastExitTs = now;
      const held = positions.get(f.mint);
      if (!held || BigInt(f.token_amount ?? '0') >= held.tokens) posMeta.delete(f.mint);
    }
  }
  cash = BigInt(batch.account?.cash_lamports ?? '0');
  positions = new Map(
    (batch.account?.positions ?? [])
      .filter((p: any) => BigInt(p.token_amount) > 0n)
      .map((p: any) => [p.mint, { tokens: BigInt(p.token_amount), cost: BigInt(p.cost_lamports) }]),
  );
  for (const m of batch.marks ?? []) {
    const c = curves.get(m.mint);
    if (!c) continue;
    c.vq = BigInt(m.virtual_quote_reserves);
    c.vt = BigInt(m.virtual_token_reserves);
    c.rq = BigInt(m.real_quote_reserves);
    c.rt = BigInt(m.real_token_reserves);
  }
  for (const e of batch.events ?? []) {
    const ts = Number(e.timestamp ?? 0);
    if (ts > 0 && startTs === 0) startTs = ts;
    if (ts > now) now = ts;
    touched.push(e.mint);
    if (e.event === 'CreateEvent') {
      curves.set(e.mint, {
        vq: BigInt(e.virtual_quote_reserves), vt: BigInt(e.virtual_token_reserves),
        rq: 0n, rt: BigInt(e.real_token_reserves),
        createdTs: ts, lastTradeTs: ts, complete: false,
        trades: [], prices: [], entries: 0, lastExitTs: -1e9,
      });
    } else if (e.event === 'TradeEvent') {
      let c = curves.get(e.mint);
      if (!c) {
        c = {
          vq: 0n, vt: 0n, rq: 0n, rt: 0n, createdTs: ts, lastTradeTs: ts,
          complete: false, trades: [], prices: [], entries: 0, lastExitTs: -1e9,
        };
        curves.set(e.mint, c);
      }
      // Marks (own-impact shifted) are fresher for held mints; recorded
      // reserves from events are the decision basis otherwise. Events in
      // this batch post-date the marks, so they win for price/flow; the
      // size cap check in the harness uses shifted reserves, which are
      // >= recorded while we are net long, so recorded rq is conservative.
      c.vq = BigInt(e.virtual_quote_reserves);
      c.vt = BigInt(e.virtual_token_reserves);
      c.rq = BigInt(e.real_quote_reserves);
      c.rt = BigInt(e.real_token_reserves);
      c.lastTradeTs = ts;
      c.trades.push({ ts, buy: !!e.is_buy, sol: Number(BigInt(e.quote_amount)) / 1e9, user: String(e.user ?? '') });
      c.prices.push({ ts, price: priceOf(c) });
      prune(c);
    } else if (e.event === 'CompleteEvent') {
      const c = curves.get(e.mint);
      if (c) c.complete = true;
      if (positions.has(e.mint)) roundTripped.add(e.mint);
      posMeta.delete(e.mint);
    }
  }
  return touched;
}

let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk: string) => {
  buf += chunk;
  let idx: number;
  while ((idx = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, idx).trim();
    buf = buf.slice(idx + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.type === 'hello') {
      cash = BigInt(msg.capital?.lamports ?? '0');
      maxPositions = msg.caps?.max_open_positions ?? 5;
      maxOrders = msg.caps?.max_orders_per_batch ?? 16;
      capBps = BigInt(msg.caps?.max_order_bps_of_real_reserve ?? 100);
      const fees = msg.fees ?? {};
      txFee = BigInt(fees.base_fee_lamports ?? '5000') + BigInt(fees.priority_fee_lamports ?? '100000');
    } else if (msg.type === 'batch') {
      const touched = applyBatch(msg);
      const orders = decide(touched);
      process.stdout.write(JSON.stringify({ type: 'reply', seq: msg.seq, orders }) + '\n');
    } else if (msg.type === 'done') {
      process.exit(0);
    }
  }
});
