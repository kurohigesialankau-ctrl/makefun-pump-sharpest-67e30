// RunnerHarvest: buy proven pump.fun runners late, leave before the dump.
//
// A bonding curve's price multiple over its create price is visible from
// virtual reserves alone: the curve is constant-product with 30 SOL of
// virtual quote at create, so multiple = (virtualQuoteSol / 30)^2, topping
// out near 14.7x at completion. Most coins die near 1x; the few that grind
// to 6-12x have a real crowd and often keep grinding toward completion.
// That fat right tail is the only place the ~1.25%-per-side curve fees and
// the 1%-of-real-reserve order cap stop mattering, because a runner stake
// can actually be sized (real reserves are deep by then) and a +40% leg
// pays for many small losses.
//
// Two tiers share one exit discipline (pre-committed stop, trailing stop,
// hard hold cap -- the cap is what limits time-at-risk before the sudden
// bundle dump that no stop can catch):
//   runner tier:  6-12x, 0.55 SOL stake, -25% stop, 35% trail armed at
//                 +10%, 150-slot hold cap, at most 3 at once.
//   breadth tier: 2-6x, 0.015 SOL stake, -15% stop, 20% trail, 100-slot
//                 cap. Breadth coins that cross into runner territory are
//                 topped up to runner size instead of being sold, and the
//                 breadth sleeve doubles as guardrail cover for the
//                 20-coin round-trip bar, backed by tiny spaced probes.
//
// Deterministic: decisions read only the hello/batch/fill stream. No clock,
// no RNG, no network, no environment.

import { runBot } from "./vendor/makefun-bot.ts";
import type { Batch, BotState, OrderInput, Pubkey } from "./vendor/makefun-bot.ts";

const LAMPORTS = 1_000_000_000;
const KEEP_AFTER_FEES = 0.9875; // 1 - (95 + 30) bps fallback curve fees
const CREATE_VIRTUAL_SOL = 30;

const RUNNER = {
  minMultiple: 6,
  maxMultiple: 12,
  stakeSol: 0.55,
  stopRatio: 0.75,
  trailArm: 1.1,
  trailKeep: 0.65,
  holdCapSlots: 150,
  maxConcurrent: 3,
} as const;

const BREADTH = {
  minMultiple: 2,
  maxMultiple: 6,
  stakeSol: 0.015,
  stopRatio: 0.85,
  trailArm: 1.08,
  trailKeep: 0.8,
  holdCapSlots: 100,
} as const;

const FLOW = {
  windowSlots: 100,
  minNetSol: 0.5,
  minBuyers: 5,
  minNearHigh: 0.88,
  minAgeSlots: 200,
} as const;

const PROBE = { sol: 0.012, target: 24, gapSlots: 200, minRealSol: 2 } as const;
const BRAKE_SOL = 8.5;
const BUY_SLIPPAGE_BPS = 1500;

type Tier = "runner" | "breadth" | "probe";

interface Tick {
  slot: number;
  signedSol: number;
  buyer: string | null;
  price: number;
}

interface CoinBook {
  ticks: Tick[];
  firstSeenSlot: number;
  entered: boolean;
  tier: Tier | null;
  openedAtSlot: number;
  peakRatio: number;
  cycleSpendSol: number;
}

const books = new Map<Pubkey, CoinBook>();
const qualifiedCoins = new Set<Pubkey>();
let probesLaunched = 0;
let lastProbeSlot = -1_000_000;

function bookFor(mint: Pubkey, slot: number): CoinBook {
  let book = books.get(mint);
  if (book === undefined) {
    book = {
      ticks: [],
      firstSeenSlot: slot,
      entered: false,
      tier: null,
      openedAtSlot: -1,
      peakRatio: 0,
      cycleSpendSol: 0,
    };
    books.set(mint, book);
  }
  return book;
}

// Price multiple over create, from virtual quote reserves (see header).
function multipleOf(state: BotState, mint: Pubkey): number {
  const curve = state.curves.get(mint);
  if (curve === undefined) return 0;
  const virtualSol = Number(curve.virtual_quote_reserves) / LAMPORTS;
  const ratio = virtualSol / CREATE_VIRTUAL_SOL;
  return ratio * ratio;
}

interface Flow {
  netSol: number;
  buyers: number;
  nearHigh: number;
}

function flowOf(book: CoinBook, slot: number): Flow {
  let net = 0;
  let high = 0;
  let latest = 0;
  const buyers = new Set<string>();
  for (const tick of book.ticks) {
    if (tick.slot < slot - FLOW.windowSlots) continue;
    net += tick.signedSol;
    if (tick.buyer !== null) buyers.add(tick.buyer);
    if (tick.price > 0) {
      latest = tick.price;
      if (tick.price > high) high = tick.price;
    }
  }
  return { netSol: net, buyers: buyers.size, nearHigh: high > 0 ? latest / high : 0 };
}

function exitValueLamports(state: BotState, mint: Pubkey): number | null {
  const holding = state.positions.get(mint);
  const curve = state.curves.get(mint);
  if (holding === undefined || curve === undefined) return null;
  const tokens = Number(holding.token_amount);
  const virtualToken = Number(curve.virtual_token_reserves);
  if (virtualToken + tokens <= 0) return null;
  const gross = (Number(curve.virtual_quote_reserves) * tokens) / (virtualToken + tokens);
  return gross * KEEP_AFTER_FEES - Number(state.txFeeLamports());
}

function portfolioSol(state: BotState): number {
  let total = Number(state.cash) / LAMPORTS;
  for (const mint of state.positions.keys()) {
    const value = exitValueLamports(state, mint);
    if (value !== null) total += value / LAMPORTS;
  }
  return total;
}

function decide(state: BotState, batch: Batch): OrderInput[] {
  const slot = batch.slot;
  const orders: OrderInput[] = [];
  const orderCap = state.hello.caps.max_orders_per_batch;
  const positionCap = state.hello.caps.max_open_positions;
  const txFee = state.txFeeLamports();
  let freeCash = state.freeCashLamports();

  for (const fill of batch.fills) {
    if (fill.status !== "filled") continue;
    const book = bookFor(fill.mint, slot);
    if (fill.side === "buy") {
      book.cycleSpendSol += Number(BigInt(fill.quote_lamports)) / LAMPORTS;
    } else if (book.cycleSpendSol >= 0.01) {
      qualifiedCoins.add(fill.mint);
      book.cycleSpendSol = 0;
      book.tier = null;
      book.peakRatio = 0;
    }
  }

  for (const event of batch.events) {
    if (event.event !== "TradeEvent") continue;
    const book = bookFor(event.mint, event.slot);
    const amountSol = Number(BigInt(event.quote_amount || event.sol_amount)) / LAMPORTS;
    const virtualToken = Number(BigInt(event.virtual_token_reserves));
    book.ticks.push({
      slot: event.slot,
      signedSol: event.is_buy ? amountSol : -amountSol,
      buyer: event.is_buy ? event.user : null,
      price: virtualToken > 0 ? Number(BigInt(event.virtual_quote_reserves)) / virtualToken : 0,
    });
    while (book.ticks.length > 0 && book.ticks[0].slot < slot - FLOW.windowSlots * 2) {
      book.ticks.shift();
    }
  }

  const pendingMints = new Set<Pubkey>();
  for (const pending of state.pending.values()) pendingMints.add(pending.order.mint);

  const placeBuy = (mint: Pubkey, wantSol: number): boolean => {
    if (orders.length >= orderCap) return false;
    const cap = state.maxBuyLamports(mint);
    const want = BigInt(Math.floor(wantSol * LAMPORTS));
    const amount = cap < want ? cap : want;
    if (amount < 10_000_000n) return false;
    if (freeCash < amount + txFee) return false;
    orders.push({ side: "buy", mint, quote_lamports: amount, max_slippage_bps: BUY_SLIPPAGE_BPS });
    freeCash -= amount + txFee;
    return true;
  };

  const committedAfterOrders = (): number =>
    state.committedPositionCount() +
    orders.filter((o) => o.side === "buy" && !state.positions.has(o.mint)).length;

  // 1) Exits, per tier rules. Probes exit immediately.
  const exiting = new Set<Pubkey>();
  for (const [mint, holding] of state.positions) {
    const curve = state.curves.get(mint);
    if (curve === undefined || curve.complete || pendingMints.has(mint)) continue;
    const book = bookFor(mint, slot);
    const value = exitValueLamports(state, mint);
    const cost = Number(holding.cost_lamports);
    if (value === null || cost <= 0) continue;
    const ratio = value / cost;
    if (ratio > book.peakRatio) book.peakRatio = ratio;
    const heldSlots = book.openedAtSlot >= 0 ? slot - book.openedAtSlot : 0;
    const rules = book.tier === "runner" ? RUNNER : BREADTH;
    const shouldExit =
      book.tier === "probe" ||
      ratio <= rules.stopRatio ||
      (book.peakRatio >= rules.trailArm && ratio <= book.peakRatio * rules.trailKeep) ||
      heldSlots >= rules.holdCapSlots;
    if (shouldExit && orders.length < orderCap) {
      orders.push({ side: "sell", mint, token_amount: holding.token_amount, max_slippage_bps: 10_000 });
      exiting.add(mint);
    }
  }

  // 2) Upgrade breadth holdings that crossed into runner territory.
  let runnerCount = 0;
  for (const mint of state.positions.keys()) if (bookFor(mint, slot).tier === "runner") runnerCount += 1;
  for (const [mint, holding] of state.positions) {
    const book = bookFor(mint, slot);
    if (book.tier !== "breadth" || pendingMints.has(mint) || exiting.has(mint)) continue;
    if (runnerCount >= RUNNER.maxConcurrent) break;
    const multiple = multipleOf(state, mint);
    if (multiple < RUNNER.minMultiple || multiple > RUNNER.maxMultiple) continue;
    const stakeSol = Number(holding.cost_lamports) / LAMPORTS;
    if (placeBuy(mint, RUNNER.stakeSol - stakeSol)) {
      book.tier = "runner";
      book.openedAtSlot = slot;
      book.peakRatio = 0;
      runnerCount += 1;
    }
  }

  // 3) Fresh entries, runners first (ranked by multiple), then breadth.
  const braked = portfolioSol(state) < BRAKE_SOL;
  if (!braked) {
    const runnerCandidates: { mint: Pubkey; multiple: number }[] = [];
    const breadthCandidates: { mint: Pubkey; multiple: number }[] = [];
    for (const [mint, curve] of state.curves) {
      const book = bookFor(mint, slot);
      if (curve.complete || state.positions.has(mint) || pendingMints.has(mint)) continue;
      if (book.entered) continue;
      const bornSlot = curve.created_slot ?? book.firstSeenSlot;
      if (slot - bornSlot < FLOW.minAgeSlots) continue;
      const multiple = multipleOf(state, mint);
      const isRunner = multiple >= RUNNER.minMultiple && multiple <= RUNNER.maxMultiple;
      const isBreadth = multiple >= BREADTH.minMultiple && multiple < BREADTH.maxMultiple;
      if (!isRunner && !isBreadth) continue;
      const flow = flowOf(book, slot);
      if (flow.netSol < FLOW.minNetSol || flow.buyers < FLOW.minBuyers) continue;
      if (flow.nearHigh < FLOW.minNearHigh) continue;
      (isRunner ? runnerCandidates : breadthCandidates).push({ mint, multiple });
    }
    runnerCandidates.sort((a, b) => b.multiple - a.multiple);
    breadthCandidates.sort((a, b) => b.multiple - a.multiple);

    for (const candidate of runnerCandidates) {
      if (runnerCount >= RUNNER.maxConcurrent || committedAfterOrders() >= positionCap) break;
      const book = bookFor(candidate.mint, slot);
      if (placeBuy(candidate.mint, RUNNER.stakeSol)) {
        book.entered = true;
        book.tier = "runner";
        book.openedAtSlot = slot;
        book.peakRatio = 0;
        runnerCount += 1;
      }
    }
    for (const candidate of breadthCandidates) {
      if (committedAfterOrders() >= positionCap) break;
      const book = bookFor(candidate.mint, slot);
      if (placeBuy(candidate.mint, BREADTH.stakeSol)) {
        book.entered = true;
        book.tier = "breadth";
        book.openedAtSlot = slot;
        book.peakRatio = 0;
      }
    }
  }

  // 4) Guardrail probes as backstop cover.
  if (
    qualifiedCoins.size + probesLaunched < PROBE.target + 6 &&
    probesLaunched < PROBE.target &&
    slot - lastProbeSlot >= PROBE.gapSlots &&
    committedAfterOrders() < positionCap
  ) {
    let deepest: Pubkey | null = null;
    let deepestRealSol = 0;
    for (const [mint, curve] of state.curves) {
      if (curve.complete || state.positions.has(mint) || pendingMints.has(mint)) continue;
      if (qualifiedCoins.has(mint) || bookFor(mint, slot).entered) continue;
      const realSol = Number(curve.real_quote_reserves) / LAMPORTS;
      if (realSol < PROBE.minRealSol || bookFor(mint, slot).ticks.length < 3) continue;
      if (realSol > deepestRealSol) {
        deepestRealSol = realSol;
        deepest = mint;
      }
    }
    if (deepest !== null && placeBuy(deepest, PROBE.sol)) {
      const book = bookFor(deepest, slot);
      book.tier = "probe";
      book.openedAtSlot = slot;
      probesLaunched += 1;
      lastProbeSlot = slot;
    }
  }

  return orders;
}

await runBot({ onBatch: decide });
